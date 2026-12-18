import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addColumn, deleteColumn, listColumns, resolveColumn, updateColumn } from "../src/columns.ts";
import { openDb } from "../src/db.ts";
import { addEvent, listEvents, markRead } from "../src/events.ts";
import { filterBoard } from "../src/filters.ts";
import { rankNext } from "../src/next.ts";
import { fireDueReminders } from "../src/reminders.ts";
import { addTodo, attachSession, getTodo, listTodos, markDone, moveTodo, patchTodo, setAgentStatus, setWaiting, upsertPrStatus } from "../src/store.ts";

let dir: string;
let prev: string | undefined;
let db: Database;
const col = (name: string) => resolveColumn(db, name);
const where = (id: string) => listColumns(db).find((c) => c.id === getTodo(db, id)!.column_id)!.name;
const order = (name: string) =>
  (db.query("SELECT title FROM todos WHERE column_id = ? ORDER BY position").all(col(name).id) as { title: string }[]).map((r) => r.title);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-board-"));
  prev = process.env.TODOS_DB;
  process.env.TODOS_DB = join(dir, "todos.db");
  db = openDb();
});
afterEach(() => {
  db.close();
  if (prev === undefined) delete process.env.TODOS_DB;
  else process.env.TODOS_DB = prev;
  rmSync(dir, { recursive: true, force: true });
});

function run(...args: string[]) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/todos.ts"), ...args], {
    env: { ...process.env, TODOS_HOME: dir, PORT: "4747" },
  });
}

describe("Task dependencies", () => {
  function cli(...args: string[]) {
    const result = run(...args);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  }

  test("an existing board starts without dependencies and keeps its URL links", () => {
    const old = addTodo(db, { title: "Existing", link: "https://example.com/" });
    db.exec("DROP TABLE todo_dependencies");
    db.close();
    db = openDb();
    expect(getTodo(db, old.id)).toEqual(old);
    const next = addTodo(db, { title: "Next", dependencies: { blocked_by: [old.id] } });
    expect(getTodo(db, old.id)).toMatchObject({ links: old.links, blocks: [next.id] });
  });

  test("one link works in both directions across projects, including edits and filters", () => {
    const base = cli("add", "Base", "--project", "on-call");
    const top = cli("add", "Top", "--tag", "ship");
    const mid = cli("start", "Middle", "--agent", "codex", "--session", "s1", "--blocked-by", base, "--blocks", top);
    cli("edit", top, "--blocked-by", mid, "--link", "https://example.com/");
    expect(getTodo(db, mid)).toMatchObject({ blocked_by: [base], blocks: [top], is_blocked: true, work_status: "in_progress" });
    expect(JSON.parse(cli("ls", "--blocked", "--tag", "ship", "--json"))).toEqual([
      expect.objectContaining({ id: top, blocked_by: [mid], is_blocked: true, links: ["https://example.com/"] }),
    ]);
    expect(cli("ls", "--blocks", mid)).toContain(`Base blocks=${mid}`);
    expect(cli("ls", "--blocked-by", base, "--project", "general")).toContain("Middle");
    expect(cli("ls", "--unblocked")).toBe(cli("ls", "--project", "on-call"));
    expect(cli("activity", "--blocked-by", base)).toContain("Middle");
    expect(cli("next", "--blocks", mid)).toContain(base);
    expect(cli("next", "--project", "general", "--json")).toBe("null");
    expect(run("ls", "--blocked", "--unblocked").exitCode).toBe(1);
    cli("edit", base, "--remove-blocks", mid);
    cli("edit", top, "--remove-blocked-by", mid);
    expect(getTodo(db, mid)).toMatchObject({ blocked_by: [], blocks: [], is_blocked: false });
    expect(cli("ls", "--blocked")).toBe("");
  });

  test("concurrent CLI edits keep every prerequisite", async () => {
    const goal = addTodo(db, { title: "Release" });
    const ids = Array.from({ length: 6 }, (_, i) => addTodo(db, { title: `Step ${i}` }).id);
    const edits = ids.map((id) => Bun.spawn([
      process.execPath, join(import.meta.dir, "../bin/todos.ts"), "edit", goal.id, "--blocked-by", id,
    ], { env: { ...process.env, TODOS_HOME: dir }, stdout: "ignore", stderr: "inherit" }));
    expect(await Promise.all(edits.map((p) => p.exited))).toEqual(ids.map(() => 0));
    expect(getTodo(db, goal.id)!.blocked_by.sort()).toEqual(ids.sort());
  });

  test("all prerequisites must close, and reopening restores the block without moving the task", () => {
    const a = cli("add", "A"), b = cli("add", "B");
    const c = cli("add", "C", "--blocked-by", a, "--blocked-by", b);
    const before = getTodo(db, c)!;
    markDone(db, a);
    expect(getTodo(db, c)!.is_blocked).toBe(true);
    moveTodo(db, b, "canceled");
    expect(getTodo(db, c)).toEqual({ ...before, is_blocked: false });
    expect(cli("ls", "--all", "--blocks", c).split("\n")).toHaveLength(2);
    expect(cli("next")).toContain(c);
    moveTodo(db, a, "todo");
    // Moving A into Todo renumbers every position in that column.
    expect(getTodo(db, c)).toMatchObject({ is_blocked: true, column_id: before.column_id, updated_at: before.updated_at });
    expect(cli("next")).toContain(a);
    addEvent(db, { todo_id: c, kind: "reminder", title: "C" });
    expect(cli("next", "--view", "blocked")).toContain("C · reminder");
    patchTodo(db, c, { due_at: new Date(Date.now() - 60000).toISOString() });
    expect(cli("next")).toContain("C · overdue");
    setAgentStatus(db, c, "blocked", { reason: "Check this" });
    markDone(db, a);
    expect(getTodo(db, c)).toMatchObject({ is_blocked: false, agent_status: "blocked", status_reason: "Check this" });
  });

  test("rejects missing tasks, self-links and indirect cycles without partial writes", () => {
    const a = cli("add", "A"), b = cli("add", "B", "--blocked-by", a), c = cli("add", "C", "--blocked-by", b);
    const before = listTodos(db);
    expect(run("add", "Bad", "--blocked-by", a, "--blocked-by", "missing").stderr.toString()).toContain("No todo");
    expect(run("edit", a, "--blocks", a).stderr.toString()).toContain("itself");
    expect(run("edit", a, "--title", "Changed", "--blocked-by", c).stderr.toString()).toContain("cycle");
    expect(run("edit", b, "--remove-blocked-by", a, "--blocks", "missing").exitCode).toBe(1);
    expect(listTodos(db)).toEqual(before);
  });
});

describe("Priorities", () => {
  function cli(...args: string[]) {
    const result = run(...args);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  }

  test("existing cards migrate to medium, and bad inputs never change the card", () => {
    const old = addTodo(db, { title: "Existing" });
    db.exec("ALTER TABLE todos DROP COLUMN priority");
    db.close();
    db = openDb();
    expect(getTodo(db, old.id)).toEqual({ ...old, priority: "medium", effective_priority: "medium" });
    expect(run("add", "Bad", "--priority", "ASAP").exitCode).toBe(1);
    expect(run("edit", old.id, "--title", "Changed", "--priority", "highest").exitCode).toBe(1);
    expect(run("ls", "--min-priority", "new").exitCode).toBe(1);
    expect(run("next", "--priority", "low", "--min-priority", "high").exitCode).toBe(1);
    expect(listTodos(db)).toEqual([old]);
  });

  test("urgent wins before the cutoff and deadlines, high lifts routine work, and filters compose", () => {
    const urgent = cli("add", "Page", "--priority", "urgent", "--project", "on-call", "--tag", "support");
    const high = cli("add", "Review", "--priority", "high");
    for (let i = 0; i < 4; i++) addTodo(db, { title: "Ordinary" });
    const low = cli("start", "Track", "--priority", "low", "--agent", "codex", "--session", "s2");
    const past = addTodo(db, { title: "Past", due_at: new Date(Date.now() - 60000).toISOString() });
    expect(JSON.parse(cli("next", "--json"))).toMatchObject({ id: urgent, priority: "urgent", effective_priority: "urgent" });
    expect(cli("next", "1")).toContain(past.id);
    expect(cli("next", "2")).toContain(high);
    expect(cli("next", "--min-priority", "high", "1")).toContain(high);
    expect(cli("next", "--priority", "low")).toContain(low);
    expect(cli("ls", "--min-priority", "medium")).not.toContain(low);
    expect(cli("ls", "--priority", "urgent", "--project", "on-call", "--tag", "support")).toContain(urgent);
    expect(cli("activity", "--min-priority", "medium", "--json")).toBe("[]");
    expect(cli("activity", "--priority", "low")).toContain("Track");
    cli("edit", low, "--priority", "high");
    expect(cli("next", "--priority", "high")).toContain(low);
  });

  test("the highest active dependent lifts the full chain across filters without changing saved priorities", () => {
    const a = addTodo(db, { title: "Base", priority: "low" });
    const b = addTodo(db, { title: "Middle", priority: "low", dependencies: { blocked_by: [a.id] } });
    const c = addTodo(db, { title: "Top", project: "on-call", priority: "urgent", dependencies: { blocked_by: [b.id] } });
    const d = addTodo(db, { title: "Other", priority: "high", dependencies: { blocked_by: [a.id] } });
    expect(JSON.parse(cli("next", "--unblocked", "--priority", "urgent", "--project", "general", "--json")))
      .toMatchObject({ id: a.id, priority: "low", effective_priority: "urgent" });
    expect(cli("ls", "--priority", "urgent", "--unblocked")).toContain("inherited");
    markDone(db, b.id);
    expect(getTodo(db, a.id)?.effective_priority).toBe("high");
    moveTodo(db, b.id, "todo");
    expect(getTodo(db, a.id)?.effective_priority).toBe("urgent");
    patchTodo(db, c.id, { dependencies: { remove_blocked_by: [b.id] } });
    expect(getTodo(db, a.id)?.effective_priority).toBe("high");
    moveTodo(db, d.id, "canceled");
    expect(getTodo(db, a.id)).toMatchObject({ priority: "low", effective_priority: "low" });
  });

  test("a blocked urgent deadline stays visible after its prerequisite and before ordinary work", () => {
    const base = addTodo(db, { title: "Base", priority: "low" });
    const urgent = addTodo(db, { title: "Escalated", priority: "urgent", dependencies: { blocked_by: [base.id] },
      due_at: new Date(Date.now() - 60000).toISOString() });
    const high = addTodo(db, { title: "Other work", priority: "high" });
    expect(rankNext(listTodos(db), listColumns(db), []).map(({ t }) => t.id)).toEqual([base.id, urgent.id, high.id]);
    expect(cli("next", "1", "--unblocked")).toContain(high.id);
  });

  test("urgent cards bypass the three-card cutoff but never pull waiting or parked work into routine suggestions", () => {
    for (const column of ["Waiting", "Backlog", "Done", "Canceled"]) addTodo(db, { column, title: column, priority: "urgent" });
    const ids = Array.from({ length: 5 }, (_, i) => addTodo(db, { title: String(i), priority: "urgent" }).id);
    expect(rankNext(listTodos(db), listColumns(db), []).map(({ t }) => t.id)).toEqual(ids.reverse());
  });
});

describe("Next up", () => {
  function cli(...args: string[]) {
    const proc = run("next", ...args);
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString().trim();
  }

  test("selects by zero-based offset without changing board order", () => {
    expect(cli()).toBe("Nothing pressing.");
    expect(cli("--json")).toBe("null");
    const first = addTodo(db, { title: "First task", links: ["https://example.com/task"] });
    const third = addTodo(db, { title: "Third task" });
    const second = addTodo(db, { title: "Second task" });
    moveTodo(db, first.id, "Todo", 0);
    const before = listTodos(db);
    expect(cli()).toContain(`${first.id}  First task · up next`);
    expect(cli("0")).toBe(cli());
    expect(cli("1")).toContain(`${second.id}  Second task · up next`);
    expect(JSON.parse(cli("--json", "2"))).toMatchObject({ id: third.id });
    expect(JSON.parse(cli("--json"))).toEqual({
      id: first.id, title: "First task", project: "general", reason: "up next", detail: null,
      priority: "medium", effective_priority: "medium",
      links: ["https://example.com/task"], url: `http://127.0.0.1:4747/#${first.id}`,
    });
    expect(cli("3")).toBe("No Next up item at offset 3.");
    expect(cli("3", "--json")).toBe("null");
    expect(listTodos(db)).toEqual(before);
  });

  test("filters before the Todo cutoff and offset, with the same project, tag, search and view rules", () => {
    const a = addTodo(db, { title: "Check invoice", project: "on-call", tags: ["review"] });
    const b = addTodo(db, { title: "Fix invoice", project: "on-call", tags: ["fix"] });
    for (let i = 0; i < 4; i++) addTodo(db, { title: "Other inbox" });
    const urgent = addTodo(db, { title: "Other project", due_at: new Date(Date.now() - 60000).toISOString() });
    expect(cli()).toContain(urgent.id);
    expect(cli("--project", "On-call")).toContain(b.id);
    expect(cli("1", "--project", "on-call")).toContain(a.id);
    expect(cli("--project", "on-call", "--tag", "REVIEW", "--search", "INVOICE #review")).toContain(a.id);
    expect(cli("--tag", "review", "--tag", "fix", "--project", "on-call")).toContain(b.id);
    expect(cli("--project", "on-call", "--view", "attention", "--json")).toBe("null");
    expect(cli("--project", "on-call", "--project", "general", "--view", "due")).toContain(urgent.id);
    expect(run("next", "--view", "unknown").exitCode).toBe(1);
    expect(run("next", "--project", "missing").exitCode).toBe(1);
  });

  test("matching reminders survive other projects' activity and CLI reads leave them unread", () => {
    const a = addTodo(db, { title: "Page", project: "on-call", tags: ["triage"] });
    const b = addTodo(db, { title: "Unrelated" });
    addEvent(db, { todo_id: a.id, kind: "reminder", title: a.title });
    for (let i = 0; i < 201; i++) addEvent(db, { todo_id: b.id, kind: "due", title: b.title });
    const flags = ["--project", "on-call", "--view", "attention", "--tag", "triage", "--json"];
    expect(JSON.parse(cli(...flags))).toMatchObject({ id: a.id, reason: "reminder" });
    const result = run("activity", ...flags);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([expect.objectContaining({ todo_id: a.id, read_at: null })]);
    expect(JSON.parse(run("notifications", "--search", "unmatched", "--json").stdout.toString())).toEqual([]);
    expect(listEvents(db).filter((e) => !e.read_at)).toHaveLength(202);
  });

  test("rejects invalid offsets", () => {
    for (const offset of ["-1", "1.5", "abc", "9007199254740992"]) {
      const proc = run("next", offset);
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString().trim()).toBe("Offset must be a non-negative integer.");
    }
  });

  test("ranks deadlines, review flags, PRs, and reminders ahead of ordinary work", () => {
    const now = new Date(2026, 11, 10, 12);
    const before = new Date(2026, 11, 10, 10).toISOString();
    const due = new Date(2026, 11, 10, 15).toISOString();
    const overdue = addTodo(db, { title: "Overdue", due_at: before });
    const blocked = addTodo(db, { title: "Blocked" });
    setAgentStatus(db, blocked.id, "blocked");
    const review = addTodo(db, { title: "Review" });
    setAgentStatus(db, review.id, "review");
    db.query("UPDATE todos SET status_at = ? WHERE id = ?").run(now.toISOString(), review.id);
    const prUrl = "https://github.com/example/repo/pull/1";
    const pr = addTodo(db, { title: "PR", links: [prUrl] });
    upsertPrStatus(db, {
      key: "example/repo#1", url: prUrl, owner: "example", repo: "repo", number: 1, title: "PR", state: "OPEN",
      draft: false, unresolved: 1, threads_total: 1, author: "me", viewer_is_author: true, turn: "me",
      turn_reason: "1 unresolved", updated_at: before, checked_at: before,
    });
    const reminder = addTodo(db, { title: "Reminder", column: "Waiting" });
    addEvent(db, { todo_id: reminder.id, kind: "reminder", title: reminder.title });
    const today = addTodo(db, { title: "Due today", due_at: due });
    const active = addTodo(db, { title: "In progress", column: "In Progress" });
    const next = addTodo(db, { title: "Next" });
    markDone(db, addTodo(db, { title: "Done", due_at: before }).id);
    const ranked = rankNext(listTodos(db), listColumns(db), listEvents(db), now);
    expect(ranked.map(({ t, reason }) => [t.id, reason])).toEqual([
      [overdue.id, "overdue"], [blocked.id, "blocked"], [pr.id, "your move"], [review.id, "needs review"],
      [reminder.id, "reminder"], [today.id, "due today"], [active.id, "in progress"], [next.id, "up next"],
    ]);
  });
});

describe("columns", () => {
  test("a new board has the default columns with backlog, done, and canceled folded", () => {
    expect(listColumns(db).map((c) => `${c.name}:${c.type}:${c.collapsed ? "folded" : "open"}`)).toEqual([
      "Backlog:backlog:folded", "Todo:todo:open", "In Progress:in_progress:open", "Waiting:waiting:open", "Done:done:folded", "Canceled:canceled:folded",
    ]);
  });

  test("existing todos without a column land by status, waiting ones in Waiting", () => {
    const a = addTodo(db, { title: "open" }), b = addTodo(db, { title: "busy", status: "in_progress" });
    const c = addTodo(db, { title: "done" });
    markDone(db, c.id);
    setWaiting(db, b.id, "Sam", { remind_at: new Date(Date.now() + 3_600_000).toISOString() });
    db.exec("UPDATE todos SET column_id = NULL, position = NULL");
    db.close();
    db = openDb();
    expect([where(a.id), where(b.id), where(c.id)]).toEqual(["Todo", "Waiting", "Done"]);
  });

  test("new todos go to the top of their column; --column picks a column by name or work status", () => {
    addTodo(db, { title: "first" });
    addTodo(db, { title: "second" });
    expect(order("Todo")).toEqual(["second", "first"]);
    const b = addTodo(db, { title: "later", column: "backlog" });
    expect([where(b.id), getTodo(db, b.id)!.status, getTodo(db, b.id)!.work_status]).toEqual(["Backlog", "open", "backlog"]);
  });

  test("moving sets status, order, and completed_at", () => {
    const a = addTodo(db, { title: "a" }), b = addTodo(db, { title: "b" }), c = addTodo(db, { title: "c" });
    moveTodo(db, a.id, "Todo", 0);
    expect(order("Todo")).toEqual(["a", "c", "b"]);
    moveTodo(db, b.id, "in progress");
    expect([getTodo(db, b.id)!.status, getTodo(db, b.id)!.work_status]).toEqual(["in_progress", "in_progress"]);
    moveTodo(db, b.id, "Done");
    expect(getTodo(db, b.id)!.status).toBe("done");
    expect(getTodo(db, b.id)!.completed_at).not.toBeNull();
    moveTodo(db, b.id, "Todo", 1);
    expect([getTodo(db, b.id)!.status, getTodo(db, b.id)!.completed_at]).toEqual(["open", null]);
    expect(order("Todo")).toEqual(["a", "b", "c"]);
  });

  test("status changes from the CLI and API move the card", () => {
    const a = addTodo(db, { title: "a" });
    markDone(db, a.id);
    expect(where(a.id)).toBe("Done");
    patchTodo(db, a.id, { status: "open" });
    expect(where(a.id)).toBe("Todo");
    patchTodo(db, a.id, { status: "dismissed", completed_at: new Date().toISOString() });
    expect(where(a.id)).toBe("Canceled");
  });

  test("waiting moves to Waiting; clear moves it to Todo; dragging out of Waiting clears who it waits on", () => {
    const a = addTodo(db, { title: "a", status: "in_progress" });
    const later = new Date(Date.now() + 3_600_000).toISOString();
    setWaiting(db, a.id, "Sam", { remind_at: later });
    expect(where(a.id)).toBe("Waiting");
    setAgentStatus(db, a.id, "clear");
    expect(where(a.id)).toBe("Todo");
    setWaiting(db, a.id, "Sam", { remind_at: later });
    moveTodo(db, a.id, "Todo");
    expect([getTodo(db, a.id)!.agent_status, getTodo(db, a.id)!.waiting_on]).toEqual([null, null]);
    moveTodo(db, a.id, "Waiting");
    expect(getTodo(db, a.id)!.agent_status).toBe("waiting_on_reply");
  });

  test("blocked and needs review are my move: the card goes to Todo, even with an In Review column", () => {
    const a = addTodo(db, { title: "a", status: "in_progress" });
    setAgentStatus(db, a.id, "review");
    expect([where(a.id), getTodo(db, a.id)!.agent_status]).toEqual(["Todo", "needs_review"]);
    moveTodo(db, a.id, "In Progress");
    setAgentStatus(db, a.id, "clear");
    addColumn(db, { name: "In Review", type: "review", index: 3 });
    setAgentStatus(db, a.id, "blocked");
    expect(where(a.id)).toBe("Todo");
    moveTodo(db, a.id, "In Review");
    setAgentStatus(db, a.id, "review");
    expect(where(a.id)).toBe("Todo");
  });

  test("a card in progress with a live session stays put and keeps the badge", () => {
    const a = addTodo(db, { title: "a", status: "in_progress" });
    attachSession(db, a.id, { agent: "claude", session_id: "s1", pane_id: "block:1" });
    expect(getTodo(db, a.id)!.live_session).toBe(true);
    setAgentStatus(db, a.id, "blocked");
    expect([where(a.id), getTodo(db, a.id)!.agent_status]).toEqual(["In Progress", "blocked"]);
    setWaiting(db, a.id, "Sam", { remind_at: new Date(Date.now() + 3_600_000).toISOString() });
    expect(where(a.id)).toBe("In Progress");
    // A session without a pane is not live.
    const b = addTodo(db, { title: "b", status: "in_progress" });
    attachSession(db, b.id, { agent: "claude", session_id: "s2" });
    setAgentStatus(db, b.id, "review");
    expect(where(b.id)).toBe("Todo");
  });

  test("signals never move cards out of backlog, done, or canceled", () => {
    const a = addTodo(db, { title: "a", column: "Backlog" });
    setAgentStatus(db, a.id, "blocked");
    expect(where(a.id)).toBe("Backlog");
    setWaiting(db, a.id, "Sam", { remind_at: new Date(Date.now() + 3_600_000).toISOString() });
    expect(where(a.id)).toBe("Backlog");
    const d = addTodo(db, { title: "d" });
    markDone(db, d.id);
    setAgentStatus(db, d.id, "review");
    expect(where(d.id)).toBe("Done");
  });

  test("deleting keeps every status covered and moves the column's todos", () => {
    const a = addTodo(db, { title: "a", column: "Backlog" });
    expect(() => deleteColumn(db, col("Done").id)).toThrow(/Keep at least one done column/);
    deleteColumn(db, col("Backlog").id);
    expect(where(a.id)).toBe("Todo");
    expect(listColumns(db).map((c) => c.position)).toEqual([1, 2, 3, 4, 5]);
  });

  test("retyping a column moves its todos to the new status", () => {
    const a = addTodo(db, { title: "a", column: "Backlog" });
    updateColumn(db, col("Backlog").id, { name: "Shipped", type: "done" });
    expect([getTodo(db, a.id)!.status, getTodo(db, a.id)!.completed_at === null]).toEqual(["done", false]);
    expect(() => updateColumn(db, col("Todo").id, { type: "done" })).toThrow(/Keep at least one todo or backlog column/);
  });
});

describe("activity log", () => {
  test("moving to Done removes read and unread activity even before the event feed refreshes", () => {
    const open = addTodo(db, { title: "Still open" });
    const done = addTodo(db, { title: "Finished" });
    addEvent(db, { todo_id: open.id, kind: "handoff", title: open.title });
    addEvent(db, { todo_id: done.id, kind: "review", title: done.title });
    markRead(db);
    addEvent(db, { todo_id: done.id, kind: "reminder", title: done.title });
    const events = listEvents(db);
    expect(events).toHaveLength(3);

    moveTodo(db, done.id, "Done");
    const columns = listColumns(db);
    const board = filterBoard(listTodos(db), events, columns, [], { quick: "all", projects: [], tags: [] }, "");
    expect(board.byId.get(done.id)?.status).toBe("done");
    expect(board.events.map(e => e.todo_id)).toEqual([open.id]);
    expect(board.reminders.has(done.id)).toBe(false);
    expect(rankNext(board.todos, columns, events).some(({ t }) => t.id === done.id)).toBe(false);
    expect(listEvents(db, 1).map(e => e.todo_id)).toEqual([open.id]);
  });

  test("reminders, deadlines, agent signals, and handoffs are logged", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const a = addTodo(db, { title: "remind me", remind_at: past, due_at: past });
    await fireDueReminders(db, () => {});
    setAgentStatus(db, a.id, "blocked", { reason: "creds", by: "claude" });
    patchTodo(db, a.id, { handoff: "Pushed the fix" });
    const kinds = listEvents(db).map((e) => e.kind).sort();
    expect(kinds).toEqual(["blocked", "due", "handoff", "reminder"]);
    expect(listEvents(db).find((e) => e.kind === "blocked")).toMatchObject({ detail: "creds", by: "claude", title: "remind me" });
  });

  test("unread first, most urgent first, then newest; read ones follow", () => {
    const a = addTodo(db, { title: "a" });
    addEvent(db, { todo_id: a.id, kind: "handoff", title: "h" });
    addEvent(db, { todo_id: a.id, kind: "reminder", title: "r" });
    addEvent(db, { todo_id: a.id, kind: "waiting", title: "w" });
    const old = addEvent(db, { todo_id: a.id, kind: "due", title: "d" });
    void old;
    const due = listEvents(db).find((e) => e.kind === "due")!;
    markRead(db, [due.id]);
    expect(listEvents(db).map((e) => e.kind)).toEqual(["reminder", "waiting", "handoff", "due"]);
    expect(markRead(db)).toBe(3);
  });
});
