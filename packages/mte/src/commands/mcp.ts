import { errorMessage } from '../error-message.ts'
import { runMcpServer } from '../mcp/server.ts'
import { readPackageVersion } from '../version.ts'
import { resolveWorkspaceRoot, usageError } from './flags.ts'
import type { Command } from './flags.ts'

/**
 * `mte mcp [--workspace p]`: stdio MCP server for the role-aware tool set; `mte memory` is the same server.
 * `--role orchestrator` is accepted for installs written before the rename; `--role coder|validator` stays a usage error.
 * Usage errors exit before any protocol byte.
 */
export const mcpCommand: Command = async ({ flags, cwd }) => {
  const roleFlag = flags.get('role') ?? 'orchestrator'
  if (roleFlag !== 'orchestrator') {
    return usageError(
      `--role ${roleFlag} was removed: the memory tools are orchestrator-only (workers ask via orca orchestration ask)`
    )
  }
  const root = resolveWorkspaceRoot(flags, cwd)
  if (typeof root !== 'string') {
    return usageError(root.error)
  }
  try {
    await runMcpServer({ workspaceRoot: root, version: readPackageVersion() })
    return 0
  } catch (error) {
    // Startup failures wrote no protocol bytes; keep the failure on stderr.
    return usageError(errorMessage(error))
  }
}
