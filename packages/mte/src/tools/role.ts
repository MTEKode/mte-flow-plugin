import { isWorkerWorktree, readDispatch } from '../wiring/dispatch-record.ts'
import { identityFromEnv, logGuard, readPlanner, sameCaller } from '../wiring/state.ts'
import type { Role } from './registry.ts'

const NEEDS_DISPATCH_ID = 'dispatch_id is required in a worker worktree'

/** True when this caller may act as the planner: no claim exists, or the claim is theirs. */
function isPlannerCaller(ws: string, env: NodeJS.ProcessEnv): boolean {
  const claim = readPlanner(ws)
  return claim === null || sameCaller(claim, identityFromEnv(env))
}

/**
 * Which tool set the server lists, fixed at startup. A worker worktree is never the planner, even with no
 * claim (the marker is what keeps a freshly dispatched worker from listing planner tools). Fails open.
 */
export function listingSet(ws: string, env: NodeJS.ProcessEnv): 'planner' | 'worker' {
  try {
    return !isWorkerWorktree(ws) && isPlannerCaller(ws, env) ? 'planner' : 'worker'
  } catch (error) {
    logGuard(ws, `listingSet failed open: ${error instanceof Error ? error.message : String(error)}`)
    return 'planner'
  }
}

/** Per-call role check (authoritative over the listing). Fails open to planner on internal errors. */
export function resolveRole(ws: string, env: NodeJS.ProcessEnv, dispatchId?: string): Role | { error: string } {
  try {
    if (dispatchId !== undefined) {
      const record = readDispatch(ws, dispatchId)
      return record === null ? { error: `dispatch ${dispatchId} is not registered yet; retry in a few seconds` } : record.role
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
