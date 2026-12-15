import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { writeDispatch, writeWorkerMarker } from '../wiring/dispatch-record.ts'
import { absoluteGitDir, gitCommonDir, writePlanner } from '../wiring/state.ts'
import { gatePlanner } from '../wiring/guard-logic.ts'
import { memoryTools } from './memory.ts'
import { plannerTools } from './planner.ts'
import { callTool } from './registry.ts'
import type { Role, ToolContext } from './registry.ts'
import { listingSet, resolveRole } from './role.ts'

let root: string
let n = 0

function git(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  }
}

/** Fresh git repo with one commit. */
function repo(): string {
  const dir = join(root, `repo-${n++}`)
  mkdirSync(dir)
  git(dir, ['init', '-q'])
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  return dir
}

const as = (sessionId: string): NodeJS.ProcessEnv => ({ ORCA_AGENT_SESSION_ID: sessionId })
const NEEDS_ID = { error: 'dispatch_id is required: only the claimed planner may call a tool without one' }

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mte-role-')))
})
after(() => rmSync(root, { recursive: true, force: true }))

describe('role resolution', () => {
  it('unclaimed unmarked repo is the planner', () => {
    const ws = repo()
    expect(resolveRole(ws, as('x'))).toBe('planner')
    expect(listingSet(ws)).toBe('all')
  })

  it('the claim holder is the planner', () => {
    const ws = repo()
    writePlanner(ws, { sessionId: 'P' })
    expect(resolveRole(ws, as('P'))).toBe('planner')
    expect(listingSet(ws)).toBe('all')
  })

  it('someone else than the claim holder needs a dispatch id but still lists every tool', () => {
    const ws = repo()
    writePlanner(ws, { sessionId: 'P' })
    expect(resolveRole(ws, as('W'))).toEqual(NEEDS_ID)
    expect(listingSet(ws)).toBe('all')
  })

  it('a marked worktree without a claim is a worker, never the planner', () => {
    const ws = repo()
    const child = join(root, 'child-marked')
    git(ws, ['worktree', 'add', '-q', child, '-b', 'child-marked'])
    writeWorkerMarker(child, ws)
    expect(listingSet(child)).toBe('worker')
    expect(resolveRole(child, as('W'))).toEqual(NEEDS_ID)
    expect(resolveRole(ws, as('W'))).toBe('planner')
  })

  it('a dispatch id resolves to the record role even for the claim holder', () => {
    const ws = repo()
    writePlanner(ws, { sessionId: 'P' })
    writeDispatch(ws, { dispatchId: 'D-1', role: 'qa', taskId: 'T-1', worktree: ws, startedAt: 'x' })
    expect(resolveRole(ws, as('P'), 'D-1')).toBe('qa')
  })

  it('an unknown dispatch id asks to retry', () => {
    const ws = repo()
    expect(resolveRole(ws, as('P'), 'D-nope')).toEqual({ error: 'dispatch D-nope is not registered yet; retry in a few seconds' })
  })

  it('a corrupt planner claim fails open to planner', () => {
    const ws = repo()
    const dir = join(absoluteGitDir(ws) as string, 'mte')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'planner.json'), '{not json')
    expect(resolveRole(ws, as('W'))).toBe('planner')
    expect(listingSet(ws)).toBe('all')
  })

  it('a bad dispatch id or a corrupt record is an error, never planner', () => {
    const ws = repo()
    expect(resolveRole(ws, as('W'), '../x')).toEqual({ error: 'invalid dispatch id: ../x' })
    const dir = join(gitCommonDir(ws) as string, 'mte', 'dispatches')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'D-bad.json'), '{not json')
    expect(resolveRole(ws, as('W'), 'D-bad')).toEqual({ error: 'dispatch D-bad record is unreadable' })
  })

  it('a worker marker plus a valid dispatch id resolves to the record role', () => {
    const ws = repo()
    const child = join(root, 'child-valid')
    git(ws, ['worktree', 'add', '-q', child, '-b', 'child-valid'])
    writeWorkerMarker(child, ws)
    writeDispatch(ws, { dispatchId: 'D-9', role: 'coder', taskId: 'T-1', worktree: child, startedAt: 'x' })
    expect(resolveRole(child, as('W'), 'D-9')).toBe('coder')
  })

  describe('a worker in the planner worktree (no worker marker)', () => {
    const tools = [...memoryTools(), ...plannerTools()]
    const shared = () => {
      const ws = repo()
      writePlanner(ws, { sessionId: 'P' })
      writeDispatch(ws, { dispatchId: 'D-1', role: 'coder', taskId: 'T-1', worktree: ws, startedAt: 'x', identity: { sessionId: 'W' } })
      return ws
    }

    it('is denied run-create, worker-start and the planner-only tools, with or without its dispatch id', async () => {
      const ws = shared()
      expect(gatePlanner('run-create', { sessionId: 'W' }, ws).allow).toBe(false)
      expect(gatePlanner('worker-start', { sessionId: 'W' }, ws).allow).toBe(false)
      expect(resolveRole(ws, as('W'))).toEqual(NEEDS_ID)
      const role = resolveRole(ws, as('W'), 'D-1')
      expect(role).toBe('coder')
      for (const name of ['record_task', 'search_memory', 'record_decision', 'dispatch_worker', 'answer_worker']) {
        expect(await callTool(tools, {} as ToolContext, role as Role, name, {})).toEqual({ ok: false, error: `${name}: not available to role coder` })
      }
    })

    it('leaves the planner its role, its tools and its commands', async () => {
      const ws = shared()
      expect(gatePlanner('run-create', { sessionId: 'P' }, ws).allow).toBe(true)
      expect(gatePlanner('worker-start', { sessionId: 'P' }, ws).allow).toBe(true)
      expect(resolveRole(ws, as('P'))).toBe('planner')
      expect(listingSet(ws)).toBe('all')
      // past the role check: the handler answers, here with its own input error
      const res = await callTool(tools, {} as ToolContext, 'planner', 'dispatch_worker', {})
      expect(res.ok === false && res.error).toMatch(/invalid input: task_id/)
    })
  })
})
