# Task implementation on autopilot

Plan for an unattended runner that takes tasks off the queue on a schedule, implements them, verifies
them, and lands them on your branch — with nobody at the keyboard.

> **Status: implemented.** All five phases shipped — `scripts/autopilot.mjs`,
> `prompts/implement-task.md`, `commands/autopilot.md`, a rewritten
> `commands/implement-next-task.md`, and `docs/autopilot.md`. See
> [What changed during implementation](#what-changed-during-implementation) at the end for the four
> places reality differed from this plan. The operator guide is [autopilot.md](../autopilot.md); this
> document is the reasoning behind it.

## Priorities

1. **Unattended, correct, one task at a time.** Come back to work you can trust, not throughput.
2. **Never damage the working checkout.** You may be mid-edit when it fires, or return mid-run.
3. **Never stall.** A run that dead-ends on a permission prompt has wasted its whole context.
4. **Token efficiency.** Real and worth taking, but it falls out of the design rather than driving
   it. Where they conflict, correctness wins.

## Short answer to "just use `--dangerously-skip-permissions`"

Yes — that is the right call, and it is *not* what the first draft of this plan said. It said
`--permission-mode acceptEdits` plus a deny list. That was wrong for an unattended runner, for a
reason worth stating: under `acceptEdits`, whether an arbitrary Bash command runs is decided by a
classifier you cannot predict. Tasks are arbitrary, so their build and test commands are arbitrary,
so sooner or later one gets denied — and in `-p` mode a denial is terminal. The model stops and asks
a question nobody will answer, and the run is spent.

The instinct that bypass is the only mode that reliably does not stall is correct. What the first
draft got right — guardrails — turns out not to require `acceptEdits` at all, because the guardrails
survive bypass. Measured, not assumed:

| Probe | Setup | Result |
|---|---|---|
| A | `--permission-mode acceptEdits`, `echo` | allowed, no denial |
| A2 | `--permission-mode acceptEdits`, `touch x && rm -f x` | allowed, no denial — the classifier is permissive, but *unpredictably* so |
| B | `--dangerously-skip-permissions` + `--disallowed-tools 'Bash(echo:*)'` | **blocked.** Deny rules are enforced under bypass |
| C | `--dangerously-skip-permissions` + `PreToolUse` hook exiting 2 | **blocked.** Hooks fire under bypass |

Measured on Claude Code 2.1.220 / Node 24.11.1 / macOS. Re-check B and C in Phase 1 as a regression
test — the whole guardrail model rests on them.

So the permission model is **bypass plus three layers that bypass does not disable**:

1. **`--tools`** — an allowlist at tool-registration level. A tool that is not registered cannot be
   called, by any permission mode. This is where `WebFetch`, `WebSearch` and `Task` get removed.
2. **`--disallowed-tools`** — verified above. This is where `git push`, `git commit`, `git reset
   --hard` and `rm -rf` get removed.
3. **A `PreToolUse` hook** — a small JS file the runner passes via `--settings`. Programmable policy
   plus an audit log of every command the run attempted. Phase 4.

And a fourth layer that matters more than all of them: **the run does not happen in your checkout.**

### One more probe result worth acting on

Probe A's trivial `echo` prompt still read **~30k tokens** of cached system prompt and created ~6.8k
more. That is the fixed floor of spawning Claude Code at all, before it does any work.

At 16 fires a day, spawning Claude just to discover the queue is empty burns roughly half a million
input tokens a day for nothing. Hence a hard rule: **the queue is checked in JS, and Claude is never
spawned for an empty queue.** This is also the honest ceiling on the token story — the floor per run
is fixed, so savings come from turn count and from not spawning, not from clever prompting.

## The bigger decision: an isolated worktree

`--dangerously-skip-permissions` pointed at your live checkout, unattended, is the part worth being
nervous about. The fix is not a tighter permission mode — probe B and C show that trades safety for
stalling. The fix is to move the blast radius somewhere disposable.

Each task runs in its own git worktree:

```
git worktree add .autopilot/wt/<task-id> -b autopilot/<task-id> <branch-tip>
```

Claude runs with that as its working directory. It commits nothing; the runner does. On success the
runner lands the branch onto your target branch. On any failure it removes the worktree and the
branch, and nothing that happened is visible in your checkout.

**This is not only a safety argument — in-place mode fails the primary objective.** In-place needs a
clean tree to be able to roll back with `reset --hard`, so it must refuse to run whenever you have
uncommitted work. "I am away from my computer" and "I left WIP in the tree" describe the same
afternoon. In-place autopilot would spend that afternoon declining to start. With a worktree there is
no clean-tree requirement at all: it runs while you have WIP, and it runs while you are actively
typing in the same repo.

| | Worktree (chosen) | In place (`--in-place`) |
|---|---|---|
| Runs with uncommitted WIP present | yes | no — refuses |
| You can keep working during a run | yes | no |
| Rollback | `worktree remove --force` | `reset --hard` — destroys anything you left |
| Blast radius of bypass | a scratch dir | your checkout |
| Failed attempt | inspectable branch | gone |
| Gitignored deps (`node_modules`, `.env`) | **absent — must be handled** | present |
| Disk | one checkout per in-flight task | none |

The one real cost is the last-but-one row, and it is a genuine cost: a fresh worktree has no
`node_modules`, no `.env`, no build cache, so a task's Acceptance command can fail for reasons that
have nothing to do with the task. Handled by project config, not by hoping:

```jsonc
// .autopilot.json, in the consuming project
{
  "setup": "npm ci --prefer-offline",     // run once per worktree before Claude starts
  "link": ["node_modules", ".env"],        // symlinked in from the main checkout
  "model": "sonnet",
  "dailyBudgetUsd": 15,
  "maxBudgetUsd": 5,
  "timeoutSeconds": 1800,
  "branch": null                            // null = the branch checked out in the main worktree
}
```

`link` before `setup`, so symlinking `node_modules` makes `setup` a no-op. For this plugin's own
repo — no dependencies — both are empty and a worktree costs nothing.

`--in-place` stays available for projects whose environment genuinely cannot be reproduced. It keeps
the clean-tree preflight and the `reset --hard` rollback, and the docs say plainly what it risks.

### Landing the work

After verification passes in the worktree, the runner tries, in the main checkout:

```sh
git merge --ff-only autopilot/<task-id>
```

- **Fast-forward succeeds** → done. The commit is on your branch, exactly as asked, and the worktree
  and branch are removed.
- **Branch moved, or the merge would overwrite files you have open** → the runner stops and leaves
  `autopilot/<task-id>` in place, logs `landed: branch-only`, and says so in the digest. It never
  rebases, never force-updates, never merges non-fast-forward. Unattended conflict resolution is
  exactly the kind of cleverness you do not want to come home to.

Because each task is verified against the branch tip it started from, a fast-forward is the common
case when the only thing committing to that branch is autopilot itself.

## Plugin restructuring

You said the current command can be removed or ignored. It should be neither — it should stop being
a *second copy of the procedure*. Today the implementation procedure lives in
`commands/implement-next-task.md`; the runner would need the same procedure in a string literal, and
the two would drift within a month.

| Path | Change |
|---|---|
| `scripts/tasks.mjs` | **Unchanged.** Still the only writer of task state. |
| `prompts/implement-task.md` | **New. Single source of truth for the procedure.** Both paths inject it. |
| `scripts/autopilot.mjs` | **New.** The runner. Single file, no dependencies, Node 18+ — same constraints as `tasks.mjs`. |
| `commands/implement-next-task.md` | **Rewritten, ~20 lines.** Interactive path: `autopilot.mjs pick`, plan mode, the shared prompt, `autopilot.mjs finish`. Keeps the human gate; stops restating the procedure. |
| `commands/autopilot.md` | **New.** `/simple-task-manager:autopilot [status\|run\|report\|install]` — drive the runner from a session. |
| `skills/simple-tasks-management/SKILL.md` | **One short section** pointing at autopilot. No duplication. |
| `docs/autopilot.md` | **New.** Operator docs: setup, scheduling, reading the digest, recovery. |
| `<project>/.autopilot/` | Runtime state in the consuming project. Gitignored. |

Keep the interactive command because the plan-and-approve gate has real value *when you are present*
— autopilot's whole premise is that you are not. Two entry points, one procedure, one verifier, one
committer.

`autopilot.mjs` therefore exposes its internals as subcommands so the slash command can reuse them
rather than re-implement them:

```
node scripts/autopilot.mjs run [opts]      # the unattended path, end to end
node scripts/autopilot.mjs pick [--json]   # what would run next, and why
node scripts/autopilot.mjs finish <id>     # verify + land + set status (used by the slash command)
node scripts/autopilot.mjs status          # lock, in-flight worktrees, queue, today's spend
node scripts/autopilot.mjs report          # recent runs: outcome, turns, cost, duration, verification
node scripts/autopilot.mjs digest          # the markdown summary to read when you get back
node scripts/autopilot.mjs doctor          # preflight, plus re-run probes B and C
node scripts/autopilot.mjs install-launchd [--project <path>] [--interval 5400] [--uninstall]
```

`run` options: `--dir`, `--id`, `--max-tasks` (default 1), `--max-budget-usd`, `--daily-budget-usd`,
`--timeout`, `--model`, `--branch`, `--in-place`, `--keep-worktree`, `--dry-run`.

Exit codes: `0` work done **or nothing to do**, `1` runner error, `2` preflight failed, `3` task
ended blocked, `4` lock held, `5` budget exhausted.

## Run sequence

```
preflight → lock → budget → pick → worktree → setup → invoke → verify → land → status → cleanup
```

1. **Preflight.** `claude` on PATH, inside a git repo, `tasks/` exists. No clean-tree requirement.
2. **Lock.** `.autopilot/lock` with pid and start time; a live lock exits `4`. A 90-minute interval
   and a 30-minute timeout can overlap. Stale locks (dead pid) are reclaimed.
3. **Budget.** Sum today's `total_cost_usd` from `.autopilot/ledger.json`. Over `dailyBudgetUsd` →
   exit `5` without spawning anything.
4. **Pick.** `tasks.mjs next --json`. **Exit code 3 → exit `0` immediately.** No commit, no ledger
   entry, no digest line, no Claude spawn. Sixteen fires a day into an empty queue must leave no
   trace and cost nothing — see the 30k-token floor above.
5. **Worktree.** Create it from the target branch tip; record `baseSha`. Apply `link`, then `setup`.
   A failing `setup` is a runner error, not a task failure: remove the worktree, leave the task
   `pending`, exit `1`.
6. **Claim.** `tasks.mjs set <id> in_progress`, executed **in the worktree** so the status change
   travels with the commit.
7. **Invoke.** One `claude -p`, cwd = worktree.
8. **Verify.** Independently, in JS, in the worktree.
9. **Land.** `--ff-only` onto the target branch, or leave the branch.
10. **Cleanup.** Remove the worktree. On failure, remove the branch too, unless `--keep-worktree`.
11. **Loop** while `--max-tasks` and both budgets allow. Stop on the first blocked task.

`--max-tasks` defaults to 1 deliberately. Task N+1 is often written against assumptions task N just
invalidated, and a bad run that keeps going leaves a pile to untangle instead of one branch to drop.
Each fire re-derives `next` from a fresh tip, so the queue re-prioritises itself between tasks.

## The headless invocation

```sh
claude -p "<prompt>" \
  --dangerously-skip-permissions \
  --tools Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,TodoWrite \
  --disallowed-tools 'Bash(git push:*)' 'Bash(git commit:*)' 'Bash(git reset:*)' \
                     'Bash(git worktree:*)' 'Bash(rm -rf:*)' 'Bash(sudo:*)' \
  --model sonnet --fallback-model opus \
  --max-budget-usd <n> \
  --output-format json \
  --setting-sources project \
  --settings .autopilot/settings.json \
  --no-session-persistence \
  --add-dir <worktree>
```

Why each of these:

- **`--tools`** removes `WebFetch`, `WebSearch` and `Task` by never registering them. An unattended
  agent should not be reaching the network or fanning out subagents on your account.
- **`--disallowed-tools`** — verified enforced under bypass. `git commit` is denied because the
  runner owns the commit; denying it also prevents a half-finished state being committed mid-run.
  `git worktree` is denied so the run cannot escape its own sandbox.
- **`--setting-sources project`** — *this one is specific to your machine.* Your global
  `~/.claude/settings.json` has a `PreToolUse` hook on `Bash` (`rtk hook claude`) that rewrites
  commands. Probe C proved hooks fire under bypass, so that hook would be live inside every
  unattended run, silently rewriting the agent's commands. Not necessarily wrong — but it must be a
  decision, not an accident. Project-only settings plus the runner's own overlay makes runs
  reproducible and immune to a global-settings edit made months ago.
- **CLAUDE.md still loads** regardless of `--setting-sources`; only `--bare` / `--safe-mode` stop it.
  So your global `RTK.md` enters every run. Probably fine, arguably good for token cost — but it is
  part of the 30k floor and it is worth knowing it is there.
- **Not `--bare`.** It forces auth to `ANTHROPIC_API_KEY` only, which breaks OAuth under launchd.
- **Not `--plugin-dir`.** The prompt carries the procedure; loading skill and command markdown
  re-adds the tokens this design removes.
- **`--output-format json`** gives `total_cost_usd`, `num_turns`, `usage` and — usefully —
  `permission_denials`. A non-empty `permission_denials` means the run hit a guardrail: treat it as
  blocked and surface it, because either the task needed something it should not, or the deny list
  is too tight.
- **`--model sonnet --fallback-model opus`** for cost; override per project, or escalate on `P0`.

## The prompt

`prompts/implement-task.md`, with `{{...}}` filled by the runner. The interactive command inherits
the same body and adds its planning gate.

```
You are running unattended in a disposable git worktree. No user is available: never ask a
question, never wait for approval, never stop to confirm.

Implement {{taskPath}} end to end.

1. Read the task document in full, plus every file its Context section names.
2. If it still contains template placeholders, or its Steps rest on assumptions that no longer
   hold, do not implement it. Append why to the Notes section and stop.
3. Otherwise work through the Steps, following the conventions of the surrounding code rather
   than the task's phrasing where the two conflict.
4. Run the command in the Acceptance section and report its real output.
5. Append to Notes: what you decided and why, and anything you found worth doing later.
6. Do not commit or push. Do not change any other task's status. Do not expand scope.
7. End with exactly one line:
   AUTOPILOT_RESULT: completed|blocked — <one sentence>
```

The runner parses the sentinel. A missing or malformed sentinel is `blocked`. **Status is set by the
runner, from the sentinel and the verification together — never by the model.**

## Verification

The characteristic failure of unattended agents is reporting success they did not achieve. The
sentinel alone is not evidence:

1. Extract the first fenced `sh`/`bash` block under `## Acceptance` in the task document.
2. Run it in the worktree, with a timeout, capturing output.
3. Exit 0 **and** sentinel `completed` **and** `permission_denials` empty → commit, land, `completed`.
4. Anything else → `blocked`, reason in Notes, worktree and branch dropped.
5. No runnable block → record `verified: model-only`, land anyway if the sentinel says completed, and
   flag it in `report` and the digest.

Case 5 is a deliberate nudge: the skill already asks for an Acceptance command anyone can run. Tasks
that have one get verified; tasks that do not get visibly flagged as unverified.

The runner builds the commit itself — `<task-id>: <title>` plus an autopilot trailer, implementation
and `tasks/` changes together, one commit. It never pushes.

## When you get back

Everything an unattended system does needs to be legible after the fact:

- `.autopilot/DIGEST.md` — rewritten each run, meant to be read cold. What landed, what blocked and
  why, what is sitting on an unmerged `autopilot/*` branch, today's spend.
- `.autopilot/runs/<ts>-<id>.json` — the full `--output-format json` result plus verification output.
- `.autopilot/ledger.json` — per-day cost, the input to the daily budget gate.
- Optional `osascript` notification on `blocked` or `landed: branch-only` only. Silence on success is
  the point; the commit is the notification.

## Scheduling

launchd, not cron. `cron` on macOS runs without your login keychain and hits Full Disk Access
restrictions; a LaunchAgent runs inside your user session, so Claude Code's stored OAuth credentials
resolve normally.

`~/Library/LaunchAgents/com.iserter.autopilot.<project>.plist`:

- `ProgramArguments`: absolute `node`, absolute `autopilot.mjs`, `run`
- `WorkingDirectory`: the **consuming project**
- `StartInterval`: `5400`
- `EnvironmentVariables`: explicit `PATH` including wherever `claude` lives
- `StandardOutPath` / `StandardErrorPath`: `.autopilot/launchd.log`
- `RunAtLoad`: `false`

`install-launchd` generates and loads it. `${CLAUDE_PLUGIN_ROOT}` does not exist outside a Claude
session, so the plist hardcodes the plugin checkout path, resolved from `import.meta.url`. A laptop
asleep at the fire time runs once on wake, not once per missed interval.

## Guardrails

| Risk | Mitigation |
|---|---|
| Bypass permissions damaging your checkout | Runs in a disposable worktree; your checkout is never the cwd |
| Run stalls on a permission prompt | Bypass mode — the failure probe B demonstrated cannot occur |
| Agent pushes, or commits half-finished work | `git push` / `git commit` denied — enforced under bypass (probe B) |
| Agent reaches the network | `WebFetch` / `WebSearch` not registered via `--tools` |
| Agent escapes its worktree | `git worktree` denied; `--add-dir` scoped to the worktree |
| Runaway spend | `--max-budget-usd` per task, `dailyBudgetUsd` ledger gate before spawning |
| Hung run | Per-task timeout kills the child; worktree dropped |
| Overlapping fires | Pid lockfile, exit `4` |
| Unverified work landing | Independent Acceptance run in JS; `model-only` flagged |
| Same broken task retried every 90 min | Failure sets `blocked`, which `next` skips |
| Non-fast-forward landing | Never merged; branch left, digest says so |
| Empty queue costing 30k tokens a fire | Queue checked in JS; Claude never spawned |
| Global settings changing run behaviour silently | `--setting-sources project` + explicit overlay |
| Guardrail model regressing in a CLI update | `doctor` re-runs probes B and C |

## Rejected alternatives

- **`--permission-mode acceptEdits` + deny list** (the first draft). Rejected: probe A2 shows the
  classifier is permissive but unpredictable, and one unpredicted denial ends the run. Bypass gives
  up nothing, because probes B and C show the guardrails still apply.
- **A pure JS script with no Claude.** The implementation *is* the model. What JS can absorb is
  selection, status, git, verification, budget, scheduling and locking — which is exactly what
  `autopilot.mjs` does.
- **The Claude Agent SDK instead of the CLI.** Tempting for its `canUseTool` callback, which would
  put per-call policy in JS. Rejected: it adds an npm dependency to a plugin whose selling point is
  "no install step, Node 18+ only", and complicates auth. A `PreToolUse` hook gets most of the same
  power, and probe C proves it fires under bypass.
- **A container or full clone per task.** Stronger isolation, but reproducing each project's
  toolchain is a project-specific problem this plugin should not own. A worktree gets most of the
  isolation for a fraction of the setup.
- **Draining the whole queue per fire.** See `--max-tasks`. Later revisited as an explicit `loop`
  command rather than a change to `run`'s default — see below.
- **Auto-rebasing when fast-forward fails.** Unattended conflict resolution produces exactly the mess
  you would come home to.
- **Two-phase plan-then-implement with auto-approval** (`--permission-mode plan`, then `--resume`).
  Roughly doubles cost for a plan nobody reads. The research still happens in a single-phase run;
  what disappears is the stop-and-restate. Reconsider only if blocked rates come out high.

## Phases

**Phase 1 — worktree runner.** `run` for one task: preflight, lock, pick, worktree, link/setup,
invoke, sentinel, commit, ff-land, cleanup. `doctor` with probes B and C.
*Acceptance:* with one pending task and **uncommitted changes present in the main checkout**, `run`
lands exactly one commit on the branch, sets the task `completed`, leaves no worktree behind, and
leaves the uncommitted changes untouched. With an empty queue it exits `0` having spawned no Claude
process, written nothing under `.autopilot/`, and left `git status` unchanged. `doctor` reports both
probes passing.

**Phase 2 — verification and failure paths.** Acceptance extraction and execution, `blocked` with
Notes, worktree/branch teardown, `permission_denials` handling, non-fast-forward fallback.
*Acceptance:* a task whose Acceptance command deliberately fails leaves `git log`, `git status` and
`git worktree list` exactly as before the run, the task `blocked`, and the reason in Notes. A task
landing onto a branch that moved mid-run leaves `autopilot/<id>` intact and says `landed: branch-only`.

**Phase 3 — scheduling and budgets.** `install-launchd`, ledger, daily budget gate, `status`.
*Acceptance:* the loaded agent fires and the run appears in `.autopilot/launchd.log`; with
`dailyBudgetUsd` set below today's spend, `run` exits `5` without spawning Claude.

**Phase 4 — legibility.** `report`, `digest`, the `PreToolUse` audit hook, optional notification.
*Acceptance:* `DIGEST.md` after three runs (one landed, one blocked, one branch-only) states each
outcome and today's spend; the audit log lists every Bash command attempted.

**Phase 5 — restructure and document.** `prompts/implement-task.md`; rewrite
`commands/implement-next-task.md` against it; `commands/autopilot.md`; SKILL.md section;
`docs/autopilot.md`; README; `.autopilot/` in `.gitignore`; `--in-place`.
*Acceptance:* the procedure text exists in exactly one file — `grep -rl "AUTOPILOT_RESULT\|work through the Steps" prompts commands scripts` returns `prompts/implement-task.md` and the runner that reads it, nothing else. Interactive `/implement-next-task` and `autopilot run` both still complete a task.

Phases 1–2 are the working system. Phase 3 makes it unattended. Phases 4–5 make it survivable.

## What changed during implementation

Four things the plan did not anticipate, all found by running it rather than reading it.

**1. Asking the queue a question used to dirty the checkout.** `tasks.mjs` rewrites `index.json` on
every command, including `next`. Calling it in the real checkout would have left a modified
`index.json` behind on *every* fire — including the empty-queue fires that are supposed to leave no
trace at all. The runner now copies `tasks/` to a temp directory and asks the copy. It is only
markdown, so the copy is free.

**2. A task written but not yet committed did not exist in the worktree.** The worktree is cut from
the branch tip, so a task document sitting uncommitted in the checkout was invisible to the run. The
runner now carries the picked document into the worktree before starting. It is the input to the
work and belongs in the same commit, and the alternative — refusing to run until you commit your task
queue — would silently do nothing for hours.

**3. The placeholder guard was too greedy, and it silently disabled verification.** The first
implementation treated any `{...}` in the Acceptance command as an unwritten placeholder. Real shell
commands are full of braces — arrow functions, `${VAR}` — so a perfectly good command was classified
as a placeholder and the independent Acceptance run was skipped, landing the task on the model's word
alone. Exactly the failure this design exists to prevent, and it only showed up because the first
end-to-end run reported `verified: model-only` when it should have said `verified`. Now only a
command that is *entirely* one brace span counts, code and `${...}` are stripped before scanning the
document, and both predicates have test cases.

**4. `--in-place` rolled back on crashes but not on failures.** Rollback was wired to the early-exit
paths only, so an in-place task that failed its Acceptance command left the broken implementation
sitting in the working tree. The reset now happens before the status change is written — and it has
to be in that order, or it would revert the status change too.

Also worth noting: the commit trailer names the model that actually ran, rather than a hardcoded one,
and the generated launchd plist XML-escapes the project path.

### Verified end to end

Against scratch repositories, spending about $1.10 total:

- clean checkout → `completed`, `verified`, **fast-forward** onto `main`, one commit with
  implementation and `tasks/` together, worktree and branch cleaned up;
- checkout with uncommitted WIP → run proceeds anyway, WIP untouched, lands **branch-only** with the
  reason recorded, because the merge would have overwritten an open file;
- contradictory Acceptance criteria → `blocked`, exit `3`, **only** `tasks/` committed, the
  implementation discarded with the worktree, blocker and failing command appended to Notes;
- unwritten template document → `blocked` **without spawning Claude at all**;
- empty queue → exit `0`, no output, no Claude process, zero bytes written under `.autopilot/`,
  `git status` unchanged;
- `--max-tasks 2` → two tasks in sequence, the second correctly building on the first's committed
  result and matching the style it introduced;
- `--in-place` → refuses a dirty tree with exit `2`; on Acceptance failure rolls the tree back
  completely and lands only the status change;
- budget gate exits `5` before spawning; a held lock exits `4`; a stale lock is reclaimed;
- `doctor --probe` re-runs probes B and C against the live CLI — both still pass;
- the audit hook blocks `git push` and logs everything else;
- `install-launchd` produces a plist `plutil` accepts (tested against a stubbed `launchctl` and a
  temporary `HOME`, so nothing was registered on this machine).

## Open questions

1. **Which project does this drive first?** The runner ships with the plugin but operates on a
   consuming repo, and that path is baked into the plist. Dogfooding it on this repo is attractive —
   zero dependencies means `link` and `setup` are both empty.
2. **Model.** Planned default is Sonnet with an Opus fallback; your global default is `opus[1m]`.
   Opus per task at ~90-minute intervals adds up. An alternative is priority-based routing — Opus for
   `P0`, Sonnet below — at the cost of a config knob.
3. **Landing policy.** Plan assumes fast-forward onto the current branch and never pushing. If you
   want autopilot work on `autopilot/*` branches permanently, with you merging, that is a one-line
   change and a safer default for a shared repo.
4. **`dailyBudgetUsd`.** `15` is a placeholder. Phase 3's ledger will give real numbers within a day
   of running; set it properly then.

## The `loop` command

`run` implements one task per fire and leans on a scheduler for continuity. That makes a ten-task
queue take fifteen hours of wall clock, and it costs a LaunchAgent to set up. `loop` is the other
shape: one command, left running, working the queue until it is drained.

`--max-tasks` still defaults to 1 for `run`, and `loop` deliberately **ignores** the `maxTasks`
config key. The concern that produced that default — task N+1 written against assumptions task N
invalidated — has not gone away. `loop` manages it the same way the 90-minute interval did, by
re-deriving `next` from a fresh branch tip after every landing, plus a circuit breaker the scheduler
never had.

### Termination is structural, not heuristic

The obvious loop is "while `next` returns a task, run it". It does not terminate. Several `runOne`
paths return with the checkout's copy of the task untouched — worktree creation, `setup`, the claim,
the Claude spawn and the commit all bail early — and even the ordinary blocked path writes the status
onto `autopilot/<id>` only, which never reaches the checkout when `land()` refuses the fast-forward.
In all of those `next` hands back the same task, and the loop re-runs it until morning.

Detecting that is the wrong approach: the list of exit paths would drift the next time `runOne` is
edited. Instead, ask whether attempting the same task twice in one session is *ever* correct. It is
not — a setup failure fails the same way immediately, and a task that finished but landed branch-only
would be redone while `createWorktree` deleted the branch holding the verified result. So `loop`
attempts each task at most once, and the skip set grows by one every iteration. Termination follows
from the structure and survives future edits.

Skips are injected by marking the task `blocked` in the throwaway `tasks/` copy that `pickTask`
already makes, so ordering stays with `pickNext` rather than being reimplemented. Tasks sitting on a
standing `autopilot/*` branch are skipped the same way, which makes the branch itself the durable
record: merge or delete it and the task returns to the queue.

### Three defects this surfaced

Building the loop exposed bugs that were survivable at one task per 90 minutes and destructive over a
night. All three are fixed:

1. **A failed Claude invocation was read as a blocked task.** `invokeClaude` reports `ok: false`, but
   `runOne` never checked it — so an expired token produced empty output, the sentinel parser read it
   as `blocked`, and that was committed. Overnight this would mark the entire remaining queue blocked
   with a nonsense reason. Now a run with no output, no cost and a non-zero exit is a runner error,
   and `loop` stops immediately if it happens before any task has succeeded.
2. **`createWorktree` force-deleted unmerged `autopilot/*` branches.** Combined with branch-only
   landing this was data loss: verified work destroyed on the next pick. It now refuses.
3. **A dirty `tasks/` makes every fast-forward fail.** `tasks.mjs` rewrites `index.json` on every
   command, so merely running `list` before starting a session meant nothing would merge all night.
   `loop` refuses to start, and re-checks between tasks — because the model can cause it mid-session
   too: the worktree lives inside the checkout, and a model asked to work at "the repo root" has been
   observed to `cd` into the real tree.

### Also rejected

- **A per-iteration delay.** Nothing needs one. Iterations re-derive `next` in Node and spawn nothing
  when the queue is empty, so a sleep buys nothing and costs wall clock the power assertion is
  holding open. The usual reason to sleep — avoid spinning on a fast no-op — is eliminated by the
  skip set instead.
- **Retrying a blocked task.** `blocked` is already ineligible, and re-running work that failed its
  own Acceptance command unattended is how you get a pile to untangle.
- **Halting on the first task that makes no progress.** Safe, but it defeats the point: one
  branch-only landing at 23:20 would end the night one task in. Skip forward, and halt only if the
  skip mechanism itself proves broken.
