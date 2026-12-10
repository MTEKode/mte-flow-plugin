# MTE Flow 0.9.7

## Every installed harness is usable

- **Fixed, pins:** a Coder or QA harness left on `Default model` was not pinned at all, so workers did not run on the picked harness. The agent is now always pinned (`mte pin set --agent <a>`, the model is optional) and replaces a pin left by an earlier run.
- **Changed:** QA with no model now runs the QA agent on its default model. It no longer falls back to the coder pin.
- **Muse models:** Orca cannot list them, so the panel asks Muse itself (`muse exec --list-models`) on this machine, with Muse's effort tiers. Without a Muse login the panel shows Muse's own message. A paired server's Muse lists nothing yet.
- **Devin:** Orca starts Devin without `--model`. The panel says so; Devin runs on the model set in Devin itself.
- **Icons:** Muse, Devin and OpenCode.

## Not verified

Covered by tests. The panel was not opened, Muse was not logged in on the test machine, and no run was started with Muse, Devin or OpenCode.

Version sites are aligned at **0.9.7**.
