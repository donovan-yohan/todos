import type { Todo } from "./db.ts";
import { todoTurn } from "./pr.ts";
import { comparePriority } from "./priority.ts";

type RankedTodo = Pick<Todo, "id" | "status" | "column_id" | "position" | "created_at" | "updated_at" | "last_activity_at" | "due_at">
  & Partial<Pick<Todo, "agent_status" | "status_at" | "prs" | "is_blocked" | "effective_priority">>;

export type NextReason = "overdue" | "blocked" | "needs review" | "your move" | "reminder" | "due today" | "in progress" | "up next";

const ms = (value: string | null) => value ? Date.parse(value) : NaN;

export function byBoardPosition(a: Pick<Todo, "position" | "created_at">, b: Pick<Todo, "position" | "created_at">) {
  return (a.position ?? 0) - (b.position ?? 0) || ms(b.created_at) - ms(a.created_at);
}

export function myPr(t: Pick<RankedTodo, "prs">) {
  const turn = todoTurn(t.prs ?? []);
  return turn.turn === "me" ? turn.pr : null;
}

export function waitedSince(t: Pick<RankedTodo, "agent_status" | "status_at" | "prs" | "updated_at">): string {
  if ((t.agent_status === "blocked" || t.agent_status === "needs_review") && t.status_at) return t.status_at;
  return myPr(t)?.updated_at ?? t.updated_at;
}

export function rankNext<T extends RankedTodo>(
  todos: readonly T[],
  columns: readonly { id: string; type: string }[],
  events: readonly { todo_id: string; kind: string; read_at: string | null }[],
  now = new Date(),
) {
  const pool = todos.filter((t) => t.status === "open" || t.status === "in_progress");
  const open = new Map(pool.map((t) => [t.id, t]));
  const out = new Map<string, { t: T; reason: NextReason }>();
  const add = (t: T, reason: NextReason) => {
    if (!out.has(t.id)) out.set(t.id, { t, reason });
  };
  const byDue = (a: T, b: T) => ms(a.due_at) - ms(b.due_at);
  const oldest = (a: T, b: T) => ms(waitedSince(a)) - ms(waitedSince(b));
  const activity = (t: T) => Math.max(ms(t.last_activity_at) || 0, ms(t.updated_at) || 0);
  const endOfDay = new Date(now).setHours(24, 0, 0, 0);

  for (const t of pool.filter((t) => ms(t.due_at) < now.getTime()).sort(byDue)) add(t, "overdue");
  for (const t of pool.filter((t) => t.agent_status === "blocked").sort(oldest)) add(t, "blocked");
  for (const t of pool.filter((t) => t.agent_status === "needs_review" || myPr(t)).sort(oldest)) {
    add(t, t.agent_status === "needs_review" ? "needs review" : "your move");
  }
  for (const event of events) {
    if (event.read_at || (event.kind !== "reminder" && event.kind !== "due")) continue;
    const t = open.get(event.todo_id);
    if (t) add(t, "reminder");
  }
  for (const t of pool.filter((t) => ms(t.due_at) < endOfDay).sort(byDue)) add(t, "due today");
  // Keep deadlines and explicit requests for attention visible even when a prerequisite is open.
  const ready = pool.filter((t) => !t.is_blocked);
  const byPriority = (a: T, b: T) => comparePriority(a.effective_priority ?? "medium", b.effective_priority ?? "medium");
  const urgent = (t: T) => t.effective_priority === "urgent" && !t.is_blocked;
  const attention = new Set(out.keys());
  const inProgress = new Set(columns.filter((c) => c.type === "in_progress").map((c) => c.id));
  for (const t of ready.filter((t) => t.column_id && inProgress.has(t.column_id)).sort((a, b) => activity(b) - activity(a))) {
    add(t, "in progress");
  }
  for (const column of columns.filter((c) => c.type === "todo")) {
    const cards = ready.filter((t) => t.column_id === column.id)
      .sort((a, b) => byPriority(a, b) || byBoardPosition(a, b));
    cards.forEach((t, i) => { if (i < 3 || urgent(t)) add(t, "up next"); });
  }
  // Stable ties retain the existing order of deadlines, requests, activity and board positions.
  const group = (t: T) => urgent(t) ? 0 : attention.has(t.id) ? 1 : 2;
  return [...out.values()].sort(({ t: a }, { t: b }) =>
    group(a) - group(b) || (group(a) === 2 ? byPriority(a, b) : 0));
}
