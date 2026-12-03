import { readPhase, writePhase } from '../wiring/state.ts'
import type { RunPhase } from '../wiring/state.ts'
import type { ToolDef, ToolResult } from './registry.ts'

export const PHASE_NAMES = ['Exploración', 'Brainstorming', 'Grill me', 'Write spec', 'Coder', 'QA', 'Resumen', 'PR en draft'] as const

/** Back moves the planner may make (8 → 1 opens the next run); everything else only goes forward one step or stays put. */
const BACK_MOVES: Readonly<Record<number, readonly number[]>> = { 3: [1, 2], 4: [2, 3], 6: [5], 8: [1] }

/** `null → 1`; `n → n` (idempotent); `n → n+1`; plus the few back moves above. Anything outside 1..8 is refused. */
export function canMove(from: number | null, to: number): boolean {
  if (!Number.isInteger(to) || to < 1 || to > PHASE_NAMES.length) {
    return false
  }
  if (from === null) {
    return to === 1
  }
  return to === from || to === from + 1 || (BACK_MOVES[from] ?? []).includes(to)
}

function allowedFrom(from: number): number[] {
  return PHASE_NAMES.map((_, index) => index + 1).filter((to) => canMove(from, to))
}

const invalid = (tool: string, field: string, reason: string): ToolResult => ({
  ok: false,
  error: `${tool}: invalid input: ${field}: ${reason}`
})

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const REOPEN_NEXT = 'Abre "## Fase 2 — Brainstorming", explica el motivo al usuario en texto y no uses AskUserQuestion.'

function setPhase(ctx: Parameters<ToolDef['handler']>[0], input: Record<string, unknown>): ToolResult {
  const { phase, size, run_id: runId } = input
  if (typeof phase !== 'number' || !Number.isInteger(phase) || phase < 1 || phase > PHASE_NAMES.length) {
    return invalid('set_phase', 'phase', 'must be an integer from 1 to 8')
  }
  if (size !== undefined && !isNonEmptyString(size)) {
    return invalid('set_phase', 'size', 'must be a non-empty string')
  }
  if (runId !== undefined && !isNonEmptyString(runId)) {
    return invalid('set_phase', 'run_id', 'must be a non-empty string')
  }
  const current = readPhase(ctx.workspaceRoot)
  // A 3 → 1 re-exploration stays in the same run, so the stored run id is enough.
  if (phase === 1 && runId === undefined && current?.runId === undefined) {
    return invalid('set_phase', 'run_id', 'required when phase is 1')
  }
  if (!canMove(current?.phase ?? null, phase)) {
    const error =
      current === null
        ? `cannot move to phase ${phase} before phase 1; allowed: 1`
        : `cannot move from phase ${current.phase} to ${phase}; allowed: ${allowedFrom(current.phase).join(', ')}`
    return { ok: false, error }
  }
  return { ok: true, data: store(ctx.workspaceRoot, phase, { size: size ?? current?.size, runId: runId ?? current?.runId }) }
}

/** Writes a tool-sourced phase, leaving out size/runId that are unknown so the file stays clean. */
function store(ws: string, phase: number, extra: { size?: string; runId?: string }): RunPhase {
  const known = Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined))
  return writePhase(ws, phase, PHASE_NAMES[phase - 1] ?? '', { source: 'tool', ...known })
}

function reopenBrainstorming(ctx: Parameters<ToolDef['handler']>[0], input: Record<string, unknown>): ToolResult {
  const current = readPhase(ctx.workspaceRoot)
  if (current?.phase !== 3) {
    return { ok: false, error: `reopen_brainstorming: only available in phase 3 (current: ${current?.phase ?? 'none'})` }
  }
  if (!isNonEmptyString(input.reason)) {
    return invalid('reopen_brainstorming', 'reason', 'must be a non-empty string')
  }
  // The note goes first: if the memory DB fails, the phase stays at 3 and the planner can retry.
  ctx.store().save_note('reopen', current.runId ?? 'run', input.reason)
  const row = store(ctx.workspaceRoot, 2, { size: current.size, runId: current.runId })
  return { ok: true, data: { ...row, next: REOPEN_NEXT } }
}

/** `set_phase` and `reopen_brainstorming`: explicit run-phase state, planner-only. */
export function phaseTools(): ToolDef[] {
  return [
    {
      name: 'set_phase',
      description:
        'Record the run phase (1-8). Moves are checked: forward one step, stay, or the few allowed back moves. ' +
        'run_id is required for phase 1 unless a run id is already stored, and carried over afterwards; size is kept from the previous phase when omitted.',
      inputSchema: {
        type: 'object',
        properties: {
          phase: { type: 'integer', minimum: 1, maximum: 8, description: 'Target phase number' },
          size: { type: 'string', description: 'Run size, kept from the previous phase when omitted' },
          run_id: { type: 'string', description: 'Run id; required when phase is 1 and no run id is stored yet' }
        },
        required: ['phase']
      },
      roles: ['planner'],
      handler: (ctx, input) => setPhase(ctx, input)
    },
    {
      name: 'reopen_brainstorming',
      description: 'Step back from phase 3 (grill me) to phase 2 (brainstorming) and record why in a note.',
      inputSchema: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Why brainstorming must reopen' } },
        required: ['reason']
      },
      roles: ['planner'],
      handler: (ctx, input) => reopenBrainstorming(ctx, input)
    }
  ]
}
