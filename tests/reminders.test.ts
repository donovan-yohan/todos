import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { deliverReminder, fireDueReminders, type ReminderEvent } from "../src/reminders.ts";
import { addTodo, getTodo, markDone, patchTodo, snoozeTodo } from "../src/store.ts";

describe("reminders", () => {
  let dir: string;
  let prev: string | undefined;
  let sent: ReminderEvent[];
  const collect = (ev: ReminderEvent) => { sent.push(ev); };
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "todos-remind-"));
    prev = process.env.TODOS_DB;
    process.env.TODOS_DB = join(dir, "todos.db");
    sent = [];
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.TODOS_DB;
    else process.env.TODOS_DB = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  test("fires once", async () => {
    const db = openDb();
    const todo = addTodo(db, { title: "Remind me", remind_at: ago(1), link: "https://example.com/x" });
    const first = await fireDueReminders(db, collect);
    expect(first).toEqual([{ id: todo.id, title: "Remind me", body: "Follow up", kind: "reminder", link: "https://example.com/x", open_url: "https://example.com/x" }]);
    expect(getTodo(db, todo.id)!.reminded_at).toBeTruthy();
    expect(await fireDueReminders(db, collect)).toEqual([]);
    expect(sent.length).toBe(1);
  });

  test("repeat follow-up reschedules until done", async () => {
    const db = openDb();
    const todo = addTodo(db, { title: "Ping", remind_at: ago(1), remind_every_minutes: 180 });
    const now = new Date();
    await fireDueReminders(db, collect, now);
    const t = getTodo(db, todo.id)!;
    expect(t.remind_at).toBe(new Date(+now + 180 * 60_000).toISOString());
    expect(t.reminded_at).toBeNull();
    expect((await fireDueReminders(db, collect, new Date(+now + 179 * 60_000))).length).toBe(0);
    expect((await fireDueReminders(db, collect, new Date(+now + 181 * 60_000))).length).toBe(1);
    markDone(db, todo.id);
    expect((await fireDueReminders(db, collect, new Date(+now + 999 * 60_000))).length).toBe(0);
  });

  test("snooze and remind_at changes clear reminded_at", async () => {
    const db = openDb();
    const todo = addTodo(db, { title: "Later", remind_at: ago(1) });
    await fireDueReminders(db, collect);
    expect(getTodo(db, todo.id)!.reminded_at).toBeTruthy();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const snoozed = snoozeTodo(db, todo.id, until)!;
    expect(snoozed.remind_at).toBe(until);
    expect(snoozed.reminded_at).toBeNull();
    await fireDueReminders(db, collect);
    patchTodo(db, todo.id, { title: "renamed" });
    expect(getTodo(db, todo.id)!.reminded_at).toBeNull();
    patchTodo(db, todo.id, { remind_at: ago(1) });
    expect((await fireDueReminders(db, collect)).length).toBe(1);
  });

  test("deadline notifies once; changing due_at re-arms it", async () => {
    const db = openDb();
    const todo = addTodo(db, { title: "Ship", due_at: ago(1) });
    addTodo(db, { title: "Later", due_at: new Date(Date.now() + 3_600_000).toISOString() });
    const first = await fireDueReminders(db, collect);
    expect(first.map((e) => [e.title, e.kind])).toEqual([["Due: Ship", "due"]]);
    expect(await fireDueReminders(db, collect)).toEqual([]);
    patchTodo(db, todo.id, { title: "Ship it" });
    expect(await fireDueReminders(db, collect)).toEqual([]);
    patchTodo(db, todo.id, { due_at: ago(2) });
    expect(getTodo(db, todo.id)!.due_notified_at).toBeNull();
    expect((await fireDueReminders(db, collect)).length).toBe(1);
  });

  test("migration leaves past deadlines quiet", async () => {
    const db = openDb();
    addTodo(db, { title: "Old", due_at: ago(60) });
    db.exec("ALTER TABLE todos DROP COLUMN due_notified_at");
    db.close();
    expect(await fireDueReminders(openDb(), collect)).toEqual([]);
  });
});

describe("deliverReminder", () => {
  const ev: ReminderEvent = { id: "a", title: "t", body: "b", kind: "reminder", link: null, open_url: null };
  test("no osascript when a notifier is connected", async () => {
    const broadcasts: string[] = [];
    let fallbacks = 0;
    const deps = {
      broadcast: (e: string) => { broadcasts.push(e); },
      fallback: async () => { fallbacks++; },
    };
    expect(await deliverReminder(ev, { ...deps, notifierConnected: () => true })).toBe("notifier");
    expect(fallbacks).toBe(0);
    expect(await deliverReminder(ev, { ...deps, notifierConnected: () => false })).toBe("osascript");
    expect(fallbacks).toBe(1);
    expect(broadcasts).toEqual(["reminder", "reminder"]);
  });
});
