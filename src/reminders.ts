import type { Database } from "bun:sqlite";
import { getConfig } from "./config.ts";
import { openUrl } from "./links.ts";
import { dueDeadlines, dueReminders, patchTodo } from "./store.ts";
import { macNotify } from "./notify.ts";
import { addEvent } from "./events.ts";

export type ReminderEvent = {
  id: string;
  title: string;
  body: string;
  kind: "reminder" | "due";
  link: string | null;
  /** What Open should launch: the primary link as a deep link when openIn is app, else the https URL. */
  open_url: string | null;
};

/**
 * Mark due reminders and deadlines as fired, then notify. Marking first means a crash
 * mid-notify still counts as fired, so each one fires once. Repeating reminders reschedule.
 */
export async function fireDueReminders(
  db: Database,
  notify: (ev: ReminderEvent) => unknown,
  now = new Date(),
): Promise<ReminderEvent[]> {
  const ts = now.toISOString();
  const events: ReminderEvent[] = [];
  const open = (link: string | null) => (link ? openUrl(link, getConfig().links) : null);
  for (const t of dueReminders(db, ts)) {
    if (t.remind_every_minutes) {
      const next = new Date(now.getTime() + t.remind_every_minutes * 60_000).toISOString();
      patchTodo(db, t.id, { remind_at: next, reminded_at: null });
    } else {
      patchTodo(db, t.id, { reminded_at: ts });
    }
    events.push({ id: t.id, title: t.title, body: t.notes ?? "Follow up", kind: "reminder", link: t.link, open_url: open(t.link) });
    addEvent(db, { todo_id: t.id, kind: "reminder", title: t.title, detail: t.notes });
  }
  for (const t of dueDeadlines(db, ts)) {
    patchTodo(db, t.id, { due_notified_at: ts });
    events.push({ id: t.id, title: `Due: ${t.title}`, body: t.notes ?? "Deadline reached", kind: "due", link: t.link, open_url: open(t.link) });
    addEvent(db, { todo_id: t.id, kind: "due", title: t.title, detail: t.notes });
  }
  for (const ev of events) await notify(ev);
  return events;
}

/** Send to SSE clients; fall back to osascript only when no notifier app is listening. */
export async function deliverReminder(
  ev: ReminderEvent,
  deps: {
    notifierConnected: () => boolean;
    broadcast: (event: string, data: unknown) => void;
    fallback?: (title: string, body: string) => Promise<void>;
  },
): Promise<"notifier" | "osascript"> {
  deps.broadcast("reminder", ev);
  if (deps.notifierConnected()) return "notifier";
  await (deps.fallback ?? macNotify)(ev.title, ev.body);
  return "osascript";
}
