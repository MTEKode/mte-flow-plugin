import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { readDispatch, writeDispatch } from '../wiring/dispatch-record.ts'
import { writePlanner } from '../wiring/state.ts'
import type { DispatchRecord } from '../wiring/dispatch-record.ts'
import type { OrcaResult, OrcaRunner } from '../wiring/orca.ts'
import { callTool } from './registry.ts'
import type { Role, ToolContext } from './registry.ts'
import { workerTools } from './worker.ts'

type Call = { args: string[]; cwd: string; body?: string; bodyPath?: string }
const AT = '2026-01-01T00:00:00.000Z'

describe('worker tools', () => {
  let ws: string
  let calls: Call[]
  let reply: (args: readonly string[]) => OrcaResult
  let env: NodeJS.ProcessEnv
  let ctx: ToolContext
  const tools = workerTools()

  const record = (over: Partial<DispatchRecord> = {}): DispatchRecord => ({
    dispatchId: 'ctx_1', role: 'coder', taskId: 'T-1', worktree: '/w/t1', startedAt: 'x', ...over
  })
  const run = (role: Role, name: string, input: Record<string, unknown>) =>
    callTool(tools, ctx, role, name, { dispatch_id: 'ctx_1', ...input })

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'mte-worker-tools-'))
    calls = []
    env = {}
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
    ctx = { workspaceRoot: ws, env, store: () => { throw new Error('unused') }, orca, now: () => new Date(AT) }
    writeDispatch(ws, record())
  })

  afterEach(() => rmSync(ws, { recursive: true, force: true }))

  it('lists exactly the four worker tools with their roles', () => {
    expect(tools.map((t) => [t.name, t.roles.join(',')])).toEqual([
      ['ask_planner', 'explorer,coder,validator,qa,aux'],
      ['request_qa', 'coder'],
      ['report_verdict', 'validator,qa'],
      ['finish', 'explorer,coder,aux']
    ])
  })

  describe('ask_planner', () => {
    it('asks with --question, sets pendingAsk and tells the worker to end its turn', async () => {
      const res = await run('coder', 'ask_planner', { question: 'which db?' })
      expect(res).toEqual({ ok: true, data: { asked: true, next: 'Termina tu turno; Orca te despertará con la respuesta.' } })
      expect(calls).toEqual([{ args: ['orchestration', 'ask', '--question', 'which db?'], cwd: ws }])
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(true)
    })

    it('is still allowed on a finished record', async () => {
      writeDispatch(ws, record({ finished: { outcome: 'succeeded', at: AT } }))
      expect((await run('coder', 'ask_planner', { question: 'q' })).ok).toBe(true)
    })

    it('does not patch the record when orca fails', async () => {
      reply = () => ({ status: 1, stdout: 'out', stderr: ' nope \n' })
      expect(await run('coder', 'ask_planner', { question: 'q' })).toEqual({ ok: false, error: 'nope' })
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(undefined)
    })

    it('falls back to stdout when stderr is empty', async () => {
      reply = () => ({ status: 1, stdout: ' from stdout \n', stderr: '' })
      expect(await run('coder', 'ask_planner', { question: 'q' })).toEqual({ ok: false, error: 'from stdout' })
    })
  })

  describe('pendingAsk', () => {
    it('is cleared when the worker calls a tool other than an ask (it has been answered)', async () => {
      writeDispatch(ws, record({ pendingAsk: true }))
      expect((await run('coder', 'finish', { outcome: 'succeeded', summary: 's' })).ok).toBe(true)
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(false)
    })

    it('is kept when an ask fails', async () => {
      writeDispatch(ws, record({ pendingAsk: true }))
      reply = () => ({ status: 1, stdout: '', stderr: 'down' })
      expect((await run('coder', 'request_qa', { scope: 's', reason: 'r' })).ok).toBe(false)
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(true)
    })
  })

  describe('request_qa', () => {
    it('asks with an MTE_REQUEST qa payload built from the record', async () => {
      const res = await run('coder', 'request_qa', { scope: 'api', reason: 'done' })
      expect(res.ok).toBe(true)
      const payload = JSON.stringify({ dispatch_id: 'ctx_1', task_id: 'T-1', worktree: '/w/t1', scope: 'api', reason: 'done' })
      expect(calls[0]?.args).toEqual(['orchestration', 'ask', '--question', `MTE_REQUEST qa ${payload}`])
      expect(readDispatch(ws, 'ctx_1')?.pendingAsk).toBe(true)
    })

    it('is not available to role qa', async () => {
      expect(await run('qa', 'request_qa', { scope: 's', reason: 'r' })).toEqual({ ok: false, error: 'request_qa: not available to role qa' })
      expect(calls).toEqual([])
    })
  })

  describe('report_verdict', () => {
    const findings = [{ check: 'tests', satisfied: true, evidence: 'green' }]

    it('sends worker_done succeeded with the MTE_VERDICT body and stores verdict and finished', async () => {
      writeDispatch(ws, record({ role: 'validator' }))
      const res = await run('validator', 'report_verdict', { passed: true, findings })
      expect(res.ok).toBe(true)
      const call = calls[0] as Call
      expect(call.args).toEqual([
        'orchestration', 'send', '--subject', 'worker_done', '--type', 'worker_done', '--task-id', 'T-1', '--dispatch-id', 'ctx_1',
        '--outcome', 'succeeded', '--body-file', call.bodyPath as string
      ])
      expect(call.body).toBe(`MTE_VERDICT ${JSON.stringify({ passed: true, findings })}`)
      expect(existsSync(call.bodyPath as string)).toBe(false)
      const stored = readDispatch(ws, 'ctx_1')
      expect(stored?.verdict).toEqual({ passed: true, findings, at: AT })
      expect(stored?.finished).toEqual({ outcome: 'succeeded', at: AT })
    })

    it('a failing verdict still sends outcome succeeded', async () => {
      writeDispatch(ws, record({ role: 'qa' }))
      await run('qa', 'report_verdict', { passed: false, findings: [{ check: 'c', satisfied: false, evidence: 'e' }] })
      expect(calls[0]?.args).toContain('succeeded')
      expect(readDispatch(ws, 'ctx_1')?.verdict?.passed).toBe(false)
    })

    it('allows an empty findings array', async () => {
      writeDispatch(ws, record({ role: 'qa' }))
      expect((await run('qa', 'report_verdict', { passed: true, findings: [] })).ok).toBe(true)
    })

    it('rejects passed:true with an unsatisfied finding, without calling orca', async () => {
      writeDispatch(ws, record({ role: 'validator' }))
      const res = await run('validator', 'report_verdict', { passed: true, findings: [{ check: 'c', satisfied: false, evidence: 'e' }] })
      expect(res.ok).toBe(false)
      expect((res as { error: string }).error).toContain('invalid input')
      expect(calls).toEqual([])
      expect(readDispatch(ws, 'ctx_1')?.finished).toBe(undefined)
    })

    it('rejects malformed findings', async () => {
      writeDispatch(ws, record({ role: 'validator' }))
      const res = await run('validator', 'report_verdict', { passed: false, findings: [{ check: 'c', satisfied: 'yes', evidence: 'e' }] })
      expect((res as { error: string }).error).toContain('report_verdict: invalid input: findings')
      expect(calls).toEqual([])
    })

    it('is not available to a coder', async () => {
      expect(await run('coder', 'report_verdict', { passed: true, findings: [] })).toEqual({
        ok: false,
        error: 'report_verdict: not available to role coder'
      })
    })

    it('does not patch the record when orca fails', async () => {
      writeDispatch(ws, record({ role: 'validator' }))
      reply = () => ({ status: 1, stdout: '', stderr: 'down' })
      expect(await run('validator', 'report_verdict', { passed: true, findings: [] })).toEqual({ ok: false, error: 'down' })
      const stored = readDispatch(ws, 'ctx_1')
      expect(stored?.finished).toBe(undefined)
      expect(stored?.verdict).toBe(undefined)
    })
  })

  describe('finish', () => {
    it('sends worker_done with the given outcome and the summary as body, then marks finished', async () => {
      const res = await run('coder', 'finish', { outcome: 'failed', summary: 'could not build' })
      expect(res.ok).toBe(true)
      const call = calls[0] as Call
      expect(call.args).toEqual([
        'orchestration', 'send', '--subject', 'worker_done', '--type', 'worker_done', '--task-id', 'T-1', '--dispatch-id', 'ctx_1',
        '--outcome', 'failed', '--body-file', call.bodyPath as string
      ])
      expect(call.body).toBe('could not build')
      expect(readDispatch(ws, 'ctx_1')?.finished).toEqual({ outcome: 'failed', at: AT })
    })

    it('refuses a second finish', async () => {
      await run('coder', 'finish', { outcome: 'succeeded', summary: 's' })
      expect(await run('coder', 'finish', { outcome: 'succeeded', summary: 's' })).toEqual({
        ok: false,
        error: 'finish: dispatch ctx_1 is already finished'
      })
      expect(calls).toHaveLength(1)
    })

    it('validates outcome and summary', async () => {
      expect((await run('coder', 'finish', { outcome: 'maybe', summary: 's' }) as { error: string }).error).toContain('finish: invalid input: outcome')
      expect((await run('coder', 'finish', { outcome: 'failed' }) as { error: string }).error).toContain('finish: invalid input: summary')
    })
  })

  describe('identity and records', () => {
    it('stores the caller identity on the first call only', async () => {
      env.ORCA_AGENT_SESSION_ID = 'sess-1'
      await run('coder', 'ask_planner', { question: 'q' })
      expect(readDispatch(ws, 'ctx_1')?.identity).toEqual({ sessionId: 'sess-1' })
      env.ORCA_AGENT_SESSION_ID = 'sess-2'
      await run('coder', 'ask_planner', { question: 'q' })
      expect(readDispatch(ws, 'ctx_1')?.identity).toEqual({ sessionId: 'sess-1' })
    })

    it('stores no identity when the caller has none', async () => {
      await run('coder', 'ask_planner', { question: 'q' })
      expect(readDispatch(ws, 'ctx_1')?.identity).toBe(undefined)
    })

    it('refuses the claimed planner as caller and never binds its identity', async () => {
      writePlanner(ws, { sessionId: 'planner-1' })
      env.ORCA_AGENT_SESSION_ID = 'planner-1'
      expect(await run('coder', 'finish', { outcome: 'succeeded', summary: 's' })).toEqual({
        ok: false,
        error: 'finish: the planner cannot call a worker tool on behalf of dispatch ctx_1'
      })
      expect(calls).toEqual([])
      expect(readDispatch(ws, 'ctx_1')?.identity).toBe(undefined)
    })

    it('still serves a worker whose identity differs from the planner claim', async () => {
      writePlanner(ws, { sessionId: 'planner-1' })
      env.ORCA_AGENT_SESSION_ID = 'worker-1'
      expect((await run('coder', 'ask_planner', { question: 'q' })).ok).toBe(true)
    })

    it('answers an unknown dispatch_id with the retryable error', async () => {
      const res = await callTool(tools, ctx, 'coder', 'finish', { dispatch_id: 'ghost', outcome: 'succeeded', summary: 's' })
      expect(res).toEqual({ ok: false, error: 'dispatch ghost is not registered yet; retry in a few seconds' })
    })
  })
})
