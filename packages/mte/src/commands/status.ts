import { readFileSync } from 'node:fs'
import { errorMessage } from '../error-message.ts'
import { openWorkspaceMemoryStore } from '../memory/memory-migration.ts'
import { identityFromEnv, logGuard, readPhase, readPin, readPlanner, sameCaller } from '../wiring/state.ts'
import { resolveWorkspaceRoot } from './flags.ts'
import type { Command } from './flags.ts'

/** The text SessionStart injects after compaction: phase line plus the planner's latest checkpoint, or '' when none applies. */
function sessionText(root: string): string {
  const claim = readPlanner(root)
  if (claim === null || !sameCaller(claim, identityFromEnv(process.env))) {
    return '' // never open (or create) a memory DB for a bystander
  }
  const phase = readPhase(root)
  if (phase === null) {
    return ''
  }
  const head = `MTE run${phase.runId === undefined ? '' : ` ${phase.runId}`}: fase ${phase.phase} — ${phase.name}.`
  if (phase.runId === undefined) {
    return head
  }
  const store = openWorkspaceMemoryStore(root)
  try {
    const note = store.latest_note('checkpoint', phase.runId)
    return note === null ? head : `${head}\n${note.content}`
  } finally {
    store.close()
  }
}

function hookCwd(cwd: string): string {
  try {
    const payload: { cwd?: unknown } = JSON.parse(readFileSync(0, 'utf8'))
    return typeof payload.cwd === 'string' ? payload.cwd : cwd
  } catch {
    return cwd
  }
}

/**
 * `mte status [--json] [--workspace p]`: `{ planner, pins, phase, runId }` on one line; any internal error prints
 * `{"error":...}`. `mte status --claude-hook` (Claude SessionStart hook): plain text to restore phase and checkpoint.
 * Always exit 0: the skill embeds it with `!`, and a hook must never break a session.
 */
export const statusCommand: Command = ({ flags, cwd }) => {
  const hook = flags.get('claude-hook') === true
  let logRoot = cwd
  try {
    const root = resolveWorkspaceRoot(flags, hook ? hookCwd(cwd) : cwd)
    if (typeof root !== 'string') {
      throw new Error(root.error)
    }
    logRoot = root
    if (hook) {
      const text = sessionText(root)
      if (text !== '') {
        console.log(text)
      }
      return 0
    }
    const claim = readPlanner(root)
    const phase = readPhase(root)
    console.log(
      JSON.stringify({
        planner: { claimed: claim !== null, isCaller: claim !== null && sameCaller(claim, identityFromEnv(process.env)) },
        pins: { coder: readPin(root, 'coder'), qa: readPin(root, 'qa') },
        phase,
        runId: phase?.runId ?? null
      })
    )
  } catch (error) {
    if (hook) {
      logGuard(logRoot, `status hook failed open: ${errorMessage(error)}`)
    } else {
      console.log(JSON.stringify({ error: errorMessage(error) }))
    }
  }
  return 0
}
