# MTE Flow 0.9.9

## One reviewer per task, and the planner does trivial tasks itself

Playbook and skill text only; no engine code changed.

- **Changed, phase 6:** each finished task is checked by one Reviewer (`role: qa`) that runs the checks and audits every acceptance check against the spec. It replaces the separate Validator and QA workers, which checked the same acceptance checks twice. The Reviewer runs on the QA pin.
- **Changed, phase 5:** on a `trivial` run (1-2 files, no new contract, no ambiguity) the planner implements the change itself on a new branch of its worktree, and the Reviewer checks it there. Every other size still dispatches a Coder.
- **Compatibility:** the engine still accepts `--role validator`; the playbook no longer uses it. The text fallback verdict is `VALIDATION_PASSED` / `VALIDATION_FAILED`.
- **e2e:** the flow check accepts a run with no coder dispatch and requires a reviewer dispatch after the spec.

## Not verified

Covered by the asset tests and the e2e checker's unit tests. No run was started with the new text, so its effect on cost and on review quality is not measured.

Version sites are aligned at **0.9.9**.
