import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { gitCommonDir } from './state.ts'
import { expect } from '../test-support/expect.ts'
import {
  findDispatchByIdentity,
  isWorkerWorktree,
  readDispatch,
  removeWorkerMarker,
  updateDispatch,
  writeDispatch,
  writeWorkerMarker
} from './dispatch-record.ts'
import type { DispatchRecord } from './dispatch-record.ts'

let root: string
let main: string
let linked: string
let plain: string

function git(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  }
}

const record = (dispatchId: string, extra: Partial<DispatchRecord> = {}): DispatchRecord => ({
  dispatchId,
  role: 'coder',
  taskId: 'T-1',
  worktree: '/wt',
  startedAt: '2026-01-01T00:00:00.000Z',
  ...extra
})

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mte-dispatch-')))
  main = join(root, 'main')
  linked = join(root, 'linked')
  plain = join(root, 'plain')
  spawnSync('mkdir', [main, plain])
  git(main, ['init', '-q'])
  git(main, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  git(main, ['worktree', 'add', '-q', linked, '-b', 'child'])
})
after(() => rmSync(root, { recursive: true, force: true }))

describe('dispatch records', () => {
  it('a record written from the main worktree is read from a linked worktree', () => {
    writeDispatch(main, record('D-1', { role: 'qa' }))
    expect(readDispatch(linked, 'D-1')?.role).toBe('qa')
  })

  it('updateDispatch merges a patch and returns null for a missing id', () => {
    writeDispatch(main, record('D-2'))
    expect(updateDispatch(linked, 'D-2', { pendingAsk: true })?.pendingAsk).toBe(true)
    expect(readDispatch(main, 'D-2')?.pendingAsk).toBe(true)
    expect(updateDispatch(main, 'D-missing', { pendingAsk: true })).toBe(null)
    expect(readDispatch(main, 'D-missing')).toBe(null)
  })

  it('rejects dispatch ids that are not safe file names', () => {
    expect(() => readDispatch(main, '../x')).toThrow()
    expect(() => writeDispatch(main, record('a/b'))).toThrow()
    expect(() => readDispatch(main, '..')).toThrow()
    expect(() => readDispatch(main, '.')).toThrow()
  })

  it('findDispatchByIdentity skips a corrupt file and still finds the valid record', () => {
    const who = { sessionId: 'S-corrupt' }
    writeDispatch(main, record('C-ok', { identity: who }))
    const dir = join(gitCommonDir(main) as string, 'mte', 'dispatches')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'C-bad.json'), '{not json')
    writeFileSync(join(dir, 'we ird.json'), '{}')
    expect(findDispatchByIdentity(main, who)?.dispatchId).toBe('C-ok')
  })

  it('works outside git, under <ws>/.mte/', () => {
    writeDispatch(plain, record('D-3'))
    expect(readDispatch(plain, 'D-3')?.taskId).toBe('T-1')
    writeWorkerMarker(plain, '/planner')
    expect(isWorkerWorktree(plain)).toBe(true)
  })

  it('findDispatchByIdentity returns the newest unfinished match and skips finished ones', () => {
    const who = { sessionId: 'S-find' }
    writeDispatch(main, record('F-old', { identity: who, startedAt: '2026-01-01T00:00:00.000Z' }))
    writeDispatch(main, record('F-new', { identity: who, startedAt: '2026-02-01T00:00:00.000Z' }))
    writeDispatch(main, record('F-done', { identity: who, startedAt: '2026-03-01T00:00:00.000Z', finished: { outcome: 'succeeded', at: 'x' } }))
    writeDispatch(main, record('F-other', { identity: { sessionId: 'else' }, startedAt: '2026-04-01T00:00:00.000Z' }))
    expect(findDispatchByIdentity(linked, who)?.dispatchId).toBe('F-new')
    expect(findDispatchByIdentity(main, { sessionId: 'nobody' })).toBe(null)
  })
})

describe('worker marker', () => {
  it('is true only in the worktree where it was written', () => {
    expect(isWorkerWorktree(linked)).toBe(false)
    writeWorkerMarker(linked, main)
    expect(isWorkerWorktree(linked)).toBe(true)
    expect(isWorkerWorktree(main)).toBe(false)
  })

  it('removeWorkerMarker drops it (true when there was one)', () => {
    writeWorkerMarker(linked, main)
    expect(removeWorkerMarker(linked)).toBe(true)
    expect(isWorkerWorktree(linked)).toBe(false)
    expect(removeWorkerMarker(linked)).toBe(false)
  })
})
