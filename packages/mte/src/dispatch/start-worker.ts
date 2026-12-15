import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { errorMessage } from '../error-message.ts'
import { pinRoleFor } from '../commands/pin.ts'
import type { Role } from '../tools/registry.ts'
import { listDispatches, readDispatch, writeDispatch } from '../wiring/dispatch-record.ts'
import type { DispatchRecord } from '../wiring/dispatch-record.ts'
import { gatePlanner, pinFlags } from '../wiring/guard-logic.ts'
import { orcaJson } from '../wiring/orca.ts'
import type { OrcaRunner } from '../wiring/orca.ts'
import { getFlag, hasFlag } from '../wiring/shell-parse.ts'
import { hasIdentity, identityFromEnv, logGuard, readPin, withIdentity } from '../wiring/state.ts'
import type { Identity, WorkerPin } from '../wiring/state.ts'

export type StartWorkerInput = {
  taskId: string
  role: Exclude<Role, 'planner'>
  worktree?: string
  /** Start a coder in a worktree where another coder is still live (they would edit the same files and index). */
  allowBusyWorktree?: boolean
  model?: string
  effort?: string
  extra?: string[]
}
export type StartWorkerResult =
  | { ok: true; dispatchId: string; worktree: string; baseSha?: string; warnings: string[] }
  | { ok: false; code: number; error: string; warnings: string[] }

/** Concurrent workers per Run; the next dispatch waits. Override with MTE_MAX_WORKERS (must be a positive integer). */
export const DEFAULT_MAX_WORKERS = 3
const SETTLED = new Set(['succeeded', 'failed', 'stopped', 'cancelled', 'abandoned'])

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

/**
 * Dispatch ids of the live, unsettled workers in the Run bound to this terminal, or null when orca cannot tell (fail open, logged once
 * to .mte/guard.log). ponytail: --limit 100 caps the probe; a Run with more than 100 unsettled workers would
 * under-count and loosen the cap — impossible in practice, since one planner dispatches a handful.
 */
function activeWorkers(orca: OrcaRunner, cwd: string, ws: string): (string | undefined)[] | null {
  const res = orca(['orchestration', 'worker-list', '--json', '--terminal-state', 'active', '--limit', '100'], cwd)
  try {
    const workers: { state?: string; dispatchId?: string }[] = JSON.parse(res.stdout).result.workers
    return workers.filter((w) => !SETTLED.has(w.state ?? '')).map((w) => w.dispatchId)
  } catch (error) {
    logGuard(ws, `dispatch: worker-list failed open: ${errorMessage(error)}`)
    return null
  }
}

function parseMax(raw: string | undefined): number | string {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_WORKERS
  }
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : `mte dispatch: MTE_MAX_WORKERS must be a positive integer (got "${raw}")`
}

const sameModel = (a: WorkerPin, b: WorkerPin | null): boolean => b !== null && a.agent === b.agent && a.model === b.model

/** Dispatch id: the first receipt field present, in the order the spike notes rule. */
function dispatchIdOf(result: Json | null): string | undefined {
  const dispatch = isRecord(result?.dispatch) ? result.dispatch : undefined
  const worker = isRecord(result?.worker) ? result.worker : undefined
  return str(dispatch?.id) ?? str(result?.dispatchId) ?? str(worker?.dispatchId)
}

/**
 * Fallback when `worker-start` succeeded but its receipt has none of the known id fields: the worker is already
 * running, so failing would leave it without a record forever. The first row of this task with no record yet wins
 * (validator and QA reuse the coder's task id, and the row order is not documented).
 */
function dispatchIdFromList(orca: OrcaRunner, cwd: string, ws: string, taskId: string): string | undefined {
  const result = orcaJson(orca(['orchestration', 'worker-list', '--json', '--limit', '20'], cwd))
  const workers = Array.isArray(result?.workers) ? result.workers : []
  const row = workers.find((w) => {
    const id = isRecord(w) && w.taskId === taskId ? str(w.dispatchId) : undefined
    return id !== undefined && readDispatch(ws, id) === null
  })
  return isRecord(row) ? str(row.dispatchId) : undefined
}

/** Best effort: the worker's session and terminal, so its hooks can be bound before its first tool call. */
function readWorkerShow(orca: OrcaRunner, cwd: string, dispatchId: string): { runId?: string; identity?: Identity } | null {
  const result = orcaJson(orca(['orchestration', 'worker-show', '--dispatch', dispatchId, '--json', '--full'], cwd))
  if (result === null) {
    return null
  }
  const worker = isRecord(result.worker) ? result.worker : {}
  const effects = Array.isArray(worker.effects) ? worker.effects : []
  const effect = effects.find((e) => isRecord(e) && e.kind === 'terminal' && e.role === 'agent')
  const sessionId = isRecord(effect) ? str(effect.sessionId) : undefined
  const terminalHandle = str(worker.agentTerminalHandle)
  const runId = isRecord(result.dispatch) ? str(result.dispatch.runId) : undefined
  const identity = withIdentity(sessionId, terminalHandle)
  return {
    ...(runId === undefined ? {} : { runId }),
    ...(hasIdentity(identity) ? { identity } : {})
  }
}

/**
 * Starts one worker in the planner's worktree (or the given one): planner gate, worker cap, role pin, one live
 * coder per worktree, `worker-start`, then the dispatch record. Every orca call goes through the injected runner.
 * Explicit flags in `extra` win over the pin.
 */
export function startWorker(ws: string, cwd: string, env: NodeJS.ProcessEnv, orca: OrcaRunner, input: StartWorkerInput): StartWorkerResult {
  const warnings: string[] = []
  const { taskId, role } = input
  const extra = input.extra ?? []
  const fail = (code: number, error: string): StartWorkerResult => ({ ok: false, code, error, warnings })
  try {
    const verdict = gatePlanner('worker-start', identityFromEnv(env), ws)
    if (!verdict.allow) {
      return fail(2, verdict.reason)
    }
  } catch {
    // fail open like the guard
  }
  const max = parseMax(env.MTE_MAX_WORKERS)
  if (typeof max === 'string') {
    return fail(1, max)
  }
  const active = activeWorkers(orca, cwd, ws)
  if (active !== null && active.length >= max) {
    return fail(3, `mte dispatch: ${active.length} workers already running (limit ${max}); wait for one to finish (orca orchestration inbox) and dispatch again`)
  }

  const pRole = pinRoleFor(role)
  const own = readPin(ws, pRole)
  const pin = own ?? readPin(ws)
  if (pRole === 'qa' && pin !== null && (own === null || sameModel(own, readPin(ws)))) {
    // warning only: the reviewer should not be the model that wrote the code
    warnings.push(
      `mte dispatch: warning: the QA worker runs on the coder's model (${pin.agent}/${pin.model ?? 'default model'}); set a different one with: mte pin set --role qa --agent <a> --model <m>`
    )
  }
  const effectiveAgent = getFlag(extra, 'agent') ?? pin?.agent
  const inputFlags = [
    ...(input.model === undefined ? [] : ['--model', input.model]),
    ...(input.effort === undefined ? [] : ['--effort', input.effort])
  ]
  const explicit = [...extra, ...inputFlags]
  let pinned: string[] = []
  if (pin !== null && effectiveAgent === pin.agent) {
    const all = pinFlags(pin)
    for (let i = 0; i < all.length; i += 2) {
      const name = (all[i] ?? '').slice(2)
      pinned = hasFlag(explicit, name) ? pinned : [...pinned, ...all.slice(i, i + 2)]
    }
  }

  // every worker runs in the planner's worktree unless told otherwise, so the code lands on the branch the user runs
  const worktreeFlag: string[] = input.worktree === undefined ? [] : ['--worktree', input.worktree]
  const worktree = input.worktree?.replace(/^path:/, '') ?? getFlag(extra, 'worktree')?.replace(/^path:/, '') ?? ws
  if (role === 'coder' && input.allowBusyWorktree !== true && active !== null) {
    // ponytail: paths are compared as given, so a non-path selector (id:, current) never matches; resolve selectors through orca if planners start using them
    const busy = listDispatches(ws).find(
      (r) => r.role === 'coder' && r.finished === undefined && active.includes(r.dispatchId) && resolve(r.worktree) === resolve(worktree)
    )
    if (busy !== undefined) {
      return fail(
        4,
        `mte dispatch: coder ${busy.dispatchId} (task ${busy.taskId}) is still working in ${worktree}; two coders in one worktree overwrite each other. Wait for it to finish, use another worktree, or pass --allow-busy-worktree`
      )
    }
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' })
  const baseSha = head.status === 0 ? str(head.stdout.trim()) : undefined

  const started = orca(['orchestration', 'worker-start', '--task', taskId, ...worktreeFlag, ...pinned, ...inputFlags, ...extra, '--json'], cwd)
  if (started.status !== 0) {
    return fail(started.status, started.stderr.trim() || started.stdout.trim() || 'mte dispatch: orca worker-start failed')
  }
  let dispatchId = dispatchIdOf(orcaJson(started))
  if (dispatchId === undefined) {
    dispatchId = dispatchIdFromList(orca, cwd, ws, taskId)
    if (dispatchId !== undefined) {
      warnings.push('mte dispatch: warning: dispatch id read from worker-list (receipt shape not recognised)')
    }
  }
  if (dispatchId === undefined) {
    return fail(1, `mte dispatch: could not read the dispatch id from orca: ${started.stdout.trim().slice(0, 300)}`)
  }

  let shown: ReturnType<typeof readWorkerShow> = null
  try {
    shown = readWorkerShow(orca, cwd, dispatchId)
  } catch {
    shown = null
  }
  if (shown?.identity === undefined) {
    warnings.push(`mte dispatch: warning: could not read the worker identity for ${dispatchId}; its hooks bind on its first tool call`)
  }
  const record: DispatchRecord = {
    dispatchId,
    role,
    taskId,
    ...(shown?.runId === undefined ? {} : { runId: shown.runId }),
    worktree,
    startedAt: new Date().toISOString(),
    ...(baseSha === undefined ? {} : { baseSha }),
    ...(shown?.identity === undefined ? {} : { identity: shown.identity })
  }
  try {
    writeDispatch(ws, record)
  } catch (error) {
    return fail(1, `mte dispatch: worker ${dispatchId} started but its record could not be written: ${errorMessage(error)}`)
  }
  return { ok: true, dispatchId, worktree, ...(baseSha === undefined ? {} : { baseSha }), warnings }
}
