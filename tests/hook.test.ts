import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { handleHookEvent } from "../src/hook-logic.ts";
import { addTodo, attachSession, findSession, listTodos } from "../src/store.ts";

const claude = (session_id: string) => ({ agent: "claude", session_id });
const rows = (db: ReturnType<typeof openDb>) => db.query("SELECT count(*) AS n FROM todo_sessions").get() as { n: number };

describe("hook events", () => {
  let dir: string;
  let prev: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "todos-hook-"));
    prev = process.env.TODOS_DB;
    process.env.TODOS_DB = join(dir, "todos.db");
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.TODOS_DB;
    else process.env.TODOS_DB = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  test("SessionStart and SessionEnd never create rows", () => {
    const db = openDb();
    for (const hook_event_name of ["SessionStart", "SessionEnd", "UserPromptSubmit"]) {
      handleHookEvent(db, { hook_event_name, session_id: "ghost", cwd: "/tmp", prompt: "hi" } as never, { id: "b:1", group: null });
    }
    expect(listTodos(db).length).toBe(0);
    expect(rows(db).n).toBe(0);
  });

  test("SessionStart updates a linked session without duplicating", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    attachSession(db, t.id, { ...claude("sess-2"), cwd: "/tmp/b", pane_id: "block:old" });
    handleHookEvent(db, { hook_event_name: "SessionStart", session_id: "sess-2", cwd: "/tmp/b2" }, { id: "block:new", group: null });
    const s = listTodos(db)[0]!.sessions;
    expect(s.length).toBe(1);
    expect(s[0]!.pane_id).toBe("block:new");
    expect(s[0]!.cwd).toBe("/tmp/b2");
    expect(listTodos(db).length).toBe(1);
  });

  test("SessionEnd marks pane closed; other agents are untouched", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    attachSession(db, t.id, claude("same-id"));
    attachSession(db, t.id, { agent: "codex", session_id: "same-id" });
    handleHookEvent(db, { hook_event_name: "SessionEnd", session_id: "same-id" });
    expect(findSession(db, claude("same-id"))!.pane_closed).toBe(1);
    expect(findSession(db, { agent: "codex", session_id: "same-id" })!.pane_closed).toBe(0);
  });

  test("SessionEnd updates every todo the session links to", () => {
    const db = openDb();
    const a = addTodo(db, { title: "a" }), b = addTodo(db, { title: "b" });
    attachSession(db, a.id, claude("multi"));
    attachSession(db, b.id, claude("multi"));
    handleHookEvent(db, { hook_event_name: "SessionStart", session_id: "multi", cwd: "/n" }, { id: "blk", group: null });
    handleHookEvent(db, { hook_event_name: "SessionEnd", session_id: "multi" });
    for (const t of [a, b]) expect(findSession(db, claude("multi"), t.id)).toMatchObject({ cwd: "/n", pane_id: "blk", pane_closed: 1 });
  });

  test("hook script prints nothing to stdout", async () => {
    const script = join(import.meta.dir, "../hooks/claude-hook.ts");
    const payload = JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "sess-silent",
      cwd: "/tmp",
      source: "startup",
    });
    const proc = Bun.spawn(["bun", script], {
      stdin: new TextEncoder().encode(payload),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TODOS_DB: join(dir, "silent.db") },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });
});
