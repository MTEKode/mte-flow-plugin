# MTE Flow 0.9.4

## Any installed harness, with Orca's own model catalog

- **Harnesses:** the Orchestrator, Coder and QA selectors list every agent Orca reports as installed on the run's machine, not only `claude` and `antigravity`.
- **Models and efforts:** they come from `orca agent models --agent <id>` on that same machine, so each harness shows its real models and each model the efforts it takes. A harness that takes no `--model` shows only `Default model`.
- **Only Claude is fully wired:** `mte install` sets up hooks, the explorer subagent and the project MCP entry for Claude Code. Other harnesses can be picked but rely on the playbook; none besides `claude` was run in this release.

## The model router is gone

- **Removed:** `~/.mte/models.json`, the `mte models` command, the terminal that read it on another machine, and the grouping of models by provider prefix with its icons.
- **Still possible:** typing a model id Orca does not list. A stored choice that is no longer listed stays selected until you change it.
- **Efforts:** the plugin no longer keeps its own table. An effort is sent whenever one is picked with a model.

## Not verified

Covered by tests and by reading `orca agent models` on one machine. Not run from a second machine against a paired server.

Version sites are aligned at **0.9.4**.
