---
purpose: The single definition of how a task gets implemented.
used-by:
  - scripts/autopilot.mjs (headless; prepends an unattended header and a result sentinel)
  - commands/implement-next-task.md (interactive; adds a planning gate)
note: Everything here must read correctly in both modes. Anything mode-specific belongs in the caller.
---

Implement `{{taskPath}}` — {{taskId}}: {{taskTitle}}.

1. Read the task document in full, then open every file its Context section names. The paths in
   Context are the point of the document; a task implemented without reading them is guesswork.
2. Check the document is real work before doing any. If it still contains template placeholders in
   `{braces}`, or its Steps rest on assumptions that no longer hold — the problem is already fixed,
   the file it names is gone, the approach was superseded — do not implement it. Append what you
   found to the Notes section and stop there. A wrong task implemented faithfully is worse than one
   left undone.
3. Work through the Steps. Where the task's phrasing and the surrounding code's conventions
   conflict, follow the code: the task was written earlier and with less context than you have now.
4. Run the command in the task's Acceptance section and read its real output. If it fails, fix the
   work — not the acceptance criteria.
5. Append to the Notes section what a reviewer would want and cannot see in the diff: what you
   decided and why, anything you deliberately left out, and anything you found that is worth its own
   task later.
6. Stay inside this task. Do not change any other task's status, do not expand the scope, and do not
   fix unrelated things you notice along the way — write those into Notes instead.

Do not commit and do not push. Task status and commits are the runner's job, not yours; a status you
set by hand will be overwritten, and a commit you make will be discarded.
