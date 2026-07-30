---
description: Write a new numbered task document into tasks/ and update the index
argument-hint: "<what the task is> [--priority P1] [--tags a,b] [--depends-on 01-foo]"
---

Create a task document for: $ARGUMENTS

Use the `simple-tasks-management` skill and follow its procedure:

1. Run `init` first if `tasks/` does not exist yet.
2. Turn the description above into a short imperative title, then run `new` with it, passing through
   any `--priority` / `--tags` / `--depends-on` the user gave.
3. Open the created file and **write the body** — replace every template placeholder. Research the
   codebase enough to cite real `path:line` in Context and to name a real command in Acceptance.
4. Report the path and the number.

Write the task; do not implement it.
