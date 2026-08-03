# Autopilot

Autopilot takes one task off the queue, implements it with a headless Claude Code run inside a
disposable git worktree, verifies it against the task's own Acceptance command, and fast-forwards the
result onto your branch. It is built to be fired by a scheduler while you are away from the machine.

```sh
node /path/to/simple-task-manager/scripts/autopilot.mjs run
```

The design decisions behind it — and the measurements they rest on, including the probe results
that justify running under `--dangerously-skip-permissions` — are in
[design/autopilot-rationale.md](design/autopilot-rationale.md).

## What a run does

```
preflight → lock → budget → pick → worktree → setup → claude → verify → commit → land → cleanup
```

1. **Picks** the next eligible task with `tasks.mjs next`. Reading the queue never writes to it —
   `index.json` is rewritten only when the derived queue actually changed — so asking the question
   leaves your checkout clean.
2. **Creates a worktree** at `.autopilot/wt/<task-id>` on a new `autopilot/<task-id>` branch, cut from
   the tip of your current branch.
3. **Runs Claude** there with `--dangerously-skip-permissions`, a tool allowlist, and deny rules. The
   model implements the task. It does not commit, push, or set task status.
4. **Verifies independently**: the runner extracts the fenced `sh` block under `## Acceptance` and
   runs it itself. The model's own claim of success is not enough.
5. **Commits** — implementation plus `tasks/` changes, one commit — and **fast-forwards** it onto your
   branch.
6. **Cleans up** the worktree. On failure the branch goes too, and the attempt vanishes with it.

Your working checkout is never the working directory. You can have uncommitted changes, and you can
keep editing while a run is in progress.

## The shape of a commit

Every commit is a conventional commit, because a repo that runs commitlint from a `commit-msg` hook
rejects anything else and an unattended run has nobody to reword it:

```
chore(task-67): retry the results email instead of stranding the lead in 'pending'

added `NurtureCron.retryResults()` plus `EmailService.sendResultsForLead()` and a
`results_failed` state, with new tests covering every branch of the retry path

Verified: model-only — no runnable Acceptance block
Task: 67-retry-leads-stranded-in-pending

Implemented by simple-task-manager autopilot (sonnet).

Co-Authored-By: Claude <noreply@anthropic.com>
```

The scope is the task number, the header and every body line are held under `commitMaxLineChars`, and
the full task id survives as a `Task:` trailer. `chore` is the default type because it is valid
everywhere and does not trip a release-please style release; set `commitType` to `fix` or `feat` if
your queue is one kind of work.

**A rejected commit never costs you the work.** If a hook says no, the worktree and its
`autopilot/<task-id>` branch are left standing with the changes uncommitted, the hook's output is the
recorded reason, and `loop` stops — because a hook that rejects one commit rejects the next one too.
The next run refuses to reuse that worktree rather than bulldozing it.

## Nothing to do

An empty queue exits `0` immediately: no Claude process spawned, nothing written under `.autopilot/`,
no commit, no log line. Spawning Claude Code costs ~30k input tokens before it does any work, so a
scheduler firing sixteen times a day into an empty queue would be pure waste. The queue is checked in
Node, and the model is only ever spawned when there is real work.

## Configuration

`.autopilot.json` at the repo root. Every field is optional.

```jsonc
{
  "model": "opus",                // and "fallbackModel": "sonnet"
  "maxBudgetUsd": 0,              // per task; 0 = uncapped, the default
  "dailyBudgetUsd": 0,            // checked before spawning anything; 0 = uncapped
  "timeoutSeconds": 1800,         // per task
  "branch": null,                 // null = whatever is checked out
  "tasksDir": "tasks",            // must be inside the repo — it gets committed
  "setup": "npm ci",              // run once per worktree, before Claude starts
  "link": ["node_modules", ".env"], // symlinked in from your checkout

  "maxFailures": 3,               // loop: stop after n not-completed in a row
  "sessionBudgetUsd": 0,          // loop: 0 = uncapped
  "rateLimitPollSeconds": 900,    // loop: retry interval when a limit gives no reset time
  "maxWaitHours": 6,              // loop: give up after this long waiting on usage limits
  "caffeinate": true,             // loop: false to never hold a power assertion

  "commitType": "chore",          // the type in every commit the runner writes
  "commitMaxLineChars": 100,      // header and body width, matching commitlint

  "sessionContext": true          // false silences the SessionStart queue line
}
```

`tasksDir` (and `--dir`) must resolve inside the repository: the queue is committed with the work and
handed to `git add`, and every run reads the document from the worktree copy. An absolute path
pointing at the queue is fine — it is normalized to a repo-relative one — but anything outside the
checkout fails preflight rather than pointing the runner at a directory `git` cannot see.

An unknown key, a JSON syntax error, or a top-level array all fail preflight rather than falling
back to defaults. Silently ignoring a typo means the wrong model and no `setup`, which is exactly
the shape of a night where every task blocks for reasons unrelated to the tasks.

**`setup` and `link` are the ones that matter.** A fresh worktree is a clean checkout: no
`node_modules`, no `.env`, no build cache. If your Acceptance command needs any of that, the task will
fail for reasons that have nothing to do with the task. `link` is applied before `setup`, so
symlinking `node_modules` usually makes `setup` unnecessary. A zero-dependency project needs neither.

## Commands

| Command | Does |
|---|---|
| `run` | One task, end to end |
| `loop` | Task after task until the queue is drained — the overnight command |
| `pick` | What would run next, and whether it has a runnable Acceptance command. Changes nothing |
| `finish <id>` | Verify and record work already done in the checkout — the interactive path's other half |
| `status` | Lock, in-flight worktrees, unmerged branches, queue, today's spend |
| `report` | Recent runs: outcome, landing, turns, cost, verification mode |
| `digest` | Rewrite and print `.autopilot/DIGEST.md` |
| `doctor [--probe]` | Preflight checks; `--probe` re-verifies the guardrails for ~$0.04 |
| `install-launchd` | Schedule it (macOS) |
| `install-systemd` | Schedule it (Linux) |

Useful `run` flags: `--id <id>`, `--dry-run`, `--max-tasks <n>`, `--model <alias>`, `--branch <name>`,
`--keep-worktree`, `--in-place`, `--verbose`.

Exit codes: `0` done **or nothing to do**, `1` runner error, `2` preflight failed, `3` task blocked,
`4` already running, `5` a budget you set ran out or waiting on a usage limit was given up on,
`130` interrupted.

## Draining the queue overnight

```sh
node /path/to/simple-task-manager/scripts/autopilot.mjs loop --until 07:30
```

One command, then leave the machine on. `loop` takes tasks one after another until there is nothing
eligible left, and prints a summary when it stops. No scheduler, no plist, nothing to uninstall.

**A blocked task does not end the night.** It is recorded, its blocker is written to the task's Notes,
and the loop moves to the next eligible task — which is the whole difference from `run`. What stops it:

| Stops when | Exit |
|---|---|
| the queue is drained | `0` |
| `--max-tasks`, `--until` / `--max-hours`, or `--session-budget-usd` is reached | `0` |
| a daily budget you set is exhausted, or `--max-wait-hours` elapsed waiting on a usage limit | `5` |
| `--max-failures` tasks in a row come back not-completed (default 3) | `3` |
| a commit was rejected by a repo hook, Claude could not run at all, or the queue could not be read | `1` |
| Ctrl-C | `130` |

A session that drains the queue with two tasks blocked still exits `0`. Eight of ten implemented and
merged is a good night; the two blocked ones are in the summary and in their own documents.

**Budgets are uncapped by default.** A dollar cap does not stop a task, it truncates one: the model is
cut off mid-edit, prints no result line, and the run lands as `blocked: the run produced no output`
with its work discarded. `timeoutSeconds` is the per-task bound that fails cleanly instead. Set
`maxBudgetUsd`, `dailyBudgetUsd` or `--session-budget-usd` if you want a ceiling anyway.

**Hitting the 5-hour session limit is a pause, not a failure.** When Claude reports a spent usage
window, `loop` writes nothing — no status, no note, no commit — throws the worktree away, waits for the
window to reopen, and takes the same task again from a clean base. It reads the reset time out of the
message when there is one and otherwise retries every `rateLimitPollSeconds`; `--max-wait-hours`
(default 6) bounds the total, and `--max-wait-hours 0` opts out of waiting altogether. A parked session
says so in `autopilot status`, so it is not mistaken for a hung one.

**It keeps the Mac awake.** On macOS `loop` re-execs itself under `caffeinate -ims`, holding off idle,
system and disk sleep for as long as it runs — `--no-caffeinate` or `"caffeinate": false` opts out.
Two caveats worth knowing before you walk away: **a closed lid still sleeps**, and system sleep can
only be held off **on AC power**, so plug the machine in. `loop` warns if you are on battery.

To stop a session detached from a terminal, kill the pid in `.autopilot/lock` — `caffeinate` does not
forward signals to its child. Ctrl-C in the foreground is fine, and prints the summary on the way out.

**Each task is attempted at most once per session.** Several failure paths leave a task looking
eligible afterwards — a worktree that would not create, a landing that would not fast-forward — and a
loop that trusted the queue would re-run it until morning. Rather than detect that, `loop` simply
never hands out the same task twice, so the session is guaranteed to terminate. Tasks finished on a
standing `autopilot/*` branch are skipped for the same reason: merge or delete the branch to put them
back in the queue.

It does this with `tasks.mjs next --skip <ids>`, which excludes those ids **from selection only**.
Dependencies are still judged on real status, so a task whose dependency completed and landed earlier
in the same session becomes eligible as normal — a queue with `dependsOn` edges drains in one run.
A dependency that did *not* land is still `pending` or `blocked` in the checkout, so its dependants
correctly stay out of reach.

`--max-tasks` defaults to unlimited here and **ignores** the `maxTasks` config key, which exists to
keep `run` at one task per fire. The concern behind that default — task N+1 written against
assumptions task N invalidated — has not gone away; `loop` manages it the same way the scheduler does,
by re-deriving `next` from a fresh branch tip after every landing, plus a circuit breaker a scheduler
does not have.

Check on it from another terminal with `autopilot.mjs status`, which shows the live task count and
spend. A scheduled `run` firing during a loop correctly exits `4`.

## Scheduling

```sh
cd /path/to/your/project
node /path/to/simple-task-manager/scripts/autopilot.mjs install-launchd --interval 5400
```

macOS only, and deliberately launchd rather than `cron`: cron runs without your login keychain and
hits Full Disk Access restrictions, so Claude Code's stored credentials would not resolve. A
LaunchAgent runs inside your user session.

`--uninstall` removes it. Logs land in `.autopilot/launchd.log`. A laptop asleep at the fire time runs
once on wake, not once per missed interval.

The agent's label is `com.simple-task-manager.autopilot.<basename>-<digest of the full path>`. The
digest is there because one plugin install serves every repo on the machine and basenames repeat:
`~/work/api` and `~/side/api` used to claim the same label, so scheduling the second silently booted
the first out. Installs made before that change are found and replaced on the next `install-launchd`,
and removed by `--uninstall`, so there is nothing to clean up by hand.

The plist names the plugin checkout that installed it — `${CLAUDE_PLUGIN_ROOT}` does not exist
outside a Claude session — so reinstalling the plugin somewhere else leaves the agent firing a script
that is gone. `doctor` checks for that and tells you to re-run the install.

On Linux:

```sh
cd /path/to/your/project
node /path/to/simple-task-manager/scripts/autopilot.mjs install-systemd --interval 5400
```

A **user** timer, not a system one, for the same reason: Claude Code's stored credentials live in
your session. The unit is named the same way as the LaunchAgent above, basename plus a digest of the
project path. `--uninstall` removes it (including a pre-digest unit for the same project),
`journalctl --user -u simple-task-manager-autopilot-<project>` has the logs, and `loginctl enable-linger $USER` is needed if it should run while you are logged out.
`Persistent=true` means a machine asleep at the fire time runs once on wake.

Windows is unsupported — Acceptance commands and `setup` run through `/bin/sh`. WSL works.

## When you get back

Read `.autopilot/DIGEST.md`. It is rewritten every run and says what landed, what is blocked and why,
what is sitting on an unmerged branch, and what today cost.

- **`git log`** — landed work. One commit per task, naming the task id and title.
- **Blocked tasks** — the blocker is appended to the task document's Notes, with the exact command
  that failed. Fix it, then `tasks.mjs set <id> pending` to put it back in the queue.
- **Unmerged `autopilot/*` branches** — finished, verified work that could not fast-forward, because
  your branch moved or the merge would have overwritten a file you had open. Nothing is lost:
  `git merge autopilot/<id>` when you have looked at it. Autopilot never rebases and never
  force-updates.

## What it cannot do

- **Push.** Denied at the permission layer and never attempted by the runner.
- **Reach the network.** `WebFetch` and `WebSearch` are not registered as tools.
- **Merge anything but a fast-forward.** Unattended conflict resolution is off the table.
- **Resolve a badly written task.** A document full of template placeholders is marked blocked
  without spawning Claude at all.
- **Run two at once.** A pid lockfile makes an overlapping fire exit `4`.

## Files it writes

Everything lives in `.autopilot/`, which is added to `.git/info/exclude` automatically if your
`.gitignore` does not already cover it.

| Path | What |
|---|---|
| `DIGEST.md` | The human summary |
| `runs/<ts>-<id>.json` | Per-run record: outcome, verification output, cost, turns, denials |
| `sessions/<ts>.json` | One `loop` session: what it attempted, why it stopped, what it cost |
| `ledger.json` | Per-day spend, the input to the daily budget gate |
| `audit.log` | Every Bash command the model attempted |
| `autopilot.log` | One line per run start and end |
| `launchd.log` | Scheduler output |
| `lock`, `wt/`, `settings.json` | Run state |

## Safety notes

Autopilot runs Claude with `--dangerously-skip-permissions`. That is deliberate: under a restrictive
permission mode, an unattended run stops dead the first time the classifier declines a build command,
and the whole run is wasted. Bypass is paired with three things that bypass does **not** disable — a
tool allowlist, deny rules, and a `PreToolUse` audit hook — plus the fact that the work happens in a
throwaway worktree rather than your checkout.

`doctor --probe` spends about four cents proving that deny rules and hooks still hold under bypass. It
is worth running after a Claude Code upgrade, because the guardrail model depends on it.

**The worktree is not a sandbox.** It lives at `.autopilot/wt/<id>`, which is *inside* your checkout,
so a model that walks up to "the repo root" can land in your working tree — this has been observed.
`loop` re-checks that `tasks/` is clean before every task and stops the session the moment it is not,
because once the checkout is dirty nothing will fast-forward again and the rest of the night would
land on branches and merge nothing. Treat the worktree as isolation from *accidents*, not from a
model that is actively wandering.

`--in-place` skips the worktree and works directly in your checkout. It requires a clean tree so it
can `git reset --hard` on failure, which means it refuses to start whenever you have uncommitted work.
Use it only for projects whose environment genuinely cannot be reproduced in a fresh worktree.
