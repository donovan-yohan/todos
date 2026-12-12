import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { syncPrs } from "../src/github.ts";
import { addTodo, attachSession, getTodo, setAgentStatus } from "../src/store.ts";
import { sweepSessions } from "../src/sweep.ts";
import type { Terminal } from "../src/terminal/index.ts";
import { VIEWER, fakeGh, prNode } from "./gh-fake.ts";

let dir: string;
let prev: string | undefined;
let db: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-sweep-"));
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

/** A terminal whose live panes are the ids in `live`; records every alive() call. */
function fakeTerminal(live: Set<string>, available = true) {
  const asked: string[] = [];
  const term: Terminal = {
    id: "fake", label: "Fake", missing: "", available: () => available, paneFromEnv: () => null,
    alive: async (pane) => { asked.push(pane.id); return live.has(pane.id); },
    focus: async () => null, launch: async () => ({ ok: false, error: "no" }),
  };
  return { term, asked };
}

const where = (id: string) => getTodo(db, id)!.work_status;
const PR = "https://github.com/o/r/pull/1";

describe("session sweep", () => {
  test("dead panes close; live ones and pane-less sessions are left alone", async () => {
    const t = addTodo(db, { title: "a", status: "in_progress" });
    attachSession(db, t.id, { agent: "claude", session_id: "s1", pane_id: "p1" });
    attachSession(db, t.id, { agent: "codex", session_id: "s2", pane_id: "p2" });
    attachSession(db, t.id, { agent: "claude", session_id: "s3" });
    const f = fakeTerminal(new Set(["p2"]));
    expect(await sweepSessions(db, f.term)).toEqual([t.id]);
    expect(f.asked.sort()).toEqual(["p1", "p2"]);
    expect(Object.fromEntries(getTodo(db, t.id)!.sessions.map((s) => [s.session_id, s.pane_closed]))).toEqual({ s1: 1, s2: 0, s3: 0 });
    expect(getTodo(db, t.id)!.live_session).toBe(true);
    expect(await sweepSessions(db, f.term)).toEqual([]);
  });

  test("when the last live session ends, the card moves by its PR turn", async () => {
    const t = addTodo(db, { title: "a", status: "in_progress", link: PR });
    attachSession(db, t.id, { agent: "claude", session_id: "s1", pane_id: "p1" });
    await syncPrs(db, fakeGh({ prs: { [PR]: prNode(PR, { isDraft: true }) } }).run, VIEWER);
    expect([where(t.id), getTodo(db, t.id)!.pr_turn]).toEqual(["in_progress", "me"]);
    await sweepSessions(db, fakeTerminal(new Set()).term);
    expect([where(t.id), getTodo(db, t.id)!.live_session]).toEqual(["todo", false]);
  });

  test("without a PR turn, the agent signal applies once the session ends", async () => {
    const t = addTodo(db, { title: "a", status: "in_progress" });
    attachSession(db, t.id, { agent: "claude", session_id: "s1", pane_id: "p1" });
    setAgentStatus(db, t.id, "blocked");
    expect(where(t.id)).toBe("in_progress");
    await sweepSessions(db, fakeTerminal(new Set()).term);
    expect([where(t.id), getTodo(db, t.id)!.agent_status]).toEqual(["todo", "blocked"]);
  });

  test("skipped when the terminal is unavailable; closed todos are not checked", async () => {
    const t = addTodo(db, { title: "a", status: "in_progress" });
    attachSession(db, t.id, { agent: "claude", session_id: "s1", pane_id: "p1" });
    const off = fakeTerminal(new Set(), false);
    expect(await sweepSessions(db, off.term)).toEqual([]);
    expect(off.asked).toEqual([]);
    expect(getTodo(db, t.id)!.live_session).toBe(true);
  });
});
