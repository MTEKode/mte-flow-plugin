# MTE Flow 0.9.3

## Pick the workspace the run happens in

The panel followed the workspace Orca reports as focused. With a chat on another machine in front, that could still be a workspace of this machine, so agents, models and the run itself stayed local.

- **New picker** above the `Workspace:` line: `follow the focused one` (default, as before) or any workspace of this machine or of a paired Orca server.
- **A pick wins:** agents and models are then read from that workspace's machine (its `~/.mte/models.json` ids included), and Start run, Install and the claim check use it. The pick lasts until the plugin reloads.
- **Not verified:** covered by tests only; not run from a second machine. If a paired server's workspaces are missing from the picker, Orca is not listing them to the plugin (`orca worktree list --environment <id>`).

Engine unchanged from 0.9.0. Version sites are aligned at **0.9.3**.
