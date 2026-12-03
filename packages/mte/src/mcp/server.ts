import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server'
import type { JsonSchemaType, jsonSchemaValidator } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { openWorkspaceMemoryStore } from '../memory/memory-migration.ts'
import type { MemoryStore } from '../memory/memory-store.ts'
import { memoryTools } from '../tools/memory.ts'
import { phaseTools } from '../tools/phase.ts'
import { plannerTools } from '../tools/planner.ts'
import { callTool, toolsFor } from '../tools/registry.ts'
import type { ToolContext, ToolDef, ToolResult } from '../tools/registry.ts'
import { WORKER_ROLES } from '../tools/registry.ts'
import { listingSet, resolveRole } from '../tools/role.ts'
import { workerTools } from '../tools/worker.ts'
import { runOrca } from '../wiring/orca.ts'
import type { OrcaRunner } from '../wiring/orca.ts'

export const SERVER_NAME = 'mte'

/** Every tool the engine knows; the role-based listing narrows it per server start. */
export function allTools(): ToolDef[] {
  return [...memoryTools(), ...phaseTools(), ...plannerTools(), ...workerTools()]
}

type McpOptions = { workspaceRoot: string; version: string; env?: NodeJS.ProcessEnv; orca?: OrcaRunner }

/**
 * The SDK would reject bad input itself with its own plain-text message. The tools own their validation
 * (defaults, unknown keys, `invalid input` errors in the wire shape), so the SDK only advertises the schema
 * and hands every argument object through untouched.
 */
const PASS_THROUGH: jsonSchemaValidator = {
  getValidator: <T>() => (input: unknown) => ({ valid: true as const, data: input as T, errorMessage: undefined })
}

const wire = (result: ToolResult) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  isError: !result.ok
})

/**
 * The dispatch id that picks the caller's role. Only a worker tool's dispatch_id names the caller; a planner
 * tool's (message_worker, answer_worker) names its target, so it must not turn the planner into that worker.
 * Anything that is not a non-empty string counts as absent.
 */
function dispatchIdOf(def: ToolDef, input: Record<string, unknown>): string | undefined {
  if (!def.roles.some((role) => WORKER_ROLES.includes(role))) {
    return undefined
  }
  return typeof input.dispatch_id === 'string' && input.dispatch_id !== '' ? input.dispatch_id : undefined
}

/**
 * MCP server over the tool registry. The listing is fixed here (every tool, or the worker set in a marked worker
 * worktree); every call re-resolves
 * the role, which stays authoritative. The memory store opens on first use and closes with the transport.
 */
export function createMcpServer(opts: McpOptions): McpServer {
  const env = opts.env ?? process.env
  const tools = allTools()
  let store: MemoryStore | null = null
  const ctx: ToolContext = {
    workspaceRoot: opts.workspaceRoot,
    env,
    store: () => (store ??= openWorkspaceMemoryStore(opts.workspaceRoot)),
    orca: opts.orca ?? runOrca,
    now: () => new Date()
  }
  const server = new McpServer({ name: SERVER_NAME, version: opts.version }, {
    // Advertised even if the listing were empty, so tools/list answers [] instead of an error.
    capabilities: { tools: {} }
  })
  for (const def of toolsFor(tools, listingSet(opts.workspaceRoot))) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: fromJsonSchema(def.inputSchema as JsonSchemaType, PASS_THROUGH) },
      async (args: unknown) => {
        const input = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
        const role = resolveRole(opts.workspaceRoot, env, dispatchIdOf(def, input))
        if (typeof role !== 'string') {
          return wire({ ok: false, error: role.error })
        }
        return wire(await callTool(tools, ctx, role, def.name, input))
      }
    )
  }
  const previousClose = server.server.onclose
  server.server.onclose = () => {
    previousClose?.()
    store?.close()
    store = null
  }
  return server
}

/** Serves MCP over stdio until the client disconnects. stdout carries protocol bytes only. */
export async function runMcpServer(opts: { workspaceRoot: string; version: string }): Promise<void> {
  const server = createMcpServer(opts)
  const closed = new Promise<void>((resolve) => {
    const previous = server.server.onclose
    server.server.onclose = () => {
      previous?.()
      resolve()
    }
  })
  await server.connect(new StdioServerTransport())
  await closed
}
