# Optional integrations

Start with the [board and CLI](../README.md#get-started). The examples use the `todos` shortcut installed by `bun link`.

## Link tasks to other tools

Paste a URL into the capture field or use `--link` more than once. To remove one link, run `todos edit "$id" --unlink https://example.com` with your task ID and URL.

To recognize short references, create `config.json` in the [data directory](../README.md#local-data-and-integrations). Replace the examples with your own settings and omit fields you don't use. Restart the server after editing. Keep credentials out of this file. The dashboard reads these settings through `/api/config`.

```json
{
  "links": {
    "linearWorkspace": "acme",
    "linearPrefixes": ["ABC"],
    "githubOwner": "acme",
    "githubDefaultRepo": "web",
    "slackDomain": "acme",
    "slackTeamId": "T0000000000",
    "openIn": { "slack": "app", "linear": "web" }
  }
}
```

This example links `ABC-12` to Linear and `PR 123` to the default GitHub repository. Slack channel and user links can open in the app when you supply the team ID. Slack messages and threads keep their web URLs. Use Command-click or Ctrl-click to open a web link.

Use `todos add "Review PR #9" --link acme/docs#9` to specify the repository. Todos saves the full GitHub PR URL. `--unlink acme/docs#9` removes it. A bare `PR #9` uses the matching link on that card before the configured default. If two linked repositories have PR 9, the bare reference stays plain text. Write `acme/docs#9` in the text to choose one.

## Track GitHub pull requests

For a PR stack, put each PR on its own task. Run `todos edit "$child" --blocked-by "$base"` with the two task IDs. Use `todos ls --blocks "$child"` to list its prerequisites. [Task dependencies](../README.md#set-the-order-of-work) follow the task's status. A merged PR clears a block when its task closes, either manually or through auto-close.

If the server can find an authenticated GitHub CLI, it reads pull requests referenced in open tasks and checks GitHub notifications for updates. It uses the existing `gh` login. It does not post comments, submit reviews, or mark GitHub notifications read. To use this integration, run `gh auth login` and start the server. Use `todos prs` to see the tracked pull requests.

Paste a pull request URL into a task. For a pull request you authored, a draft or an unresolved review thread moves the card to Todo. An open pull request with no unresolved threads moves it to Waiting. If you link several of your open pull requests, any one that needs you takes priority. References in notes and pull requests by other authors do not move a card.

Manual moves persist until the review state changes or the last live agent session ends. Automatic moves leave Backlog, Done, and Canceled alone. To complete a task when all pull requests in its links and title merge, use `todos edit "$id" --auto-close pr`. To disable that behavior, use `--auto-close off`.

## Link an agent session

Inside a supported agent session, try these commands for a new task.

```sh
id=$(todos start "Add keyboard navigation")
todos handoff "$id" "Arrow keys work. Tab order still needs testing."
todos status "$id" review --reason "Try moving between cards with the keyboard"
```

For an existing task, use `todos attach "$id"` instead of creating another card. `todos detach "$id"` removes the session link. Linking a session records its working directory and available session and terminal identifiers in the local database.

Todos detects Claude Code, Codex, and Hermes through their session environment variables. If `HERMES_SESSION_ID` is missing, pass `--agent hermes --session ID` to `start` or `attach`. Supported agent IDs are `claude`, `codex`, `cursor`, `hermes`, and `pi`.

Use `todos wait "$id" "Sam"` to record a pending reply. The follow-up reminder defaults to 9 am on the next weekday. Override it with `--remind "fri 2pm"`. Use `todos status "$id" clear` to clear a status. A live linked session can keep a card in In Progress until the session ends.

Use `todos status "$id" blocked --reason "…"` when an agent needs your help. Clearing this status leaves task dependencies intact. `todos ls --blocked` lists tasks with open prerequisites. An agent's request for help alone does not put a task in that list.

### Open a linked session

Select **Open** to focus a live Rex pane. If there is no live pane and the card has a Hermes session ID, Todos asks macOS to open that chat and bring Hermes Desktop to the front. This works without Rex.

If macOS cannot open Hermes Desktop, Todos resumes the session in a new Rex pane. Without an ID, it uses `hermes --continue`. For terminal sessions, put `rex` on the server's PATH and enable Remote Control in Rex Settings under General so Todos can switch windows.

### Connect an MCP client

Configure your client to run `todos` with the argument `mcp` over standard input and output. If your client uses TOML, an example entry is below.

```toml
[mcp_servers.todos]
command = "todos"
args = ["mcp"]
```

The server offers `list_todos`, `add_todo`, `update_todo`, `complete_todo`, and `attach_session`. Give the client the same data directory as the board. These tools can change local tasks.

Use `priority` on `add_todo` or `update_todo` to set `low`, `medium`, `high` or `urgent`. On `list_todos`, the same field filters by [effective priority](../README.md#set-priorities), including priority inherited from open tasks.

### Update a linked Claude Code session

The optional hook updates an existing session link when a session starts or ends. It never creates a task. Merge these entries into `~/.claude/settings.json`. Replace `/path/to/todos` with the absolute path to this checkout.

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "bun /path/to/todos/hooks/claude-hook.ts" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "bun /path/to/todos/hooks/claude-hook.ts" }] }]
  }
}
```

## Use macOS tools

Run build commands in the repository root.

- **Notifications.** With Swift installed, `bun run build:notifier` builds and signs `~/Applications/Todos Notifier.app`. Open it and allow notifications to use Open, Snooze, and Done from a banner.
- **Desktop app.** With Rust and Cargo installed, run `cargo install tauri-cli --version "^2" --locked`. Then run `bun run build:desktop` and `bun run install:desktop`. The installer closes any running copy and replaces `~/Applications/Todos.app`. Open the app and press Control+Option+T for Quick Add. To use a different server address, set `TODOS_URL` when launching the app.
- **On-device parsing.** On macOS 26 with Apple Intelligence and a Swift toolchain that includes Foundation Models, run `bun run build:ai`. The helper suggests fields for natural language input. Explicit capture tokens take priority. Without the helper, token parsing still works.
- **Raycast.** Add [integrations/raycast](../integrations/raycast) as a script directory to use Add Todo and Open Todos.

To run the server and notifier at login, build the notifier first and stop any manually started server on the same port. Run `bun run install-agents` to install and load the two launchd jobs. Run `bun run uninstall-agents` to remove them. The installer records `TODOS_HOME` if set and uses the current checkout, so keep that directory in place.
