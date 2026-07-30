Create a Claude Code Plugin `claude-simple-task-manager`. 

It will understand user intend to create markdown task documents in `tasks` folder, keep an `index.json` with statuses, and feature a command to clear the implemented/completed task documents and update index.json. 

it should feature a `sync` command to detect new task documents in `tasks` folder and update index.json.

It should number the tasks such as `01-task-name.md`.

It should feature an `implement-next-task` command. If possible, the `implement-next-task` command should first create a plan with `/plan @tasks/{task-doc}` and then start implementing.

We'll have a `simple-tasks-management` skill.

It can feature a task document template. 
