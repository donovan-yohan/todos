import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LINK_CONFIG } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { buildDigest, digestText, groupDigest } from "../src/digest.ts";
import { syncPrs } from "../src/github.ts";
import { VIEWER, fakeGh, prNode } from "./gh-fake.ts";
import {
  addTodo, attachSession, getTodo, isStale, listTodos, openTarget, patchTodo, setAgentStatus, setWaiting, todoForSession,
} from "../src/store.ts";

const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const ahead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const PR = "https://github.com/o/r/pull/7";

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-agent-"));
  prev = process.env.TODOS_DB;
  process.env.TODOS_DB = join(dir, "todos.db");
});
afterEach(() => {
  if (prev === undefined) delete process.env.TODOS_DB;
  else process.env.TODOS_DB = prev;
  rmSync(dir, { recursive: true, force: true });
});

/** Backdate every activity timestamp, as if nothing happened for `h` hours. */
function age(db: ReturnType<typeof openDb>, id: string, h: number) {
  db.query("UPDATE todos SET updated_at=?, last_activity_at=?, status_at=CASE WHEN status_at IS NULL THEN NULL ELSE ? END WHERE id=?")
    .run(ago(h), ago(h), ago(h), id);
}

describe("agent status and waiting", () => {
  test("status set, aliases, reason, clear", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    const b = setAgentStatus(db, t.id, "blocked", { reason: "migrations failing", by: "claude" })!;
    expect(b).toMatchObject({ agent_status: "blocked", status_reason: "migrations failing", status_by: "claude" });
    expect(b.status_at).toBeTruthy();
    expect(setAgentStatus(db, t.id, "review")!.agent_status).toBe("needs_review");
    expect(() => setAgentStatus(db, t.id, "bogus")).toThrow(/Unknown status/);
    const c = setAgentStatus(db, t.id, "clear")!;
    expect(c).toMatchObject({ agent_status: null, status_reason: null, waiting_on: null });
  });

  test("wait sets who, link, reminder; clear drops waiting_on", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    const remind = ahead(3);
    const w = setWaiting(db, t.id, "Sam", { link: "https://slack.com/x", remind_at: remind, by: "codex" })!;
    expect(w).toMatchObject({ agent_status: "waiting_on_reply", waiting_on: "Sam", link: "https://slack.com/x", remind_at: remind, reminded_at: null });
    expect(() => setWaiting(db, t.id, " ", { remind_at: remind })).toThrow();
    expect(setAgentStatus(db, t.id, "blocked")!.waiting_on).toBeNull();
    setWaiting(db, t.id, "Ana", { remind_at: remind });
    expect(setAgentStatus(db, t.id, "clear")!).toMatchObject({ agent_status: null, waiting_on: null });
  });

  test("handoff stamps handoff_at; unrelated patches keep it", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    const h = patchTodo(db, t.id, { handoff: "Shipped; next QA; https://e.x/1" })!;
    expect(h.handoff_at).toBeTruthy();
    expect(patchTodo(db, t.id, { title: "y" })!.handoff_at).toBe(h.handoff_at);
    expect(patchTodo(db, t.id, { handoff: "" })!).toMatchObject({ handoff: null, handoff_at: null });
  });

  test("resolves the todo from the session env, then the pane", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    attachSession(db, t.id, { agent: "claude", session_id: "c1" });
    attachSession(db, t.id, { agent: "pi", pane_id: "blk" });
    expect(todoForSession(db, { CLAUDE_CODE_SESSION_ID: "c1" })).toBe(t.id);
    expect(todoForSession(db, {}, undefined, undefined, "blk")).toBe(t.id);
    expect(todoForSession(db, { CODEX_THREAD_ID: "nope" }, undefined, undefined, "blk")).toBe(t.id);
    expect(() => todoForSession(db, { CODEX_THREAD_ID: "nope" })).toThrow(/not linked/);
  });

  test("several open links error with candidates; closed links are skipped", () => {
    const db = openDb();
    const a = addTodo(db, { title: "first" }), b = addTodo(db, { title: "second" });
    const env = { CLAUDE_CODE_SESSION_ID: "m" };
    attachSession(db, a.id, { agent: "claude", session_id: "m" });
    attachSession(db, b.id, { agent: "claude", session_id: "m" });
    expect(() => todoForSession(db, env)).toThrow(new RegExp(`${a.id}  first[\\s\\S]*${b.id}  second`));
    patchTodo(db, a.id, { status: "done" });
    expect(todoForSession(db, env)).toBe(b.id);
  });
});

describe("orchestrator and workers", () => {
  test("roles, parent links, and Open target", () => {
    const db = openDb();
    const t = addTodo(db, { title: "x" });
    const w1 = attachSession(db, t.id, { agent: "codex", session_id: "w1" });
    expect(w1).toMatchObject({ role: "worker", parent_session_id: null });
    const orch = attachSession(db, t.id, { agent: "claude", session_id: "o", role: "orchestrator" });
    const w2 = attachSession(db, t.id, { agent: "cursor", session_id: "w2" });
    expect(w2.parent_session_id).toBe(orch.id);
    const todo = getTodo(db, t.id)!;
    expect(todo.sessions[0]!.session_id).toBe("o");
    expect(todo.sessions.map((s) => s.role)).toEqual(["orchestrator", "worker", "worker"]);
    expect(todo.sessions.find((s) => s.session_id === "w1")!.parent_session_id).toBe(orch.id);
    // The worker seen most recently does not outrank the orchestrator.
    db.query("UPDATE todo_sessions SET last_seen_at=? WHERE session_id='w1'").run(ahead(1));
    expect(openTarget(getTodo(db, t.id)!.sessions)!.session_id).toBe("o");
    // Re-attaching without a role keeps it on the same todo, and a new link starts as a worker.
    expect(attachSession(db, t.id, { agent: "claude", session_id: "o" }).role).toBe("orchestrator");
    const other = addTodo(db, { title: "y" });
    expect(attachSession(db, other.id, { agent: "claude", session_id: "o" }).role).toBe("worker");
    expect(openTarget(getTodo(db, t.id)!.sessions)!.session_id).toBe("o");
    expect(openTarget([])).toBeNull();
  });
});

describe("staleness", () => {
  test("rules", () => {
    const db = openDb();
    const open = addTodo(db, { title: "plain open" });
    const prog = addTodo(db, { title: "in progress", status: "in_progress" });
    const flagged = addTodo(db, { title: "blocked" });
    setAgentStatus(db, flagged.id, "blocked");
    const later = addTodo(db, { title: "reminder ahead", status: "in_progress", remind_at: ahead(2) });
    const fresh = addTodo(db, { title: "fresh", status: "in_progress" });
    for (const t of [open, prog, flagged, later]) age(db, t.id, 30);
    const stale = Object.fromEntries(listTodos(db).map((t) => [t.title, t.stale]));
    expect(stale).toEqual({ "plain open": false, "in progress": true, blocked: true, "reminder ahead": false, fresh: false });
    patchTodo(db, prog.id, { handoff: "still going" });
    expect(getTodo(db, prog.id)!.stale).toBe(false);
    const base = { status: "in_progress" as const, agent_status: null, remind_at: null, status_at: null, handoff_at: null };
    expect(isStale({ ...base, last_activity_at: ago(23), updated_at: ago(30) })).toBe(false);
    expect(isStale({ ...base, last_activity_at: null, updated_at: ago(25), remind_at: ago(1) })).toBe(true);
    expect(isStale({ ...base, status: "done", last_activity_at: null, updated_at: ago(99) })).toBe(false);
  });
});

describe("digest", () => {
  test("groups each todo once, in order, with links", () => {
    const db = openDb();
    const over = addTodo(db, { title: "overdue", due_at: ago(2) });
    setAgentStatus(db, over.id, "blocked");
    const eod = new Date(); eod.setHours(23, 59, 0, 0);
    if (eod.getTime() > Date.now()) addTodo(db, { title: "today", due_at: eod.toISOString() });
    const need = addTodo(db, { title: "needs review ABC-12" });
    setAgentStatus(db, need.id, "review", { reason: "diff ready", by: "codex" });
    const wait = addTodo(db, { title: "waiting", link: "https://example.com/t" });
    setWaiting(db, wait.id, "Sam", { remind_at: ahead(3) });
    const stale = addTodo(db, { title: "stale", status: "in_progress" });
    age(db, stale.id, 50);
    addTodo(db, { title: "busy", status: "in_progress" });
    addTodo(db, { title: "plain" });
    const groups = groupDigest(listTodos(db));
    const titles = (g: keyof typeof groups) => groups[g].map((t) => t.title);
    expect(titles("overdue")).toEqual(["overdue"]);
    expect(titles("attention")).toEqual(["needs review ABC-12"]);
    expect(titles("waiting")).toEqual(["waiting"]);
    expect(titles("stale")).toEqual(["stale"]);
    expect(titles("in_progress")).toEqual(["busy"]);
    const d = buildDigest(listTodos(db), "http://127.0.0.1:4747", { ...DEFAULT_LINK_CONFIG, linearWorkspace: "acme", linearPrefixes: ["ABC"] });
    expect(d.waiting[0]).toMatchObject({ detail: "waiting on Sam · 0m", link: "https://example.com/t", url: `http://127.0.0.1:4747/#${wait.id}` });
    expect(d.attention[0]!.refs).toEqual(["https://linear.app/acme/issue/ABC-12"]);
    const text = digestText(d);
    expect(text).toContain("Needs attention (1)\n- needs review ABC-12");
    expect(text).toContain("needs review · diff ready · codex");
    expect(text).not.toContain("plain");
    expect(text).not.toContain("|");
    expect(digestText(buildDigest([], "x"))).toBe("Nothing needs attention.");
  });
});

describe("PR merge detection", () => {
  const gh = (state: "OPEN" | "MERGED" | "CLOSED", mergedAt: string | null = null) =>
    fakeGh({ prs: { [PR]: prNode(PR, { state, mergedAt }) } });

  test("records state, ignores non-PR and closed todos; polling is not activity", async () => {
    const db = openDb();
    const t = addTodo(db, { title: "pr", link: PR });
    addTodo(db, { title: "issue", link: "https://github.com/o/r/issues/7" });
    const done = addTodo(db, { title: "done pr", link: "https://github.com/o/r/pull/99" });
    patchTodo(db, done.id, { status: "done" });
    const now = new Date();
    const s = gh("OPEN");
    await syncPrs(db, s.run, VIEWER, { now });
    expect(s.graphqlCalls().length).toBe(1);
    expect(s.graphqlCalls()[0]!.join(" ")).toContain("p7: pullRequest(number:7)");
    expect(s.graphqlCalls()[0]!.join(" ")).not.toContain("p99:");
    expect(getTodo(db, t.id)).toMatchObject({ pr_state: "open", pr_checked_at: now.toISOString() });
    await syncPrs(db, s.run, VIEWER);
    const before = getTodo(db, t.id)!;
    await syncPrs(db, gh("MERGED", "2026-12-09T15:00:00Z").run, VIEWER);
    const after = getTodo(db, t.id)!;
    // Own open PR waiting on review: their move, so the card went to Waiting; merged leaves it there.
    expect(after).toMatchObject({ pr_state: "merged", status: "in_progress", work_status: "waiting", handoff: null });
    expect(after.updated_at).toBe(before.updated_at);
  });

  test("failures keep the old state; link changes reset it", async () => {
    const db = openDb();
    const t = addTodo(db, { title: "pr", link: PR });
    await syncPrs(db, gh("CLOSED").run, VIEWER);
    expect(getTodo(db, t.id)!.pr_state).toBe("closed");
    const failing = async () => ({ code: 1, stdout: "", stderr: "HTTP 502" });
    await expect(syncPrs(db, failing, VIEWER)).rejects.toThrow(/502/);
    expect(getTodo(db, t.id)!.pr_state).toBe("closed");
    expect(patchTodo(db, t.id, { link: "https://github.com/o/r/pull/8" })!).toMatchObject({ pr_state: null, pr_checked_at: null });
  });

  test("auto-close completes on merge and records it", async () => {
    const db = openDb();
    const t = addTodo(db, { title: "pr", link: PR });
    expect(() => patchTodo(db, t.id, { auto_close: "linear" as "pr" })).toThrow();
    patchTodo(db, t.id, { auto_close: "pr" });
    await syncPrs(db, gh("OPEN").run, VIEWER);
    expect(getTodo(db, t.id)!.status).not.toBe("done");
    await syncPrs(db, gh("MERGED", "2026-12-09T15:00:00Z").run, VIEWER);
    const done = getTodo(db, t.id)!;
    expect(done.status).toBe("done");
    expect(done.handoff).toMatch(/^PR merged Dec 9/);
    const closed = addTodo(db, { title: "closed", link: PR });
    patchTodo(db, closed.id, { auto_close: "pr" });
    await syncPrs(db, gh("CLOSED").run, VIEWER);
    expect(getTodo(db, closed.id)!.status).not.toBe("done");
  });
});

describe("migration", () => {
  test("adds the new columns to an existing DB without touching rows", () => {
    const db = openDb();
    const t = addTodo(db, { title: "keep" });
    attachSession(db, t.id, { agent: "claude", session_id: "s" });
    for (const c of ["agent_status", "status_reason", "status_by", "status_at", "waiting_on", "handoff", "handoff_at", "pr_state", "pr_checked_at", "auto_close"]) {
      db.exec(`ALTER TABLE todos DROP COLUMN ${c}`);
    }
    db.exec("ALTER TABLE todo_sessions DROP COLUMN role; ALTER TABLE todo_sessions DROP COLUMN parent_session_id");
    db.close();
    const again = getTodo(openDb(), t.id)!;
    expect(again).toMatchObject({ title: "keep", agent_status: null, stale: false });
    expect(again.sessions[0]).toMatchObject({ session_id: "s", role: "worker", parent_session_id: null });
  });
});
