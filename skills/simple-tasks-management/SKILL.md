---
name: simple-tasks-management
description: Manage a project's markdown task queue in tasks/ — numbered task documents plus a derived index.json. Use when the user wants to write something down for later ("add a task to…", "create a task for…", "note this down", "we should do X at some point", "put that on the list"), asks what to work on next, asks for the task list or status, marks a task done or blocked, wants new task documents picked up (sync), or wants finished tasks cleared out. Also use before implementing anything that lives in tasks/.
---

# Simple Tasks Management

A task queue that is just markdown files. `tasks/NN-slug.md` documents hold the work;
`tasks/index.json` is a derived summary; `tasks/archive/` holds what is finished.

## Start here

| The user wants | Do this |
|---|---|
| to write something down for later | `new --title "..."`, then **write the body** — see [Creating a task](#creating-a-task) |
| to know what to work on next | `next` |
| the list, or the status of things | `list` (add `--status blocked` or `--all` as asked) |
| a task marked done, blocked, cancelled | `set <id> <status>` — see [Status transitions](#status-transitions) |
| documents they added by hand picked up | `sync` |
| finished tasks tidied away | `clear --dry-run` first, then `clear` |
| something done *now*, and it is small | just do it — do not write a task for a one-line fix |

Everything runs through one script:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs <command> [--dir tasks] [--json]
```

If `tasks/` does not exist yet, run `init` before anything else. Add `--json` when you need to parse
the result rather than show it.

## The contract

**The task document's frontmatter is the source of truth. `index.json` is derived from it.**

- Never hand-edit `index.json` — every write goes through the script below. It re-derives the whole
  index from the documents on every command, so a hand edit is silently discarded on the next run.
- Never hand-edit a document's `status` either. `set` writes it to both places.
- Everything below the frontmatter is yours to write and edit freely.
- Deleting `index.json` is safe: `sync` rebuilds it.

## The full command reference

Run from the project root. No install step, no dependencies — Node 18+ only.

| Command | Does |
|---|---|
| `init` | Create `tasks/`, `tasks/archive/` and an empty index. Idempotent. |
| `sync` | Rebuild the index from the documents. Adopts hand-written files, reports drift. |
| `list [--status pending] [--all]` | Show the queue. `--all` includes archived. |
| `next [--skip a,b]` | The task to work on next. Exit code 3 when there is nothing eligible. |
| `new --title "..." [--priority P1] [--tags a,b] [--depends-on 01-foo] [--force]` | Create the next numbered document from the template. |
| `set <id\|number> <status>` | Change status in the document *and* the index. |
| `clear [--dry-run] [--include-cancelled] [--delete]` | Archive finished documents. |
| `validate` | Report drift, duplicate numbers, unknown or circular dependencies. |

`--dir` (or `SIMPLE_TASKS_DIR`) points at a different folder; default is `tasks`. Run from a
subdirectory, the commands use the queue at the repository root instead of creating one where you
are; only `init` makes a queue in the current directory.

`new` refuses a `--depends-on` id that does not exist, because a task waiting on a nonexistent id is
never eligible and would stall silently. Pass `--force` only when the dependency is a task you are
about to write.

Reading the queue never modifies it: `list`, `next` and `sync` rewrite `index.json` only when the
derived queue actually changed, so asking a question leaves `git status` clean.

## Frontmatter fields

```yaml
---
id: 01-add-auth-middleware   # always matches the filename; set by the script
title: Add auth middleware
status: pending              # pending | in_progress | blocked | completed | cancelled
priority: P2                 # P0 | P1 | P2 | P3
tags: [backend, auth]
dependsOn: [00-set-up-db]    # ids that must finish first
created: 2026-07-30
---
```

## Creating a task

1. `new --title "<imperative title>"` — this allocates the number, writes the file from the
   template, and updates the index. It prints the path.
2. **Open that file and write the body.** The template ships placeholders in braces; a document left
   with placeholders in it is not a task. Replace every section or delete the ones that genuinely do
   not apply.
3. Report the path back to the user.

Rules for the body:

- **One task, one outcome.** If the Outcome section needs the word "and", it is two tasks.
- **Acceptance must be checkable by someone who was not in this conversation.** Name the command to
  run and what it should print. "Works correctly" is not acceptance.
- **Cite real paths.** Grep for the choke point before writing Context; `path:line` beats prose.
  A task that sends the implementer to the wrong file costs more than no task at all.
- **Capture what would otherwise be lost.** The constraint the user mentioned in passing, the
  approach already rejected, the reason the obvious fix is wrong — that context is the whole value
  of writing it down.
- **Keep it under ~120 lines.** Longer means it is two tasks.
- Set `dependsOn` when order genuinely matters. `next` will not hand out a task whose dependencies
  are unfinished, so a wrong dependency stalls the queue.

## Picking up new documents

`sync` scans `tasks/*.md` and `tasks/archive/*.md`. Files named `NN-slug.md` are picked up; anything
else is reported as ignored, not silently skipped. A file without frontmatter is **adopted** — the
script writes frontmatter for it, taking the title from the first `#` heading and defaulting the
status to `pending`. Tell the user which files were adopted so they can correct the defaults.

## Status transitions

`pending → in_progress → completed` is the normal path, always via `set`.

- `in_progress` — set it when you actually start, so an interrupted session resumes the same task.
  `next` returns in-progress work ahead of anything else.
- `blocked` — allowed only when you also append the blocker to the document's Notes section: what
  is blocking, and what would unblock it.
- `cancelled` — allowed only when you also append a one-line reason to the document. Cancelled tasks
  count as satisfied dependencies, so they never stall the queue.

## Ordering

`next` returns in-progress work first, then the highest priority (P0 before P3), then the lowest
number — and skips anything whose `dependsOn` are unfinished. Renumbering documents to reorder the
queue is the wrong tool; change `priority` instead.

## Clearing

`clear` moves `completed` documents into `tasks/archive/` and keeps their index entries, so the
history survives. Run `--dry-run` first and show the user what will move.

`--delete` removes the documents instead. Because the index is derived from the documents, their
index entries disappear with them — git history becomes the only record. Only pass it when the user
explicitly asks to delete, and say what it costs before you do.

## Why the Acceptance section decides everything

Tasks in this queue can be implemented unattended: `scripts/autopilot.mjs` runs one in a disposable
worktree with nobody watching, and **verifies it by running the Acceptance command itself** rather
than believing the model. Three consequences for how you write a task, all of which apply even if
the user never runs autopilot:

- **A task with no runnable Acceptance command cannot be verified.** It still lands, but marked
  `model-only` — on the model's word alone. A real command is what turns the Acceptance section from
  documentation into a gate.
- **A document left full of template placeholders is marked `blocked` without being implemented**, so
  a half-written task quietly stalls instead of producing wrong work.
- **Unattended, the cost of a missing Acceptance command compounds.** A task landed on the model's
  word becomes the base of the next task, and the one after that, with nobody checking until morning.

Do not set a task's status by hand to "retry" something autopilot blocked — read the blocker it
appended to Notes, fix that, then `set <id> pending`.

For driving the runner itself — `status`, `pick`, `run`, `loop`, budgets, scheduling — use the
`/simple-task-manager:autopilot` command, and read `docs/autopilot.md` rather than guessing.

## When not to create a task

If the user wants something done now and it is a small change, just do it. A task document for a
one-line fix is overhead. Write a task when the work is deferred, when it needs context that would
otherwise be lost, or when the user asks for one.
