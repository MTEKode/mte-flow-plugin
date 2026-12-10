# MTE Flow 0.9.5

## A new workspace goes to the focused workspace's machine

- **Fixed:** with a paired server's workspace focused and `New workspace` ticked, the repo picker did not preselect that server's repo, so the run fell back to this machine. It now preselects the repo the focused workspace belongs to on its own server (or SSH host), and the harness and model lists follow it.
- **Fallback:** a start with no repo picked while a server workspace is focused creates the workspace on that server, or asks for a repo there. It never creates it locally.

## Not verified

Covered by tests. Not run from a second machine against a paired server.

Version sites are aligned at **0.9.5**.
