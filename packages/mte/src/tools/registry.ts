import { errorMessage } from '../error-message.ts'
import type { MemoryStore } from '../memory/memory-store.ts'
import type { OrcaRunner } from '../wiring/orca.ts'

export type Role = 'planner' | 'explorer' | 'coder' | 'validator' | 'qa' | 'aux'
export const WORKER_ROLES: readonly Role[] = ['explorer', 'coder', 'validator', 'qa', 'aux']

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string }
export type JsonSchema = { type: 'object'; properties: Record<string, unknown>; required: readonly string[] }

export type ToolContext = {
  workspaceRoot: string
  env: NodeJS.ProcessEnv
  /** Lazy: the memory database is opened on the first memory call only. */
  store: () => MemoryStore
  orca: OrcaRunner
  now: () => Date
}

export type ToolDef = {
  name: string
  description: string
  inputSchema: JsonSchema
  roles: readonly Role[]
  handler: (ctx: ToolContext, input: Record<string, unknown>, role: Role) => ToolResult | Promise<ToolResult>
}

/** The listing is fixed when the server starts; the per-call role check in callTool stays authoritative. */
export function toolsFor(tools: readonly ToolDef[], set: 'all' | 'planner' | 'worker'): ToolDef[] {
  if (set === 'all') {
    return [...tools]
  }
  return tools.filter((tool) =>
    set === 'planner' ? tool.roles.includes('planner') : tool.roles.some((role) => WORKER_ROLES.includes(role)),
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Never throws: every failure becomes an `ok: false` result. Field validation stays in each handler. */
export async function callTool(
  tools: readonly ToolDef[],
  ctx: ToolContext,
  role: Role,
  name: string,
  input: unknown,
): Promise<ToolResult> {
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) {
    return { ok: false, error: `unknown tool: ${name}` }
  }
  if (!tool.roles.includes(role)) {
    return { ok: false, error: `${name}: not available to role ${role}` }
  }
  if (!isPlainObject(input)) {
    return { ok: false, error: `${name}: invalid input: expected object` }
  }
  try {
    return await tool.handler(ctx, input, role)
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}
