---
description: Drive the unattended task runner — status, a single run, the digest, or scheduling
argument-hint: "[status | run | digest | report | doctor | install]"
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
| schedule it | `node ${CLAUDE_PLUGIN_ROOT}/scripts/autopilot.mjs install-launchd --interval 5400` |

Notes on running it from here:

- **`run` spawns a second, headless Claude Code session** that costs money and edits the repo. Say
  what it is about to do — `pick` first — and get the user's go-ahead before launching it.
- `run` exits `0` for done *or* nothing to do, `3` blocked, `4` already running, `5` daily budget
  exhausted. Report which, and the reason it printed.
- `doctor --probe` spends ~$0.04 re-verifying that the guardrails still hold under
  `--dangerously-skip-permissions`. Only pass `--probe` when the user asks or when something looks
  wrong with the permission model.
- If `status` lists unmerged `autopilot/*` branches, those are finished tasks that could not
  fast-forward. Offer to review and merge them; do not merge unattended work without showing the
  diff first.

Configuration lives in `.autopilot.json` at the repo root — `model`, `setup`, `link`, `maxBudgetUsd`,
`dailyBudgetUsd`, `branch`. Read it before answering questions about how autopilot is set up, and
explain `docs/autopilot.md` rather than guessing.
