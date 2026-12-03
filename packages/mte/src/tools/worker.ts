import { readDispatch, updateDispatch } from '../wiring/dispatch-record.ts'
import type { DispatchRecord, Verdict } from '../wiring/dispatch-record.ts'
import { identityFromEnv, hasIdentity, logGuard, readPlanner, sameCaller } from '../wiring/state.ts'
import type { Identity } from '../wiring/state.ts'
import { orcaError, withBodyFile } from './body-file.ts'
import type { Role, ToolContext, ToolDef, ToolResult } from './registry.ts'

const invalid = (tool: string, field: string, reason: string): ToolResult => ({
  ok: false,
  error: `${tool}: invalid input: ${field}: ${reason}`
})

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const NEXT = 'Termina tu turno; Orca te despertará con la respuesta.'

type Findings = Verdict['findings']

function parseFindings(value: unknown): Findings | string {
  if (!Array.isArray(value)) {
    return 'must be an array'
  }
  for (const [index, item] of value.entries()) {
    const f = item as Record<string, unknown> | null
    if (typeof f !== 'object' || f === null || typeof f.check !== 'string' || typeof f.satisfied !== 'boolean' || typeof f.evidence !== 'string') {
      return `item ${index} needs string check, boolean satisfied, string evidence`
    }
  }
  return value as Findings
}

const ASK_TOOLS = ['ask_planner', 'request_qa']

/** True when the caller holds the planner claim. A role check: an unreadable claim fails open (not the planner). */
function isClaimedPlanner(ws: string, identity: Identity): boolean {
  try {
    const claim = readPlanner(ws)
    return claim !== null && sameCaller(claim, identity)
  } catch (error) {
    logGuard(ws, `worker tool planner check failed open: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/**
 * Loads the record every worker tool works on and stores the caller's identity on first contact. `ask_planner`
 * passes `allowFinished` because a finished worker may still need an answer. The claimed planner is refused, so
 * its identity never lands on a worker's record. A worker calling anything but an ask has been answered, so a
 * pending ask is cleared here (the planner may not have passed dispatch_id to answer_worker).
 */
function load(ctx: ToolContext, tool: string, input: Record<string, unknown>, allowFinished = false): DispatchRecord | ToolResult {
  const dispatchId = input.dispatch_id
  if (!isNonEmptyString(dispatchId)) {
    return invalid(tool, 'dispatch_id', 'must be a non-empty string')
  }
  let record = readDispatch(ctx.workspaceRoot, dispatchId)
  if (record === null) {
    return { ok: false, error: `dispatch ${dispatchId} is not registered yet; retry in a few seconds` }
  }
  const identity = identityFromEnv(ctx.env)
  if (isClaimedPlanner(ctx.workspaceRoot, identity)) {
    return { ok: false, error: `${tool}: the planner cannot call a worker tool on behalf of dispatch ${dispatchId}` }
  }
  if (!allowFinished && record.finished !== undefined) {
    return { ok: false, error: `${tool}: dispatch ${dispatchId} is already finished` }
  }
  if (record.identity === undefined && hasIdentity(identity)) {
    record = updateDispatch(ctx.workspaceRoot, dispatchId, { identity }) ?? record
  }
  if (record.pendingAsk === true && !ASK_TOOLS.includes(tool)) {
    record = updateDispatch(ctx.workspaceRoot, dispatchId, { pendingAsk: false }) ?? record
  }
  return record
}

const isResult = (value: DispatchRecord | ToolResult): value is ToolResult => 'ok' in value

function ask(ctx: ToolContext, record: DispatchRecord, question: string): ToolResult {
  const res = ctx.orca(['orchestration', 'ask', '--question', question], ctx.workspaceRoot)
  if (res.status !== 0) {
    return orcaError(res)
  }
  updateDispatch(ctx.workspaceRoot, record.dispatchId, { pendingAsk: true })
  return { ok: true, data: { asked: true, next: NEXT } }
}

function askPlanner(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  if (!isNonEmptyString(input.question)) {
    return invalid('ask_planner', 'question', 'must be a non-empty string')
  }
  const record = load(ctx, 'ask_planner', input, true)
  return isResult(record) ? record : ask(ctx, record, input.question)
}

function requestQa(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { scope, reason } = input
  if (!isNonEmptyString(scope)) {
    return invalid('request_qa', 'scope', 'must be a non-empty string')
  }
  if (!isNonEmptyString(reason)) {
    return invalid('request_qa', 'reason', 'must be a non-empty string')
  }
  const record = load(ctx, 'request_qa', input)
  if (isResult(record)) {
    return record
  }
  const payload = JSON.stringify({ dispatch_id: record.dispatchId, task_id: record.taskId, worktree: record.worktree, scope, reason })
  return ask(ctx, record, `MTE_REQUEST qa ${payload}`)
}

function sendDone(ctx: ToolContext, record: DispatchRecord, outcome: 'succeeded' | 'failed', body: string, patch: Partial<DispatchRecord>): ToolResult {
  const res = withBodyFile(body, (path) =>
    ctx.orca(
      ['orchestration', 'send', '--subject', 'worker_done', '--type', 'worker_done', '--task-id', record.taskId, '--dispatch-id', record.dispatchId, '--outcome', outcome, '--body-file', path],
      ctx.workspaceRoot
    )
  )
  if (res.status !== 0) {
    return orcaError(res)
  }
  updateDispatch(ctx.workspaceRoot, record.dispatchId, { ...patch, finished: { outcome, at: ctx.now().toISOString() } })
  return { ok: true, data: { finished: true, outcome } }
}

function reportVerdict(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { passed } = input
  if (typeof passed !== 'boolean') {
    return invalid('report_verdict', 'passed', 'must be a boolean')
  }
  const findings = parseFindings(input.findings)
  if (typeof findings === 'string') {
    return invalid('report_verdict', 'findings', findings)
  }
  if (passed && findings.some((f) => !f.satisfied)) {
    return invalid('report_verdict', 'passed', 'cannot be true while a finding is not satisfied')
  }
  const record = load(ctx, 'report_verdict', input)
  if (isResult(record)) {
    return record
  }
  const verdict: Verdict = { passed, findings, at: ctx.now().toISOString() }
  // A failing verdict is still a successful review, so the outcome is always succeeded.
  return sendDone(ctx, record, 'succeeded', `MTE_VERDICT ${JSON.stringify({ passed, findings })}`, { verdict })
}

function finish(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { outcome, summary } = input
  if (outcome !== 'succeeded' && outcome !== 'failed') {
    return invalid('finish', 'outcome', 'must be succeeded or failed')
  }
  if (!isNonEmptyString(summary)) {
    return invalid('finish', 'summary', 'must be a non-empty string')
  }
  const record = load(ctx, 'finish', input)
  return isResult(record) ? record : sendDone(ctx, record, outcome, summary, {})
}

const str = (description: string) => ({ type: 'string', description })
const dispatchField = str('Your dispatch id')
const ALL_WORKERS: Role[] = ['explorer', 'coder', 'validator', 'qa', 'aux']

/** `ask_planner`, `request_qa`, `report_verdict`, `finish`: the worker's side of the conversation. */
export function workerTools(): ToolDef[] {
  return [
    {
      name: 'ask_planner',
      description: 'Ask the planner a question. After calling it, end your turn; Orca wakes you with the answer.',
      inputSchema: { type: 'object', properties: { dispatch_id: dispatchField, question: str('The question') }, required: ['dispatch_id', 'question'] },
      roles: ALL_WORKERS,
      handler: (ctx, input) => askPlanner(ctx, input)
    },
    {
      name: 'request_qa',
      description: 'Ask the planner to run QA on your work. After calling it, end your turn.',
      inputSchema: {
        type: 'object',
        properties: { dispatch_id: dispatchField, scope: str('What to QA'), reason: str('Why QA is needed now') },
        required: ['dispatch_id', 'scope', 'reason']
      },
      roles: ['coder'],
      handler: (ctx, input) => requestQa(ctx, input)
    },
    {
      name: 'report_verdict',
      description: 'Report the validation or QA verdict and finish. passed cannot be true with an unsatisfied finding.',
      inputSchema: {
        type: 'object',
        properties: {
          dispatch_id: dispatchField,
          passed: { type: 'boolean', description: 'Overall verdict' },
          findings: {
            type: 'array',
            description: 'One entry per check',
            items: {
              type: 'object',
              properties: { check: { type: 'string' }, satisfied: { type: 'boolean' }, evidence: { type: 'string' } },
              required: ['check', 'satisfied', 'evidence']
            }
          }
        },
        required: ['dispatch_id', 'passed', 'findings']
      },
      roles: ['validator', 'qa'],
      handler: (ctx, input) => reportVerdict(ctx, input)
    },
    {
      name: 'finish',
      description: 'Report that your work is done (or failed) and finish.',
      inputSchema: {
        type: 'object',
        properties: { dispatch_id: dispatchField, outcome: { type: 'string', enum: ['succeeded', 'failed'] }, summary: str('What you did') },
        required: ['dispatch_id', 'outcome', 'summary']
      },
      roles: ['explorer', 'coder', 'aux'],
      handler: (ctx, input) => finish(ctx, input)
    }
  ]
}
