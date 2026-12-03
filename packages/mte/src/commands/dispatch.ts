import { startWorker } from '../dispatch/start-worker.ts'
import { WORKER_ROLES } from '../tools/registry.ts'
import type { Role } from '../tools/registry.ts'
import { runOrca } from '../wiring/orca.ts'
import type { OrcaRunner } from '../wiring/orca.ts'
import { resolveWorkspaceRoot, usageError } from './flags.ts'
import type { Command } from './flags.ts'

export { DEFAULT_MAX_WORKERS } from '../dispatch/start-worker.ts'

/** Passes `worker-start`'s own output through to the terminal, as the CLI always did; failures are reported by the caller. */
const printingRunner: OrcaRunner = (args, cwd) => {
  const res = runOrca(args, cwd)
  if (args.includes('worker-start') && res.status === 0) {
    process.stdout.write(res.stdout)
    process.stderr.write(res.stderr)
  }
  return res
}

/**
 * `mte dispatch --task <id> [--role explorer|coder|validator|qa|aux] [-- <extra worker-start args>]`: a thin caller of
 * `startWorker`. Prints the dispatch id and warnings; exit code = the failure's code (2 planner gate, 3 worker cap, orca's otherwise).
 */
export const dispatchCommand: Command = ({ flags, cwd, rest = [] }) => {
  const task = flags.get('task')
  if (typeof task !== 'string' || task === '') {
    return usageError('usage: mte dispatch --task <id> [--role explorer|coder|validator|qa|aux] [-- <extra worker-start args>]')
  }
  const role = flags.get('role') ?? 'coder'
  if (typeof role !== 'string' || !WORKER_ROLES.includes(role as Role)) {
    return usageError(`--role must be one of: ${WORKER_ROLES.join(', ')}`)
  }
  const root = resolveWorkspaceRoot(flags, cwd)
  if (typeof root !== 'string') {
    return usageError(root.error)
  }
  const res = startWorker(root, cwd, process.env, printingRunner, { taskId: task, role: role as Exclude<Role, 'planner'>, extra: rest })
  if (!res.ok) {
    process.stderr.write(`${res.error}\n`)
    return res.code
  }
  for (const warning of res.warnings) {
    process.stderr.write(`${warning}\n`)
  }
  console.log(`dispatch ${res.dispatchId} (${role}) in ${res.worktree}`)
  return 0
}
