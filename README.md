# simple-task-manager

I built this because [claude-task-master](https://github.com/eyaltoledano/claude-task-master) became
too bloated for the way I actually work. I wanted a task manager that is simple and effective, that I
can drop into any of my projects and handle basic task management without adding unnecessary 2000+ lines to my context window.

It is a task queue that is just markdown files. Numbered task documents live in `tasks/`, a derived
`tasks/index.json` tracks status, and finished work moves to `tasks/archive/`. No tracker, no
database, no network, no remote MCP server, no install step — the queue is in your repo and diffs like
everything else.

```
tasks/
├── 01-add-auth-middleware.md
├── 02-fix-login-redirect.md
├── index.json
└── archive/
    └── 00-set-up-db.md
```

## Install

```
/plugin marketplace add https://github.com/iSerter/claude-simple-task-manager
/plugin install simple-task-manager
```

Requires Node 18+ (already present if you run Claude Code). No npm install, no dependencies.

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

A session opening in a repo that has open tasks gets one line of context, and nothing at all in a
repo that does not:

```
simple-task-manager: 4 pending, 1 blocked in tasks/ · next: 03-fix-login-redirect (P1)
```

Set `"sessionContext": false` in `.autopilot.json` to turn that off.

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
node /path/to/simple-task-manager/scripts/autopilot.mjs install-launchd --interval 5400   # macOS
node /path/to/simple-task-manager/scripts/autopilot.mjs install-systemd --interval 5400   # Linux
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

Spend is uncapped by default — a dollar cap truncates a task mid-edit rather than stopping it, and a
truncated run lands as blocked with its work thrown away. Hitting Claude's 5-hour session limit is a
pause, not a failure: `loop` waits for the window to reopen and takes the same task again.

Commits are conventional commits, so a repo with commitlint in a `commit-msg` hook accepts them — and
if a hook rejects one anyway, the worktree is left standing with the work in it rather than deleted.

Read `.autopilot/DIGEST.md` when you get back. Full guide: [docs/autopilot.md](docs/autopilot.md).

## Reliability

This plugin is meant to be installed once and used across many repos, some of them unattended
overnight. That is a higher bar than "works on my machine", so these are the properties it holds to,
and how each one is checked.

| Property | How it is enforced |
|---|---|
| **Documents are the source of truth** | `index.json` is derived on every command. Delete it and `sync` rebuilds it exactly — there is a test that asserts the rebuild is identical. |
| **Reading never writes** | `list`, `next` and `sync` rewrite `index.json` only when the derived queue actually changed. Asking a question leaves `git status` clean. |
| **Writes are atomic** | Every write goes to a sibling temp file and is renamed into place, so a process killed mid-write cannot leave a truncated document or index. |
| **A corrupt index is recoverable** | It is derived, so an unreadable `index.json` is a warning and a rebuild, never a hard failure that blocks every command. |
| **Concurrent writers are serialized** | A directory lock around the read-modify-write, with a stale-lock reclaim. Failing to take it warns and proceeds — a queue that cannot be edited is worse than a rare interleave. |
| **Nothing lands unverified** | The runner extracts the Acceptance command and runs it itself. A `completed` claim from the model with a failing command is recorded as `blocked`. |
| **A misconfiguration is loud** | A malformed or unknown-key `.autopilot.json` fails preflight instead of silently reverting to defaults. |
| **Unattended runs terminate** | Each task is attempted at most once per session, so a loop cannot spin on a task that keeps looking eligible. |
| **Finished work is never thrown away** | A commit a repo hook rejects leaves the worktree and its branch standing, with the hook's output as the reason. The next run refuses to reuse that worktree rather than deleting it. |
| **A spent usage window is a pause** | A rate-limited run writes no status, no note and no commit. The loop waits for the reset and retries the same task from a clean base. |

Verified by 210+ tests on `node:test` — no test framework, no dependencies — covering the frontmatter
round-trip, queue ordering, and the full runner lifecycle against a stub `claude` on `PATH`. CI runs
them on Node 18, 20 and 22, on Linux and macOS, and fails the build if a dependency is ever added.

```sh
npm test          # everything
npm run test:unit # no subprocess-heavy integration tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) if you are changing it.

**Support matrix.** macOS is first-class. Linux is supported, with `install-systemd` for scheduling
and no `caffeinate` equivalent. Windows is not supported — Acceptance commands run through `/bin/sh`
— but WSL works.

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

Adoption rewrites the document, so it is careful not to change what a value means: `title: Fix the
#1 bug` keeps its `#1`, while `status: pending  # was blocked` still drops the comment.

## The script

Everything the skill and commands do runs through one zero-dependency script, which you can also use
directly:

```sh
node scripts/tasks.mjs init
node scripts/tasks.mjs new --title "Add auth middleware" --priority P1 --tags backend,auth
node scripts/tasks.mjs sync
node scripts/tasks.mjs list [--status pending] [--all]
node scripts/tasks.mjs next [--skip 01-foo]   # exit 3 when nothing is eligible
node scripts/tasks.mjs set 01 completed
node scripts/tasks.mjs clear [--dry-run] [--include-cancelled] [--delete]
node scripts/tasks.mjs validate        # exit 2 on drift, duplicate numbers, dependency cycles
```

`--json` on any command gives machine-readable output. `--dir` (or `SIMPLE_TASKS_DIR`) points at a
folder other than `tasks`.

The queue belongs to the project, not to the directory you happen to be in: run from a subdirectory
and the commands find the queue at the repository root rather than starting a second one beside you.
`init` is the exception — it always creates the queue where you run it, which is how a monorepo
package opts into a queue of its own.

`new` refuses a `--depends-on` id that does not exist, because a task waiting on a nonexistent id is
never eligible and would stall the queue silently; `--force` overrides it.

`clear --delete` removes the documents rather than archiving them; since the index is derived, their
entries go too, and git history becomes the only record.

## Why there is no MCP server

An MCP server's tool definitions load into the context of every session in every repo where the
plugin is installed, used or not. Slash commands and skills load on demand. Shipping one would mean
paying tokens in a dozen repos for a queue that is empty in ten of them — which is a fair description
of what I was trying to get away from. Every command already takes `--json`, which answers the only
real argument for it.

If you need a non-Claude-Code client to read the queue, that is the case where MCP is the right tool,
and it belongs behind an opt-in config key rather than as the default interface.

## License

MIT
