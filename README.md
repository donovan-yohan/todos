<h1><a href="docs/brand/todos.svg"><img src="docs/brand/todos.png" alt="todos" width="248"></a></h1>

**todos** is a local task board for your browser and terminal. The dashboard and CLI share one SQLite database, so tasks you add at the command line appear on the board without a refresh. Organize tasks by project, set reminders, and check **Next up** to see what needs your attention. No account required.

![Todos dashboard with tasks grouped by status and a ranked Next up list](docs/dashboard.png)

## Get started

Install [Bun](https://bun.sh), download or clone this repository, and open a terminal in its root directory. No package install is required.

```sh
bun run start
```

Open [the board](http://127.0.0.1:4747). Type `Pick up prints #errands remind:30m` and press Enter. The preview shows which parts become tags and reminders. Keep the server running for live updates and reminders.

In a second terminal in the same directory, try the CLI.

```sh
bun bin/todos.ts ls
bun bin/todos.ts next
```

Run `bun link` once if you want the `todos` command on your PATH. The examples below use that shortcut. You can always substitute `bun bin/todos.ts` in the repository.

## Work on a project

```sh
todos project add website --name "Website"
todos add "Choose a cover photo" --project website --tag design
todos add "Check the contact form" --project website --due "tomorrow 2pm"
todos next --project website
```

Select Website in the left sidebar. **Next up** ranks the matching tasks. **Activity** shows their reminders, deadlines, and updates. Completing or canceling a task removes it from both lists. Click either heading to toggle focus mode. The highest priority card stays at full opacity, the next three fade in steps, and the other cards shrink to their titles. Hover over a card to brighten it or select it to see the details.

Next up puts actionable urgent tasks first. It then checks overdue tasks, agents asking for help, reviews and pull requests that need you, unread reminders, and tasks due today. For routine work, higher priority comes first. Ties keep the existing order by activity for In Progress and board position for Todo. Drag cards to change their order.

```sh
todos next 1 --project website
todos next --project website --tag design --json
todos activity --project website
todos notifications --view attention
```

- The offset starts at zero. `next 1` skips the first match. With `--json`, a missing result returns `null`.
- `activity` and its alias `notifications` list up to 80 events without marking them read. On the board, **Mark matches read** affects every matching event, including those beyond the first 80.
- `next` and `activity` accept `--project`, `--tag`, `--search`, and `--view`. Repeat a project or tag to match any value in that group. Combining a project with a tag requires both. Each command starts with the whole board, independent of your browser filters.
- The views are `all`, `attention`, `due`, `agents`, `waiting`, `blocked`, `quiet`, and `recent`.

## Set priorities

New and existing tasks default to `medium`. Choose **Priority** in task details or type `Review homepage #review priority:urgent` in Quick Add. Use `low` to track work for later, `high` to raise routine work, and `urgent` for work that needs immediate action. Words like "ASAP" alone stay in the title.

```sh
id=$(todos add "Review homepage" --priority high)
todos edit "$id" --priority urgent
todos ls --priority urgent
todos next --min-priority medium --unblocked
todos activity --min-priority high
```

- `add`, `start`, and `edit` set the saved priority. `ls`, `next`, and `activity` accept an exact priority or a minimum. Select one or more priorities in the sidebar or use **Hide Low**.
- An open prerequisite inherits the highest priority of the open tasks that depend on it, even across projects and through a chain. Closing or unlinking a task removes its influence. Filters and ranking use `effective_priority`. The saved `priority` stays unchanged. Use `ls --json` or `next --json` to see both.
- Priority alone never moves a card or makes waiting or backlog work actionable. Urgent tasks bypass the usual limit of three suggestions per Todo column. A blocked task can still appear for a deadline, reminder or request for attention.

To rename levels, put `priorityLabels` in [config.json](#local-data-and-integrations) and restart the server. The four CLI values, their order and the default stay fixed.

```json
{ "priorityLabels": { "urgent": "ASAP", "high": "Important", "medium": "Normal", "low": "Tracking" } }
```

## Set the order of work

Open a card and choose another task under **Blocked by** or **Blocks**. Both cards show the link. Click the linked title to open the other card or click × to remove the link. The **Blocked by tasks** view shows open tasks with unfinished prerequisites, even when the prerequisites belong to another project.

```sh
base=$(todos add "Merge the base PR")
child=$(todos add "Merge the second PR" --blocked-by "$base")
todos ls --blocks "$child"       # Show the prerequisites of the second PR
todos ls --blocked-by "$base"    # Show what depends on the base PR
todos ls --blocked
todos next --unblocked
todos edit "$child" --remove-blocked-by "$base"
todos edit "$base" --blocks "$child"
```

- Repeat `--blocks` or `--blocked-by` on `add`, `start`, or `edit` for multiple links. To unlink from either card, run `todos edit "$base" --remove-blocks "$child"` or `todos edit "$child" --remove-blocked-by "$base"`. The app rejects cycles.
- `ls`, `next`, and `activity` accept all four dependency filters. ID filters match direct links. Use `ls --all` to include closed tasks. `ls --json` returns `blocks` and `blocked_by` as ID lists and `is_blocked` as a boolean.
- Completing or dismissing a prerequisite keeps the link. Reopening it restores the block. Next up skips blocked tasks for routine suggestions but still shows deadlines, reminders, and requests for attention. `--unblocked` limits results to open tasks without unfinished prerequisites. Agent status and board columns stay independent.

Existing boards get an empty dependency table on first use. URL links stay unchanged.

## Use the board

Every task belongs to one project. New boards include `general` and `on-call`. Tasks default to `general`. Add projects in the task details or with `todos project add`. Use `todos projects` to list them.

Type a title in the capture field. You can add an existing project, several tags, dates, and links on the same line.

```text
Review the homepage @website #design due:fri 5pm remind:3h https://example.com
```

If the project doesn't exist, the board keeps the token in the title. The CLI reports an unknown project when you use `--project`.

Drag a card between columns or click it to edit details. Drag a details window to the left or right edge to dock it. Right-click a card to copy its ID, copy a link to it, or open its links.

The column menu lets you rename, reorder, fold, and remove columns. Moving a card to Done completes it. Moving it back to Todo reopens it. Folding a column hides its cards without changing the filters. **Sidebar counts** controls which columns contribute to the counts. By default, those are Todo, In Progress, and Waiting.

Use `/` to search and `n` to add a task. The arrow keys move between cards. Enter opens details, `m` opens the menu, `s` snoozes for three hours, `x` completes the card, and Escape closes the current panel.

## Edit tasks and set reminders

`todos add` prints the new task ID. Save it to use in later commands.

```sh
id=$(todos add "Water the plants" --remind "tomorrow 9am" --every 2d)
todos edit "$id" --note "Check the soil first"
todos move "$id" in_progress
todos snooze "$id" 1h
todos done "$id"
```

Dates use local time. Try `30m`, `fri 5pm`, `next business day`, `eod` for 5 pm, or `2030-01-15 14:00`. A deadline fires once. A repeating reminder continues until you complete or dismiss the task. Use `--every off` to stop repeating or `--remind ""` to clear the reminder.

Use `todos ls --all` to include completed and dismissed tasks, `todos columns` to list destinations, and `todos digest` for a summary. Run `todos --help` for the full command list.

## Local data and integrations

Todos stores `todos.db` and optional settings in `~/.local/share/todos` by default. If you set `XDG_DATA_HOME`, it uses `$XDG_DATA_HOME/todos`. Set `TODOS_HOME` to override either location. `TODOS_DB` overrides the database file separately. Give the server and CLI the same settings. Set `PORT` to change the dashboard port.

On macOS, **Open** tries Hermes Desktop for a linked Hermes session before starting a new Rex pane. [Link an agent session](docs/integrations.md#link-an-agent-session) to use it.

The dashboard listens on `127.0.0.1`. Keep it local. The server can read GitHub activity through an authenticated `gh` installation. The [integration guide](docs/integrations.md) explains GitHub, link settings, agent sessions, Rex, MCP, and optional macOS tools.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to run an isolated board, test a change, and submit a pull request.

## License

[MIT](LICENSE)
