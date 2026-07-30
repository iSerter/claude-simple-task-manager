---
description: Archive completed task documents out of tasks/ and update the index
argument-hint: "[--dry-run] [--include-cancelled] [--delete]"
---

Clear finished tasks. Extra arguments: $ARGUMENTS

Using the `simple-tasks-management` skill:

1. **Always dry-run first**, even if the user did not ask for it:

   ```sh
   node ${CLAUDE_PLUGIN_ROOT}/scripts/tasks.mjs clear --dry-run
   ```

2. Show the user exactly which documents will move and confirm before proceeding — unless they
   already passed `--dry-run` themselves, in which case stop after showing the list.
3. Then run `clear` with whatever flags they gave. Completed documents move to `tasks/archive/` and
   keep their index entries.

`--delete` removes the documents instead of archiving them. Their index entries go with them — the
index is derived from the documents, so nothing survives except git history. Only pass it when the
user explicitly asked to delete, and tell them that is what it costs before you do.
