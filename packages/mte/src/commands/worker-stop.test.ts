import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { writeDispatch } from '../wiring/dispatch-record.ts'
import type { DispatchRecord } from '../wiring/dispatch-record.ts'
import { writePlanner } from '../wiring/state.ts'

const CLI = new URL('../cli.ts', import.meta.url).pathname
let root: string

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mte-worker-stop-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

function repo(name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  spawnSync('git', ['init', '-q'], { cwd: dir })
  return dir
}

function record(ws: string, patch: Partial<DispatchRecord>): void {
  writeDispatch(ws, {
    dispatchId: 'd1',
    role: 'coder',
    taskId: 'T-0001',
    worktree: ws,
    startedAt: '2026-01-01T00:00:00.000Z',
    identity: { sessionId: 'w1' },
    ...patch
  })
}

function stop(ws: string, payload: unknown, session: string | null = 'w1', args = ['--claude-hook']) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_TERMINAL_HANDLE
  if (session !== null) {
    env.ORCA_AGENT_SESSION_ID = session
  }
  const input = typeof payload === 'string' ? payload : JSON.stringify({ cwd: ws, ...(payload as object) })
  return spawnSync(process.execPath, [CLI, 'worker-stop', ...args], { cwd: ws, encoding: 'utf8', env, input })
}

describe('mte worker-stop --claude-hook', () => {
  it('blocks a coder that has not finished, naming finish', () => {
    const ws = repo('coder')
    record(ws, {})
    const res = stop(ws, {})
    expect(res.status).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual({
      decision: 'block',
      reason: 'Antes de terminar llama a finish, o a ask_planner si estás bloqueado (dispatch d1).'
    })
  })

  it('blocks a qa worker, naming report_verdict', () => {
    const ws = repo('qa')
    record(ws, { role: 'qa' })
    expect(JSON.parse(stop(ws, {}).stdout)).toEqual({
      decision: 'block',
      reason: 'Antes de terminar llama a report_verdict (dispatch d1).'
    })
  })

  it('blocks a validator, naming report_verdict', () => {
    const ws = repo('validator')
    record(ws, { role: 'validator' })
    expect(JSON.parse(stop(ws, {}).stdout).reason).toContain('report_verdict')
  })

  it('allows a coder with a pending ask', () => {
    const ws = repo('ask')
    record(ws, { pendingAsk: true })
    const res = stop(ws, {})
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('allows a worker with a verdict or a finished record', () => {
    const ws = repo('done')
    record(ws, { role: 'qa', verdict: { passed: true, findings: [], at: 'x' } })
    expect(stop(ws, {}).stdout).toBe('')
    const ws2 = repo('fin')
    record(ws2, { finished: { outcome: 'succeeded', at: 'x' } })
    expect(stop(ws2, {}).stdout).toBe('')
  })

  it('allows when stop_hook_active is true', () => {
    const ws = repo('active')
    record(ws, {})
    expect(stop(ws, { stop_hook_active: true }).stdout).toBe('')
  })

  it('allows aux and explorer', () => {
    for (const role of ['aux', 'explorer'] as const) {
      const ws = repo(role)
      record(ws, { role })
      expect(stop(ws, {}).stdout).toBe('')
    }
  })

  it('allows a caller with no record or no identity', () => {
    const ws = repo('norec')
    record(ws, {})
    expect(stop(ws, {}, 'someone-else').stdout).toBe('')
    expect(stop(ws, {}, null).stdout).toBe('')
  })

  it('allows the claimed planner even when an unfinished coder record carries its identity', () => {
    const ws = repo('planner')
    writePlanner(ws, { sessionId: 'w1' })
    record(ws, {})
    const res = stop(ws, {})
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('allows on malformed stdin with exit 0', () => {
    const ws = repo('bad')
    record(ws, {})
    const res = stop(ws, 'not json')
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  })

  it('is a usage error without --claude-hook', () => {
    const ws = repo('usage')
    const res = stop(ws, {}, 'w1', [])
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('usage: mte worker-stop --claude-hook (Stop hook, reads its JSON on stdin)')
  })
})
