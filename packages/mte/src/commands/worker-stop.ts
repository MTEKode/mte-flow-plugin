import { readFileSync } from 'node:fs'
import { findDispatchByIdentity } from '../wiring/dispatch-record.ts'
import { hasIdentity, identityFromEnv, logGuard, readPlanner, sameCaller } from '../wiring/state.ts'
import { resolveWorkspaceRoot, usageError } from './flags.ts'
import type { Command } from './flags.ts'

/**
 * `mte worker-stop --claude-hook` (Claude Stop hook): blocks a coder, validator or QA worker once from ending its
 * turn before it called its closing tool. `stop_hook_active` means Claude already continued because of a block, so
 * the second stop always passes. Silent otherwise, always exit 0, fails open: it must never trap an agent.
 */
export const workerStopCommand: Command = ({ flags, cwd }) => {
  if (flags.get('claude-hook') !== true) {
    return usageError('usage: mte worker-stop --claude-hook (Stop hook, reads its JSON on stdin)')
  }
  let root = cwd
  try {
    const payload: { cwd?: unknown; stop_hook_active?: unknown } = JSON.parse(readFileSync(0, 'utf8'))
    const resolved = resolveWorkspaceRoot(flags, typeof payload.cwd === 'string' ? payload.cwd : cwd)
    if (typeof resolved !== 'string' || payload.stop_hook_active === true) {
      return 0
    }
    root = resolved
    const who = identityFromEnv(process.env)
    const claim = readPlanner(root)
    if (claim !== null && sameCaller(claim, who)) {
      return 0 // the planner is never held back by a worker's record, even one that carries its identity
    }
    const record = hasIdentity(who) ? findDispatchByIdentity(root, who) : null
    if (record === null || !['coder', 'validator', 'qa'].includes(record.role)) {
      return 0
    }
    if (record.pendingAsk || record.verdict !== undefined || record.finished !== undefined) {
      return 0 // waiting on the planner, or already closed: nothing left to demand
    }
    const reason =
      record.role === 'coder'
        ? `Antes de terminar llama a finish, o a ask_planner si estás bloqueado (dispatch ${record.dispatchId}).`
        : `Antes de terminar llama a report_verdict (dispatch ${record.dispatchId}).`
    console.log(JSON.stringify({ decision: 'block', reason }))
  } catch (error) {
    logGuard(root, `worker-stop hook failed open: ${error instanceof Error ? error.message : String(error)}`)
  }
  return 0
}
