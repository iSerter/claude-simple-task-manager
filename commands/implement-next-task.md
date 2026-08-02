---
description: Plan and implement the next task in the queue, then mark it completed
argument-hint: "[--id 03] [--no-plan] [--commit]"
---

Implement the next task, with me watching. Arguments (all optional): $ARGUMENTS

- `--id <id|number>` → implement this task instead of whatever the queue picks.
- `--no-plan` → skip the planning step and implement directly. Only when the user asks.
- `--commit` → commit the work when it lands. **Without this flag, do not commit anything.**

For the unattended equivalent — no planning gate, disposable worktree, runs from a scheduler — use
`/simple-task-manager:autopilot` instead.

### 1. Pick the task

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs pick --json
```

Add `--id <id>` to target a specific one. Exit code 3 means nothing is eligible — report the `reason`
it gives and stop. Do not invent work. If the output lists `placeholders`, the document was never
written: say so and stop.

### 2. Read it, then claim it

Read the whole task document and every file its Context section names, then:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs set <id> in_progress
```

### 3. Plan, unless `--no-plan`

Call `EnterPlanMode`, research the codebase against the task's Context and Steps, and write the plan.
Call `ExitPlanMode` to get approval. **Do not write any implementation code before the user
approves.** If planning shows the task is wrong — the problem no longer exists, the steps are stale,
or it is really two tasks — say so in the plan rather than implementing it anyway.

### 4. Implement

Follow `${CLAUDE_PLUGIN_ROOT}/prompts/implement-task.md` — read it and do what it says. That file is
the shared definition of this step; do not substitute your own procedure for it.

### 5. Verify and close out

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs finish <id>
```

This runs the task's own Acceptance command, sets the status from the real exit code, and appends the
blocker to Notes if it failed. **Report its actual output.** Do not set the status by hand — `finish`
owns it, so the interactive and unattended paths agree on what "done" means.

Pass `--commit` through to `finish` when the user asked for a commit: it makes one commit containing
the implementation and the `tasks/` changes together. If the current branch is the default branch,
create a branch first.

### If `finish` reports blocked

Exit code 3 means the Acceptance command failed. Do not paper over it:

1. Show the user the real failing output that `finish` printed.
2. Say which of the two it is — the implementation is wrong, or the Acceptance command itself is
   wrong for this environment (a missing dependency, a path that moved). The fix is different.
3. Offer to fix the implementation and re-run `finish`. **Never edit the Acceptance section to make
   it pass**, and never run `tasks.mjs set <id> completed` to override it — that is the one action
   that turns a verified queue into an unverified one.
4. If it genuinely cannot be finished now, leave it `blocked`: the blocker is already in Notes, and
   the task returns to the queue with `tasks.mjs set <id> pending` once it is unblocked.

If the work turned up something worth doing later, offer to write it as a new task — do not silently
expand this one's scope.
