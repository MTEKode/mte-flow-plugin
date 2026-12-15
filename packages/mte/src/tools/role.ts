import { isWorkerWorktree, readDispatch } from '../wiring/dispatch-record.ts'
import { identityFromEnv, logGuard, readPlanner, sameCaller } from '../wiring/state.ts'
import type { Role } from './registry.ts'

const NEEDS_DISPATCH_ID = 'dispatch_id is required: only the claimed planner may call a tool without one'

/** True when this caller may act as the planner: no claim exists, or the claim is theirs. */
function isPlannerCaller(ws: string, env: NodeJS.ProcessEnv): boolean {
  const claim = readPlanner(ws)
  return claim === null || sameCaller(claim, identityFromEnv(env))
}

/**
 * Which tool set the server lists, fixed at startup. A marked worker worktree lists the worker set only (the
 * marker keeps a freshly dispatched worker from listing planner tools). Anywhere else every tool is listed: the
 * server starts before `mte planner claim`, so a stale or foreign claim at startup must not leave the new
 * planner without its tools. The per-call role check decides who may call what. Fails open.
 */
export function listingSet(ws: string): 'all' | 'worker' {
  try {
    return isWorkerWorktree(ws) ? 'worker' : 'all'
  } catch (error) {
    logGuard(ws, `listingSet failed open: ${error instanceof Error ? error.message : String(error)}`)
    return 'all'
  }
}

/** A supplied dispatch id never fails open: a worker must not escalate to planner through a bad id or a corrupt record. */
function roleOfDispatch(ws: string, dispatchId: string): Role | { error: string } {
  let record: ReturnType<typeof readDispatch>
  try {
    record = readDispatch(ws, dispatchId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logGuard(ws, `resolveRole: dispatch ${dispatchId} unreadable: ${message}`)
    return { error: message.startsWith('invalid dispatch id') ? message : `dispatch ${dispatchId} record is unreadable` }
  }
  return record === null ? { error: `dispatch ${dispatchId} is not registered yet; retry in a few seconds` } : record.role
}

/** Per-call role check (authoritative over the listing). Fails open to planner on internal errors. */
export function resolveRole(ws: string, env: NodeJS.ProcessEnv, dispatchId?: string): Role | { error: string } {
  try {
    if (dispatchId !== undefined) {
      return roleOfDispatch(ws, dispatchId)
    }
    if (isWorkerWorktree(ws)) {
      return { error: NEEDS_DISPATCH_ID }
    }
    return isPlannerCaller(ws, env) ? 'planner' : { error: NEEDS_DISPATCH_ID }
  } catch (error) {
    logGuard(ws, `resolveRole failed open: ${error instanceof Error ? error.message : String(error)}`)
    return 'planner'
  }
}
