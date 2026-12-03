import { describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import { callTool, toolsFor, WORKER_ROLES } from './registry.ts'
import type { ToolContext, ToolDef } from './registry.ts'

const ctx = {} as ToolContext
const schema = { type: 'object' as const, properties: {}, required: [] }

function tool(name: string, roles: ToolDef['roles'], handler?: ToolDef['handler']): ToolDef {
  return { name, description: name, inputSchema: schema, roles, handler: handler ?? (() => ({ ok: true, data: name })) }
}

describe('toolsFor', () => {
  const tools = [tool('plan', ['planner']), tool('finish', ['coder', 'validator']), tool('both', ['planner', 'qa'])]

  it('worker set keeps tools whose roles intersect WORKER_ROLES', () => {
    expect(toolsFor(tools, 'worker').map((t) => t.name)).toEqual(['finish', 'both'])
  })

  it('planner set keeps tools that include planner', () => {
    expect(toolsFor(tools, 'planner').map((t) => t.name)).toEqual(['plan', 'both'])
  })

  it('all set keeps every tool', () => {
    expect(toolsFor(tools, 'all').map((t) => t.name)).toEqual(['plan', 'finish', 'both'])
  })

  it('WORKER_ROLES excludes planner', () => {
    expect(WORKER_ROLES).toEqual(['explorer', 'coder', 'validator', 'qa', 'aux'])
  })
})

describe('callTool', () => {
  it('runs the handler with ctx, input and role', async () => {
    const t = tool('echo', ['coder'], (_ctx, input, role) => ({ ok: true, data: { input, role } }))
    expect(await callTool([t], ctx, 'coder', 'echo', { a: 1 })).toEqual({
      ok: true,
      data: { input: { a: 1 }, role: 'coder' },
    })
  })

  it('rejects a role outside roles', async () => {
    expect(await callTool([tool('finish', ['coder'])], ctx, 'qa', 'finish', {})).toEqual({
      ok: false,
      error: 'finish: not available to role qa',
    })
  })

  it('rejects an unknown tool', async () => {
    expect(await callTool([], ctx, 'coder', 'x', {})).toEqual({ ok: false, error: 'unknown tool: x' })
  })

  it('turns a throwing handler into an error result', async () => {
    const t = tool('boom', ['coder'], () => {
      throw new Error('kaput')
    })
    expect(await callTool([t], ctx, 'coder', 'boom', {})).toEqual({ ok: false, error: 'kaput' })
  })

  it('turns a rejecting async handler into an error result', async () => {
    const t = tool('boom', ['coder'], async () => {
      throw new Error('async kaput')
    })
    expect(await callTool([t], ctx, 'coder', 'boom', {})).toEqual({ ok: false, error: 'async kaput' })
  })

  it('rejects non-object input', async () => {
    const t = tool('t', ['coder'])
    for (const input of [null, 'x', 3, [1]]) {
      expect(await callTool([t], ctx, 'coder', 't', input)).toEqual({
        ok: false,
        error: 't: invalid input: expected object',
      })
    }
  })
})
