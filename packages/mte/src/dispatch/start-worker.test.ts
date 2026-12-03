import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { isWorkerWorktree, readDispatch } from '../wiring/dispatch-record.ts'
import type { OrcaResult, OrcaRunner } from '../wiring/orca.ts'
import { writePin, writePlanner } from '../wiring/state.ts'
import { startWorker } from './start-worker.ts'

let root: string
before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mte-start-worker-')))
})
after(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' })

function repo(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, 'init', '-q')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
  return dir
}

const ok = (result: unknown): OrcaResult => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })

type Fake = { calls: string[][]; run: OrcaRunner }
/** Fake orca: records argv, answers each subcommand from `replies` (a function per verb). */
function fake(replies: Record<string, (args: readonly string[]) => OrcaResult>): Fake {
  const calls: string[][] = []
  const run: OrcaRunner = (args) => {
    calls.push([...args])
    const verb = args[0] === 'orchestration' ? args[1] : `${args[0]} ${args[1]}`
    return replies[verb ?? '']?.(args) ?? { status: 1, stdout: '', stderr: `unexpected ${verb}` }
  }
  return { calls, run }
}

const startReceipt = (id = 'ctx_abc') => ok({ dispatch: { id } })
const showReceipt = ok({
  dispatch: { id: 'ctx_abc', runId: 'run_1' },
  worker: { agentTerminalHandle: 'term_1', effects: [{ kind: 'terminal', role: 'agent', sessionId: 'sess-1' }] }
})
const noWorkers = ok({ workers: [] })

describe('startWorker', () => {
  it('coder without worktree creates a child worktree, installs it and starts with the coder pin', () => {
    const ws = repo('coder')
    const child = join(root, 'coder-child')
    git(ws, 'worktree', 'add', '-q', child)
    writePin(ws, { agent: 'claude', model: 'sonnet', effort: 'high' })
    const orca = fake({
      'worker-list': () => noWorkers,
      'worktree create': () => ok({ worktree: { path: child } }),
      'worker-start': () => startReceipt(),
      'worker-show': () => showReceipt
    })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'coder' })
    expect(res).toEqual({ ok: true, dispatchId: 'ctx_abc', worktree: child, warnings: [] })
    expect(orca.calls[1]).toEqual(['worktree', 'create', '--name', 'task-T-1', '--parent-worktree', 'current', '--json'])
    expect(orca.calls[2]).toEqual([
      'orchestration', 'worker-start', '--task', 'T-1', '--worktree', `path:${child}`,
      '--agent', 'claude', '--model', 'sonnet', '--effort', 'high', '--json'
    ])
    expect(isWorkerWorktree(child)).toBe(true)
    expect(git(child, 'status', '--porcelain').stdout).toBe('')
    expect(readDispatch(ws, 'ctx_abc')).toMatchObject({
      dispatchId: 'ctx_abc', role: 'coder', taskId: 'T-1', worktree: child, runId: 'run_1',
      identity: { sessionId: 'sess-1', terminalHandle: 'term_1' }
    })
  })

  it('uses the given name for the created worktree', () => {
    const ws = repo('named')
    const child = join(root, 'named-child')
    git(ws, 'worktree', 'add', '-q', child)
    const orca = fake({
      'worker-list': () => noWorkers,
      'worktree create': () => ok({ worktree: { path: child } }),
      'worker-start': () => startReceipt(),
      'worker-show': () => showReceipt
    })
    startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'coder', name: 'feature-x' })
    expect(orca.calls[1]?.slice(0, 4)).toEqual(['worktree', 'create', '--name', 'feature-x'])
  })

  it('qa with an explicit worktree creates nothing and uses the qa pin', () => {
    const ws = repo('qa')
    writePin(ws, { agent: 'claude', model: 'sonnet' })
    writePin(ws, { agent: 'claude', model: 'haiku' }, 'qa')
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => startReceipt(), 'worker-show': () => showReceipt })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-2', role: 'qa', worktree: 'path:/x' })
    expect(res.ok).toBe(true)
    expect(orca.calls.some((c) => c[0] === 'worktree')).toBe(false)
    expect(orca.calls[1]).toEqual(['orchestration', 'worker-start', '--task', 'T-2', '--worktree', 'path:/x', '--agent', 'claude', '--model', 'haiku', '--json'])
    expect(readDispatch(ws, 'ctx_abc')).toMatchObject({ role: 'qa', taskId: 'T-2', worktree: '/x' })
  })

  it('validator uses the qa pin and warns when it falls back to the coder model', () => {
    const ws = repo('validator')
    writePin(ws, { agent: 'claude', model: 'sonnet' })
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => startReceipt(), 'worker-show': () => showReceipt })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-3', role: 'validator' })
    expect(res.ok && res.warnings.join('\n')).toMatch(/QA worker runs on the coder's model/)
  })

  it('refuses a worker over the cap with code 3', () => {
    const ws = repo('cap')
    const busy = ok({ workers: [{ state: 'running' }, { state: 'running' }, { state: 'queued' }, { state: 'succeeded' }] })
    const orca = fake({ 'worker-list': () => busy })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'explorer' })
    expect(res).toMatchObject({ ok: false, code: 3 })
    expect(res.ok === false && res.error).toMatch(/3 workers already running \(limit 3\)/)
    expect(orca.calls.length).toBe(1)
  })

  it('denies a non-planner with code 2 and never calls orca', () => {
    const ws = repo('gate')
    writePlanner(ws, { sessionId: 'p' })
    const orca = fake({})
    const res = startWorker(ws, ws, { ORCA_AGENT_SESSION_ID: 'w' }, orca.run, { taskId: 'T-1', role: 'coder' })
    expect(res).toMatchObject({ ok: false, code: 2 })
    expect(orca.calls).toEqual([])
  })

  it('a --model in extra suppresses the pin model', () => {
    const ws = repo('escalate')
    writePin(ws, { agent: 'claude', model: 'sonnet', effort: 'high' })
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => startReceipt(), 'worker-show': () => showReceipt })
    startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'explorer', extra: ['--model', 'opus'] })
    expect(orca.calls[1]).toEqual(['orchestration', 'worker-start', '--task', 'T-1', '--agent', 'claude', '--effort', 'high', '--model', 'opus', '--json'])
  })

  it('reads the dispatch id from the fallback receipt fields, or fails with the raw stdout', () => {
    const ws = repo('receipt')
    for (const [result, id] of [[{ dispatchId: 'ctx_b' }, 'ctx_b'], [{ worker: { dispatchId: 'ctx_c' } }, 'ctx_c']] as const) {
      const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => ok(result), 'worker-show': () => ({ status: 1, stdout: '', stderr: 'x' }) })
      const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'aux' })
      expect(res.ok && res.dispatchId).toBe(id)
      expect(res.ok && res.warnings.join('\n')).toMatch(/could not read the worker identity/)
      expect(readDispatch(ws, id)?.identity).toBe(undefined)
    }
    const bad = fake({ 'worker-list': () => noWorkers, 'worker-start': () => ({ status: 0, stdout: 'not json\n', stderr: '' }) })
    expect(startWorker(ws, ws, {}, bad.run, { taskId: 'T-1', role: 'aux' })).toEqual({
      ok: false, code: 1, error: 'mte dispatch: could not read the dispatch id from orca: not json', warnings: []
    })
  })

  it('falls back to worker-list (newest row of the task) when the receipt shape is not recognised', () => {
    const ws = repo('receipt-list')
    const rows = ok({
      workers: [
        { dispatchId: 'ctx_other', taskId: 'T-9' },
        { dispatchId: 'ctx_new', taskId: 'T-1' },
        { dispatchId: 'ctx_old', taskId: 'T-1' }
      ]
    })
    const orca = fake({
      'worker-list': (args) => (args.includes('--terminal-state') ? noWorkers : rows),
      'worker-start': () => ok({ unexpected: true }),
      'worker-show': () => showReceipt
    })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'aux' })
    expect(res.ok && res.dispatchId).toBe('ctx_new')
    expect(res.ok && res.warnings).toContain('mte dispatch: warning: dispatch id read from worker-list (receipt shape not recognised)')
    expect(orca.calls.some((c) => c.join(' ') === 'orchestration worker-list --json --limit 20')).toBe(true)
    expect(readDispatch(ws, 'ctx_new')).toMatchObject({ role: 'aux', taskId: 'T-1' })
  })

  it('the worker-list fallback skips dispatches that already have a record (validator reusing the coder task id)', () => {
    const ws = repo('receipt-list-skip')
    const rows = ok({ workers: [{ dispatchId: 'ctx_coder', taskId: 'T-1' }, { dispatchId: 'ctx_validator', taskId: 'T-1' }] })
    const orca = fake({
      'worker-list': (args) => (args.includes('--terminal-state') ? noWorkers : rows),
      'worker-start': () => ok({ unexpected: true }),
      'worker-show': () => showReceipt
    })
    expect(startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'aux' })).toMatchObject({ ok: true, dispatchId: 'ctx_coder' })
    expect(startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'aux' })).toMatchObject({ ok: true, dispatchId: 'ctx_validator' })
  })

  it('stores the worker identity normalised (bare session id, trimmed handle)', () => {
    const ws = repo('identity-norm')
    const show = ok({
      dispatch: { id: 'ctx_abc' },
      worker: { agentTerminalHandle: ' term_1 ', effects: [{ kind: 'terminal', role: 'agent', sessionId: 'orca_session_id:sess-1' }] }
    })
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => startReceipt(), 'worker-show': () => show })
    expect(startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'aux' }).ok).toBe(true)
    expect(readDispatch(ws, 'ctx_abc')?.identity).toEqual({ sessionId: 'sess-1', terminalHandle: 'term_1' })
  })

  it('a failed worktree create returns its status and stderr and skips worker-start', () => {
    const ws = repo('wt-fail')
    const orca = fake({ 'worker-list': () => noWorkers, 'worktree create': () => ({ status: 4, stdout: '', stderr: 'boom\n' }) })
    expect(startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'coder' })).toEqual({ ok: false, code: 4, error: 'boom', warnings: [] })
    expect(orca.calls.some((c) => c[1] === 'worker-start')).toBe(false)
  })

  it('returns orca\'s status when worker-start fails', () => {
    const ws = repo('start-fail')
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => ({ status: 7, stdout: '', stderr: 'nope\n' }) })
    expect(startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'explorer' })).toEqual({ ok: false, code: 7, error: 'nope', warnings: [] })
  })
})

describe('startWorker partial failure', () => {
  function withChild(name: string) {
    const ws = repo(name)
    const child = join(root, `${name}-child`)
    git(ws, 'worktree', 'add', '-q', child)
    // a tracked .mcp.json in the child makes the install emit a skip warning before the failure
    writeFileSync(join(child, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
    git(child, 'add', '.mcp.json')
    git(child, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'track')
    return { ws, child }
  }
  const suffix = (child: string) => `(worktree ${child} was created and left in place; retry with --worktree path:${child})`

  it('worker-start failing after a created worktree reports the path and keeps earlier warnings', () => {
    const { ws, child } = withChild('pf-start')
    const orca = fake({
      'worker-list': () => noWorkers,
      'worktree create': () => ok({ worktree: { path: child } }),
      'worker-start': () => ({ status: 1, stdout: '', stderr: 'nope\n' })
    })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'coder' })
    expect(res).toMatchObject({ ok: false, code: 1, worktree: child })
    expect(res.ok === false && res.error).toBe(`nope ${suffix(child)}`)
    expect(res.ok === false && res.warnings.join('\n')).toContain('skipped tracked .mcp.json')
    expect(existsSync(child)).toBe(true)
  })

  it('an unreadable dispatch id after a created worktree mentions the path too', () => {
    const { ws, child } = withChild('pf-id')
    const orca = fake({
      'worker-list': () => noWorkers,
      'worktree create': () => ok({ worktree: { path: child } }),
      'worker-start': () => ({ status: 0, stdout: 'junk', stderr: '' })
    })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'coder' })
    expect(res.ok === false && res.error).toBe(`mte dispatch: could not read the dispatch id from orca: junk ${suffix(child)}`)
    expect(res).toMatchObject({ worktree: child })
  })

  it('a qa failure creates no worktree, so no suffix and no worktree field', () => {
    const ws = repo('pf-qa')
    const orca = fake({ 'worker-list': () => noWorkers, 'worker-start': () => ({ status: 5, stdout: '', stderr: 'bad\n' }) })
    const res = startWorker(ws, ws, {}, orca.run, { taskId: 'T-1', role: 'qa' })
    expect(res).toEqual({ ok: false, code: 5, error: 'bad', warnings: [] })
  })
})

describe('mte install --worker', () => {
  const CLI = new URL('../cli.ts', import.meta.url).pathname
  const install = (child: string, planner: string) =>
    spawnSync(process.execPath, [CLI, 'install', '--worker', '--workspace', child, '--planner-worktree', planner], { cwd: root, encoding: 'utf8' })

  it('leaves the child clean, marks it, excludes generated files once and never touches .gitignore', () => {
    const ws = repo('inst')
    const child = join(root, 'inst-child')
    git(ws, 'worktree', 'add', '-q', child)
    const res = install(child, ws)
    expect(res.status).toBe(0)
    expect(git(child, 'status', '--porcelain').stdout).toBe('')
    expect(isWorkerWorktree(child)).toBe(true)
    expect(existsSync(join(child, '.gitignore'))).toBe(false)
    expect(readFileSync(join(child, '.mcp.json'), 'utf8')).toContain('"mte"')
    expect(JSON.parse(readFileSync(join(child, '.claude/settings.local.json'), 'utf8'))).toEqual({ enabledMcpjsonServers: ['mte'] })
    expect(install(child, ws).status).toBe(0)
    const exclude = readFileSync(join(ws, '.git/info/exclude'), 'utf8').split('\n')
    for (const line of ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/skills/mte-flow/', '.claude/agents/mte-explorer.md', '.mte/guard.log']) {
      expect(exclude.filter((l) => l === line).length).toBe(1)
    }
    expect(exclude).not.toContain('.mte/')
  })

  it('keeps .mte/ visible repo-wide: a new task spec in the main worktree shows in git status', () => {
    const ws = repo('inst-visible')
    const child = join(root, 'inst-visible-child')
    git(ws, 'worktree', 'add', '-q', child)
    expect(install(child, ws).status).toBe(0)
    mkdirSync(join(ws, '.mte/tasks'), { recursive: true })
    writeFileSync(join(ws, '.mte/tasks/x.md'), '# x\n')
    expect(git(ws, 'status', '--porcelain', '--untracked-files=all').stdout).toContain('.mte/tasks/x.md')
  })

  it('merges enabledMcpjsonServers without duplicates', () => {
    const ws = repo('inst-local')
    const child = join(root, 'inst-local-child')
    git(ws, 'worktree', 'add', '-q', child)
    mkdirSync(join(child, '.claude'))
    writeFileSync(join(child, '.claude/settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['other', 'mte'], keep: 1 }))
    expect(install(child, ws).status).toBe(0)
    expect(JSON.parse(readFileSync(join(child, '.claude/settings.local.json'), 'utf8'))).toEqual({ enabledMcpjsonServers: ['other', 'mte'], keep: 1 })
  })

  it('skips a tracked .mcp.json that the merge would change, byte-identical, and says so', () => {
    const ws = repo('inst-tracked')
    const original = JSON.stringify({ mcpServers: { other: { command: 'x' } } })
    writeFileSync(join(ws, '.mcp.json'), original)
    git(ws, 'add', '.mcp.json')
    git(ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'track mcp')
    const child = join(root, 'inst-tracked-child')
    git(ws, 'worktree', 'add', '-q', child)
    const res = install(child, ws)
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('mte install: skipped tracked .mcp.json (would modify it)')
    expect(readFileSync(join(child, '.mcp.json'), 'utf8')).toBe(original)
    expect(git(child, 'status', '--porcelain').stdout).toBe('')
  })
})
