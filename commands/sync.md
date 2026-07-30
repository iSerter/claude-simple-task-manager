---
description: Scan tasks/ for new or changed task documents and rebuild index.json
argument-hint: "[--dir tasks]"
---

Sync the task index. Extra arguments: $ARGUMENTS

Run:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs sync
```

Then report what changed — added, updated, removed, adopted, ignored — using the
`simple-tasks-management` skill's conventions.

Call out two things explicitly rather than letting them pass:

- **Adopted** documents had no frontmatter and got defaults written for them (`status: pending`,
  `priority: P2`). Show the user which ones, so they can correct the defaults.
- **Ignored** files are in `tasks/` but are not named `NN-slug.md`. If one looks like it was meant
  to be a task, say so and offer to rename it — do not rename anything on your own.

Finish with `validate` if sync reported anything unexpected.
