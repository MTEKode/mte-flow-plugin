# MTE Flow 0.9.0

## Tool engine: one MCP server, tools per role

`mte` now serves one MCP server, `mte mcp` (`mte memory` still starts it), built on `@modelcontextprotocol/server` 2.4.0.

- **First runtime dependency:** the package had none before. The dev path needs `npm install` in `packages/mte`.
- **Tools per role:** the planner lists the nine memory tools plus `set_phase`, `reopen_brainstorming`, `dispatch_worker`, `message_worker` and `answer_worker`. A coder's child worktree lists only the worker tools; any other worktree lists every tool. Every call is checked against the caller's role, so a tool outside it is refused.

## Breaking for existing setups

- **New tool prefix:** tools are now `mcp__mte__*`, not `mcp__mte-memory__*`. Permission allow rules that name the old prefix must be updated.
- **`.mcp.json` is rewritten:** `mte install` writes the `mte` entry and removes the generated `mte-memory` one.

## Phases and interactive workers

- **Phase tools:** `set_phase` moves the run between phases 1-8; `reopen_brainstorming` steps back from phase 3 to 2 with a note.
- **Workers talk back:** the planner uses `dispatch_worker`, `message_worker` and `answer_worker`. Workers use `ask_planner`, `request_qa` (coder), `report_verdict` (validator, QA) and `finish` (explorer, coder, aux).
- **Roles:** dispatch roles are `explorer|coder|validator|qa|aux`.
- **Coder worktrees:** `mte dispatch` creates the coder's child worktree and wires it with `mte install --worker`.
- **No MCP:** the text verdict line remains the fallback.

## Claude-only additions

- **AskUserQuestion** is denied to the planner outside phase 3.
- **Worker Stop hook** (`mte worker-stop --claude-hook`) blocks a worker once until it calls `finish` or `report_verdict`.
- **SessionStart hook** (`mte status --claude-hook`) restores the phase and the latest checkpoint after compact or resume.
- **`mte status`** is injected into the skill as the run's current state.
- **`mte-explorer` subagent** for the read-only phase-1 exploration.
- Other harnesses rely on the tools and the playbook.

## Memory moved

The memory database now lives at `<main repo>/.local/mte/memory.db` and is ignored through `.git/info/exclude`. It is copied once from `.git/mte/memory.db`, which is left in place.

## Models from the run's host

`mte models` prints the ids of `~/.mte/models.json`. The panel runs it in an Orca terminal on the other machine, so the model list reflects the host where the run happens. This needs mte >= 0.9.0 there. A New workspace on a paired server with no workspace yet still shows the built-in list.

## Verified live, and not

One real end-to-end run passed on a fixture repo: the eight phases through `set_phase`, a real coder and validator dispatch (dispatch id read from Orca's receipt), `finish`, a stored `report_verdict`, the memory database in `.local/mte/` and the draft PR.

Not exercised live yet:

- `ask_planner`, `request_qa`, `message_worker`, `answer_worker` and `reopen_brainstorming` (covered by tests against a fake Orca only).
- The remote model list from a second machine.
- Whether `antigravity` loads `.mcp.json`.

Version sites are aligned at **0.9.0**.
