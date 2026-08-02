# Contributing

This plugin gets installed into many repos and left to run unattended in some of them. A regression
here is not one broken project — it is every project at once, discovered in the morning. The rules
below all follow from that.

## Running the tests

```sh
npm test              # lint + 170+ tests, ~25s
npm run test:unit     # everything except the subprocess-heavy runner tests, ~12s
npm run lint:plugin   # structural checks only, instant
```

No dependencies, no test framework: `node:test` ships with Node 18+. **CI fails the build if a
`dependencies` or `devDependencies` block is ever added.** If a change seems to need a package, it
almost certainly needs a smaller change instead.

CI runs the suite on Node 18, 20 and 22, on Linux and macOS.

## The rule

**A bug fix lands with a test that fails without it.** Not a test that exercises the area — one that
actually goes red when you revert the fix. Check that it does.

The same goes for a new flag or command: if nothing in `test/` would notice it disappearing, it is
not finished.

## How the tests work

Everything runs against real temporary git repositories and the real scripts, invoked as
subprocesses. Nothing mocks the filesystem or git, because the failures worth catching — non-atomic
writes, index churn, worktree lifecycle, a fast-forward that refuses — only exist against the real
thing.

| File | Covers |
|---|---|
| `test/tasks.test.mjs` | The queue engine: frontmatter round-trip, sync and adoption, ordering, `set`, `clear`, `validate`, locking |
| `test/autopilot-units.test.mjs` | The runner's pure functions: Acceptance extraction, placeholder detection, sentinel parsing, Notes appending, deadlines |
| `test/autopilot.test.mjs` | The runner end to end, against a stub `claude` |
| `test/session-context.test.mjs` | The `SessionStart` hook, mostly asserting that it stays silent |
| `test/lint-plugin.mjs` | Structural checks on the plugin itself |

### The `claude` stub

`makeClaudeStub()` writes a shell script that emits the same JSON envelope the real CLI does
(`result`, `total_cost_usd`, `num_turns`, `permission_denials`, `is_error`) and puts it first on
`PATH`. Everything after the spawn is the production path: sentinel parsing, independent Acceptance
verification, the status write, the commit, the fast-forward, the cleanup.

`script` runs inside the worktree before the envelope is printed, so a stub can edit files exactly
as a real run would:

```js
const s = scenario({
  doc: taskDoc({ acceptance: 'test -f implemented.txt' }),
  stub: { script: 'echo done > implemented.txt' },
});
assert.equal(s.ap('run').code, 0);
```

The test `PATH` is deliberately minimal — the stub plus system directories. Inheriting the
developer's `PATH` would put the *real* `claude` behind the stub, and a test that removes the stub to
check the "claude is missing" path would pass for the wrong reason.

### What `lint:plugin` catches

Claude Code does not validate the paths inside command and skill markdown, so a renamed script leaves
every `${CLAUDE_PLUGIN_ROOT}/scripts/...` reference pointing at nothing — invisible until a user runs
the command, in whichever repo they installed the plugin into. The linter resolves every one of them,
checks that each documented subcommand actually exists in the script's dispatch table, validates the
plugin manifests against `package.json`, and resolves every relative link in the docs.

## What not to add

The point of this project is that it stays small. Before adding anything, check it is not on this
list:

- **An MCP server.** Its tool definitions load into every session in every repo, used or not — the
  exact cost this project exists to avoid. `--json` already covers structured output. The one case
  that would justify it is a non-Claude-Code client, and it would be opt-in.
- **Subagents.** A fresh agent re-derives context the main session already has, for work a skill and
  a shared prompt already describe.
- **Sprints, estimates, burndown, a board renderer.** `tasks.mjs list` and `git log` are the report.
- **Dependencies.** See above.

## Style

Match what is there. The comments explain *why* — the failure a piece of code exists to prevent, the
alternative that was tried, the measurement behind a default. Comments that restate the code are
worse than none.

Prose in the docs is written for someone deciding whether to trust the thing with an unattended
night. Say what it cannot do as plainly as what it can.

## Releasing

`plugin.json` and `package.json` carry the same version, and `lint:plugin` fails if they drift. Bump
both.
