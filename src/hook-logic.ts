import type { Database } from "bun:sqlite";
import { patchSession, sessionLinks } from "./store.ts";
import type { PaneRef } from "./terminal/index.ts";

export type HookEvent = {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  source?: string;
};

export function handleHookEvent(
  db: Database,
  event: HookEvent,
  pane: PaneRef | null = null,
) {
  const name = event.hook_event_name;
  const sessionId = event.session_id;
  if (!name || !sessionId) return;

  // Update-only: a hook never creates or links anything.
  if (name === "SessionStart") {
    for (const existing of sessionLinks(db, { agent: "claude", session_id: sessionId })) {
      patchSession(db, existing.id, {
        cwd: event.cwd ?? existing.cwd,
        transcript_path: event.transcript_path ?? existing.transcript_path,
        pane_id: pane?.id ?? existing.pane_id,
        pane_closed: 0,
      });
    }
    return;
  }

  if (name === "SessionEnd") {
    for (const existing of sessionLinks(db, { agent: "claude", session_id: sessionId })) {
      patchSession(db, existing.id, { pane_closed: 1 });
    }
  }
}
