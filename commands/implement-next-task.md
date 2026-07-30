---
description: Plan and implement the next task in the queue, then mark it completed
argument-hint: "[--id 03] [--no-plan] [--commit]"
---

Implement the next task. Arguments (all optional): $ARGUMENTS

- `--id <id|number>` → implement this task instead of whatever `next` picks.
- `--no-plan` → skip the planning step and implement directly. Only when the user asks.
- `--commit` → commit the work when it lands. **Without this flag, do not commit anything.**

Use the `simple-tasks-management` skill for every status change. Procedure:

### 1. Pick the task

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs next --json
```

Exit code 3 means nothing is eligible — report why (empty queue, or everything blocked / waiting on
an unfinished dependency) and stop. Do not invent work. With `--id`, use
`node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs list --all --json` to resolve it instead.

### 2. Read it

Read the whole task document. Its Context section names the files to open — open them. If the
document is still full of template placeholders, stop and tell the user it needs writing first.

### 3. Claim it

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs set <id> in_progress
```

### 4. Plan, unless `--no-plan`

Call `EnterPlanMode`, then research the codebase against the task's Context and Steps and write a
plan to the plan file. Call `ExitPlanMode` to get approval. **Do not write any implementation code
before the user approves.**

(This is the plugin's equivalent of running `/plan @tasks/<document>` — a slash command cannot invoke
another slash command, so the planning step is entered directly instead.)

If planning shows the task is wrong — the problem no longer exists, the steps are based on stale
assumptions, or it is really two tasks — say so in the plan rather than implementing it anyway.

### 5. Implement

Work through the task's Steps. Follow the surrounding code's conventions, not the task's phrasing,
where they conflict.

### 6. Verify

Run the exact command in the task's Acceptance section and check each assertion. **Report the real
output**, including failures. Do not mark a task completed on the strength of "it should work".

### 7. Close it out

- Everything passed → `node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs set <id> completed`
- Could not finish → `set <id> blocked`, and append to the document's Notes section what is blocking
  and what would unblock it.

If the work turned up something worth doing later, offer to write it as a new task — do not silently
expand this one's scope.

### 8. Commit — only with `--commit`

One commit containing the implementation and the `tasks/` changes together, with the task id and
title in the message. If the current branch is the default branch, create a branch first.
