# MTE Flow 0.9.8

## Less ceremony for current Claude models

Playbook and skill text only; no engine code changed.

- **Exploration:** the planner explores by itself by default. It dispatches explorers (up to 3, each with its own area) only when the goal covers independent areas or the reading would fill its context. Before, `standard` and `large` runs always started 3 explorers on the same goal.
- **QA rounds:** from the second round on, Validator and QA check only the new diff and whether each earlier finding is resolved, without repeating findings. After three failed rounds the planner stops and rethinks the approach with the user.
- **Escalation:** after two failed rounds the coder is first re-dispatched at `effort: high` on the same model; a stronger model comes after that.
- **Worker approvals:** the rule now names the actions that need the user (deploy, publish, creating or commenting issues and PRs, sending messages). Installing dependencies and reading from the network are routine.
- **Workers no longer read the playbook:** their task spec already carries their persona.
- **Fixed, docs:** the playbook lists the 8→1 phase move the engine already allowed.

## Not verified

Covered by the asset tests only. No run was started with the new text, so its effect on cost and on QA rounds is not measured.

Version sites are aligned at **0.9.8**.
