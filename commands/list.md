---
description: Show the current task queue and what is up next
argument-hint: "[--status pending] [--all]"
---

Show the task queue. Extra arguments: $ARGUMENTS

Run:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs list
```

(`list` syncs first, so the output is always current. Pass through any `--status` / `--all` the
user gave; `--all` includes archived tasks.)

Then summarise for the user: the counts by status, which task `next` would hand out, and anything
that is `blocked` or waiting on an unfinished dependency. If the queue is empty, say so plainly and
offer to create a task rather than listing nothing.
