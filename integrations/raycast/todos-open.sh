#!/bin/bash
# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Open Todos
# @raycast.mode silent
# Optional parameters:
# @raycast.packageName Todos
# @raycast.description Open the Todos desktop app if installed, else the dashboard in the browser.
for app in "$HOME/Applications/Todos.app" "/Applications/Todos.app"; do
  if [ -d "$app" ]; then open "$app"; exit 0; fi
done
open "http://127.0.0.1:4747"
