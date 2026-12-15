import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { readDispatch, writeDispatch } from '../wiring/dispatch-record.ts'
import type { OrcaResult, OrcaRunner } from '../wiring/orca.ts'
import { plannerTools } from './planner.ts'
import { callTool } from './registry.ts'
import type { ToolContext } from './registry.ts'

const ok = (result: unknown): OrcaResult => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })

type Call = { args: string[]; cwd: string; body?: string; bodyPath?: string }

describe('planner tools', () => {
  let ws: string
  let calls: Call[]
  let reply: (args: readonly string[]) => OrcaResult
  let ctx: ToolContext
  const tools = plannerTools()
  const run = (name: string, input: Record<string, unknown>) => callTool(tools, ctx, 'planner', name, input)

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'mte-planner-tools-'))
    calls = []
    reply = () => ({ status: 0, stdout: '', stderr: '' })
    const orca: OrcaRunner = (args, cwd) => {
      const call: Call = { args: [...args], cwd }
      const at = args.indexOf('--body-file')
      if (at >= 0) {
        call.bodyPath = args[at + 1]
        call.body = readFileSync(args[at + 1] as string, 'utf8')
      }
      calls.push(call)
      return reply(args)
    }
    ctx = { workspaceRoot: ws, env: {}, store: () => { throw new Error('unused') }, orca, now: () => new Date('2026-01-01T00:00:00Z') }
  })

  afterEach(() => rmSync(ws, { recursive: true, force: true }))

  it('lists three planner-only tools', () => {
    expect(tools.map((t) => t.name)).toEqual(['dispatch_worker', 'message_worker', 'answer_worker'])
    for (const tool of tools) {
      expect(tool.roles).toEqual(['planner'])
    }
  })

  describe('dispatch_worker', () => {
    it('starts a worker and returns dispatch_id, worktree and warnings', async () => {
      reply = (args) => {
        const verb = args[1]
        if (verb === 'worker-list') return ok({ workers: [] })
        if (verb === 'worker-start') return ok({ dispatch: { id: 'ctx_1' } })
        return ok({ dispatch: { id: 'ctx_1' }, worker: {} })
      }
      const res = await run('dispatch_worker', { task_id: 'T-1', role: 'explorer', model: 'sonnet' })
      expect(res.ok).toBe(true)
      const data = (res as { data: { dispatch_id: string; worktree: string; warnings: string[] } }).data
      expect(data.dispatch_id).toBe('ctx_1')
      expect(data.worktree).toBe(ws)
      expect(Array.isArray(data.warnings)).toBe(true)
      const start = calls.find((c) => c.args[1] === 'worker-start')
      expect(start?.args).toContain('--model')
      expect(start?.cwd).toBe(ws)
    })

    it('rejects role planner as invalid input without calling orca', async () => {
      const res = await run('dispatch_worker', { task_id: 'T-1', role: 'planner' })
      expect(res).toEqual({ ok: false, error: 'dispatch_worker: invalid input: role: must be one of explorer, coder, validator, qa, aux' })
      expect(calls).toEqual([])
    })

    it('rejects a missing task_id and a bad optional field', async () => {
      expect(await run('dispatch_worker', { role: 'coder' })).toEqual({ ok: false, error: 'dispatch_worker: invalid input: task_id: must be a non-empty string' })
      expect(await run('dispatch_worker', { task_id: 'T-1', role: 'coder', model: 3 })).toEqual({
        ok: false,
        error: 'dispatch_worker: invalid input: model: must be a non-empty string'
      })
    })

    it('returns the failure with warnings on new lines', async () => {
      reply = (args) => (args[1] === 'worker-list' ? ok({ workers: [] }) : { status: 1, stdout: '', stderr: 'boom' })
      const res = await run('dispatch_worker', { task_id: 'T-1', role: 'explorer' })
      expect(res).toEqual({ ok: false, error: 'boom' })
    })
  })

  describe('message_worker', () => {
    it('sends through a body file that is removed afterwards', async () => {
      const res = await run('message_worker', { dispatch_id: 'ctx_1', subject: 'hi', body: 'the body' })
      expect(res.ok).toBe(true)
      const call = calls[0] as Call
      expect(call.args).toEqual(['orchestration', 'send', '--to', 'dispatch:ctx_1', '--subject', 'hi', '--body-file', call.bodyPath as string])
      expect(call.cwd).toBe(ws)
      expect(call.body).toBe('the body')
      expect(existsSync(call.bodyPath as string)).toBe(false)
    })

    it('adds --interrupt when asked', async () => {
      await run('message_worker', { dispatch_id: 'ctx_1', subject: 's', body: 'b', interrupt: true })
      expect((calls[0] as Call).args.at(-1)).toBe('--interrupt')
    })

    it('surfaces stderr on a non-zero status, once', async () => {
      reply = () => ({ status: 1, stdout: '', stderr: ' no such dispatch \n' })
      const res = await run('message_worker', { dispatch_id: 'x', subject: 's', body: 'b' })
      expect(res).toEqual({ ok: false, error: 'no such dispatch' })
      expect(calls).toHaveLength(1)
      expect(existsSync((calls[0] as Call).bodyPath as string)).toBe(false)
    })

    it('validates input', async () => {
      expect(await run('message_worker', { dispatch_id: 'x', subject: 's' })).toEqual({
        ok: false,
        error: 'message_worker: invalid input: body: must be a non-empty string'
      })
    })
  })

  describe('answer_worker', () => {
    const record = { dispatchId: 'ctx_1', role: 'coder' as const, taskId: 'T-1', worktree: '/w', startedAt: 'x', pendingAsk: true }

    it('replies through a body file', async () => {
      const res = await run('answer_worker', { message_id: 'msg_1', body: 'answer' })
      expect(res.ok).toBe(true)
      const call = calls[0] as Call
      expect(call.args).toEqual(['orchestration', 'reply', '--id', 'msg_1', '--body-file', call.bodyPath as string])
      expect(call.body).toBe('answer')
      expect(existsSync(call.bodyPath as string)).toBe(false)
    })

    it('clears pendingAsk when dispatch_id is given', async () => {
      writeDispatch(ws, record)
      await run('answer_worker', { message_id: 'msg_1', body: 'a', dispatch_id: 'ctx_1' })
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(false)
    })

    it('ignores an unknown dispatch_id but still replies', async () => {
      const res = await run('answer_worker', { message_id: 'msg_1', body: 'a', dispatch_id: 'ghost' })
      expect(res.ok).toBe(true)
      expect(calls).toHaveLength(1)
    })

    it('keeps pendingAsk and surfaces stderr when orca fails', async () => {
      writeDispatch(ws, record)
      reply = () => ({ status: 2, stdout: '', stderr: 'bad id' })
      const res = await run('answer_worker', { message_id: 'm', body: 'a', dispatch_id: 'ctx_1' })
      expect(res).toEqual({ ok: false, error: 'bad id' })
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(true)
    })
  })
})
