# Autopilot

Autopilot takes one task off the queue, implements it with a headless Claude Code run inside a
disposable git worktree, verifies it against the task's own Acceptance command, and fast-forwards the
result onto your branch. It is built to be fired by a scheduler while you are away from the machine.

```sh
node /path/to/simple-task-manager/scripts/autopilot.mjs run
```

The design decisions behind it — and the measurements they rest on — are in
[tasks-implementation-on-autopilot.md](tasks-implementation-on-autopilot.md).

## What a run does

```
preflight → lock → budget → pick → worktree → setup → claude → verify → commit → land → cleanup
```

1. **Picks** the next eligible task with `tasks.mjs next`, run against a throwaway copy of `tasks/` so
   asking the question never dirties your checkout.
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

## Nothing to do

An empty queue exits `0` immediately: no Claude process spawned, nothing written under `.autopilot/`,
no commit, no log line. Spawning Claude Code costs ~30k input tokens before it does any work, so a
scheduler firing sixteen times a day into an empty queue would be pure waste. The queue is checked in
Node, and the model is only ever spawned when there is real work.

## Configuration

`.autopilot.json` at the repo root. Every field is optional.

```jsonc
{
  "model": "sonnet",              // and "fallbackModel": "opus"
  "maxBudgetUsd": 5,              // per task
  "dailyBudgetUsd": 15,           // checked before spawning anything
  "timeoutSeconds": 1800,         // per task
  "branch": null,                 // null = whatever is checked out
  "setup": "npm ci",              // run once per worktree, before Claude starts
  "link": ["node_modules", ".env"] // symlinked in from your checkout
}
```

**`setup` and `link` are the ones that matter.** A fresh worktree is a clean checkout: no
`node_modules`, no `.env`, no build cache. If your Acceptance command needs any of that, the task will
fail for reasons that have nothing to do with the task. `link` is applied before `setup`, so
symlinking `node_modules` usually makes `setup` unnecessary. A zero-dependency project needs neither.

## Commands

| Command | Does |
|---|---|
| `run` | One task, end to end |
| `pick` | What would run next, and whether it has a runnable Acceptance command. Changes nothing |
| `finish <id>` | Verify and record work already done in the checkout — the interactive path's other half |
| `status` | Lock, in-flight worktrees, unmerged branches, queue, today's spend |
| `report` | Recent runs: outcome, landing, turns, cost, verification mode |
| `digest` | Rewrite and print `.autopilot/DIGEST.md` |
| `doctor [--probe]` | Preflight checks; `--probe` re-verifies the guardrails for ~$0.04 |
| `install-launchd` | Schedule it (macOS) |

Useful `run` flags: `--id <id>`, `--dry-run`, `--max-tasks <n>`, `--model <alias>`, `--branch <name>`,
`--keep-worktree`, `--in-place`, `--verbose`.

Exit codes: `0` done **or nothing to do**, `1` runner error, `2` preflight failed, `3` task blocked,
`4` already running, `5` daily budget exhausted.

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

On Linux, run the same command from a systemd timer or cron with an explicit `PATH`.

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

`--in-place` skips the worktree and works directly in your checkout. It requires a clean tree so it
can `git reset --hard` on failure, which means it refuses to start whenever you have uncommitted work.
Use it only for projects whose environment genuinely cannot be reproduced in a fresh worktree.
