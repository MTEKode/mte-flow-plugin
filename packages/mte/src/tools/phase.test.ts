import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { openMemoryStore } from '../memory/memory-database.ts'
import type { MemoryStore } from '../memory/memory-store.ts'
import { expect } from '../test-support/expect.ts'
import { readPhase, writePhase, writePlanner } from '../wiring/state.ts'
import { canMove, PHASE_NAMES, phaseTools } from './phase.ts'
import { callTool } from './registry.ts'
import type { ToolContext } from './registry.ts'

const CLI = new URL('../cli.ts', import.meta.url).pathname
const BACK: Record<number, number[]> = { 3: [1, 2], 4: [2, 3], 6: [5], 8: [1] }

function expected(from: number | null, to: number): boolean {
  if (from === null) {
    return to === 1
  }
  return to >= 1 && to <= 8 && (to === from || to === from + 1 || (BACK[from] ?? []).includes(to))
}

describe('canMove', () => {
  it('matches the rule for every (from, to) pair in 0..8, and for no stored phase', () => {
    for (let to = 0; to <= 8; to++) {
      expect(canMove(null, to)).toBe(to === 1)
      for (let from = 0; from <= 8; from++) {
        expect([from, to, canMove(from, to)]).toEqual([from, to, expected(from, to)])
      }
    }
  })
})

describe('phase tools', () => {
  let ws: string
  let store: MemoryStore
  let ctx: ToolContext
  const tools = phaseTools()
  const run = (name: string, input: Record<string, unknown>) => callTool(tools, ctx, 'planner', name, input)

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'mte-phase-'))
    mkdirSync(join(ws, '.mte'), { recursive: true })
    store = openMemoryStore(':memory:')
    ctx = { workspaceRoot: ws, env: {}, store: () => store, orca: () => ({ ok: false, error: 'unused' }) as never, now: () => new Date('2026-01-01T00:00:00Z') }
  })

  afterEach(() => {
    store.close()
    rmSync(ws, { recursive: true, force: true })
  })

  it('lists set_phase and reopen_brainstorming for the planner only', () => {
    expect(tools.map((t) => t.name)).toEqual(['set_phase', 'reopen_brainstorming'])
    for (const tool of tools) {
      expect(tool.roles).toEqual(['planner'])
    }
  })

  it('set_phase(1) without run_id errors', async () => {
    const res = await run('set_phase', { phase: 1 })
    expect(res).toEqual({ ok: false, error: 'set_phase: invalid input: run_id: required when phase is 1' })
    expect(readPhase(ws)).toBe(null)
  })

  it('rejects out-of-range or non-integer phases and bad fields', async () => {
    for (const phase of [0, 9, 1.5, '2']) {
      const res = await run('set_phase', { phase, run_id: 'r' })
      expect(res.ok).toBe(false)
      expect(!res.ok && res.error).toContain('set_phase: invalid input: phase')
    }
    const size = await run('set_phase', { phase: 1, run_id: 'r', size: 3 })
    expect(!size.ok && size.error).toContain('set_phase: invalid input: size')
  })

  it('set_phase(1) without run_id keeps the stored run id (3 → 1 re-exploration)', async () => {
    writePhase(ws, 3, 'Grill me', { source: 'tool', runId: 'run-5', size: 'S' })
    const res = await run('set_phase', { phase: 1 })
    expect(res.ok).toBe(true)
    expect(readPhase(ws)).toEqual({ ...readPhase(ws)!, phase: 1, name: PHASE_NAMES[0], source: 'tool', runId: 'run-5', size: 'S' })
  })

  it('set_phase(1) stores source tool, then set_phase(2) keeps run_id and size', async () => {
    const first = await run('set_phase', { phase: 1, run_id: 'run-7', size: 'M' })
    expect(first.ok && first.data).toEqual({ phase: 1, name: PHASE_NAMES[0], at: (first.ok && (first.data as { at: string }).at) || '', source: 'tool', size: 'M', runId: 'run-7' })
    const second = await run('set_phase', { phase: 2 })
    expect(second.ok).toBe(true)
    expect(readPhase(ws)).toEqual({ ...readPhase(ws)!, phase: 2, name: 'Brainstorming', source: 'tool', size: 'M', runId: 'run-7' })
    expect(second.ok && second.data).toEqual(readPhase(ws))
  })

  it('rejects a forbidden move listing the allowed phases', async () => {
    await run('set_phase', { phase: 1, run_id: 'r' })
    for (const to of [2, 3, 4, 5]) {
      await run('set_phase', { phase: to })
    }
    await run('set_phase', { phase: 5 })
    const res = await run('set_phase', { phase: 2 })
    expect(res).toEqual({ ok: false, error: 'cannot move from phase 5 to 2; allowed: 5, 6' })
    expect(readPhase(ws)?.phase).toBe(5)
  })

  it('refuses any phase but 1 when none is stored', async () => {
    const res = await run('set_phase', { phase: 3 })
    expect(res).toEqual({ ok: false, error: 'cannot move to phase 3 before phase 1; allowed: 1' })
  })

  it('reopen_brainstorming errors outside phase 3, including with no phase', async () => {
    const none = await run('reopen_brainstorming', { reason: 'x' })
    expect(none).toEqual({ ok: false, error: 'reopen_brainstorming: only available in phase 3 (current: none)' })
    writePhase(ws, 4, 'Write spec', { source: 'tool', runId: 'r' })
    const res = await run('reopen_brainstorming', { reason: 'x' })
    expect(res).toEqual({ ok: false, error: 'reopen_brainstorming: only available in phase 3 (current: 4)' })
  })

  it('reopen_brainstorming requires a non-empty reason', async () => {
    writePhase(ws, 3, 'Grill me', { source: 'tool', runId: 'r' })
    for (const input of [{}, { reason: '' }, { reason: '  ' }, { reason: 4 }]) {
      const res = await run('reopen_brainstorming', input)
      expect(!res.ok && res.error).toContain('reopen_brainstorming: invalid input: reason')
    }
    expect(readPhase(ws)?.phase).toBe(3)
  })

  it('reopen_brainstorming from phase 3 stores phase 2 and a reopen note', async () => {
    writePhase(ws, 3, 'Grill me', { source: 'tool', runId: 'run-9', size: 'L' })
    const res = await run('reopen_brainstorming', { reason: 'scope changed' })
    expect(res.ok).toBe(true)
    expect(res.ok && (res.data as { next: string }).next).toBe('Abre "## Fase 2 — Brainstorming", explica el motivo al usuario en texto y no uses AskUserQuestion.')
    expect(readPhase(ws)).toEqual({ ...readPhase(ws)!, phase: 2, name: 'Brainstorming', source: 'tool', runId: 'run-9', size: 'L' })
    expect(store.latest_note('reopen', 'run-9')?.content).toBe('scope changed')
  })

  it('reopen_brainstorming uses topic "run" when no run id is stored', async () => {
    writePhase(ws, 3, 'Grill me', { source: 'tool' })
    await run('reopen_brainstorming', { reason: 'why' })
    expect(store.latest_note('reopen', 'run')?.content).toBe('why')
  })
})

describe('latest_note', () => {
  it('returns the newest note of a kind and topic, or null', () => {
    const store = openMemoryStore(':memory:')
    expect(store.latest_note('reopen', 't')).toBe(null)
    store.save_note('reopen', 't', 'first')
    store.save_note('other', 't', 'noise')
    const last = store.save_note('reopen', 't', 'second')
    expect(store.latest_note('reopen', 't')).toEqual(last)
    store.close()
  })
})

describe('mte phase --claude-hook with a tool-written phase', () => {
  let ws: string
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'mte-phase-hook-'))
    spawnSync('git', ['init', '-q'], { cwd: ws })
  })
  afterEach(() => rmSync(ws, { recursive: true, force: true }))

  const hook = (message: string) => {
    const transcript = join(ws, 't.jsonl')
    writeFileSync(transcript, '')
    return spawnSync(process.execPath, [CLI, 'phase', '--claude-hook', '--workspace', ws], {
      cwd: ws,
      encoding: 'utf8',
      env: { ...process.env, ORCA_AGENT_SESSION_ID: 'p' },
      input: JSON.stringify({ transcript_path: transcript, cwd: ws, last_assistant_message: message })
    })
  }

  it('does not overwrite a phase the tool wrote, but writes source hook otherwise', () => {
    writePlanner(ws, { sessionId: 'p' })
    writePhase(ws, 3, 'Grill me', { source: 'tool', runId: 'r' })
    expect(hook('## Fase 6 — QA').status).toBe(0)
    expect(readPhase(ws)).toEqual({ ...readPhase(ws)!, phase: 3, name: 'Grill me', source: 'tool' })
    writePhase(ws, 3, 'Grill me')
    hook('## Fase 6 — QA')
    expect(readPhase(ws)).toEqual({ ...readPhase(ws)!, phase: 6, name: 'QA', source: 'hook' })
  })
})
