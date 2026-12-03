import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { expect } from '../test-support/expect.ts'
import {
  copyRepoMemory,
  ensureLocalExclude,
  legacyMemoryDbPath,
  memoryDbPath,
  openMemoryStore,
  repoMemoryDbPath
} from './memory-database.ts'
import { openWorkspaceMemoryStore } from './memory-migration.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mte-repo-memory-')))
after(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  }
}

function makeRepo(name: string): { main: string; linked: string } {
  const main = join(root, name)
  mkdirSync(main)
  git(main, 'init', '-q')
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
  const linked = join(root, `${name}-wt`)
  git(main, 'worktree', 'add', '-q', linked, '-b', `${name}-wt`)
  return { main, linked: realpathSync(linked) }
}

describe('repo-wide memory db', () => {
  it('resolves one DB for every worktree and shares rows between them', () => {
    const { main, linked } = makeRepo('shared')
    expect(memoryDbPath(linked)).toBe(memoryDbPath(main))
    expect(memoryDbPath(main)).toBe(join(realpathSync(main), '.local', 'mte', 'memory.db'))
    const a = openWorkspaceMemoryStore(main)
    a.record_decision('memory', 'one db per repo', 'shared across worktrees', [])
    a.record_task({ task_id: 'T1', title: 'from A' })
    a.close()
    const b = openWorkspaceMemoryStore(linked)
    expect(b.get_active_decisions().map((row) => row.decision)).toEqual(['one db per repo'])
    expect(b.get_task('T1').title).toBe('from A')
    b.close()
  })

  it('falls back to <cwd>/.mte/memory.db outside git', () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    expect(memoryDbPath(plain)).toBe(join(plain, '.mte', 'memory.db'))
  })

  it('imports a legacy per-worktree DB exactly once and leaves the old file untouched', () => {
    const { main, linked } = makeRepo('legacy')
    const oldPath = legacyMemoryDbPath(linked)
    const old = openMemoryStore(oldPath)
    old.record_decision('feature', 'old decision', 'because', ['src'])
    old.record_qa('s1', 'topic', 'old question', 'old answer')
    old.save_note('lesson', 'topic', 'old note')
    old.close()
    const before = readFileSync(oldPath)

    const first = openWorkspaceMemoryStore(linked)
    expect(first.get_active_decisions()).toHaveLength(1)
    expect(first.search_qa('old')).toHaveLength(1)
    expect(first.search_notes('old')).toHaveLength(1)
    first.close()

    const second = openWorkspaceMemoryStore(linked)
    expect(second.get_active_decisions()).toHaveLength(1)
    expect(second.search_qa('old')).toHaveLength(1)
    second.close()
    // Another worktree of the same repo opens the same DB and does not re-import.
    const other = openWorkspaceMemoryStore(main)
    expect(other.get_active_decisions()).toHaveLength(1)
    other.close()

    expect(readFileSync(oldPath).equals(before)).toBe(true)
  })

  it('keeps <commonDir>/mte/memory.db for a bare repo', () => {
    const bare = join(root, 'bare.git')
    git(root, 'init', '-q', '--bare', bare)
    expect(memoryDbPath(bare)).toBe(join(realpathSync(bare), 'mte', 'memory.db'))
    expect(repoMemoryDbPath(bare)).toBe(memoryDbPath(bare))
  })

  it('repoMemoryDbPath keeps the old git-common-dir location', () => {
    const { main } = makeRepo('oldpath')
    expect(repoMemoryDbPath(main)).toBe(join(realpathSync(main), '.git', 'mte', 'memory.db'))
  })

  it('copies the old repo DB (decision, note, task) once, leaving the old bytes alone', () => {
    const { main, linked } = makeRepo('copy')
    const oldPath = repoMemoryDbPath(main)
    const old = openMemoryStore(oldPath)
    old.record_decision('feature', 'old decision', 'because', ['src'])
    old.save_note('lesson', 'topic', 'old note')
    old.record_task({ task_id: 'T9', title: 'old task' })
    old.close()
    const before = readFileSync(oldPath)

    const first = openWorkspaceMemoryStore(linked)
    expect(existsSync(memoryDbPath(main))).toBe(true)
    expect(first.get_active_decisions().map((row) => row.decision)).toEqual(['old decision'])
    expect(first.search_notes('old')).toHaveLength(1)
    expect(first.get_task('T9').title).toBe('old task')
    first.save_note('lesson', 'topic', 'fresh note after copy')
    first.close()

    const second = openWorkspaceMemoryStore(main)
    expect(second.search_notes('fresh')).toHaveLength(1)
    expect(second.search_notes('old')).toHaveLength(1)
    expect(second.get_active_decisions()).toHaveLength(1)
    second.close()
    expect(readFileSync(oldPath).equals(before)).toBe(true)
  })

  it('writes .local/mte/ to info/exclude once and leaves git status clean', () => {
    const { main } = makeRepo('exclude')
    openWorkspaceMemoryStore(main).close()
    openWorkspaceMemoryStore(main).close()
    const lines = readFileSync(join(main, '.git', 'info', 'exclude'), 'utf8').split('\n')
    expect(lines.filter((line) => line === '.local/mte/')).toHaveLength(1)
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: main, encoding: 'utf8' })
    expect(status.stdout).toBe('')
  })
})

describe('copyRepoMemory races', () => {
  it('keeps a pre-existing non-empty target and merges nothing from the old DB', () => {
    const { main } = makeRepo('race')
    const old = openMemoryStore(repoMemoryDbPath(main))
    old.save_note('lesson', 'topic', 'old only')
    old.close()
    const winner = openMemoryStore(memoryDbPath(main))
    winner.save_note('lesson', 'topic', 'winner row')
    winner.close()
    const store = openWorkspaceMemoryStore(main)
    expect(store.search_notes('winner')).toHaveLength(1)
    expect(store.search_notes('old')).toHaveLength(0)
    store.close()
  })

  it('returns false for an existing target, leaves it byte-identical and leaves no .tmp behind', () => {
    const dir = join(root, 'copy-race')
    mkdirSync(dir)
    const from = join(dir, 'from.db')
    const to = join(dir, 'to.db')
    openMemoryStore(from).close()
    expect(copyRepoMemory(from, to)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    const before = readFileSync(to)
    expect(copyRepoMemory(from, to)).toBe(false)
    expect(readFileSync(to).equals(before)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('is not broken by a stale temp file of the same name', () => {
    const dir = join(root, 'copy-stale')
    mkdirSync(dir)
    const from = join(dir, 'from.db')
    const to = join(dir, 'to.db')
    const src = openMemoryStore(from)
    src.save_note('lesson', 'topic', 'kept')
    src.close()
    writeFileSync(`${to}.${process.pid}.tmp`, 'garbage from a crashed copy')
    expect(copyRepoMemory(from, to)).toBe(true)
    const copy = openMemoryStore(to)
    expect(copy.search_notes('kept')).toHaveLength(1)
    copy.close()
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})

describe('ensureLocalExclude', () => {
  it('creates info/ and does not glue onto a last line without a newline', () => {
    const dir = join(root, 'excl')
    mkdirSync(dir)
    ensureLocalExclude(dir)
    expect(readFileSync(join(dir, 'info', 'exclude'), 'utf8')).toBe('.local/mte/\n')
    const other = join(root, 'excl2')
    mkdirSync(join(other, 'info'), { recursive: true })
    writeFileSync(join(other, 'info', 'exclude'), 'foo')
    ensureLocalExclude(other)
    ensureLocalExclude(other)
    expect(readFileSync(join(other, 'info', 'exclude'), 'utf8')).toBe('foo\n.local/mte/\n')
  })
})
