import type { Todo } from "./db.ts";

type FilterTodo = Pick<Todo, "id" | "title" | "notes" | "project" | "tags" | "status" | "due_at" | "created_at" | "column_id" | "effective_priority">
  & Partial<Pick<Todo, "agent_status" | "status_reason" | "waiting_on" | "stale" | "is_blocked">>
  & { sessions: readonly unknown[] };
type FilterEvent = { todo_id: string; kind: string; read_at: string | null };
export type View = { quick: string; projects: string[]; tags: string[]; priorities?: string[] };
export const QUICK_KEYS = ["all", "attention", "due", "agents", "waiting", "blocked", "quiet", "recent"] as const;
export type QuickKey = typeof QUICK_KEYS[number];
export const ACTIVITY_LIMIT = 80;

/** Filter before ranking or truncating either sidebar list. Folded columns still count. */
export function filterBoard<T extends FilterTodo, E extends FilterEvent>(
  todos: T[], events: E[], columns: { id: string; type: string }[], projects: { id: string; name: string }[],
  view: View, search: string, now = Date.now(),
) {
  const live = (t: T) => t.status === "open" || t.status === "in_progress";
  const activeIds = new Set(todos.filter(live).map((t) => t.id));
  const activity = events.filter((e) => activeIds.has(e.todo_id));
  const reminders = new Set(activity.filter((e) => !e.read_at && (e.kind === "reminder" || e.kind === "due")).map((e) => e.todo_id));
  const waiting = new Set(columns.filter((c) => c.type === "waiting").map((c) => c.id));
  const quick: Record<QuickKey, (t: T) => boolean> = {
    all: () => true,
    attention: (t) => live(t) && (Date.parse(t.due_at ?? "") < now
      || t.agent_status === "blocked" || t.agent_status === "needs_review" || reminders.has(t.id)),
    due: (t) => Date.parse(t.due_at ?? "") < now + 48 * 3_600_000,
    agents: (t) => t.sessions.length > 0,
    blocked: (t) => !!t.is_blocked,
    waiting: (t) => t.agent_status === "waiting_on_reply" || waiting.has(t.column_id ?? ""),
    quiet: (t) => !!t.stale,
    recent: (t) => now - Date.parse(t.created_at) < 72 * 3_600_000,
  };
  const test = quick[QUICK_KEYS.find((key) => key === view.quick) ?? "all"];
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.replace(/^#/, ""));
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const matches = todos.filter((t) => {
    if (view.priorities?.length && !view.priorities.includes(t.effective_priority)) return false;
    if (view.projects.length && !view.projects.includes(t.project)) return false;
    if (view.tags.length && !t.tags.some((tag) => view.tags.includes(tag))) return false;
    if (!test(t)) return false;
    if (!words.length) return true;
    const hay = `${t.title} ${t.notes ?? ""} ${t.tags.join(" ")} ${t.project} ${names.get(t.project) ?? ""} ${t.waiting_on ?? ""} ${t.status_reason ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const byId = new Map(matches.map((t) => [t.id, t]));
  return { todos: matches, byId, events: activity.filter((e) => byId.has(e.todo_id)), quick, reminders };
}
