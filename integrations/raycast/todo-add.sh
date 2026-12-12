#!/bin/bash
# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Add Todo
# @raycast.mode silent
# @raycast.argument1 { "type": "text", "placeholder": "Recheck PR 123 @gallery-tab #review due:fri 5pm" }
# Optional parameters:
# @raycast.packageName Todos
# @raycast.description Add a todo. Inline #tag, @project, due:, remind:, every:, and URL tokens become todos add flags.
set -uo pipefail
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
DIR="$(cd "$(dirname "$0")" && pwd)"

# Server first: it merges the regex tokens with the on-device AI parse. Fall back to the CLI when it is down.
BODY="$(bun -e 'console.log(JSON.stringify({ text: process.argv[1] }))' "$1" 2>/dev/null)"
if [ -n "$BODY" ] && RES="$(curl -sf --max-time 8 -X POST -H 'Content-Type: application/json' -d "$BODY" "${TODOS_URL:-http://127.0.0.1:4747}/api/capture")"; then
  TITLE="$(printf '%s' "$RES" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).title)' 2>/dev/null)"
  echo "Added: ${TITLE:-$1}"
  exit 0
fi

ARGS=()
while IFS= read -r -d '' a; do ARGS+=("$a"); done < <(bun "$DIR/flags.ts" "$1" 2>/dev/null)
[ ${#ARGS[@]} -gt 0 ] || ARGS=("$1")
if todos add "${ARGS[@]}" >/dev/null; then echo "Added: ${ARGS[0]}"; else echo "todos add failed"; exit 1; fi
