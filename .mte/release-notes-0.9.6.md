# MTE Flow 0.9.6

## Pick the explorer model

- **Panel:** `Advanced: workers` has an `Explorer` selector. It sets the model of the explorer subagents a Claude orchestrator starts in phase 1. It lists Claude's models and is hidden when another harness orchestrates.
- **Default:** unchanged, Sonnet. Leaving the selector on `Sonnet (default)` keeps it.
- **Engine:** `mte install --explorer-model <id>` writes the model into `.claude/agents/mte-explorer.md`. A plain `mte install` restores Sonnet.
- **Setting:** `explorerModel` seeds the selector.

## Not verified

Covered by tests. The panel was not opened and no run was started with a non-default explorer model.

Version sites are aligned at **0.9.6**.
