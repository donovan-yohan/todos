// Live-session sweep: mark panes that died, then let the card move by whose move it is.
import type { Database } from "bun:sqlite";
import { AGENT_SPECS, type AgentSpec, agentSpec } from "./agents/index.ts";
import { applyTurn, isLive, listTodos } from "./store.ts";
import type { Terminal } from "./terminal/index.ts";

export const SWEEP_MS = 2 * 60_000;

/**
 * For each open todo's sessions with a pane not yet closed, ask the terminal whether it still runs the agent. Dead panes get
 * pane_closed = 1, and a todo that lost its last live session is re-evaluated. Skipped when the terminal is unavailable.
 * Returns the ids of todos whose sessions changed.
 */
export async function sweepSessions(db: Database, term: Terminal, specs: readonly AgentSpec[] = AGENT_SPECS): Promise<string[]> {
  if (!term.available()) return [];
  const ended: string[] = [];
  for (const t of listTodos(db)) {
    if (t.status !== "open" && t.status !== "in_progress") continue;
    const live = t.sessions.filter(isLive), dead = new Set<number>();
    for (const s of live) {
      const spec = agentSpec(s.agent, specs);
      if (!spec || (await term.alive({ id: s.pane_id!, group: s.pane_group }, spec))) continue;
      // Direct update: a dead pane is not activity, so last_seen_at stays.
      db.query("UPDATE todo_sessions SET pane_closed = 1 WHERE rowid = ?").run(s.id);
      dead.add(s.id);
    }
    if (!dead.size) continue;
    ended.push(t.id);
    if (live.every((s) => dead.has(s.id))) applyTurn(db, t.id, { sessionEnded: true });
  }
  return ended;
}
