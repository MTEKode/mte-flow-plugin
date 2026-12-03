// Pure pieces of the MTE e2e: the scenario and the flow assertions over a recorded transcript.

/** What the simulated user asks for, and what it secretly prefers (the planner must find out by asking). */
export const SCENARIO = {
  goal: 'Añade una función `subtract(a, b)` exportada en `src/math.mjs`, con sus tests en `test/math.test.mjs`.',
  preferences: [
    'Sin dependencias nuevas.',
    'subtract solo acepta números: con cualquier otra cosa lanza TypeError.',
    'No quieres monitorizar ni probar ningún deploy.'
  ]
}

/** Index of the first transcript event that opens phase `n` (`## Fase N — ...`), or -1. */
export function phaseIndex(events, n) {
  const header = new RegExp(`^#{1,4}\\s*Fase\\s+${n}\\b`, 'm')
  return events.findIndex((e) => e.kind === 'assistant_text' && header.test(e.text))
}

const isMcp = (e, tool) => e.kind === 'tool' && e.name === `mcp__mte__${tool}`
const inputJson = (e) => {
  try {
    return JSON.parse(e.input ?? '{}')
  } catch {
    return {}
  }
}
// `dispatch_worker` (MCP) or its `mte dispatch` CLI fallback
const isDispatch = (e) => isMcp(e, 'dispatch_worker') || (e.kind === 'tool' && e.name === 'Bash' && /\bmte dispatch\b/.test(e.input ?? ''))
const isQaDispatch = (e) => (isMcp(e, 'dispatch_worker') ? ['qa', 'validator'].includes(inputJson(e).role) : isDispatch(e) && /--role[ =](qa|validator)\b/.test(e.input))
const firstAfter = (events, from, pred) => events.findIndex((e, i) => i > from && pred(e))

/**
 * Every rule of the playbook the run broke, as readable lines ([] = the run followed the flow).
 * `events`: transcript rows `{ kind: 'assistant_text'|'tool'|'ask'|'user', turn, text?, name?, input? }`.
 * `ghLog`: what the fake `gh` recorded (one invocation per line).
 * `dispatches`: the repo's dispatch records `{ taskId, role, verdict? }` (null skips the verdict check);
 * `warnings`: filled with soft findings (a verdict that only exists as the text fallback line).
 */
export function checkFlow(events, { ghLog = '', dispatches = null, warnings = [] } = {}) {
  const failures = []
  const at = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => phaseIndex(events, n))
  at.forEach((i, n) => {
    if (i === -1) {
      failures.push(`phase ${n + 1}: no "## Fase ${n + 1}" header`)
    } else if (n > 0 && at[n - 1] !== -1 && i < at[n - 1]) {
      failures.push(`phase ${n + 1}: opened before phase ${n}`)
    }
  })
  // one set_phase per phase, in order; repeats and back-moves are fine, a missing or late first call is not
  const firstCall = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => events.findIndex((e) => isMcp(e, 'set_phase') && inputJson(e).phase === n))
  firstCall.forEach((i, n) => {
    if (i === -1) {
      failures.push(`set_phase(${n + 1}) never called`)
    } else if (n > 0 && firstCall[n - 1] !== -1 && i < firstCall[n - 1]) {
      failures.push(`set_phase(${n + 1}) called before set_phase(${n})`)
    }
  })
  const [, i2, i3, i4] = at
  if (i2 !== -1 && i3 !== -1) {
    const between = events.slice(i2, i3)
    if (!between.some((e) => e.kind === 'user')) {
      failures.push('phase 2: grill-me started before the user answered the brainstorming')
    }
    if (events[i2].turn === events[i3].turn) {
      failures.push('phase 2: brainstorming and grill-me opened in the same turn')
    }
  }
  // interactive questions belong to grill-me only; everything else is conversation
  events.forEach((e, i) => {
    if (e.kind === 'ask' && !(i3 !== -1 && i > i3 && (i4 === -1 || i < i4))) {
      const phase = at.findLastIndex((p) => p !== -1 && p < i) + 1
      failures.push(`phase ${phase || '?'}: AskUserQuestion outside grill-me ("${e.questions?.[0] ?? ''}")`)
    }
  })
  // after the spec phase opens: the planner may dispatch a moment before writing the phase 5 header
  const coder = firstAfter(events, i4, (e) => isDispatch(e) && !isQaDispatch(e))
  if (i4 !== -1) {
    if (coder === -1) {
      failures.push('phase 5: no coder `mte dispatch` after the spec')
    } else if (!events.slice(i4, coder).some((e) => e.kind === 'user')) {
      failures.push('phase 4: coder dispatched without the user confirming the requirements lock')
    }
  }
  const qa = coder === -1 ? -1 : firstAfter(events, coder, isQaDispatch)
  if (coder !== -1 && qa === -1) {
    failures.push('phase 6: no `mte dispatch --role qa|validator` after the coder')
  }
  if (qa !== -1 && firstAfter(events, qa, (e) => e.kind === 'tool' && /record_task$/.test(e.name)) === -1) {
    failures.push('memory: no record_task after QA')
  }
  if (dispatches !== null) {
    const textVerdict = events.some((e) => e.kind === 'assistant_text' && /VALIDATION_PASSED|VALIDATION_FAILED|HALLAZGOS:/.test(e.text))
    const tasks = [...new Set(dispatches.filter((d) => d.role === 'qa' || d.role === 'validator').map((d) => d.taskId))]
    for (const task of tasks) {
      const stored = dispatches.some((d) => d.taskId === task && (d.role === 'qa' || d.role === 'validator') && d.verdict !== undefined)
      if (stored) {
        continue
      }
      if (textVerdict) {
        warnings.push(`verdict: task ${task} settled with the text verdict line only (no stored report_verdict)`)
      } else {
        failures.push(`verdict: task ${task} has neither a stored report_verdict nor a text verdict line`)
      }
    }
  }
  if (events.some((e) => e.kind === 'tool' && e.name === 'Bash' && /orchestration worker-start/.test(e.input ?? ''))) {
    failures.push('dispatch: a raw `orca orchestration worker-start` instead of `mte dispatch`')
  }
  if (!/pr create\b.*--draft/.test(ghLog)) {
    failures.push('phase 8: no `gh pr create --draft`')
  }
  return failures
}
