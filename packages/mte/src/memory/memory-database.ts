// Ported from spookfish:src/shared/mte/memory-database.ts @ 4c059137f8e
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { gitCommonDir } from '../wiring/state.ts'
import { openSqliteConnection } from './sqlite-connection.ts'
import type { SqliteConnection } from './sqlite-connection.ts'
import { createMemoryStore } from './memory-store.ts'
import type { MemoryStore } from './memory-store.ts'

const MEMORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feature TEXT NOT NULL,
  decision TEXT NOT NULL,
  rationale TEXT NOT NULL,
  affected_files TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS qa_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  step_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE VIRTUAL TABLE IF NOT EXISTS qa_fts USING fts5(question, answer, topic);

CREATE TRIGGER IF NOT EXISTS qa_fts_after_insert
AFTER INSERT ON qa_log BEGIN
  INSERT INTO qa_fts(rowid, question, answer, topic)
  VALUES (NEW.id, NEW.question, NEW.answer, NEW.topic);
END;

CREATE TRIGGER IF NOT EXISTS qa_fts_after_delete
AFTER DELETE ON qa_log BEGIN
  DELETE FROM qa_fts WHERE rowid = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS qa_fts_after_update
AFTER UPDATE ON qa_log BEGIN
  UPDATE qa_fts SET question = NEW.question, answer = NEW.answer, topic = NEW.topic
  WHERE rowid = NEW.id;
END;

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  topic TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(topic, content);

CREATE TRIGGER IF NOT EXISTS notes_fts_after_insert
AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, topic, content) VALUES (NEW.id, NEW.topic, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS notes_fts_after_delete
AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS notes_fts_after_update
AFTER UPDATE ON notes BEGIN
  UPDATE notes_fts SET topic = NEW.topic, content = NEW.content WHERE rowid = NEW.id;
END;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT UNIQUE NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  what_was_done TEXT NOT NULL DEFAULT '',
  approach TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]',
  validation TEXT NOT NULL DEFAULT '',
  lessons TEXT NOT NULL DEFAULT '',
  agent_model TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
  title, goal, what_was_done, approach, decisions, files, validation, lessons
);

CREATE TRIGGER IF NOT EXISTS tasks_fts_after_insert
AFTER INSERT ON tasks BEGIN
  INSERT INTO tasks_fts(rowid, title, goal, what_was_done, approach, decisions, files, validation, lessons)
  VALUES (NEW.id, NEW.title, NEW.goal, NEW.what_was_done, NEW.approach, NEW.decisions, NEW.files, NEW.validation, NEW.lessons);
END;

CREATE TRIGGER IF NOT EXISTS tasks_fts_after_delete
AFTER DELETE ON tasks BEGIN
  DELETE FROM tasks_fts WHERE rowid = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS tasks_fts_after_update
AFTER UPDATE ON tasks BEGIN
  UPDATE tasks_fts SET title = NEW.title, goal = NEW.goal, what_was_done = NEW.what_was_done,
    approach = NEW.approach, decisions = NEW.decisions, files = NEW.files,
    validation = NEW.validation, lessons = NEW.lessons
  WHERE rowid = NEW.id;
END;
`

/** Pre-shared per-worktree memory DB: `<workspaceRoot>/.mte/memory.db` (import source, and the non-git location). */
export function legacyMemoryDbPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.mte', 'memory.db')
}

/** Previous per-repo location, `<git-common-dir>/mte/memory.db`: the copy source, and the bare-repo location. */
export function repoMemoryDbPath(workspaceRoot: string): string {
  const common = gitCommonDir(workspaceRoot)
  return common === null ? legacyMemoryDbPath(workspaceRoot) : join(common, 'mte', 'memory.db')
}

const LOCAL_EXCLUDE_LINE = '.local/mte/'

/**
 * Per-repo memory DB shared by every worktree. It lives in the main worktree's `.local/mte/` (visible, never
 * tracked); a bare repo has no worktree so it keeps `<commonDir>/mte/memory.db`; outside git, the legacy path.
 */
export function memoryDbPath(workspaceRoot: string): string {
  const common = gitCommonDir(workspaceRoot)
  if (common === null) {
    return legacyMemoryDbPath(workspaceRoot)
  }
  if (basename(common) === '.git') {
    return join(dirname(common), '.local', 'mte', 'memory.db')
  }
  return join(common, 'mte', 'memory.db')
}

/** Keeps `.local/mte/` out of `git status` through `<commonDir>/info/exclude` (never a tracked file). Once only. */
export function ensureLocalExclude(commonDir: string): void {
  const file = join(commonDir, 'info', 'exclude')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (text.split('\n').some((line) => line.trim() === LOCAL_EXCLUDE_LINE)) {
    return
  }
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${LOCAL_EXCLUDE_LINE}\n`)
}

/**
 * Copies a whole DB (tables, FTS, tasks) with `VACUUM INTO`, which reads through the WAL. The copy is built in a
 * private temp file and published with `linkSync`, which fails on an existing target: concurrent openers and crashes
 * can never expose a partial file, and rows the winner already wrote are never overwritten. Returns true only when
 * this call published the copy.
 */
export function copyRepoMemory(from: string, to: string): boolean {
  if (existsSync(to)) {
    return false
  }
  mkdirSync(dirname(to), { recursive: true })
  const tmp = `${to}.${process.pid}.tmp`
  // A stale temp from a crashed process with the same pid would make VACUUM INTO fail on a non-empty output.
  rmSync(tmp, { force: true })
  try {
    const db = openSqliteConnection(from)
    try {
      db.prepare('VACUUM INTO ?').run(tmp)
    } finally {
      db.close()
    }
    try {
      linkSync(tmp, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false
      }
      throw error
    }
    return true
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Idempotently applies pragmas + schema (tables + FTS + triggers) to an open DB. */
export function initMemorySchema(db: SqliteConnection): void {
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
  db.exec(MEMORY_SCHEMA_SQL)
}

/** Opens (creating parent dirs and schema as needed). ':memory:' is supported. */
export function openMemoryDatabase(dbPath: (string & {}) | ':memory:'): SqliteConnection {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = openSqliteConnection(dbPath)
  initMemorySchema(db)
  return db
}

/** Opens + inits + returns a MemoryStore bound to the connection. */
export function openMemoryStore(dbPath: (string & {}) | ':memory:'): MemoryStore {
  return createMemoryStore(openMemoryDatabase(dbPath))
}
