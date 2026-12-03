import { createMemoryToolHandlers, MEMORY_TOOLS } from '../memory/memory-tools.ts'
import type { ToolDef } from './registry.ts'

/**
 * The nine memory tools as registry entries. Input validation and defaults stay in createMemoryToolHandlers,
 * so the planner sees the same results as before the tool engine existed. Planner-only.
 */
export function memoryTools(): ToolDef[] {
  return MEMORY_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema,
    roles: ['planner'],
    handler: (ctx, input) => createMemoryToolHandlers(ctx.store()).execute(tool.name, input)
  }))
}
