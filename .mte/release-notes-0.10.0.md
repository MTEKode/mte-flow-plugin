## MTE Flow 0.10.0

Workers now work in the planner's worktree, on the planner's branch.

**Behavior change**
- `mte dispatch` / `dispatch_worker` no longer create a child worktree for a coder. The coder runs in the planner's worktree and commits its own work on the current branch, so the code is where you run the app and no coder branch has to be merged.
- One live coder per worktree: a second coder dispatch on the same worktree is refused with exit code 4. Override with `--allow-busy-worktree` (tool: `allow_busy_worktree: true`). A reviewer can always start, so `request_qa` keeps working. Parallel coders only across different worktrees (for example a second repo).
- The dispatch record and the dispatch result carry `baseSha` / `base_sha` (HEAD when the worker started). The reviewer checks `base_sha..HEAD`, and `record_task` stores the coder's commit.
- `--worktree path:<dir>` still targets another worktree: another repo, or a child worktree the planner created itself with `orca worktree create` (wire it with `mte install --worker`).
- Removed: the `name` input of `dispatch_worker` and the `-- --name` handling of `mte dispatch` (they only named the created worktree).

**Playbook**
- Coder persona: commit on the current branch, stage by path (never `git add -A`), never push, never rewrite history, leave everything outside its Edit boundaries untouched, including pre-existing uncommitted changes.
- After three failed review rounds the planner reverts the task's commits with `git revert` (new commits, no history rewrite) before stopping.
- Trivial tasks: the planner commits on the current branch instead of a new one.

**Roles**
- Role checks were already identity based (planner claim vs. dispatch record). New tests cover a worker in the planner's worktree: denied `run-create`, `worker-start` and the planner-only tools; the planner keeps its own.
- Without the worker-worktree marker the MCP server lists every tool to a worker; the per-call role check rejects the planner ones.

Run `mte install` (or "Repair setup" in the panel) in each prepared repo to get the new playbook.
