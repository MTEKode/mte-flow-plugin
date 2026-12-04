# MTE Flow 0.9.2

## A focused workspace on a paired server is no longer mistaken for a local one

With a workspace of a paired Orca server focused, the panel could pick a workspace of this machine that only shared its name and branch (two checkouts called `main`). The panel then showed this machine's agents and models, and a run would have started here.

- **Now:** the focused workspace is matched by id first, on this machine and then on the paired servers. Name and branch are only a last resort, and never for an id that names another host.
- **How to tell:** the `Workspace:` line shows the path on the other machine with `(on <host>)`, and the Orchestrator label reads `Agents and models from <host>`.
- **Not verified:** checked with tests only. It has not been run from a second machine against a paired server.

Engine unchanged from 0.9.0. Version sites are aligned at **0.9.2**.
