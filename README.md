# simple-task-manager

A Claude Code plugin for a task queue that is just markdown files.

Numbered task documents live in `tasks/`, a derived `tasks/index.json` tracks status, and finished
work moves to `tasks/archive/`. No tracker, no database, no network — the queue is in your repo and
diffs like everything else.

```
tasks/
├── 01-add-auth-middleware.md
├── 02-fix-login-redirect.md
├── index.json
└── archive/
    └── 00-set-up-db.md
```

## Install

For development, from a checkout of this repo:

```sh
claude --plugin-dir /path/to/claude-simple-task-manager
```

Or as a marketplace:

```
/plugin marketplace add /path/to/claude-simple-task-manager
/plugin install simple-task-manager
```

Requires Node 18+ (already present if you run Claude Code). No npm install.

## Commands

| Command | Does |
|---|---|
| `/simple-task-manager:new-task <description>` | Write a new numbered task document and fill in its body |
| `/simple-task-manager:list` | Show the queue and what is up next |
| `/simple-task-manager:sync` | Pick up task documents added or edited by hand |
| `/simple-task-manager:implement-next-task` | Plan the next task, get approval, implement it, mark it done |
| `/simple-task-manager:autopilot` | Drive the unattended runner: status, digest, a single run, scheduling |
| `/simple-task-manager:clear` | Archive completed documents into `tasks/archive/` |

You do not have to use the commands. The `simple-tasks-management` skill triggers on intent — "add a
task to rotate the API keys", "what should I work on next", "mark that one done" — and Claude picks
up the same machinery.

### `implement-next-task`

Takes the next eligible task, enters plan mode against it, and waits for you to approve the plan
before writing any code. Then it implements, runs the task's own Acceptance command, reports the real
output, and sets the status to `completed` — or to `blocked`, with the blocker appended to the
document.

- `--id 03` — implement a specific task instead of the next one
- `--no-plan` — skip planning and implement directly
- `--commit` — commit the work; without it, nothing is committed

## Autopilot

The same work with nobody watching. `scripts/autopilot.mjs` takes one task, implements it with a
headless Claude Code run **in a disposable git worktree**, verifies it against the task's own
Acceptance command, and fast-forwards the result onto your branch.

```sh
cd your-project
node /path/to/simple-task-manager/scripts/autopilot.mjs loop --until 07:30   # the whole queue, overnight
node /path/to/simple-task-manager/scripts/autopilot.mjs run                  # just the next task
node /path/to/simple-task-manager/scripts/autopilot.mjs install-launchd --interval 5400
```

`loop` is the one to leave running. It works through task after task until the queue is drained,
skipping past anything that blocks rather than stopping, keeps the Mac awake while it does, and
prints a summary when it stops. No cron, no LaunchAgent, nothing to uninstall.

Because the work happens in a worktree, your checkout is never the working directory: it runs with
your uncommitted changes present, and you can keep editing while it goes. A failed attempt is deleted
with the worktree — only the `blocked` status and the reason reach your branch. An empty queue exits
immediately without spawning anything.

Verification is not the model's word for it: the runner extracts the fenced command under
`## Acceptance` and runs it itself, and nothing lands unless it exits 0.

Read `.autopilot/DIGEST.md` when you get back. Full guide: [docs/autopilot.md](docs/autopilot.md).

## The data model

**Task documents are the source of truth. `index.json` is derived from their frontmatter.**

Delete the index and run sync — it rebuilds exactly. That is the invariant the whole plugin is built
around, and it is why nothing ever hand-edits the index.

```yaml
---
id: 01-add-auth-middleware   # always matches the filename
title: Add auth middleware
status: pending              # pending | in_progress | blocked | completed | cancelled
priority: P2                 # P0 | P1 | P2 | P3
tags: [backend, auth]
dependsOn: [00-set-up-db]    # ids that must finish first
created: 2026-07-30
---
```

The body follows the bundled template: **Problem**, **Outcome**, **Context** (with real `path:line`
citations), **Steps**, **Acceptance** (a command anyone can run to check it landed), **Notes**.

### Ordering

`next` returns in-progress work first, then the highest priority, then the lowest number — and never
hands out a task whose `dependsOn` are unfinished. To reorder the queue, change `priority`; do not
renumber documents.

### Dropping in a document by hand

Write `tasks/07-whatever.md` yourself and run sync. If it has no frontmatter, sync **adopts** it —
writing frontmatter with the title taken from the first `#` heading and status defaulting to
`pending`. Files not named `NN-slug.md` are reported as ignored rather than silently skipped.

## The script

Everything the skill and commands do runs through one zero-dependency script, which you can also use
directly:

```sh
node scripts/tasks.mjs init
node scripts/tasks.mjs new --title "Add auth middleware" --priority P1 --tags backend,auth
node scripts/tasks.mjs sync
node scripts/tasks.mjs list [--status pending] [--all]
node scripts/tasks.mjs next            # exit 3 when nothing is eligible
node scripts/tasks.mjs set 01 completed
node scripts/tasks.mjs clear [--dry-run] [--include-cancelled] [--delete]
node scripts/tasks.mjs validate        # exit 2 on drift, duplicate numbers, dependency cycles
```

`--json` on any command gives machine-readable output. `--dir` (or `SIMPLE_TASKS_DIR`) points at a
folder other than `tasks`.

`clear --delete` removes the documents rather than archiving them; since the index is derived, their
entries go too, and git history becomes the only record.

## License

MIT
