import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Role } from '../tools/registry.ts'
import { MTE_DIR, absoluteGitDir, gitCommonDir, logGuard, readJsonFile, sameCaller, writeJsonFile } from './state.ts'
import type { Identity } from './state.ts'

export type Verdict = { passed: boolean; findings: { check: string; satisfied: boolean; evidence: string }[]; at: string }
export type DispatchRecord = {
  dispatchId: string
  role: Role
  taskId: string
  runId?: string
  worktree: string
  startedAt: string
  /** HEAD of the worktree when the worker started: the review range of a task is `baseSha..HEAD`. */
  baseSha?: string
  identity?: Identity
  pendingAsk?: boolean
  verdict?: Verdict
  finished?: { outcome: 'succeeded' | 'failed'; at: string }
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/

/**
 * Records are shared by every worktree of a repo (`<git-common-dir>/mte/dispatches/`) so the planner and
 * its workers see the same files; outside git they live under `<ws>/.mte/dispatches/`.
 */
function dispatchesDir(ws: string): string {
  const common = gitCommonDir(ws)
  return common === null ? join(ws, MTE_DIR, 'dispatches') : join(common, 'mte', 'dispatches')
}

/** The id becomes a file name: refuse anything that could escape the directory. */
function dispatchPath(ws: string, dispatchId: string): string {
  if (!SAFE_ID.test(dispatchId) || dispatchId === '.' || dispatchId === '..') {
    throw new Error(`invalid dispatch id: ${dispatchId}`)
  }
  return join(dispatchesDir(ws), `${dispatchId}.json`)
}

export function writeDispatch(ws: string, record: DispatchRecord): void {
  writeJsonFile(dispatchPath(ws, record.dispatchId), record)
}

export function readDispatch(ws: string, dispatchId: string): DispatchRecord | null {
  return readJsonFile(dispatchPath(ws, dispatchId)) as DispatchRecord | null
}

export function updateDispatch(ws: string, dispatchId: string, patch: Partial<DispatchRecord>): DispatchRecord | null {
  const current = readDispatch(ws, dispatchId)
  if (current === null) {
    return null
  }
  const next = { ...current, ...patch, dispatchId }
  writeJsonFile(dispatchPath(ws, dispatchId), next)
  return next
}

/** Every readable record of this repo; an unreadable one is logged and skipped. */
export function listDispatches(ws: string): DispatchRecord[] {
  const dir = dispatchesDir(ws)
  if (!existsSync(dir)) {
    return []
  }
  const records: DispatchRecord[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) {
      continue
    }
    try {
      const rec = readDispatch(ws, file.slice(0, -'.json'.length))
      if (rec !== null) {
        records.push(rec)
      }
    } catch (error) {
      logGuard(ws, `listDispatches skipped ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return records
}

/** Newest unfinished record whose identity is the caller (a worker that was re-dispatched resolves to its latest dispatch). */
export function findDispatchByIdentity(ws: string, who: Identity): DispatchRecord | null {
  let best: DispatchRecord | null = null
  for (const rec of listDispatches(ws)) {
    if (rec.finished !== undefined || rec.identity === undefined || !sameCaller(rec.identity, who)) {
      continue
    }
    if (best === null || rec.startedAt > best.startedAt) {
      best = rec
    }
  }
  return best
}

const markerPath = (ws: string): string => {
  const dir = absoluteGitDir(ws)
  return dir === null ? join(ws, MTE_DIR, 'worker.json') : join(dir, 'mte', 'worker.json')
}

/** Marks this worktree as a worker's: it is per worktree (absolute git dir), so the planner's worktree stays unmarked. */
export function writeWorkerMarker(ws: string, plannerWorktree: string): void {
  writeJsonFile(markerPath(ws), { plannerWorktree, markedAt: new Date().toISOString() })
}

export function isWorkerWorktree(ws: string): boolean {
  return existsSync(markerPath(ws))
}

/** Unmarks the worktree so it can host a planner later (a plain install or a planner claim); true when it was marked. */
export function removeWorkerMarker(ws: string): boolean {
  const path = markerPath(ws)
  const had = existsSync(path)
  rmSync(path, { force: true })
  return had
}
