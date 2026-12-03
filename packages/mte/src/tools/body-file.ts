import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaResult } from '../wiring/orca.ts'
import type { ToolResult } from './registry.ts'

/** Writes `body` to a unique temp file for the duration of `fn` and always removes it, so bodies never touch argv or a shell. */
export function withBodyFile<T>(body: string, fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'mte-body-'))
  try {
    const path = join(dir, 'body.txt')
    writeFileSync(path, body)
    return fn(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The failure text of an orca call: stderr trimmed, or stdout when stderr is empty. */
export function orcaError(res: OrcaResult): ToolResult {
  return { ok: false, error: res.stderr.trim() || res.stdout.trim() || `orca exited with status ${res.status}` }
}
