---
id: 00-placeholder
title: Placeholder
status: pending
priority: P2
tags: []
dependsOn: []
created: 1970-01-01
---

# {{TITLE}}

## Problem

{Why this task exists. What is wrong, missing, or needed today — 2-4 sentences describing the
current behaviour, not the fix. If this came from a conversation, capture the part that would
otherwise be lost.}

## Outcome

{What is true once this is done, stated as observable behaviour. One or two sentences. If someone
cannot tell from the outside whether this landed, the outcome is written wrong.}

## Context

{Where the work happens, with real paths. Include `path/to/file.ext:123` for the choke point, the
existing pattern in the repo worth copying, and anything already tried. Delete this section only if
the task genuinely touches nothing that exists yet.}

- `{path/to/file.ext}:{line}` — {what is there}
- Prior art to copy: `{path/to/file.ext}` — {why it is the right shape}

## Steps

1. {Concrete change, naming the function or file.}
2. {Next change.}
3. {Next change.}

## Acceptance

{How anyone — including an agent with no memory of this conversation — confirms it is done. This
section is a gate, not a description: the runner executes the command below and refuses to land the
work unless it exits 0.}

- {Assertion → expected result}
- {The negative case → expected result}

{One command, exits 0 only when this task is actually done. A command that merely proves the code
compiles or that the suite still runs is not acceptance — it would pass before the work started.
Prefer a test that fails today: `npm test -- test/auth.test.js`, `pytest tests/test_login.py -q`,
`curl -fsS localhost:3000/health`. If nothing runnable can prove this task, say so in Notes — the
work will land unverified.}

```sh
{the exact command to run, e.g. npm test -- path/to/test}
```

## Notes

{Risks, open questions, what this deliberately leaves out, and anything the implementer must not
break. Delete if there is nothing worth saying.}
