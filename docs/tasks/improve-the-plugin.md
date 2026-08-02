# Improving simple-task-manager

> **Status: implemented in 0.2.0.** All five phases landed. Two defects not in the original review
> were found *by* the new test suite while it was being written, and are recorded as F10 and F11
> below. See [What changed during implementation](#what-changed-during-implementation) at the end.

A review of the plugin as it stands at `d7cfb73`, and a plan to get it to the bar it needs to meet:
**a plugin installed once and relied on across many repos.** That bar is different from "works on my
machine today" in one specific way — a regression here is not one broken project, it is every project
at once, discovered at 07:00 when a night of unattended work turns out to have been wrong.

Nothing in this plan adds a feature the plugin does not already imply. The reason this project exists
is that [claude-task-master](https://github.com/eyaltoledano/claude-task-master) grew until the
tooling cost more attention than the tasks did. Every item below is either a correctness fix, a way
to *prove* correctness, or documentation. Two invitations to bloat — an MCP server and a set of
subagents — are examined and declined at the end, with the conditions that would change the answer.

---

## What is already right

Stated here because the plan must not damage any of it.

- **One invariant, honestly enforced.** Documents are the source of truth; `index.json` is derived.
  Deleting the index and re-syncing genuinely rebuilds it. Almost every design question in the
  codebase resolves cleanly against this rule.
- **Verification is not the model's opinion.** `autopilot.mjs` extracts the fenced command under
  `## Acceptance` and runs it itself. This is the single most valuable property in the repo.
- **Zero dependencies, no install step.** Keep this. It is most of why the plugin is portable across
  repos, and it costs almost nothing to maintain.
- **The unattended failure paths are thought through.** One attempt per task per session; the skip
  list derived from standing `autopilot/*` branches rather than from separate state; refusing to
  spawn on a template-only document; distinguishing "claude did not run" from "task blocked". These
  are the failure modes that only show up at 03:00, and they are already handled.
- **The prose.** The comments explain *why*, and the docs are written for someone who has to trust
  the thing. Match this voice in anything new.

---

## Findings

Everything in this section was reproduced against the current code, not read off it.

### F1 — There are no tests, of any kind

~2,900 lines across two scripts, encoding a frontmatter parser, a dependency-ordered queue, a
worktree lifecycle, a landing protocol, and a loop-termination argument that the comments themselves
describe as subtle. There is no `package.json`, no test file, no CI.

This is the finding that matters. Every other defect below is one that a test suite would have caught
before it reached a repo.

### F2 — A read-only command dirties the working tree

`writeIndex` stamps `generatedAt` and rewrites `index.json` unconditionally, so *any* command —
including `list` and `next` — produces a git diff:

```
$ node tasks.mjs list > /dev/null && git status --porcelain
 M tasks/index.json
$ git diff tasks/index.json
-  "generatedAt": "2026-08-02T17:23:24.887Z"
+  "generatedAt": "2026-08-02T17:23:37.225Z"
```

This is the root of a surprising amount of complexity elsewhere:

- `autopilot.mjs` copies the whole `tasks/` tree into a temp dir before asking it any question
  (`withTasksCopy`, `scripts/autopilot.mjs:425`), purely to avoid this.
- `loop` refuses to start when `tasks/` is dirty (`scripts/autopilot.mjs:1373`), because a dirty
  `tasks/` makes `merge --ff-only` fail for *every* task. `commands/autopilot.md:40` already
  acknowledges this is "easy to hit".
- Users get noise in `git status` for having asked a question.

One fix removes all three: only write `index.json` when the derived content differs, ignoring
`generatedAt`.

### F3 — Adoption can silently truncate a title (data loss)

`parseScalar` strips ` #...` from unquoted scalars as a YAML comment (`scripts/tasks.mjs:136`). Sync
then rewrites the document with the truncated value:

```
$ printf -- '---\ntitle: Fix the #1 bug\nstatus: pending\n---\n' > tasks/02-hash.md
$ node tasks.mjs sync && grep '^title:' tasks/02-hash.md
title: Fix the
```

Real YAML only treats `#` as a comment when preceded by whitespace *and* the value is unquoted — which
is the case here, so the parser is arguably right and the *destructive rewrite* is the bug. Either
way, a hand-dropped document loses information on adoption, which is exactly the path the README
advertises as safe.

### F4 — `new --depends-on` accepts a dependency that does not exist

```
$ node tasks.mjs new --title "Add auth" --depends-on 99-nope
created tasks/01-add-auth.md          # exit 0, no warning
$ node tasks.mjs next
nothing to do next — 1 open task(s), but every one is blocked or waiting on an unfinished dependency
```

The task is permanently unreachable. `validate` catches it, but nothing runs `validate`
automatically, and an autopilot loop reports this as a drained queue and exits `0` — a clean night
that did nothing.

### F5 — Writes are not atomic, and a corrupt index is fatal

`index.json` and every document are written with a bare `fs.writeFileSync`. A process killed
mid-write (Ctrl-C on a loop, a laptop sleeping, a scheduler `bootout`) leaves a truncated file.
`readIndex` then calls `fail()` and *every* command dies until the user deletes the file by hand.

Given the stated invariant — the index is derived and disposable — a corrupt index should be a
warning that triggers a rebuild, not a wall.

### F6 — Nothing serializes concurrent writers

`autopilot.mjs` has a pid lock. `tasks.mjs` has none. Two Claude sessions open in one repo, or an
interactive `set` during a scheduled `run`, interleave a read-modify-write over `index.json` and the
documents. Last writer wins, and the loser's status change vanishes without an error.

Low probability per event, but this plugin is meant to run in many repos with a scheduler firing into
them, so the event count is high.

### F7 — A broken documentation link

`docs/autopilot.md:11-12` points at `tasks-implementation-on-autopilot.md`, which is deleted in the
working tree. The design reasoning it refers to — the measured probe results showing deny rules and
`PreToolUse` hooks survive `--dangerously-skip-permissions` — is the entire justification for the
safety model, and `doctor --probe` exists to re-check it. It should not be a dangling link.

### F8 — The README does not say why the project exists

It opens with what the plugin is. The reason a reader should prefer it over the obvious alternative —
that the alternative got bloated — is the most useful thing on the page and is absent.

### F9 — Non-macOS is a second-class citizen

`install-launchd` is macOS-only, `caffeinate` is macOS-only, and Acceptance commands run through
`/bin/sh`. Linux users are told, in one line of `docs/autopilot.md`, to write their own systemd
timer. Windows is silently unsupported. For a plugin intended for many repos this should be an
explicit, documented support matrix rather than something discovered.

---

## The plan

Five phases, ordered so that the thing which makes every later change safe comes first.

### Phase 1 — Make correctness provable

**1.1 A test suite on `node:test`.** Built into Node 18+, so the zero-dependency rule survives. Add a
`package.json` with `{"scripts": {"test": "node --test test/"}}` and no `dependencies` block at all.

`tasks.mjs` unit coverage — each of these is a bug that has already happened or is one edit away:

| Area | Cases |
|---|---|
| Frontmatter round-trip | quoted/unquoted titles, `#` in a title (F3), colons, inline and block lists, empty lists, unicode |
| `sync` | adoption of a bare document, title from the first `#` heading, drift detection, `ignored` reporting, removal when a document is deleted |
| `next` | priority order, number tiebreak, `in_progress` outranking, unsatisfied `dependsOn`, `cancelled` counting as satisfied, exit 3 |
| `set` | status written to both places, extras preserved, unknown status rejected |
| `clear` | archive vs `--delete`, `--dry-run` changes nothing, `--include-cancelled` |
| `validate` | duplicate numbers, unknown deps, cycles, exit 2 |
| Idempotence | **`list` twice leaves the tree byte-identical** (F2) |

`autopilot.mjs` unit coverage — the pure functions, which are where the sharp edges are:
`extractAcceptance` (nested fences, non-shell languages, no section, empty block),
`templatePlaceholders` (must not fire on real prose with braces, must not fire on `${VAR}`, must fire
on the shipped template), `isPlaceholderCommand`, `parseSentinel` (missing line, multiple lines →
last wins, mixed case, trailing prose), `sectionOf` / `appendNote` (no Notes section, Notes not last,
heading levels), `resolveDeadline` (`--until` before/after now, invalid input).

**1.2 Integration tests with a stub `claude` on `PATH`.** This is the piece that makes the runner
testable at all, and it is cheap: a shell script that emits the same JSON envelope the real CLI does
(`result`, `total_cost_usd`, `num_turns`, `permission_denials`, `is_error`), placed first on `PATH` in
a scratch git repo. It lets the whole state machine be exercised for free:

- happy path → worktree created, committed, fast-forwarded, worktree gone
- Acceptance command exits non-zero → task `blocked`, blocker appended to Notes, **no implementation
  committed**, worktree removed
- stub emits no sentinel → `blocked`, not a false `completed`
- stub exits non-zero with no output and no cost → `claudeFailed`, task left `pending` (this is the
  01:00 auth-expiry path, and it is the most expensive one to get wrong)
- template-only document → `blocked` with `skippedSpawn`, and the stub is never invoked
- branch moved under the run → `landed: 'branch-only'`, `autopilot/<id>` left standing
- `loop`: a session terminates when every task blocks; a standing `autopilot/*` branch is skipped;
  `--max-failures` trips
- lock held by a live pid → exit `4`

**1.3 CI.** GitHub Actions, `node-version: [18, 20, 22]`, on push and PR: `npm test`, plus a lint pass
that greps the command and skill markdown for `${CLAUDE_PLUGIN_ROOT}` paths that do not resolve to a
file that exists. That last check is worth more than it sounds — a renamed script silently breaks
every command in every repo, and nothing else catches it.

### Phase 2 — Fix the defects

Each lands with the test from Phase 1 that fails first.

- **F2** — `writeIndex` compares the newly derived index against the file on disk with `generatedAt`
  excluded, and skips the write when they match. Then delete `withTasksCopy` and read `tasks/`
  directly, and reconsider whether `loop`'s dirty-`tasks/` preflight can be narrowed from "any change
  under `tasks/`" to "a change that would actually block a fast-forward". Net effect: less code,
  fewer refusals, no git noise.
- **F3** — Stop treating ` #` as a comment inside a scalar that has no other quoting, or quote on
  write when a value round-trips lossily. Whichever is chosen, the test is: **any document written by
  a human survives `sync` byte-for-byte in its frontmatter values.**
- **F4** — `new` rejects a `--depends-on` id that is not in the queue, with the near-miss suggested.
  `--force` to override, since a forward reference to a task about to be written is legitimate.
- **F5** — One `writeFileAtomic(file, text)` helper (write to `file.tmp` in the same directory,
  `fs.renameSync` over the target) used for the index and every document write. And `readIndex`
  warns-and-rebuilds on a parse failure instead of calling `fail()`.
- **F6** — An advisory lock around the read-modify-write in `tasks.mjs`: `fs.mkdirSync` on
  `<dir>/.lock` is atomic on every platform that matters, with a stale-lock reclaim by age. Do not
  reuse the autopilot pid lock; these are different scopes.
- **F9** — Add `install-systemd` alongside `install-launchd`, and publish a support matrix in the
  docs: macOS first-class, Linux supported with systemd, Windows unsupported (WSL works).

Two smaller items while in there:

- `normalizeDocument` falls back to `birthtime` for `created`, which is `1970-01-01` on filesystems
  that do not record it. Fall back to `mtime`, then to today.
- `cmdNew` accepts an undocumented `--status`. Either document it or drop it.

### Phase 3 — Sharpen the prompts

The prompts are good. These are edits, not rewrites.

- **`prompts/implement-task.md`** is the shared definition of done for both the interactive and the
  unattended path, and it is the highest-leverage file in the repo. Add one step, before step 3:
  *read the Acceptance command first and confirm it runs in this environment* — a task whose
  Acceptance needs `node_modules` that the worktree does not have should be reported as blocked
  before an hour of work, not after.
- **`SKILL.md`** is ~150 lines and reads top-to-bottom. Front-load a short intent→command table so
  the common case ("add a task", "what's next", "mark it done") resolves in the first screen, and
  push the autopilot section — which is operator knowledge, not task-writing knowledge — to the end
  or into a separate reference the skill points at.
- **`templates/task.md`** — the Acceptance section is where tasks fail. Its placeholder should show a
  *good* example and name the failure mode explicitly: a command that only proves the code compiles
  is not acceptance.
- **`commands/implement-next-task.md`** — after `finish` reports blocked, the command currently stops.
  Add the next move: show the failing output, offer to fix and re-run `finish`, and do not touch the
  status by hand.

### Phase 4 — One new capability: a `SessionStart` hook

The only addition in this plan, and it earns its place because it directly serves "used in many
repos". Today, a queue is invisible until someone asks. Across a dozen repos that means tasks written
in one session are forgotten by the next.

Ship `hooks/hooks.json` with a `SessionStart` hook that runs `tasks.mjs` in a read-only mode and emits
**one line** of context when — and only when — `tasks/` exists and has open work:

```
simple-task-manager: 4 pending, 1 blocked · next: 03-fix-login-redirect (P1)
```

Non-negotiable constraints, because this is the mechanism by which a task plugin becomes the thing it
was written to replace:

- Silent when `tasks/` does not exist. Most repos are not using this.
- Silent when there is nothing open.
- One line. Never the whole queue.
- Must not write anything — which is only true after F2 and F5 land, so this ships **after** Phase 2.
- A config key to turn it off.

### Phase 5 — Documentation

**README.md**, rewritten to open with the motivation. Concretely, the page should start with
something like:

> # simple-task-manager
>
> I built this because [claude-task-master](https://github.com/eyaltoledano/claude-task-master)
> became too bloated for the way I actually work. I wanted a task manager that is simple and
> effective, that I can drop into any of my projects, and that I never have to think about once it is
> installed.
>
> It is a task queue that is just markdown files. Numbered task documents live in `tasks/`, a derived
> `tasks/index.json` tracks status, and finished work moves to `tasks/archive/`. No tracker, no
> database, no network, no MCP server, no install step — the queue is in your repo and diffs like
> everything else.

Then, and this is the part that follows from "many repos": a short **Reliability** section stating
what is guaranteed and how it is checked — the derived-index invariant, independent Acceptance
verification, atomic writes, the tested-and-CI'd surface, and the support matrix. A reader deciding
whether to install this into a dozen repos is asking exactly that question.

The rest of the documentation work:

- **F7** — restore the design document under `docs/design/autopilot-rationale.md` (it holds the probe
  measurements that justify `--dangerously-skip-permissions`) and repoint the link, or drop the link.
  Restoring is better: `doctor --probe` is meaningless without the reasoning it re-checks.
- **`docs/autopilot.md`** — add the systemd path from F9, and correct anything Phase 2 changes,
  specifically the dirty-`tasks/` refusal, which should become rare.
- **`CONTRIBUTING.md`** — how to run the tests, how the `claude` stub works, and the rule that a bug
  fix lands with a failing test first.
- **`docs/tasks/`** — this document establishes the directory. Say what it is for: design and review
  notes about the plugin itself, as distinct from `tasks/`, which is the live queue.
- **`plugin.json`** — bump to `0.2.0` on release and add `repository`.

---

## Deliberately not doing

### An MCP server

Tempting, and wrong for this plugin. An MCP server's tool definitions are loaded into the context of
**every** session in **every** repo where the plugin is installed, used or not. Slash commands and
skills load on demand. Shipping an MCP server would mean paying tokens in a dozen repos for a queue
that is empty in ten of them — which is a fair description of the bloat this project was written to
escape.

The usual argument for MCP is structured tool calls instead of parsing CLI output. That argument is
already answered: every `tasks.mjs` command takes `--json`.

**What would change the answer:** wanting a non-Claude-Code client — Claude Desktop, another editor —
to read and write the queue. `tasks.mjs --json` is the wrong shape for that and MCP is the right one.
If that day comes, the server should be a thin stdio wrapper over the existing CLI, hand-rolled
JSON-RPC to preserve zero dependencies, and shipped as an **opt-in** config key rather than as the
default interface.

### Subagents

An `agents/task-writer.md` and `agents/task-implementer.md` would be a natural-looking addition. They
would also mean a fresh agent re-deriving repo context that the main session already has, for work
that is already well-described by a skill and a shared prompt. The skill triggers on intent and costs
nothing until it does. Adding agents would spend context to buy nothing.

### A status/board renderer, task templates, sprints, estimates, burndown

This is the list the alternative worked through. `tasks.mjs list` and `git log` are the report.

---

## Order of work

| # | Item | Why here |
|---|---|---|
| 1 | `package.json`, `node:test` harness, first `tasks.mjs` tests (1.1) | Nothing else is safe to change first |
| 2 | `claude` stub + autopilot integration tests (1.2) | The expensive failures live here |
| 3 | CI on 18/20/22 + the plugin-path lint (1.3) | Locks in 1 and 2 |
| 4 | F2 index churn, then delete `withTasksCopy` | Biggest simplification; unblocks Phase 4 |
| 5 | F5 atomic writes, F3 title truncation, F4 dep validation, F6 lock | The correctness batch |
| 6 | Prompt and skill edits (Phase 3) | Independent; can run in parallel |
| 7 | `SessionStart` hook (Phase 4) | Requires 4 and 5 |
| 8 | F9 systemd + support matrix | |
| 9 | README, `docs/`, `CONTRIBUTING.md`, F7 link (Phase 5) | Documents the end state, so it goes last |

**Definition of done for this plan:** `npm test` green on Node 18, 20 and 22 in CI; `node tasks.mjs
list` twice in a row leaves `git status` clean; every defect F1–F9 has a test that fails without its
fix; and the README opens by saying why the project exists.

---

## What changed during implementation

Four places where reality differed from the plan above. Recorded rather than edited away, because
the differences are the interesting part.

### F10 — A completed dependency stalled its dependants for the rest of a loop session

**Found by the test suite, not by the review.** `test/autopilot.test.mjs` asserts that a two-task
queue with a `dependsOn` edge drains in one `loop` run. It did not.

`loop` skips every task it has already attempted, including the ones that **completed and landed**.
The old skip mechanism worked by setting those ids to `blocked` in a throwaway copy of `tasks/`, and
`blocked` reads as an unsatisfied dependency — so the moment task A landed, task B became
permanently ineligible for the rest of the session. Any queue with a dependency edge could never be
drained in one run; the loop would report "queue drained" having done half the work.

The original comment defended this deliberately: *"a task we could not finish must not release the
tasks that were waiting on it."* The intent is right, the implementation over-reached. Real status
already answers it correctly in every case — a task that completed reads satisfied, and one that
blocked, errored, or finished on a branch that never landed is still `pending` or `blocked` in the
checkout. So `--skip` now excludes from *selection only*, and dependencies are judged on real status.

This was invisible before F2 was fixed, because the mechanism it depended on — the throwaway copy —
existed only to work around the index churn.

### F11 — A malformed `.autopilot.json` silently reverted to defaults

`loadConfig` used `readJson(file, {})`, which swallows a parse error and returns `{}`. A trailing
comma in the config meant the default model, the default budgets, and **no `setup`** — which is
precisely the configuration under which every task in a queue blocks for reasons that have nothing to
do with the tasks. A top-level array passed the `typeof raw !== 'object'` guard too.

Now a syntax error, a non-object, or an unknown key each fail preflight with the key named. The
unknown-key check catches the more likely version of this: `maxBudgetUSD` instead of `maxBudgetUsd`
is not a syntax error and would never have been noticed.

### The `#`-in-a-title fix went the other way

The plan proposed either stopping comment-stripping or quoting on write. Strict YAML says `#`
preceded by whitespace *is* a comment, so the parser was arguably correct and only the destructive
rewrite was wrong.

The resolution was to require whitespace on **both** sides of the hash. `title: Fix the #1 bug` keeps
its `#1`; `status: pending  # was blocked` still drops the comment. This diverges from strict YAML on
purpose: losing a title is far worse than failing to strip an unusual comment, and `# ` covers every
comment this project's own documentation writes. Values that would not round-trip are quoted on
write, so a second `sync` is a fixed point — there is a test for exactly that.

### `withTasksCopy` deleted, and the dirty-`tasks/` preflight kept

The plan expected to narrow `loop`'s refusal to start on a dirty `tasks/`. Fixing F2 made it rare
rather than routine, but the refusal itself is still correct — an uncommitted change under `tasks/`
genuinely does make `merge --ff-only` fail for every task — so it stayed as it was. What did go was
the whole `withTasksCopy` mechanism: reading the real `tasks/` is now safe, and the skip list became
a `--skip` flag on `tasks.mjs next` so that queue ordering has exactly one implementation.

### Also landed, not in the original plan

- `test/lint-plugin.mjs` grew beyond the planned `${CLAUDE_PLUGIN_ROOT}` check: it also verifies that
  every documented subcommand exists in the script's dispatch table, that plugin manifests agree with
  `package.json`, and that every relative documentation link resolves. It caught F7 on its first run.
- CI asserts the zero-dependency rule by failing if `dependencies` or `devDependencies` is ever
  non-empty. The property was previously only a convention.
- `docs/tasks/README.md`, to keep this directory from being confused with the live `tasks/` queue.
