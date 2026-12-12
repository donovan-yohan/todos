# Contributing to Todos

The dashboard and CLI need [Bun](https://bun.sh). You can work on either without a desktop build, agent session, or service account.

## Run a disposable board

In a fresh terminal, open the repository root and run the following commands. They create a temporary data directory and start a second board on port 4848. Clearing `TODOS_DB` prevents an existing database override from taking precedence.

```sh
unset TODOS_DB
export TODOS_HOME="$(mktemp -d)"
export PORT=4848
bun bin/todos.ts project add website
bun bin/todos.ts add "Review the homepage" --project website --tag design
bun bin/todos.ts next --project website
bun run start
```

Open [the test board](http://127.0.0.1:4848) and select Website. The first card in Next up should match the CLI result. Add another task in a different project and check that clearing the filter shows both. Press Ctrl+C to stop the server. Close the terminal to discard the environment settings.

A temporary data directory isolates tasks. The server can still use an authenticated `gh` on your PATH. To test GitHub behavior offline, use the fake client in [tests/gh-fake.ts](tests/gh-fake.ts).

## Find the code

- [server.ts](server.ts) serves the board and sends live updates. The [CLI](bin/todos.ts) and [MCP server](src/mcp.ts) share the [SQLite store](src/store.ts).
- [ui/app.ts](ui/app.ts) renders the board. [src/filters.ts](src/filters.ts) and [src/next.ts](src/next.ts) define the filters and ranking for both the board and CLI.
- [src/dependencies.ts](src/dependencies.ts) reads each dependency in both directions and rejects cycles. [tests/board.test.ts](tests/board.test.ts) covers dependency edits, filters, and ranking.
- [src/quickadd.ts](src/quickadd.ts) reads capture tokens. [src/when.ts](src/when.ts) parses dates and durations.
- To support another agent, implement [AgentSpec](src/agents/types.ts), register it in [src/agents/index.ts](src/agents/index.ts), and cover detection and resume commands in [tests/agents.test.ts](tests/agents.test.ts).

## Check a change

Run the relevant test while editing. For example, `bun test tests/board.test.ts` covers board behavior and the Next up CLI. Run the full suite and bundle the dashboard before submitting.

```sh
bun test
bun build ui/index.html --outdir "$(mktemp -d)"
```

The test suite uses a temporary data directory. Keep example data synthetic. Avoid including credentials, personal task data, or responses copied from private services in tests, screenshots, or logs.

## Submit a change

Describe the problem, what changed, and how you tested it. Include a small reproduction for a bug or a screenshot for a visible change. If a change affects stored data, explain what happens to an existing board. Update the [usage guide](README.md) when commands or behavior change.
