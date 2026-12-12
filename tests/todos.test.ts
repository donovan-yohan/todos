import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAgent } from "../src/agents/index.ts";
import { normalizeTags } from "../src/tags.ts";
import { openDb } from "../src/db.ts";
import { addTodo, attachSession, detachSession, findSession, getTodo, patchTodo } from "../src/store.ts";

describe("tags and agents", () => {
  test("tag normalization", () => {
    expect(normalizeTags(" Foo, bar ,FOO,,")).toEqual(["foo", "bar"]);
    expect(normalizeTags([" A ", "a", "b"])).toEqual(["a", "b"]);
  });
  test("agent detection", () => {
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" })).toEqual({ agent: "claude", session_id: "c1" });
    expect(detectAgent({ CODEX_THREAD_ID: "x1" })).toEqual({ agent: "codex", session_id: "x1" });
    expect(detectAgent({}, "pi", "s")).toEqual({ agent: "pi", session_id: "s" });
    expect(() => detectAgent({})).toThrow(/--agent/);
  });
});

describe("store", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "todos-store-"));
    prev = process.env.TODOS_DB;
    process.env.TODOS_DB = join(dir, "todos.db");
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.TODOS_DB;
    else process.env.TODOS_DB = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  test("defaults, rejects bad project, persists tags", () => {
    const db = openDb();
    const t = addTodo(db, { title: "a", tags: ["X", "x", "y"] });
    expect(t.project).toBe("general");
    expect(t.tags).toEqual(["x", "y"]);
    expect(() => addTodo(db, { title: "b", project: "bogus" })).toThrow(/No project "bogus"/);
    expect(patchTodo(db, t.id, { project: "On-call" })!.project).toBe("on-call");
    expect(() => patchTodo(db, t.id, { project: "bogus" })).toThrow();
  });

  test("attach adds a link and keeps the others", () => {
    const db = openDb();
    const a = addTodo(db, { title: "a" });
    const b = addTodo(db, { title: "b" });
    const k = { agent: "claude", session_id: "s1" };
    attachSession(db, a.id, { ...k, cwd: "/x", role: "orchestrator" });
    attachSession(db, b.id, { ...k, cwd: "/y" });
    attachSession(db, b.id, { ...k, cwd: "/z" });
    expect(getTodo(db, a.id)!.sessions.length).toBe(1);
    expect(getTodo(db, b.id)!.sessions.length).toBe(1);
    expect(getTodo(db, b.id)!.sessions[0]!.cwd).toBe("/z");
    expect(() => detachSession(db, k)).toThrow(new RegExp(`${a.id}  a\\n.*${b.id}  b`));
    expect(detachSession(db, k, b.id)).toBe(true);
    expect(getTodo(db, a.id)!.sessions.length).toBe(1);
    expect(detachSession(db, k)).toBe(true);
    expect(findSession(db, k)).toBeNull();
  });

  test("migration drops the old unique index and keeps rows", () => {
    const d = new Database(process.env.TODOS_DB!, { create: true });
    d.exec(`CREATE TABLE todo_sessions (todo_id TEXT NOT NULL, agent TEXT NOT NULL, session_id TEXT, cwd TEXT,
      transcript_path TEXT, rex_block_id TEXT, pane_closed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE UNIQUE INDEX todo_sessions_agent_session_uq ON todo_sessions(agent, session_id) WHERE session_id IS NOT NULL;
      INSERT INTO todo_sessions VALUES ('t1','claude','s',NULL,NULL,NULL,0,'2026-01-01','2026-01-01');`);
    d.close();
    const db = openDb();
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'todo_sessions_agent_session_uq'").get()).toBeNull();
    const b = addTodo(db, { title: "b" });
    attachSession(db, b.id, { agent: "claude", session_id: "s" });
    expect(db.query("SELECT COUNT(*) AS n FROM todo_sessions WHERE session_id = 's'").get()).toEqual({ n: 2 });
  });

  test("pane-only row is found by pane", () => {
    const db = openDb();
    const a = addTodo(db, { title: "a" });
    attachSession(db, a.id, { agent: "pi", pane_id: "blk" });
    attachSession(db, a.id, { agent: "pi", pane_id: "blk" });
    expect(getTodo(db, a.id)!.sessions.length).toBe(1);
  });

  test("migration keeps old rows and moves sessions once", () => {
    const path = process.env.TODOS_DB!;
    const old = new Database(path, { create: true });
    old.exec(`CREATE TABLE todos (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT,
      status TEXT NOT NULL, due_at TEXT, remind_at TEXT, reminded_at TEXT,
      source TEXT NOT NULL, claude_session_id TEXT, cwd TEXT, transcript_path TEXT, rex_block_id TEXT,
      pane_closed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      completed_at TEXT, last_activity_at TEXT);
      INSERT INTO todos (id,title,status,source,claude_session_id,cwd,created_at,updated_at)
        VALUES ('t1','old','in_progress','claude','sess','/c','2026-01-01','2026-01-01'),
               ('t2','plain','open','manual',NULL,NULL,'2026-01-01','2026-01-01');`);
    old.close();
    const db = openDb();
    const t = getTodo(db, "t1")!;
    expect(t.project).toBe("general");
    expect(t.tags).toEqual([]);
    expect(t.sessions[0]).toMatchObject({ agent: "claude", session_id: "sess", cwd: "/c" });
    detachSession(db, { agent: "claude", session_id: "sess" });
    db.close();
    expect(getTodo(openDb(), "t1")!.sessions.length).toBe(0); // not re-migrated
    expect(getTodo(openDb(), "t2")).not.toBeNull();
  });

  test("rebuilds the draft todo_sessions table", () => {
    const db0 = openDb();
    db0.exec(`DROP TABLE todo_sessions; DROP INDEX IF EXISTS todo_sessions_agent_session_uq;
      CREATE TABLE todo_sessions (todo_id TEXT NOT NULL, claude_session_id TEXT NOT NULL UNIQUE, cwd TEXT,
        transcript_path TEXT, rex_block_id TEXT, pane_closed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      INSERT INTO todo_sessions VALUES ('t','cs','/d',NULL,'blk',0,'2026-01-01','2026-01-02');`);
    db0.close();
    const row = openDb().query("SELECT agent, session_id, rex_block_id FROM todo_sessions").all();
    expect(row).toEqual([{ agent: "claude", session_id: "cs", rex_block_id: "blk" }]);
  });
});
