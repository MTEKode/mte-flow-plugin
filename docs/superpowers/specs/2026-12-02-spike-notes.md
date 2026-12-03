# Spike notes: worker identity, receipts and SDK version

Status: PARTIAL. Steps 1-4 could not run (see "Blocker"). Steps 5, 6 and the CLI usage lines are recorded.

## Blocker (steps 1-4)

The spike session runs inside the `mte-flow-plugin` workspace, whose Claude PreToolUse hook (`mte guard --claude-hook`) resolves the workspace from the hook payload `cwd`, which is the session cwd (the plugin repo), not a `cd` done inside a Bash command. That repo has another planner claim (`mte planner show` there: session `4002c6e8-...`, claimed 2026-11-25). The fixture claim (`cc83f928-...`, equal to `ORCA_AGENT_SESSION_ID`) was valid in `~/orca/mte-e2e-fixture`, but every `orca orchestration run-create` was denied:

```
only the claimed MTE planner may run `run-create`; workers must not dispatch, use `orca orchestration ask` to ask the orchestrator (run `mte planner show` to see who holds the claim)
```

Working around the guard (indirect shell invocation) was deliberately not attempted. The spike must run from a session whose cwd is the fixture repo. The fixture planner claim was released afterwards.

## Verbatim usage lines

```
Usage: orca orchestration ask (--question <text> | --resume <message_id>) [--to <run:id>] [--run <run_id>] [--options <csv>] [--wait] [--timeout-ms <n>] [--from <handle>] [--retry-request <id>] [--json] [--full]
```

`ask --help` also lists an undocumented-in-usage flag `--dispatch-capability`.

```
Usage: orca orchestration send --subject <text> [--to <run:id|dispatch:id|bot:name|legacy_handle>] [--interrupt] [--chat <id|new> | --item <n> [--file <path>]...] [--on <server> | --on-client <computer>] [--run <run_id>] [--from <handle>] [--body <text> | --body-file <path|->] [--type <type>] [--priority <level>] [--thread-id <id>] [--payload <json>] [--task-id <id>] [--dispatch-id <id>] [--outcome <succeeded|failed>] [--files-modified <csv>] [--report-path <path>] [--phase <text>] [--retry-request <id>] [--json] [--full]
```

Also in `send --help`: `--dispatch-capability`; `worker_done` requires `--outcome`; types: status, dispatch, worker_done, merge_ready, escalation, handoff, decision_gate, question.

## Receipt of worker-start (step 1)

Not verified (blocked).

## ORCA_* variables in a worker (step 2)

Not verified for a worker. Observed only in this (coordinator) session: `ORCA_AGENT_SESSION_ID` is set and equals the planner claim session id.

## .mcp.json, settings.json, skills, MCP approval (step 3)

Not verified in a child worktree. In the fixture after `mte install` (the main workspace): `.claude/settings.json` (guard `PreToolUse` Bash hook `mte guard --claude-hook`, `Stop` hook `mte phase --claude-hook`), `.claude/skills/`, `.mcp.json` and `.gitignore` exist (untracked). MCP approval prompt and pre-approval settings key: not observed.

## `orca worktree create` receipt (step 4)

Not verified (blocked).

## MCP SDK version (step 5)

```
$ npm view @modelcontextprotocol/server version peerDependencies peerDependenciesMeta
2.4.0
```

The package exists. No `peerDependencies` or `peerDependenciesMeta` are printed, so there is no `@opentelemetry/api` peer to mark optional. Its dependencies: `{ zod: '^4.2.0', '@modelcontextprotocol/core': '2.4.0' }`. Pin `@modelcontextprotocol/server@2.4.0`. For reference, `@modelcontextprotocol/sdk` latest is 1.32.2 (fallback, not needed). Import paths were not inspected.

## agy (step 6)

`agy` is at `/Users/marcos/.local/bin/agy`; `agy --help` works non-interactively (print mode `-p`, `--settings`, `--add-dir`...). Whether it lists the tools of a project `.mcp.json` server: not verified (no repo with a working server was run; would need a model call).

## Decision

Rule: if the receipt or env exposes a worker identity before the worker's first tool call, `dispatch_id` becomes optional and binds by identity at dispatch time; otherwise it stays required.

No evidence was gathered (steps 1-2 blocked), so the rule's condition is not shown: `dispatch_id` STAYS REQUIRED as planned. Re-run steps 1-4 from a session in the fixture repo to revisit.

## Addendum — read-only evidence gathered by the controller (steps 1–4 could not run)

The live spike was blocked: this repo holds a planner claim from a closed session
(`orca agent show` reports `places: []`), so the guard denied `run-create`. Not worked around.
Evidence below comes from read-only commands against past dispatches.

### Dispatch and worker shape (`orca orchestration worker-show --dispatch <id> --json --full`)

```json
{ "ok": true, "result": {
  "dispatch": { "id": "ctx_…", "runId": "run_…", "taskId": "task_…", "assigneeHandle": "structworker_<uuid>", "status": "completed" },
  "worker": { "dispatchId": "ctx_…", "state": "succeeded", "worktreeId": "<repoId>::<abs path>", "agentTerminalHandle": "structworker_<uuid>",
    "effects": [ { "kind": "terminal", "role": "agent", "id": "structworker_<uuid>", "sessionId": "<uuid>", "surface": "background" } ] } } }
```

`worker-list --json` rows: `{ dispatchId, taskId, state, liveness, terminal, terminalState, workspace, host }`.
Dispatch ids look like `ctx_c975c7a93b9b`, task ids `task_…`, run ids `run_…`.

### Worktree shape (`orca worktree current --json`)

`result.worktree.path` is the absolute path; `result.worktree.id` is `<repoId>::<path>`.

### Rulings for later tasks

- `worker-start --json` receipt was not observed. Read the dispatch id from the first present of
  `result.dispatch.id`, `result.dispatchId`, `result.worker.dispatchId`; fail with the raw stdout otherwise.
- After `worker-start`, call `worker-show --dispatch <id> --json --full` and store
  `identity = { sessionId: <terminal effect sessionId>, terminalHandle: <agentTerminalHandle> }` in the
  dispatch record when present (best effort). Whether the worker's env carries the same values is unverified.
- `orca worktree create --json`: read the path from `result.worktree.path`.
- A `new-child` worktree is a plain `git worktree add`: untracked `.mcp.json` / `.claude/settings.json`
  are absent there, so `mte install --worker` is required.
- Project MCP approval inside a worker was not observed. `mte install --worker` writes
  `.claude/settings.local.json` with `enabledMcpjsonServers: ["mte"]` (merged); verify in the e2e run.
- SDK: pin `@modelcontextprotocol/server` `2.4.0` (no peer dependencies).

## Decision (updated)

`dispatch_id` stays required on worker tools. Identity is also bound at dispatch time when
`worker-show` exposes it, so the worker Stop hook can work before the worker's first tool call.
