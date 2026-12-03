import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkFlow } from './flow.mjs'

const say = (turn, text) => ({ kind: 'assistant_text', turn, text })
const bash = (turn, input) => ({ kind: 'tool', turn, name: 'Bash', input })
const user = (turn, text = 'ok') => ({ kind: 'user', turn, text })
const ask = (turn) => ({ kind: 'ask', turn, questions: [], answers: {} })
const GH = 'pr create --draft --title x'
const setPhase = (turn, phase) => ({ kind: 'tool', turn, name: 'mcp__mte__set_phase', input: JSON.stringify({ phase }) })

function goodRun() {
  return [
    setPhase(0, 1),
    say(0, '## Fase 1 — Exploración (tamaño: small)'),
    bash(0, 'mte dispatch --task t1'),
    setPhase(0, 2),
    say(0, '## Fase 2 — Brainstorming\nTres enfoques...'),
    user(1, 'Me vale el recomendado'),
    setPhase(1, 3),
    say(1, '## Fase 3 — Grill me'),
    ask(1),
    setPhase(1, 4),
    say(1, '## Fase 4 — Write spec\nResumen'),
    user(2, 'Confirmado'),
    setPhase(2, 5),
    say(2, '## Fase 5 — Coder'),
    bash(2, 'mte dispatch --task t2'),
    setPhase(2, 6),
    say(2, '## Fase 6 — QA'),
    bash(2, 'mte dispatch --task t3 --role qa'),
    { kind: 'tool', turn: 2, name: 'mcp__mte__record_task' },
    setPhase(2, 7),
    say(2, '## Fase 7 — Resumen'),
    setPhase(2, 8),
    say(2, '## Fase 8 — PR en draft')
  ]
}

describe('checkFlow', () => {
  it('accepts a run that follows every phase', () => {
    assert.deepEqual(checkFlow(goodRun(), { ghLog: GH }), [])
  })

  it('flags a brainstorming that asks questions instead of proposing', () => {
    const events = goodRun()
    events.splice(events.findIndex((e) => e.kind === 'user'), 1, ask(0))
    const failures = checkFlow(events, { ghLog: GH })
    assert.ok(failures.some((f) => f.includes('phase 2: AskUserQuestion outside grill-me')), failures.join('\n'))
    assert.ok(failures.some((f) => f.includes('before the user answered')), failures.join('\n'))
  })

  it('flags missing phases, a coder without requirements lock, missing QA and missing PR', () => {
    const events = goodRun().filter((e) => !(e.kind === 'user' && e.text === 'Confirmado') && !/--role qa|Fase 7/.test(e.input ?? e.text ?? ''))
    const failures = checkFlow(events)
    for (const want of ['no "## Fase 7"', 'requirements lock', 'no `mte dispatch --role qa|validator`', 'gh pr create --draft']) {
      assert.ok(failures.some((f) => f.includes(want)), `${want}\n${failures.join('\n')}`)
    }
  })

  it('flags a requirements lock asked with AskUserQuestion instead of in text', () => {
    const events = goodRun()
    events.splice(events.findIndex((e) => e.text === 'Confirmado'), 1, ask(2))
    const failures = checkFlow(events, { ghLog: GH })
    assert.ok(failures.some((f) => f.includes('phase 4: AskUserQuestion outside grill-me')), failures.join('\n'))
    assert.ok(failures.some((f) => f.includes('requirements lock')), failures.join('\n'))
  })

  it('flags a raw worker-start', () => {
    const events = [...goodRun(), bash(3, 'orca orchestration worker-start --task t4')]
    assert.ok(checkFlow(events, { ghLog: GH }).some((f) => f.includes('raw `orca orchestration worker-start`')))
  })

  it('flags a missing set_phase call', () => {
    const events = goodRun().filter((e) => !(e.name === 'mcp__mte__set_phase' && e.input.includes('"phase":4')))
    const failures = checkFlow(events, { ghLog: GH })
    assert.ok(failures.some((f) => f.includes('set_phase(4)')), failures.join('\n'))
  })

  it('tolerates repeated set_phase calls and an allowed back-move', () => {
    const events = goodRun()
    events.splice(events.findIndex((e) => e.input?.includes('"phase":4')), 0, setPhase(1, 2), setPhase(1, 3))
    assert.deepEqual(checkFlow(events, { ghLog: GH }), [])
  })

  it('flags set_phase calls out of order', () => {
    const events = goodRun()
    const i = events.findIndex((e) => e.input?.includes('"phase":5'))
    const [call] = events.splice(i, 1)
    events.splice(events.findIndex((e) => e.input?.includes('"phase":3')), 0, call)
    assert.ok(checkFlow(events, { ghLog: GH }).some((f) => f.includes('set_phase(5)')))
  })

  it('accepts a CLI validator dispatch as the QA dispatch', () => {
    const events = goodRun().map((e) => (/--role qa/.test(e.input ?? '') ? bash(2, 'mte dispatch --task t3 --role validator') : e))
    assert.deepEqual(checkFlow(events, { ghLog: GH }), [])
  })

  it('accepts dispatch_worker calls as dispatches', () => {
    const events = goodRun().map((e) =>
      /mte dispatch --task t3 --role qa/.test(e.input ?? '')
        ? { kind: 'tool', turn: 2, name: 'mcp__mte__dispatch_worker', input: JSON.stringify({ task_id: 't3', role: 'qa' }) }
        : e
    )
    assert.deepEqual(checkFlow(events, { ghLog: GH }), [])
  })
})

describe('checkFlow verdicts', () => {
  const verdict = { passed: true, findings: [], at: 'x' }
  const run = (dispatches, extra = []) => {
    const warnings = []
    const failures = checkFlow([...goodRun(), ...extra], { ghLog: GH, dispatches, warnings })
    return { failures, warnings }
  }

  it('passes silently when a QA worker stored report_verdict', () => {
    assert.deepEqual(run([{ taskId: 't1', role: 'qa', verdict }]), { failures: [], warnings: [] })
  })

  it('passes with a warning when only the text verdict line exists', () => {
    const { failures, warnings } = run([{ taskId: 't1', role: 'validator' }], [say(2, 'Validator: VALIDATION_PASSED')])
    assert.deepEqual(failures, [])
    assert.ok(warnings.some((w) => w.includes('t1')), warnings.join('\n'))
  })

  it('fails when a task has neither a stored verdict nor a text line', () => {
    const { failures } = run([{ taskId: 't1', role: 'qa' }])
    assert.ok(failures.some((f) => f.includes('t1') && f.includes('verdict')), failures.join('\n'))
  })

  it('skips the check when no dispatch records are given', () => {
    assert.deepEqual(checkFlow(goodRun(), { ghLog: GH }), [])
  })
})
