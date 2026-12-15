import { startWorker } from '../dispatch/start-worker.ts'
import type { StartWorkerInput } from '../dispatch/start-worker.ts'
import { updateDispatch } from '../wiring/dispatch-record.ts'
import { orcaError, withBodyFile } from './body-file.ts'
import type { ToolContext, ToolDef, ToolResult } from './registry.ts'
import { WORKER_ROLES } from './registry.ts'

const invalid = (tool: string, field: string, reason: string): ToolResult => ({
  ok: false,
  error: `${tool}: invalid input: ${field}: ${reason}`
})

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** Returns the first optional field that is present but not a non-empty string. */
function badOptional(input: Record<string, unknown>, fields: readonly string[]): string | undefined {
  return fields.find((field) => input[field] !== undefined && !isNonEmptyString(input[field]))
}

function dispatchWorker(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { task_id: taskId, role } = input
  if (!isNonEmptyString(taskId)) {
    return invalid('dispatch_worker', 'task_id', 'must be a non-empty string')
  }
  if (typeof role !== 'string' || !WORKER_ROLES.includes(role as never)) {
    return invalid('dispatch_worker', 'role', `must be one of ${WORKER_ROLES.join(', ')}`)
  }
  const bad = badOptional(input, ['worktree', 'model', 'effort'])
  if (bad !== undefined) {
    return invalid('dispatch_worker', bad, 'must be a non-empty string')
  }
  const startInput: StartWorkerInput = { taskId, role: role as StartWorkerInput['role'] }
  for (const [key, field] of [['worktree', 'worktree'], ['model', 'model'], ['effort', 'effort']] as const) {
    if (input[field] !== undefined) {
      startInput[key] = input[field] as string
    }
  }
  if (input.allow_busy_worktree === true) {
    startInput.allowBusyWorktree = true
  }
  const res = startWorker(ctx.workspaceRoot, ctx.workspaceRoot, ctx.env, ctx.orca, startInput)
  if (!res.ok) {
    return { ok: false, error: [res.error, ...res.warnings].join('\n') }
  }
  return { ok: true, data: { dispatch_id: res.dispatchId, worktree: res.worktree, base_sha: res.baseSha, warnings: res.warnings } }
}

function messageWorker(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { dispatch_id: dispatchId, subject, body, interrupt } = input
  if (!isNonEmptyString(dispatchId)) {
    return invalid('message_worker', 'dispatch_id', 'must be a non-empty string')
  }
  if (!isNonEmptyString(subject)) {
    return invalid('message_worker', 'subject', 'must be a non-empty string')
  }
  if (!isNonEmptyString(body)) {
    return invalid('message_worker', 'body', 'must be a non-empty string')
  }
  if (interrupt !== undefined && typeof interrupt !== 'boolean') {
    return invalid('message_worker', 'interrupt', 'must be a boolean')
  }
  const res = withBodyFile(body, (path) =>
    ctx.orca(
      ['orchestration', 'send', '--to', `dispatch:${dispatchId}`, '--subject', subject, '--body-file', path, ...(interrupt === true ? ['--interrupt'] : [])],
      ctx.workspaceRoot
    )
  )
  return res.status === 0 ? { ok: true, data: { sent: true } } : orcaError(res)
}

function answerWorker(ctx: ToolContext, input: Record<string, unknown>): ToolResult {
  const { message_id: messageId, body, dispatch_id: dispatchId } = input
  if (!isNonEmptyString(messageId)) {
    return invalid('answer_worker', 'message_id', 'must be a non-empty string')
  }
  if (!isNonEmptyString(body)) {
    return invalid('answer_worker', 'body', 'must be a non-empty string')
  }
  if (dispatchId !== undefined && !isNonEmptyString(dispatchId)) {
    return invalid('answer_worker', 'dispatch_id', 'must be a non-empty string')
  }
  const res = withBodyFile(body, (path) => ctx.orca(['orchestration', 'reply', '--id', messageId, '--body-file', path], ctx.workspaceRoot))
  if (res.status !== 0) {
    return orcaError(res)
  }
  if (dispatchId !== undefined) {
    // A missing record is ignored: the reply already went out.
    updateDispatch(ctx.workspaceRoot, dispatchId, { pendingAsk: false })
  }
  return { ok: true, data: { replied: true } }
}

const str = (description: string) => ({ type: 'string', description })

/** `dispatch_worker`, `message_worker`, `answer_worker`: the planner's side of the worker conversation. */
export function plannerTools(): ToolDef[] {
  return [
    {
      name: 'dispatch_worker',
      description: "Start a worker for a task in the planner's worktree (or the given one). A coder is refused while another coder is live in the same worktree. Returns the dispatch id, the worktree and base_sha (HEAD at start: the task's review range is base_sha..HEAD).",
      inputSchema: {
        type: 'object',
        properties: {
          task_id: str('Task id, e.g. T-0001'),
          role: { type: 'string', enum: [...WORKER_ROLES], description: 'Worker role' },
          worktree: str("Existing worktree to work in instead of the planner's, e.g. path:/abs/dir (another repo, or a child worktree you created)"),
          allow_busy_worktree: { type: 'boolean', description: 'Start a coder even if another coder is live in that worktree' },
          model: str('Model override'),
          effort: str('Effort override')
        },
        required: ['task_id', 'role']
      },
      roles: ['planner'],
      handler: (ctx, input) => dispatchWorker(ctx, input)
    },
    {
      name: 'message_worker',
      description: 'Send a message to a running worker; interrupt makes it read the message immediately.',
      inputSchema: {
        type: 'object',
        properties: {
          dispatch_id: str('Dispatch id of the worker'),
          subject: str('Message subject'),
          body: str('Message body'),
          interrupt: { type: 'boolean', description: 'Interrupt the worker now' }
        },
        required: ['dispatch_id', 'subject', 'body']
      },
      roles: ['planner'],
      handler: (ctx, input) => messageWorker(ctx, input)
    },
    {
      name: 'answer_worker',
      description: 'Reply to a worker question (ask_planner / request_qa). Pass dispatch_id to clear its pending ask.',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: str('Id of the worker message to reply to'),
          body: str('Answer text'),
          dispatch_id: str('Dispatch id whose pending ask this answers')
        },
        required: ['message_id', 'body']
      },
      roles: ['planner'],
      handler: (ctx, input) => answerWorker(ctx, input)
    }
  ]
}
