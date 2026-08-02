---
description: Drive the unattended task runner — status, a single run, an overnight loop, the digest, or scheduling
argument-hint: "[status | run | loop | digest | report | doctor | install]"
---

Autopilot: $ARGUMENTS

Autopilot implements one task per invocation in a disposable git worktree with no human in the loop,
verifies it against the task's own Acceptance command, and fast-forwards the result onto the current
branch. It is normally fired by a scheduler; this command is for driving it by hand.

Default to `status` when the argument is empty or unclear.

| Ask | Run |
|---|---|
| status, what is it doing | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs status` |
| what would it pick | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs pick` |
| what did it do | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs digest` |
| run history and cost | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs report` |
| is it set up correctly | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs doctor` |
| run one task now | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs run` |
| work the whole queue overnight | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs loop --until 07:30` |
| schedule it | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs install-launchd --interval 5400` |

Notes on running it from here:

- **`run` spawns a second, headless Claude Code session** that costs money and edits the repo. Say
  what it is about to do — `pick` first — and get the user's go-ahead before launching it.
- **Do not launch `loop` yourself.** It runs for hours and would block this session for all of them.
  Show the user the command and let them run it in their own terminal, in a window they can leave
  open. Run `loop --dry-run` first if they want to see the plan — it spawns nothing.
- **`loop` can spend the entire daily budget in one sitting.** Before recommending it, say how many
  tasks are eligible and what the worst case costs (`--dry-run` prints both), and confirm the stop
  conditions — `--until`, `--max-tasks`, `--session-budget-usd` — rather than assuming the defaults.
- `run` exits `0` for done *or* nothing to do, `3` blocked, `4` already running, `5` daily budget
  exhausted. Report which, and the reason it printed. `loop` exits `0` for any stop condition the
  user asked for (including a drained queue with some tasks blocked), `3` for the failure circuit
  breaker, `5` for the daily budget, `1` if Claude could not run or the checkout was dirtied, `130`
  if interrupted.
- `loop` refuses to start when `tasks/` has uncommitted changes, because nothing would fast-forward.
  Any `tasks.mjs` command rewrites `index.json`, so this is easy to hit — offer to commit it.
- `doctor --probe` spends ~$0.04 re-verifying that the guardrails still hold under
  `--dangerously-skip-permissions`. Only pass `--probe` when the user asks or when something looks
  wrong with the permission model.
- If `status` lists unmerged `autopilot/*` branches, those are finished tasks that could not
  fast-forward. Offer to review and merge them; do not merge unattended work without showing the
  diff first.

Configuration lives in `.autopilot.json` at the repo root — `model`, `setup`, `link`, `maxBudgetUsd`,
`dailyBudgetUsd`, `branch`. Read it before answering questions about how autopilot is set up, and
explain `docs/autopilot.md` rather than guessing.
