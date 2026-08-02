# docs/tasks/

Design and review notes about **the plugin itself** — what to change in it and why.

This is not the task queue. `tasks/` at the root of a project is the live queue that `tasks.mjs`
manages; nothing here is read by any script, and nothing here has frontmatter or a status. These are
documents written to be read by a person before deciding what to build.

`docs/design/` is the neighbouring directory for reasoning that outlived its plan — why the runner is
built the way it is, and the measurements behind it.

| Document | What |
|---|---|
| [improve-the-plugin.md](improve-the-plugin.md) | Review of the plugin at `d7cfb73` and the plan that produced the 0.2.0 changes |
