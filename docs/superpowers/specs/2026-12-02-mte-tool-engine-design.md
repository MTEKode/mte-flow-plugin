# MTE tool engine, interactive workers and Claude-native wiring — design

Date: 2026-12-02 · Target release: `@mtekode/mte` 0.9.0 · Status: awaiting approval

## Intent

MTE today gives the planner nine memory tools over a hand-written JSON-RPC server and gives workers
nothing: every other rule of the flow (phases, who may ask what, how a QA reports) lives as prose in
`playbook.md` and is followed only if the model remembers it. The goal is to turn those rules into
typed tools and deterministic hooks, so that:

1. the planner can step back from grill-me to brainstorming through a tool, not by convention;
2. coder, QA and planner work as an interactive loop (a coder can ask for a QA pass mid-task, a QA
   can talk to the planner, the planner can message either);
3. tools are defined once in a registry and exposed per role by one MCP server built on the MCP SDK;
4. the memory database sits in a visible, always-ignored folder of the main repo.

## Goals

- One MCP server (`mte mcp`, server key `mte`) on the official MCP TypeScript SDK, with a tool
  registry where each tool declares the roles that may see and call it.
- Phase control tools, including `reopen_brainstorming`.
- Worker interaction tools that wrap Orca's native messaging.
- Claude-native enforcement and context: three hooks, skill context injection, explorer subagents.
- Memory DB at `<main repo>/.local/mte/memory.db`.

## Non-goals

- No new message transport. Orca's `ask`, `reply`, `send --to dispatch:<id>`, `worker_done`, gates
  and task DAGs stay the only channel; MTE tools are typed wrappers over them.
- No Claude Code plugin packaging (plugin agents ignore `hooks` and `mcpServers`).
- No agent teams (experimental, interactive-only).
- No status line; the Orca panel already shows the phase.
- No change to the panel beyond the version bump (it keeps reading `mte phase show`).

## Anti-goals

- A flow that only works on Claude. `antigravity` planners and workers get no Claude hooks or
  subagents; the MCP tools and the playbook must be sufficient on their own. Hooks reinforce, never
  carry, a rule.
- Calling the guard or the role check a security boundary. They stay cooperative-agent guardrails
  and keep failing open on internal errors.
- A hook that can trap an agent: every blocking hook blocks at most once per stop.

## Constraints found in the code

- `packages/mte` has zero runtime dependencies; `scripts/build.mjs` only strips types. The SDK is the
  first dependency (`@modelcontextprotocol/server`, which brings `zod`).
- The planner's MCP server starts before `mte planner claim`, so role cannot be fixed at process
  start from the claim alone.
- Coders run in `new-child` worktrees. Files `mte install` writes (`.mcp.json`,
  `.claude/settings.json`) are untracked unless the user commits them, so a fresh child worktree may
  have neither the MCP server nor the hooks. QA and Validator run in the coder's worktree, so a role
  cannot be baked into a worktree's `.mcp.json`.
- `orca orchestration worker-start` has no flag to pass environment to the worker.
- The phase is currently written only by the Stop hook, i.e. after the turn that announced it.

## Approaches considered

**Tool distribution**
- *One server, tools filtered by role* — chosen. One `.mcp.json` entry, one registry.
- Two servers (`mte-memory` for the planner, `mte-worker` for workers) — clearer isolation, but two
  entries and two start paths for the same registry.
- Planner-only server, workers on CLI conventions — `request_qa` and `report_verdict` would stay
  untyped text.

**Server implementation**
- *Rewrite on the MCP SDK* — chosen by the user. Costs the first runtime dependency; gives schema
  validation, `enable()/disable()` per tool and protocol upkeep for free.
- Keep the hand-written JSON-RPC and add a registry — zero dependencies, but we keep owning the
  protocol.

**Messaging**
- *Wrap Orca's primitives* — chosen. `send --to dispatch:<id>` already reaches a worker in any state
  (queued to turn end, `--interrupt`, or reopened as a follow-up task) and `ask` already parks a
  worker until the reply.
- Own request queue in SQLite — duplicates Orca's inbox and wake-ups.

## Design

### 1. Tool engine

`src/tools/registry.ts` holds the single list of tools:

```ts
type Role = 'planner' | 'explorer' | 'coder' | 'validator' | 'qa' | 'aux' // aux: review poller and review processor
type ToolDef = {
  name: string
  description: string
  inputSchema: JsonSchema          // plain JSON Schema, passed through the SDK's fromJsonSchema
  roles: readonly Role[]
  handler: (ctx: ToolContext, input: unknown) => ToolResult | Promise<ToolResult>
}
```

Tool modules (`tools/memory.ts`, `tools/phase.ts`, `tools/dispatch.ts`, `tools/worker.ts`) export
`ToolDef[]`; the existing memory handlers are wrapped unchanged and stay planner-only.
`src/mcp/server.ts` builds an SDK `McpServer`, registers every tool and serves stdio.

**Role resolution** (per call; the tool listing is fixed when the server starts):
- a call that carries a `dispatch_id` with a dispatch record → that record's role, before anything
  else;
- the worktree holds a worker marker (below) → worker, never planner;
- caller identity (`ORCA_AGENT_SESSION_ID` / `ORCA_TERMINAL_HANDLE`) matches the planner claim, or
  the worktree is unclaimed and unmarked → `planner`;
- otherwise → worker. Worker tools take a required `dispatch_id`; the role comes from the dispatch
  record (below). A tool called by a role outside its `roles` returns an error naming the role.

The planner claim is per worktree, so a coder's child worktree has none: the marker is what keeps a
coder, and the Validator and QA running in its worktree, from resolving as planner.
- `tools/list` shows the union of worker tools in a worktree holding the worker marker and every tool
  (planner and worker sets) anywhere else: the server starts before `mte planner claim`, so a stale or
  foreign claim at startup must not hide the planner's tools. Listing is advisory; the per-call check is
  authoritative.

**Dispatch record.** `mte dispatch` runs `worker-start --json`, then writes
`<git-common-dir>/mte/dispatches/<dispatch_id>.json`:
`{ role, taskId, runId, worktree, startedAt, pendingAsk, verdict, finished }`.
`--role` grows from `coder|qa` to `explorer|coder|validator|qa|aux`; pins map `explorer,coder,aux →
coder pin` and `validator,qa → qa pin`, so existing pin files keep working. Only `coder` gets a
child worktree; `aux` runs in the planner's. A worker tool called before its record exists returns
a retryable "dispatch not registered yet" error.

**Run id.** `set_phase` takes `run_id`, required when opening phase 1 (the planner has just run
`run-create`) and stored beside the phase. `mte status`, notes, checkpoints and dispatch records
read it from there.

**Reaching child worktrees.** For a coder, `mte dispatch` creates the child worktree with
`orca worktree create` parented to the planner's worktree (the panel ties runs through
`parentWorktreeId`), runs `mte install --worker --workspace <path>` there, then starts the worker
with `--worktree path:<path>`. `--worker` writes the worker marker
(`<child git-dir>/mte/worker.json`, pointing at the planner's worktree) and ignores what it
generates through `info/exclude`, never the tracked `.gitignore`, so a coder's `git add -A` cannot
carry MTE files into its branch. When the repo already tracks `.mcp.json` or
`.claude/settings.json` and installing would change them, it skips that file and warns.

**Install and compatibility.** `mte install` writes the server under key `mte` (`mte mcp`) and
removes an `mte-memory` entry it generated. `mte memory` stays as an alias of `mte mcp` so old
`.mcp.json` files keep starting. Tool names are unchanged; the prefix becomes `mcp__mte__`.

### 2. Tools

Existing, planner-only, unchanged: `record_decision`, `get_decisions`, `supersede_decision`,
`record_qa`, `search_memory`, `save_in_memory`, `record_task`, `search_tasks`, `get_task`.

| Tool | Roles | Behaviour |
|---|---|---|
| `set_phase(phase, size?, run_id?)` | planner | Writes the run phase with `source: "tool"`. Allowed moves: forward by one; back `3→2`, `3→1`, `4→2`, `4→3`, `6→5`. Anything else is an error listing the allowed moves. |
| `reopen_brainstorming(reason)` | planner | Only from phase 3. Sets phase 2, saves a note (`kind: reopen`, `topic: <run_id>`) and returns the instruction to open `## Fase 2 — Brainstorming` with the reason, in text. |
| `dispatch_worker(task_id, role, worktree?, name?, model?, effort?)` | planner | Same code path as `mte dispatch` (pin, worker cap, dispatch record). Returns the dispatch id. |
| `message_worker(dispatch_id, subject, body, interrupt?)` | planner | `orca orchestration send --to dispatch:<id>`. |
| `answer_worker(message_id, body)` | planner | `orca orchestration reply --id`; clears the worker's `pendingAsk`. |
| `ask_planner(dispatch_id, question)` | explorer, coder, validator, qa, aux | `orca orchestration ask`; sets `pendingAsk`; tells the worker to end its turn. |
| `request_qa(dispatch_id, scope, reason)` | coder | An `ask` whose body is `MTE_REQUEST qa {json}`. The planner dispatches a QA on the coder's worktree and answers with the verdict, which wakes the coder. |
| `report_verdict(dispatch_id, passed, findings[])` | validator, qa | Stores the verdict in the dispatch record and sends `worker_done` with a structured body. `findings[]` items: `{ check, satisfied, evidence }`. |
| `finish(dispatch_id, outcome, summary)` | explorer, coder, aux | `worker_done` with task and dispatch ids filled in from the record. |

Dropped: `list_requests`. Orca wakes the planner with each message whole, so a second inbox adds
nothing.

### 3. Flow changes (playbook)

- **Phases.** The planner calls `set_phase(n)` when it opens a phase, before anything else in that
  phase. The `## Fase N` headers stay (the e2e test checks them).
- **Grill-me → brainstorming.** If an answer shows the chosen approach or a brainstorming decision
  is wrong, the planner calls `reopen_brainstorming(reason)` instead of asking further. The
  ten-question re-exploration rule stays.
- **Coder ↔ QA ↔ planner.** A coder may call `request_qa` at any point; the planner dispatches a
  Validator and/or QA on that worktree and relays the verdict with `answer_worker`. The end-of-task
  QA of phase 6 stays mandatory; mid-task QA is extra and does not replace it. QA and Validator may
  call `ask_planner`. The planner may call `message_worker` at any time.
- **Verdicts.** A stored `report_verdict` is the source of truth when it exists. The
  `VALIDATION_PASSED` / `HALLAZGOS:` line stays in the personas as the fallback for a worker whose
  harness has no MCP server: the planner accepts either, and a QA worker that settles with neither
  still counts as failed.

### 4. Claude-native wiring (Claude only)

Installed by `mte install` into `.claude/settings.json`, each idempotent and fail-open:

| Hook | Does |
|---|---|
| `PreToolUse` on `AskUserQuestion` | If the caller is the claimed planner and the recorded phase is not 3, deny with "call `set_phase(3)` first if you are in grill-me". Unknown phase or no claim: allow. |
| `Stop` (workers) | Roles `coder`, `validator` and `qa` only (`aux` talks to the user and `explorer` is read-only). If the caller is bound to a dispatch that has no `verdict`/`finished` and no `pendingAsk`, block once with the tool it must call. `stop_hook_active` or any error: allow. The identity→dispatch binding is written on the worker's first tool call. |
| `Stop` (planner, existing) | Reads `last_assistant_message` first; never overwrites a phase whose `source` is `tool`. |
| `SessionStart` (`compact`, `resume`) | For the claimed planner, injects the phase and the run's latest checkpoint note as additional context. |

**Skill context.** New `mte status [--json]` prints claim, pins, phase and current run id, always
exiting 0. `SKILL.md` embeds it with
`` !`mte status 2>/dev/null || echo "mte is not installed: ask the user to run Repair setup"` ``.

**Explorer subagents.** `mte install` writes `.claude/agents/mte-explorer.md` (read-only tools,
the Explorer persona, `model: sonnet`). When the planner runs on Claude, phase 1 spawns its
explorers as subagents in one message; on any other harness it dispatches Orca workers as today.

### 5. Memory location

- Path: `<main worktree root>/.local/mte/memory.db`, where the main root is the parent of the git
  common dir when that dir is named `.git`. Otherwise (bare repo, submodule) the DB stays at
  `<git-common-dir>/mte/memory.db`. Outside git: `<cwd>/.mte/memory.db`, as today.
- Ignored through `<git-common-dir>/info/exclude` (line `.local/mte/`), so no tracked file changes.
- Migration, once: when the new file is missing and `<git-common-dir>/mte/memory.db` exists,
  `VACUUM INTO` the new path (all tables, WAL included) and record a marker in `meta`. The old file
  is left untouched.

## Delivery order

Each step ships on its own and leaves the flow working:

1. **Engine** — SDK server, registry, role resolution, memory tools ported, installer, `mte memory`
   alias. No behaviour change.
2. **Memory location.**
3. **Phase tools** — `set_phase`, `reopen_brainstorming`, `AskUserQuestion` hook, `mte status`,
   skill injection, `SessionStart` hook.
4. **Interactive workers** — dispatch records, worker and planner messaging tools, worker `Stop`
   hook, playbook phases 5–6.
5. **Explorer subagents.**

## Left to the builder

- **Spike first (blocks step 1):** what identity a dispatched worker's environment carries and what
  `worker-start --json` returns; whether a child worktree really lacks `.mcp.json`; whether Claude
  asks to approve a project `.mcp.json` server inside a worker and how `mte install` should
  pre-approve it. If the receipt exposes the worker's identity, resolve the role from it and make
  `dispatch_id` optional.
- Confirm `@modelcontextprotocol/server` is the published package and whether its
  `@opentelemetry/api` peer is optional; pin an exact version. Fall back to
  `@modelcontextprotocol/sdk` if not.
- Check that `antigravity` loads `.mcp.json`; if it does not, document that its workers keep using
  the `orca orchestration` CLI directly.
- README: the dev path now needs `npm install` in `packages/mte`.
- Tests: registry role matrix, phase transition table, dispatch record lifecycle, each hook's
  allow/deny/fail-open cases, memory migration; port the MCP server tests to the SDK's in-memory
  transport; extend `e2e/flow` to assert `set_phase` calls and a structured verdict.
- Bump version sites to 0.9.0 and `REQUIRED_MTE_VERSION` in the plugin worker.
