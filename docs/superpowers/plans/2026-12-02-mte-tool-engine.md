# MTE Tool Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace MTE's planner-only memory MCP server with one role-aware tool engine on the MCP SDK, add phase and worker-interaction tools, Claude-native hooks and explorer subagents, and move the memory DB to `<main repo>/.local/mte/`.

**Architecture:** A tool registry (`src/tools/`) holds every tool with the roles allowed to use it; `src/mcp/server.ts` serves it over stdio with the SDK. Worker tools are thin wrappers over `orca orchestration`; per-dispatch state lives in JSON records under `<git-common-dir>/mte/dispatches/`. Hooks are extra `mte` subcommands wired by `mte install`.

**Tech Stack:** TypeScript run by Node >= 24 type stripping, `node:test`, `node:sqlite`, `@modelcontextprotocol/server` (first runtime dependency), `orca` CLI.

**Spec:** `docs/superpowers/specs/2026-12-02-mte-tool-engine-design.md`

## Global Constraints

- Work in `packages/mte` unless a task says otherwise. Run tests with `cd packages/mte && npm test`.
- Node >= 24. The only runtime dependency allowed is `@modelcontextprotocol/server` at an exact version.
- Source, comments, commits and docs in English. `SKILL.md` and `playbook.md` stay in Spanish (product copy).
- Every hook and every role check fails open on internal errors and logs with `logGuard`. A blocking hook blocks at most once per stop.
- The flow must work on `antigravity`: no rule may depend only on a Claude hook or subagent.
- Tool names of the nine memory tools do not change. Server key in `.mcp.json` is `mte`; `mte memory` keeps starting the same server.
- All `orca` calls go through `runOrca` (Task 2) so tests inject a fake; never call `spawnSync('orca')` elsewhere in new code.
- Never write MTE-generated files into a tracked `.gitignore` from `--worker` installs; use `<git-common-dir>/info/exclude`.
- Tool listing is fixed when the server starts (planner set or worker set); the per-call role check is authoritative.
- Target version 0.9.0. Bump version sites only in Task 17.
- Commit after each task with a conventional message ending in `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Review Focus

1. A coder's child worktree has no planner claim: its server must list worker tools and never serve memory tools. (Task 4)
2. A worker ends its turn after `ask_planner`: the Stop hook must let it stop while `pendingAsk` is set. (Task 13)
3. `mte` missing or erroring while `SKILL.md` loads: the injected command must still exit 0 or the skill aborts. (Task 9)
4. Memory DB opened by an old `mte` and a new one at the same time: migration must copy, never move or delete, and must be safe to run twice. (Task 6)
5. A repo that tracks `.mcp.json` or `.claude/settings.json`: a `--worker` install must not dirty the coder's branch. (Task 10)

## File Structure

| File | Responsibility |
|---|---|
| `src/tools/registry.ts` | `Role`, `ToolDef`, `ToolContext`, `ToolResult`, `callTool`, `toolsFor` |
| `src/tools/role.ts` | `resolveRole`, `listingSet` |
| `src/tools/memory.ts` | wraps the nine memory handlers as `ToolDef[]` |
| `src/tools/phase.ts` | `set_phase`, `reopen_brainstorming`, `canMove` |
| `src/tools/planner.ts` | `dispatch_worker`, `message_worker`, `answer_worker` |
| `src/tools/worker.ts` | `ask_planner`, `request_qa`, `report_verdict`, `finish` |
| `src/mcp/server.ts` | SDK server over a transport |
| `src/wiring/orca.ts` | `runOrca` |
| `src/wiring/dispatch-record.ts` | dispatch records, worker marker |
| `src/dispatch/start-worker.ts` | shared by `mte dispatch` and `dispatch_worker` |
| `src/commands/mcp.ts` | `mte mcp` / `mte memory` |
| `src/commands/status.ts` | `mte status`, SessionStart hook |
| `src/commands/worker-stop.ts` | worker Stop hook |
| `assets/adapters/*.json`, `assets/agents/mte-explorer.md` | hook entries, subagent |

---

## Part 0 — Spike

### Task 0: Record what Orca gives a dispatched worker

**Files:**
- Create: `docs/superpowers/specs/2026-12-02-spike-notes.md`

No code. In a throwaway git repo registered in Orca, with `mte install` and a planner claim:

- [ ] **Step 1:** Run `orca orchestration run-create --objective spike`, `task-create --spec "print env | grep ORCA and stop"`, then `orca orchestration worker-start --task <id> --agent claude --worktree new-child --name spike --json`. Save the full JSON receipt.
- [ ] **Step 2:** From the worker's output (`worker-read`), record which `ORCA_*` variables it has and whether any carries the task or dispatch id.
- [ ] **Step 3:** In the child worktree, record whether `.mcp.json`, `.claude/settings.json` and `.claude/skills/mte-flow` exist, and whether Claude prompted to approve the project MCP server (and which settings key pre-approves it).
- [ ] **Step 4:** Run `orca worktree create --name spike2 --parent-worktree current --json` and save the receipt (path field name).
- [ ] **Step 5:** Run `npm view @modelcontextprotocol/server version peerDependencies peerDependenciesMeta` and record the version to pin and whether `@opentelemetry/api` is optional. If the package does not exist, record `@modelcontextprotocol/sdk` and its import paths instead.
- [ ] **Step 6:** Start `agy` in a repo with `.mcp.json` and record whether it lists the server's tools.
- [ ] **Step 7:** Write the notes file with one heading per question and the literal evidence. Commit.

**Decision rule the notes must state:** if the receipt or env exposes a worker identity before the worker's first tool call, later tasks make `dispatch_id` optional and bind by identity at dispatch time; otherwise `dispatch_id` stays required as planned.

---

## Part 1 — Engine (no behaviour change)

### Task 1: Tool registry

**Files:**
- Create: `src/tools/registry.ts`, `src/tools/registry.test.ts`

**Interfaces — Produces:**

```ts
export type Role = 'planner' | 'explorer' | 'coder' | 'validator' | 'qa' | 'aux'
export const WORKER_ROLES: readonly Role[] = ['explorer', 'coder', 'validator', 'qa', 'aux']
export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string }
export type JsonSchema = { type: 'object'; properties: Record<string, unknown>; required: readonly string[] }
export type ToolContext = {
  workspaceRoot: string
  env: NodeJS.ProcessEnv
  store: () => MemoryStore            // lazy: opened on first memory call only
  orca: OrcaRunner                    // Task 2
  now: () => Date
}
export type ToolDef = {
  name: string
  description: string
  inputSchema: JsonSchema
  roles: readonly Role[]
  handler: (ctx: ToolContext, input: Record<string, unknown>, role: Role) => ToolResult | Promise<ToolResult>
}
export function toolsFor(tools: readonly ToolDef[], set: 'planner' | 'worker'): ToolDef[]
export function callTool(tools: readonly ToolDef[], ctx: ToolContext, role: Role, name: string, input: unknown): Promise<ToolResult>
```

- [ ] **Step 1: Failing tests** — `toolsFor(..., 'worker')` returns tools whose `roles` intersect `WORKER_ROLES`; `callTool` with a role outside `roles` resolves `{ ok: false, error: 'finish: not available to role qa' }`; unknown name resolves `{ ok: false, error: 'unknown tool: x' }`; a handler that throws resolves `{ ok: false, error: <message> }`; non-object input resolves an `invalid input` error.
- [ ] **Step 2:** Run `npm test`, expect the new file to fail.
- [ ] **Step 3:** Implement. Input validation here is only "is a plain object"; field validation stays in each handler.
- [ ] **Step 4:** `npm test` passes. Commit.

### Task 2: Orca runner

**Files:**
- Create: `src/wiring/orca.ts`, `src/wiring/orca.test.ts`

**Interfaces — Produces:**

```ts
export type OrcaResult = { status: number; stdout: string; stderr: string }
export type OrcaRunner = (args: readonly string[], cwd: string) => OrcaResult
export const runOrca: OrcaRunner            // spawnSync(process.env.ORCA_CLI_COMMAND || 'orca', args, { cwd, encoding: 'utf8' })
export function orcaJson(res: OrcaResult): Record<string, unknown> | null   // parsed `result` object, null on bad JSON or non-zero status
```

- [ ] **Step 1: Failing tests** — `orcaJson({ status: 0, stdout: '{"result":{"a":1}}', stderr: '' })` equals `{ a: 1 }`; status 1 or malformed stdout gives `null`; a spawn error surfaces as `status: 127` with the message in `stderr`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 3: Dispatch records and worker marker

**Files:**
- Create: `src/wiring/dispatch-record.ts`, `src/wiring/dispatch-record.test.ts`
- Modify: `src/wiring/state.ts` (export `absoluteGitDir(ws): string | null`, reusing the `rev-parse --absolute-git-dir` call inside `plannerPath`)

**Interfaces — Produces:**

```ts
export type Verdict = { passed: boolean; findings: { check: string; satisfied: boolean; evidence: string }[]; at: string }
export type DispatchRecord = {
  dispatchId: string; role: Role; taskId: string; runId?: string; worktree: string; startedAt: string
  identity?: Identity; pendingAsk?: boolean; verdict?: Verdict; finished?: { outcome: 'succeeded' | 'failed'; at: string }
}
export function writeDispatch(ws: string, record: DispatchRecord): void     // <git-common-dir>/mte/dispatches/<dispatchId>.json
export function readDispatch(ws: string, dispatchId: string): DispatchRecord | null
export function updateDispatch(ws: string, dispatchId: string, patch: Partial<DispatchRecord>): DispatchRecord | null
export function findDispatchByIdentity(ws: string, who: Identity): DispatchRecord | null   // newest unfinished match
export function writeWorkerMarker(ws: string, plannerWorktree: string): void  // <absolute-git-dir>/mte/worker.json
export function isWorkerWorktree(ws: string): boolean
```

`dispatchId` is used as a file name: reject anything not matching `/^[A-Za-z0-9._:-]+$/` with a thrown error.

- [ ] **Step 1: Failing tests** (temp git repo + `git worktree add`) — a record written from the main worktree is read from a linked worktree; `updateDispatch` on a missing id returns `null`; `readDispatch(ws, '../x')` throws; `isWorkerWorktree` is true only in the worktree where the marker was written; `findDispatchByIdentity` skips records with `finished` set.
- [ ] **Step 2–4:** Fail, implement (atomic write like `writeJsonFile`), pass. Commit.

### Task 4: Role resolution

**Files:**
- Create: `src/tools/role.ts`, `src/tools/role.test.ts`

**Interfaces — Consumes:** Task 3, `readPlanner`, `sameCaller`, `identityFromEnv`.
**Produces:**

```ts
export function listingSet(ws: string, env: NodeJS.ProcessEnv): 'planner' | 'worker'
export function resolveRole(ws: string, env: NodeJS.ProcessEnv, dispatchId?: string): Role | { error: string }
```

Order in `resolveRole`: (1) `dispatchId` given → record's role, or `{ error: 'dispatch <id> is not registered yet; retry in a few seconds' }`; (2) `isWorkerWorktree` → `{ error: 'dispatch_id is required in a worker worktree' }`; (3) no claim, or caller matches the claim → `'planner'`; (4) otherwise the same `dispatch_id is required` error. `listingSet` is `'planner'` exactly when (3) would hold and the worktree is not a worker worktree. Any thrown error → `'planner'` (fail open, logged).

- [ ] **Step 1: Failing tests** — unclaimed unmarked repo → `planner`; claimed by caller → `planner`; claimed by someone else, no dispatch id → error; **child worktree with worker marker and no claim → `listingSet` is `'worker'` and `resolveRole` is the error** (Review Focus 1); dispatch id with a `qa` record → `'qa'` even when the caller matches the claim; corrupt `planner.json` → `planner`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 5: SDK server, memory tools, `mte mcp`, installer

**Files:**
- Create: `src/tools/memory.ts`, `src/mcp/server.ts`, `src/mcp/server.test.ts`, `src/commands/mcp.ts`
- Delete: `src/memory/memory-mcp-server.ts`, `src/memory/memory-mcp-server.test.ts`, `src/commands/memory.ts`
- Modify: `package.json` (dependency at the version from the spike notes; `files` unchanged), `src/cli.ts`, `src/commands/install.ts`, `src/commands/install.test.ts`, `scripts/build.mjs` only if a bare-specifier import breaks the `.ts`→`.js` rewrite, `README.md` (dev path needs `npm install`), `assets/skill/SKILL.md` and `assets/skill/playbook.md` (server name `mte`)

**Interfaces — Produces:**

```ts
// src/tools/memory.ts
export function memoryTools(): ToolDef[]      // nine tools, roles ['planner'], handler = createMemoryToolHandlers(ctx.store()).execute(name, input)
// src/mcp/server.ts
export const SERVER_NAME = 'mte'
export function allTools(): ToolDef[]         // memoryTools() now; later tasks append
export function createMcpServer(opts: { workspaceRoot: string; version: string; env?: NodeJS.ProcessEnv; orca?: OrcaRunner }): McpServer
export async function runMcpServer(opts: { workspaceRoot: string; version: string }): Promise<void>   // stdio
```

`createMcpServer` registers only `toolsFor(allTools(), listingSet(...))`, each with `fromJsonSchema(def.inputSchema)`. Every call runs `resolveRole(ws, env, input.dispatch_id)` then `callTool`, and returns `{ content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok }` (same wire shape as today). The store opens lazily and closes when the transport closes.

`mte install`: write `mcpServers.mte = { command: process.execPath, args: [<cli entry>, 'mcp'] }`; delete `mcpServers['mte-memory']` only when its `args` end in `memory` or `memory --role orchestrator`. `COMMANDS.memory` and `COMMANDS.mcp` both point at `mcpCommand`; `--role coder|validator` keeps its usage error.

- [ ] **Step 1: Failing tests** in `server.test.ts`, using the SDK's in-memory transport pair and an SDK client: planner in an unclaimed repo lists exactly the nine memory tool names; `save_in_memory` then `search_memory` round-trips; with the workspace claimed by another identity the listing is empty and no DB file is created; a bad input returns `isError: true` with `invalid input` in the text. In `install.test.ts`: fresh install writes key `mte`; an existing generated `mte-memory` entry is removed; a foreign `mte-memory` entry (other command) is kept; second run changes nothing.
- [ ] **Step 2:** `npm install`, run tests, expect failures.
- [ ] **Step 3:** Implement. Run `npm run build && node dist/cli.js --version` to prove the packed layout resolves the dependency.
- [ ] **Step 4:** `npm test` passes; `npm pack --dry-run` lists `dist/mcp/server.js`. Commit.

---

## Part 2 — Memory location

### Task 6: `.local/mte/memory.db` and one-time copy

**Files:**
- Modify: `src/memory/memory-database.ts`, `src/memory/memory-migration.ts`, their tests, `src/commands/install.ts` (drop `.mte/memory.db*` from new `.gitignore` writes; existing lines stay), `README.md`

**Interfaces — Produces:**

```ts
export function repoMemoryDbPath(workspaceRoot: string): string     // was memoryDbPath's git branch: <git-common-dir>/mte/memory.db
export function memoryDbPath(workspaceRoot: string): string         // new rule below
export function ensureLocalExclude(commonDir: string): void         // appends `.local/mte/` to <commonDir>/info/exclude once
export function copyRepoMemory(from: string, to: string): boolean   // VACUUM INTO; true when it copied
```

`memoryDbPath`: no git → `<ws>/.mte/memory.db`; common dir basename is `.git` → `<dirname(commonDir)>/.local/mte/memory.db`; otherwise `<commonDir>/mte/memory.db`. `openWorkspaceMemoryStore` calls `ensureLocalExclude`, then, when the target file does not exist and `repoMemoryDbPath` does and differs, `copyRepoMemory`, then the existing legacy import.

- [ ] **Step 1: Failing tests** — path from a linked worktree points at the main worktree's `.local/mte/memory.db`; bare repo keeps `<commonDir>/mte/memory.db`; a DB with one decision, one note and one task at the old path is fully present at the new path after open (tasks included); the old file's bytes are unchanged; **opening twice copies once, and a row added to the new DB after the first open survives the second** (Review Focus 4); `info/exclude` holds `.local/mte/` exactly once after two opens; `git status --porcelain` in the main worktree is empty after open.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

---

## Part 3 — Phase tools and planner context

### Task 7: Phase state and `set_phase` / `reopen_brainstorming`

**Files:**
- Create: `src/tools/phase.ts`, `src/tools/phase.test.ts`
- Modify: `src/wiring/state.ts` (`RunPhase` gains `source?: 'tool' | 'hook'`, `size?: string`, `runId?: string`; `writePhase(ws, phase, name, extra?)`), `src/commands/phase.ts` (hook writes `source: 'hook'` and returns early when the stored phase has `source: 'tool'`), `src/mcp/server.ts` (`allTools` appends `phaseTools()`), `src/memory/memory-store.ts` (add `latest_note`)

**Interfaces — Produces:**

```ts
export const PHASE_NAMES = ['Exploración', 'Brainstorming', 'Grill me', 'Write spec', 'Coder', 'QA', 'Resumen', 'PR en draft'] as const
export function canMove(from: number | null, to: number): boolean
export function phaseTools(): ToolDef[]       // set_phase, reopen_brainstorming; roles ['planner']
// MemoryStore
latest_note(kind: string, topic: string): NoteRow | null
```

`canMove`: `null → 1`; `n → n` (idempotent); `n → n+1`; back moves `3→2`, `3→1`, `4→2`, `4→3`, `6→5`. `set_phase({ phase, size?, run_id? })`: `run_id` required when `phase === 1`, otherwise carried over from the stored phase. Rejected move error: `cannot move from phase 5 to 2; allowed: 5, 6`. `reopen_brainstorming({ reason })`: only when stored phase is 3; sets phase 2, saves note `kind: 'reopen'`, `topic: <runId>`, and returns `data.next` = `Abre "## Fase 2 — Brainstorming", explica el motivo al usuario en texto y no uses AskUserQuestion.`

- [ ] **Step 1: Failing tests** — a table test over every `(from, to)` pair in `0..8` against the rule above; `set_phase(1)` without `run_id` errors; `set_phase(2)` keeps the `run_id` from phase 1; `reopen_brainstorming` from phase 4 errors with `only available in phase 3`; from phase 3 it stores phase 2 with `source: 'tool'` and the note is returned by `latest_note('reopen', runId)`; the Stop hook with a `## Fase 6` message does not overwrite a tool-written phase 3.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 8: `AskUserQuestion` hook

**Files:**
- Create: `assets/adapters/claude-ask-hook.json` (`{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "mte guard --claude-hook" }] }`)
- Modify: `src/commands/guard.ts`, `src/commands/install.ts`, `src/wiring.test.ts`, `src/commands/install.test.ts`

In `guardCommand` hook mode, before the `Bash` check: when `tool_name === 'AskUserQuestion'`, resolve the workspace from the payload `cwd`; allow unless there is a claim, the caller matches it, and `readPhase` returns a phase other than 3; then deny with `AskUserQuestion is only for phase 3 (grill me); you are in phase <n>. If you are opening grill me, call set_phase(3) first.`

Installer: replace the two `JSON.stringify(list).includes(...)` checks with one helper `ensureHook(list: unknown[], entry: { matcher?: string; hooks: { command: string }[] }): void` that adds the entry unless one with the same `matcher` and `command` exists.

- [ ] **Step 1: Failing tests** — planner in phase 2 → deny JSON with the message; phase 3 → no output; no phase file → no output; caller is not the planner → no output; corrupt phase file → no output and a `guard.log` line; install adds the `AskUserQuestion` entry next to the existing `Bash` one and a second run adds nothing.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 9: `mte status`, skill injection, SessionStart hook

**Files:**
- Create: `src/commands/status.ts`, `src/commands/status.test.ts`, `assets/adapters/claude-session-hook.json` (`{ "matcher": "compact|resume", "hooks": [{ "type": "command", "command": "mte status --claude-hook" }] }`)
- Modify: `src/cli.ts` (register `status`, add to HELP), `src/commands/install.ts` (`hooks.SessionStart` via `ensureHook`), `assets/skill/SKILL.md`

`mte status [--json] [--workspace p]` prints `{ planner: { claimed, isCaller }, pins: { coder, qa }, phase, runId }` and **always exits 0**; on any internal error it prints `{ "error": "<message>" }`. `--claude-hook` reads the SessionStart JSON on stdin and, only when the caller is the claimed planner and a phase is stored, prints plain text: `MTE run <runId>: fase <n> — <name>.` plus the content of `latest_note('checkpoint', runId)` when present; otherwise prints nothing. Exit 0 always.

`SKILL.md`, as the first line under `## Si eres el planner`:

```
Estado actual: !`mte status --json 2>/dev/null || echo '{"error":"mte no está instalado: pide al usuario pulsar Repair setup en el panel MTE Flow"}'`
```

- [ ] **Step 1: Failing tests** — status in a non-git temp dir exits 0 with JSON; with a corrupt pin file exits 0 and prints an `error` key; **with `PATH` emptied, running the exact shell line from `SKILL.md` through `sh -c` exits 0 and prints the fallback JSON** (Review Focus 3; the test extracts the line from the asset so the two cannot drift); hook mode prints nothing for a non-planner, and prints phase plus checkpoint for the planner.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

---

## Part 4 — Interactive workers

### Task 10: `startWorker`, roles on `mte dispatch`, `--worker` install

**Files:**
- Create: `src/dispatch/start-worker.ts`, `src/dispatch/start-worker.test.ts`
- Modify: `src/commands/dispatch.ts` (becomes a thin caller), `src/commands/pin.ts` (`pinRole` stays `coder|qa`; add `pinRoleFor(role: Role): PinRole`), `src/commands/install.ts` (`--worker`, `--planner-worktree <path>`), `src/cli.ts` (`BOOLEAN_FLAGS` gains `worker`; HELP), tests

**Interfaces — Produces:**

```ts
export type StartWorkerInput = { taskId: string; role: Exclude<Role, 'planner'>; worktree?: string; name?: string; model?: string; effort?: string; extra?: string[] }
export type StartWorkerResult = { ok: true; dispatchId: string; worktree: string; warnings: string[] } | { ok: false; code: number; error: string }
export function startWorker(ws: string, cwd: string, env: NodeJS.ProcessEnv, orca: OrcaRunner, input: StartWorkerInput): StartWorkerResult
```

Behaviour, in order: planner gate (`gatePlanner('worker-start', ...)`, code 2); worker cap (code 3, existing message); pin via `pinRoleFor` (`validator|qa → qa`, others → `coder`) with the existing same-model warning and the existing "explicit flags win" rule; for `role === 'coder'` with no `worktree`: `orca worktree create --name <name ?? 'task-' + taskId> --parent-worktree current --json`, then run the installer in-process for that path with `worker: true`, then `--worktree path:<path>`; `worker-start ... --json`; `writeDispatch`. Field names of both receipts come from the spike notes.

`mte install --worker --workspace <p> --planner-worktree <q>`: writes `.mcp.json` and `.claude/settings.json` as usual, `writeWorkerMarker(p, q)`, appends `.mcp.json`, `.claude/settings.json`, `.claude/skills/mte-flow/`, `.claude/agents/mte-explorer.md` and `.mte/` to `<git-common-dir>/info/exclude`, and does not touch `.gitignore`. For each of `.mcp.json` and `.claude/settings.json`: if `git ls-files --error-unmatch <file>` succeeds and the merge would change the file, skip it and print `mte install: skipped tracked <file> (would modify it)`.

`mte dispatch --task <id> [--role explorer|coder|validator|qa|aux] [-- <extra>]` prints the dispatch id and warnings, exit code = `code` on failure.

- [ ] **Step 1: Failing tests** with a fake `OrcaRunner` recording argv — coder without worktree calls `worktree create` then `worker-start` with `--worktree path:<created>` and the coder pin flags; `qa` with `worktree: 'path:/x'` creates nothing and uses the qa pin; a fourth worker returns code 3; a non-planner caller returns code 2 and calls orca zero times; a record with the right `role`, `taskId`, `worktree` exists afterwards; `--model` in `extra` suppresses the pin's `--model`. For `--worker` install: `git status --porcelain` in the child is empty afterwards; **in a repo that tracks `.mcp.json` with other servers, the file is byte-identical afterwards and the skip line is printed** (Review Focus 5); the marker makes `isWorkerWorktree` true.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 11: Planner messaging tools

**Files:**
- Create: `src/tools/planner.ts`, `src/tools/planner.test.ts`
- Modify: `src/mcp/server.ts` (`allTools` appends `plannerTools()`)

| Tool | Input | Orca call | Extra |
|---|---|---|---|
| `dispatch_worker` | `task_id`, `role`, `worktree?`, `name?`, `model?`, `effort?` | `startWorker` | returns `{ dispatch_id, worktree, warnings }` |
| `message_worker` | `dispatch_id`, `subject`, `body`, `interrupt?` | `orchestration send --to dispatch:<id> --subject <s> --body-file <tmp> [--interrupt]` | body always through a temp file, removed after |
| `answer_worker` | `message_id`, `body`, `dispatch_id?` | `orchestration reply --id <id> --body-file <tmp>` | with `dispatch_id`: `updateDispatch(..., { pendingAsk: false })` |

All `roles: ['planner']`. A non-zero orca status returns `{ ok: false, error: <stderr trimmed> }` and never retries.

- [ ] **Step 1: Failing tests** with the fake runner — exact argv for each tool; `interrupt: true` adds `--interrupt`; the temp body file holds the body and is gone after the call; orca status 1 surfaces stderr; `dispatch_worker` with role `planner` is rejected as invalid input.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 12: Worker tools

**Files:**
- Create: `src/tools/worker.ts`, `src/tools/worker.test.ts`
- Modify: `src/mcp/server.ts` (`allTools` appends `workerTools()`)

Every worker tool requires `dispatch_id`, and on each call stores the caller's identity in the record when it has none (`updateDispatch(..., { identity })`).

| Tool | Roles | Input | Effect |
|---|---|---|---|
| `ask_planner` | explorer, coder, validator, qa, aux | `question` | `orchestration ask --body-file <tmp>`; `pendingAsk: true`; `data.next` = `Termina tu turno; Orca te despertará con la respuesta.` |
| `request_qa` | coder | `scope`, `reason` | same as `ask_planner` with body `MTE_REQUEST qa ` + `JSON.stringify({ dispatch_id, task_id, worktree, scope, reason })` |
| `report_verdict` | validator, qa | `passed` (boolean), `findings[]` | stores `verdict`; `orchestration send --type worker_done --task-id <t> --dispatch-id <d> --outcome succeeded --body-file <tmp>` with body `MTE_VERDICT ` + JSON; sets `finished` |
| `finish` | explorer, coder, aux | `outcome` (`succeeded`\|`failed`), `summary` | `worker_done` with ids from the record; sets `finished` |

`report_verdict` with `passed: true` and any finding `satisfied: false` is an input error. Exact `ask` flags come from `orca orchestration ask --help`; record them in the test's expected argv.

- [ ] **Step 1: Failing tests** — each tool's argv and record patch; `request_qa` by a `qa` record → `not available to role qa`; `report_verdict` contradiction → input error and no orca call; first call stores identity, second call does not overwrite it; unknown `dispatch_id` → the retryable error from Task 4; a second `finish` on a finished record → `already finished`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 13: Worker Stop hook

**Files:**
- Create: `src/commands/worker-stop.ts`, `src/commands/worker-stop.test.ts`, `assets/adapters/claude-worker-stop-hook.json` (`{ "hooks": [{ "type": "command", "command": "mte worker-stop --claude-hook" }] }`)
- Modify: `src/cli.ts`, `src/commands/install.ts` (`hooks.Stop` via `ensureHook`)

Reads the Stop JSON on stdin. Allow (print nothing, exit 0) when: `stop_hook_active` is true; no record from `findDispatchByIdentity`; role not in `coder|validator|qa`; `pendingAsk`, `verdict` or `finished` is set; any error (logged). Otherwise print `{"decision":"block","reason":"<text>"}` and exit 0, where the reason is `Antes de terminar llama a report_verdict (dispatch <id>).` for `validator|qa` and `Antes de terminar llama a finish, o a ask_planner si estás bloqueado (dispatch <id>).` for `coder`.

- [ ] **Step 1: Failing tests** — coder with nothing set → block JSON naming `finish`; qa → block naming `report_verdict`; **coder with `pendingAsk: true` → no output** (Review Focus 2); `stop_hook_active: true` → no output; `aux` and `explorer` → no output; caller with no record → no output; malformed stdin → no output, exit 0.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

### Task 14: Playbook and skill for the interactive loop

**Files:**
- Modify: `assets/skill/playbook.md`, `assets/skill/SKILL.md`, `e2e/flow.mjs`, `e2e/flow.test.mjs`

Playbook edits (Spanish, same voice):
- «Flujo del run»: each phase opens with `set_phase(n)` before its header; phase 1 passes `run_id`.
- Phase 3: add the `reopen_brainstorming(reason)` rule from the spec, before the ten-question rule.
- «Bucle nativo»: `dispatch_worker` replaces `mte dispatch` as the first choice (the CLI stays documented as the fallback for a harness without MCP); add `message_worker` and `answer_worker`.
- Phase 5–6: the mid-task loop (`request_qa` → `dispatch_worker` on the coder's worktree → `answer_worker` with the verdict); phase 6 stays mandatory.
- Phase 6 fail-closed rule: stored verdict or the text line; neither → failed.
- Personas: Coder gets `request_qa`, `ask_planner`, `finish`; Validator and QA get `report_verdict` and keep their final line as fallback; all personas get "pasa siempre tu `dispatch_id`"; Poller and Procesador are dispatched with `--role aux`.
- «Memoria»: server name `mte`.

`e2e/flow.mjs`: assert one `set_phase` call per phase in order and at least one `report_verdict` per task; keep the header-order assertion.

- [ ] **Step 1:** Extend `e2e/flow.test.mjs` with fixtures for the two new assertions (missing `set_phase(4)` fails; a task with only a text verdict line and no `report_verdict` passes with a warning). Run `cd e2e && npm test`, expect failure.
- [ ] **Step 2:** Implement the assertions and write the playbook/skill edits.
- [ ] **Step 3:** `cd e2e && npm test` and `cd packages/mte && npm test` pass (the Task 9 test still extracts the status line). Commit.

---

## Part 5 — Explorer subagents

### Task 15: `mte-explorer` subagent

**Files:**
- Create: `assets/agents/mte-explorer.md`
- Modify: `src/commands/install.ts`, `src/commands/install.test.ts`, `assets/skill/playbook.md`

Agent file frontmatter: `name: mte-explorer`, `description: Read-only MTE explorer for phase 1; reports observations, 2-3 approaches and risks.`, `tools: Read, Grep, Glob, Bash`, `model: sonnet`, then a first body line `<!-- generated by mte install; do not edit -->` and the Explorador persona text from the playbook, minus the `worker_done` line (a subagent returns its report as its final message).

Installer: write `.claude/agents/mte-explorer.md` with `writeIfChanged`; leave an existing file without the marker untouched.

Playbook, phase 1: «Si eres Claude, lanza los Exploradores como subagentes `mte-explorer` en un solo mensaje (herramienta Agent), cada uno con el objetivo completo y sin contexto de los demás; con cualquier otro agente, despáchalos como workers con `--role explorer`.»

- [ ] **Step 1: Failing tests** — install writes the file with the marker and `model: sonnet`; a foreign file at that path is unchanged; second run changes nothing.
- [ ] **Step 2–4:** Fail, implement, pass. Commit.

---

## Part 6 — Release

### Task 16: End-to-end check

- [ ] **Step 1:** `cd packages/mte && npm test && npm run build && npm pack`; install the tarball with `npm i -g ./mtekode-mte-*.tgz` in a scratch prefix (`--prefix`) and run `<prefix>/bin/mte --version` and `<prefix>/bin/mte status --json`.
- [ ] **Step 2:** From the repo root: `orca plugin validate . && orca plugin check . && orca plugin test .`
- [ ] **Step 3:** `cd e2e && npm run e2e` (real models; needs Orca running). Expected: verdict passes, including the new `set_phase` and `report_verdict` assertions. Record the output directory in the PR.
- [ ] **Step 4:** Fix what fails in the task that owns it; do not patch here.

### Task 17: Version and docs

**Files:**
- Modify: `packages/mte/package.json`, `orca-plugin.json`, `worker/lib.mjs` (`REQUIRED_MTE_VERSION`), `README.md` (both tarball URLs, command table, Agent setup, memory path, new hooks and tools), `packages/mte/README.md`
- Create: `.mte/release-notes-0.9.0.md`

- [ ] **Step 1:** Set every version site to `0.9.0`; `grep -rn "0\.8\.16" --include='*.json' --include='*.mjs' --include='*.md' . | grep -v release-notes-0.8` returns nothing.
- [ ] **Step 2:** Write the README sections and the release notes (what changed, the `.local/mte` move and that the old DB is left in place, the new dependency, the Claude-only parts).
- [ ] **Step 3:** `node --test "test/**/*.test.mjs"` and `cd packages/mte && npm test` pass. Commit.

---

## Part 7 — Models from the run's host (added 2026-12-03, user-reported)

### Task 18: List `~/.mte/models.json` of the machine where the run happens

**Problem:** with the panel on one machine and the run on another (SSH target or paired server), `listModels`
(`worker/lib.mjs`) returns only `MODEL_SEEDS`, because the plugin worker cannot read the other machine's
`~/.mte/models.json`. The person's gateway models (e.g. `alibaba-coder-plan/qwen3.7-plus`) never show.

**Files:**
- Create: `packages/mte/src/commands/models.ts`, `packages/mte/src/commands/models.test.ts`
- Modify: `packages/mte/src/cli.ts` (register `models`, HELP), `worker/lib.mjs`, `test/lib.test.mjs`, `README.md` (the "Agents and models from where the run happens" bullet)

**Interfaces:**

`mte models` prints one line per extra model id of `~/.mte/models.json`, as `MTE_MODEL <agent> <id>`, for every
agent key in the file; ids must be non-empty strings without whitespace, agent keys must match `/^[a-z0-9_-]+$/`,
anything else is skipped. Missing or invalid file prints nothing. Always exits 0. One id per line because the
plugin reads terminal rows, where a long JSON line would wrap.

`worker/lib.mjs`:

```js
export const parseRemoteModels = (tail, agent) => string[]   // ids from `MTE_MODEL <agent> <id>` rows, in order, deduplicated
```

`listModels(deps, { agent, target })` for another machine: when the target carries a worktree selector a terminal
can open in, run `mte models && echo MTE_SETUP_"OK" || echo MTE_SETUP_"FAILED"` through `runInTerminal` and append
`parseRemoteModels(tail, agent)` after the seeds. Cache the terminal tail in plugin storage under
`models:remote:<host key>` for `MODELS_TTL_MS`, so one terminal serves every agent and every panel reload for ten
minutes. `runInTerminal` gains options `{ title = 'MTE setup', closeOnFailure = false, limit = 60 }`; this call uses
`title: 'MTE models'`, `closeOnFailure: true`, `limit: 200`, `timeoutMs: 30_000`. On failure, timeout, or a target
no terminal can open in: seeds only, and `error` reads
`models on <host> are not listed (needs mte >= 0.9.0 there); type a model id`. The local-machine path is unchanged.

- [ ] **Step 1: Failing tests** — `models.test.ts`: a file with `{ "claude": ["a/b", "bad id", 3], "antigravity": ["x"], "Bad Key": ["y"] }` under a temp `HOME` prints exactly `MTE_MODEL claude a/b` and `MTE_MODEL antigravity x`; a missing file and an invalid-JSON file print nothing and exit 0. `test/lib.test.mjs`: `parseRemoteModels` ignores other agents, blank rows, the marker row and duplicates; `listModels` for a remote target returns seeds + remote ids and runs one terminal for two agents within the TTL; a FAILED marker returns seeds, the hint text above, and closes the terminal; a remote target with no worktree selector opens no terminal.
- [ ] **Step 2:** Run `cd packages/mte && npm test` and `node --test "test/**/*.test.mjs"` from the repo root; expect the new tests to fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Both suites pass. Commit.
