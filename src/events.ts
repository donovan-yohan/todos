// Activity log: changes that may need your attention. Unread first, most urgent first.
import type { Database } from "bun:sqlite";
import { nowIso } from "./db.ts";

export const EVENT_KINDS = [
  "reminder", "due", "blocked", "review", "waiting", "handoff", "merged", "done", "started",
  "your_move", "comments", "closed",
  // Legacy: the PR sync no longer emits these, but stored events keep them.
  "approved", "changes_requested", "ci_failed", "ci_fixed", "conflict", "review_requested", "new_commits",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type TodoEvent = {
  id: number; todo_id: string; kind: EventKind; title: string; detail: string | null; by: string | null;
  created_at: string; read_at: string | null;
};

/** Lower is more urgent. */
export const URGENCY: Record<EventKind, number> = {
  due: 0, reminder: 0, blocked: 0, review: 1, waiting: 2, merged: 3, handoff: 3, done: 4, started: 4,
  your_move: 1, approved: 2, changes_requested: 1, comments: 1, ci_failed: 1, ci_fixed: 3, conflict: 1, review_requested: 1,
  new_commits: 2, closed: 3,
};
const KEEP = 500;

export function addEvent(db: Database, e: { todo_id: string; kind: EventKind; title: string; detail?: string | null; by?: string | null }) {
  db.query("INSERT INTO events (todo_id, kind, title, detail, by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(e.todo_id, e.kind, e.title, e.detail ?? null, e.by ?? null, nowIso());
  db.query("DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)").run(KEEP);
}

/** Unread first, then by urgency, then newest. Read events follow, newest first. */
export function listEvents(db: Database, limit = KEEP): TodoEvent[] {
  const rows = db.query(`SELECT e.* FROM events e JOIN todos t ON t.id = e.todo_id
    WHERE t.status IN ('open', 'in_progress') ORDER BY e.id DESC LIMIT ?`)
    .all(limit) as TodoEvent[];
  return rows.sort((a, b) =>
    Number(Boolean(a.read_at)) - Number(Boolean(b.read_at))
    || (a.read_at ? 0 : URGENCY[a.kind] - URGENCY[b.kind])
    || b.id - a.id);
}

/** Mark the given events read, or all of them. Returns how many changed. */
export function markRead(db: Database, ids?: number[]) {
  const ts = nowIso();
  if (!ids) return db.query("UPDATE events SET read_at = ? WHERE read_at IS NULL").run(ts).changes;
  const q = db.query("UPDATE events SET read_at = ? WHERE id = ? AND read_at IS NULL");
  return ids.reduce((n, id) => n + q.run(ts, id).changes, 0);
}

/** Reading a todo's card clears its unread events. */
export const markTodoRead = (db: Database, todoId: string) =>
  db.query("UPDATE events SET read_at = ? WHERE todo_id = ? AND read_at IS NULL").run(nowIso(), todoId).changes;
