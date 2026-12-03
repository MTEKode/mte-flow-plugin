import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { memoryDbPath } from '../memory/memory-database.ts'
import { expect } from '../test-support/expect.ts'
import { writePlanner } from '../wiring/state.ts'
import { createMcpServer } from './server.ts'

const NINE = [
  'get_decisions',
  'get_task',
  'record_decision',
  'record_qa',
  'record_task',
  'save_in_memory',
  'search_memory',
  'search_tasks',
  'supersede_decision'
]

const PLANNER_TOOLS = [...NINE, 'reopen_brainstorming', 'set_phase', 'dispatch_worker', 'message_worker', 'answer_worker'].sort()

type Session = { client: Client; close(): Promise<void> }

// Connects a real SDK client to createMcpServer over a linked in-memory transport pair.
async function connect(workspaceRoot: string, env: NodeJS.ProcessEnv): Promise<Session> {
  const server = createMcpServer({ workspaceRoot, version: '0.0.0-test', env })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    }
  }
}

async function call(session: Session, name: string, args: Record<string, unknown>) {
  const result = await session.client.callTool({ name, arguments: args })
  const content = result.content as { type: string; text: string }[]
  return { isError: result.isError === true, text: content[0]?.text ?? '', payload: JSON.parse(content[0]?.text ?? 'null') }
}

describe('createMcpServer', () => {
  let workspace: string

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'mte-mcp-'))
  })

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  it('lists the nine memory tools plus the phase tools for a planner in an unclaimed repo', async () => {
    const session = await connect(workspace, {})
    const listed = await session.client.listTools()
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(PLANNER_TOOLS)
    for (const tool of listed.tools) {
      expect(tool.inputSchema.type).toBe('object')
    }
    await session.close()
  })

  it('round-trips save_in_memory then search_memory', async () => {
    const session = await connect(workspace, {})
    const saved = await call(session, 'save_in_memory', { kind: 'note', topic: 'sdk', content: 'unique-marker-xyz' })
    expect(saved.isError).toBe(false)
    expect(saved.payload.ok).toBe(true)
    const found = await call(session, 'search_memory', { query: 'unique-marker-xyz' })
    expect(found.isError).toBe(false)
    expect(found.text).toContain('unique-marker-xyz')
    await session.close()
  })

  it('persists decisions across server instances', async () => {
    const first = await connect(workspace, {})
    expect((await call(first, 'record_decision', { feature: 'f', decision: 'keep-me', rationale: 'r' })).isError).toBe(false)
    await first.close()
    const second = await connect(workspace, {})
    expect((await call(second, 'get_decisions', {})).text).toContain('keep-me')
    await second.close()
  })

  it('lists exactly the four worker tools and creates no database when another identity holds the claim', async () => {
    writePlanner(workspace, { sessionId: 'planner-1' })
    const session = await connect(workspace, { ORCA_AGENT_SESSION_ID: 'worker-9' })
    expect((await session.client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'ask_planner',
      'finish',
      'report_verdict',
      'request_qa'
    ])
    // Unlisted tools are not registered: the SDK refuses the call itself, before any handler or store runs.
    await expect(call(session, 'record_decision', { feature: 'f', decision: 'leaked?', rationale: 'r' })).rejects.toThrow(
      'not found'
    )
    await session.close()
    expect(existsSync(memoryDbPath(workspace))).toBe(false)
  })

  it('answers a bad input with isError and "invalid input"', async () => {
    const session = await connect(workspace, {})
    const bad = await call(session, 'record_decision', { feature: 'only-this' })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('invalid input')
    await session.close()
  })

  it('turns a role error into an ok:false result and opens no database', async () => {
    const session = await connect(workspace, {})
    const denied = await call(session, 'get_decisions', { dispatch_id: 'nope' })
    expect(denied.isError).toBe(true)
    expect(denied.payload.ok).toBe(false)
    expect(denied.payload.error).toContain('not registered')
    await session.close()
    expect(existsSync(memoryDbPath(workspace))).toBe(false)
  })

  describe('planner identity', () => {
    const decision = { feature: 'f', decision: 'd', rationale: 'r' }

    it('lists the planner tools and serves calls when the claim is the caller', async () => {
      writePlanner(workspace, { sessionId: 'p' })
      const session = await connect(workspace, { ORCA_AGENT_SESSION_ID: 'p' })
      expect((await session.client.listTools()).tools).toHaveLength(14)
      const recorded = await call(session, 'record_decision', decision)
      expect(recorded.isError).toBe(false)
      expect(recorded.payload.ok).toBe(true)
      await session.close()
    })

    it('keeps serving the same identity when it claims after startup', async () => {
      const session = await connect(workspace, { ORCA_AGENT_SESSION_ID: 'p' })
      writePlanner(workspace, { sessionId: 'p' })
      expect((await call(session, 'record_decision', decision)).isError).toBe(false)
      await session.close()
    })

    it('refuses with a role error when another identity claims after startup, writing nothing', async () => {
      const session = await connect(workspace, { ORCA_AGENT_SESSION_ID: 'p' })
      writePlanner(workspace, { sessionId: 'other' })
      const denied = await call(session, 'record_decision', decision)
      expect(denied.isError).toBe(true)
      expect(denied.payload.ok).toBe(false)
      expect(typeof denied.payload.error).toBe('string')
      await session.close()
      expect(existsSync(memoryDbPath(workspace))).toBe(false)
    })
  })

  it('reports a store that cannot open as an error and keeps answering', async () => {
    // The DB path's parent is a regular file, so the lazy open fails inside the call.
    writeFileSync(join(workspace, '.mte'), 'not a directory')
    const session = await connect(workspace, {})
    const failed = await session.client.callTool({ name: 'get_decisions', arguments: {} })
    expect(failed.isError).toBe(true)
    const text = (failed.content as { text: string }[])[0]?.text ?? ''
    expect(JSON.parse(text).ok).toBe(false)
    expect(JSON.parse(text).error.length > 0).toBe(true)
    expect((await session.client.listTools()).tools).toHaveLength(14)
    await session.close()
  })

  it('refuses unknown tools', async () => {
    const session = await connect(workspace, {})
    await expect(session.client.callTool({ name: 'does_not_exist', arguments: {} })).rejects.toThrow('not found')
    await session.close()
  })
})
