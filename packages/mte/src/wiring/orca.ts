import { spawnSync } from 'node:child_process'

export type OrcaResult = { status: number; stdout: string; stderr: string }
export type OrcaRunner = (args: readonly string[], cwd: string) => OrcaResult

/** The single place that spawns `orca`; tests inject a fake OrcaRunner instead. */
export const runOrca: OrcaRunner = (args, cwd) => {
  const res = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca', [...args], { cwd, encoding: 'utf8' })
  if (res.error) {
    // 127 mirrors the shell's "command not found" so callers treat it as a plain failure.
    return { status: 127, stdout: '', stderr: res.error.message }
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

/** The `result` object of an `orca --json` reply; null when the call failed or the reply is not JSON. */
export function orcaJson(res: OrcaResult): Record<string, unknown> | null {
  if (res.status !== 0) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(res.stdout)
    const result = typeof parsed === 'object' && parsed !== null ? (parsed as { result?: unknown }).result : null
    return typeof result === 'object' && result !== null && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
