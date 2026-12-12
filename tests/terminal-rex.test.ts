import { describe, expect, test } from "bun:test";
import { claude } from "../src/agents/claude.ts";
import { codex } from "../src/agents/codex.ts";
import { type RexRun, rexTerminal } from "../src/terminal/rex.ts";

const APP = "client:app";
type Reply = { ok?: boolean; out?: unknown; err?: string };

/** Records every rex call and answers from a map keyed by the command's leading words. */
function stub(replies: Record<string, Reply>) {
  const calls: string[][] = [];
  const run: RexRun = async (args) => {
    calls.push(args);
    const key = Object.keys(replies).find((k) => args.join(" ").startsWith(k));
    const r = key ? replies[key]! : { ok: false, err: "unexpected" };
    return { ok: r.ok ?? true, out: typeof r.out === "string" ? r.out : JSON.stringify(r.out ?? {}), err: r.err ?? "" };
  };
  let forwarded = 0;
  const term = rexTerminal({ run, forward: async () => void forwarded++, available: () => true });
  return { calls, term, forwarded: () => forwarded };
}

const clients = { out: { clients: [
  { client_id: "client:old", info: { kind: "app" }, connected_at: "2026-01-01T00:00:00Z" },
  { client_id: APP, info: { kind: "app" }, connected_at: "2026-02-01T00:00:00Z" },
  { client_id: "client:cli", connected_at: "2026-03-01T00:00:00Z" },
] } };
const live = {
  "block inspect": { out: { session_id: "session:S1", block: { block_id: "block:B1", window_id: "window:W1" } } },
  "block call": { out: { foreground: { name: "claude" } } },
  "focus": {},
  "client ls": clients,
};
const pane = { id: "block:B1", group: null };
const launch = { cwd: "/work", argv: ["claude", "--resume", "abc12345-x"], label: "claude-abc12345" };

describe("rex terminal", () => {
  test("paneFromEnv reads REX_BLOCK", () => {
    const { term } = stub({});
    expect(term.paneFromEnv({ REX_BLOCK: "block:X" })).toEqual({ id: "block:X", group: null });
    expect(term.paneFromEnv({})).toBeNull();
  });

  test("focus: focus the block, select its session on the newest app client, bring Rex forward", async () => {
    const s = stub({ ...live, "-C": {} });
    const r = await s.term.focus(pane, claude);
    expect(r).toMatchObject({ ok: true, pane: { id: "block:B1", group: "session:S1" } });
    expect((r as { warning?: string }).warning).toBeUndefined();
    expect(s.calls).toContainEqual(["focus", "block:B1"]);
    expect(s.calls).toContainEqual(["-C", APP, "do", "session.select", "session_id=session:S1", "window_id=window:W1", "--json"]);
    expect(s.forwarded()).toBe(1);
  });

  test("focus with Remote Control off: still ok, with a warning", async () => {
    const s = stub({ ...live, "-C": { ok: false, err: "Rex.app is not accepting actions." } });
    const r = await s.term.focus(pane, claude);
    expect(r).toMatchObject({ ok: true });
    expect((r as { warning?: string }).warning).toContain("Remote Control");
    expect(s.forwarded()).toBe(1);
  });

  test("alive: the block exists and runs that agent", async () => {
    expect(await stub(live).term.alive(pane, claude)).toBe(true);
    expect(await stub(live).term.alive(pane, codex)).toBe(false);
    expect(await stub({ "block inspect": { ok: false } }).term.alive(pane, claude)).toBe(false);
    const s = stub(live);
    await s.term.alive(pane, claude);
    expect(s.calls.map((c) => c[0])).toEqual(["block", "block"]);
  });

  test("focus returns null when the pane is gone or runs another agent", async () => {
    expect(await stub({ "block inspect": { ok: false } }).term.focus(pane, claude)).toBeNull();
    expect(await stub(live).term.focus(pane, codex)).toBeNull();
  });

  test("launch goes into the pane's session when it still exists", async () => {
    const s = stub({
      "ls": { out: { sessions: [{ session_id: "session:S1", label: "mine" }, { session_id: "session:T", label: "todos" }] } },
      "window new": { out: { window_id: "window:W2", block_ids: ["block:B2"] } },
      "client ls": clients, "-C": {}, "focus": {},
    });
    const r = await s.term.launch({ ...launch, near: { id: "block:gone", group: "session:S1" } });
    expect(r).toMatchObject({ ok: true, pane: { id: "block:B2", group: "session:S1" } });
    expect(s.calls).toContainEqual(["window", "new", "-s", "session:S1", "claude-abc12345", "-c", "/work", "--json", "--", "claude", "--resume", "abc12345-x"]);
    expect(s.calls).toContainEqual(["-C", APP, "do", "session.select", "session_id=session:S1", "window_id=window:W2", "--json"]);
    expect(s.calls).toContainEqual(["focus", "block:B2"]);
  });

  test("launch falls back to a session named todos", async () => {
    const s = stub({
      "ls": { out: { sessions: [{ session_id: "session:T", label: "todos" }] } },
      "window new": { out: { window_id: "window:W2", block_ids: ["block:B2"] } },
      "client ls": clients, "-C": {}, "focus": {},
    });
    const r = await s.term.launch({ ...launch, near: { id: "block:x", group: "session:dead" } });
    expect(r).toMatchObject({ ok: true, pane: { group: "session:T" } });
    expect(s.calls.find((c) => c[0] === "window")).toContain("session:T");
  });

  test("launch creates the todos session when none exists", async () => {
    const s = stub({
      "ls": { out: { sessions: [] } },
      "new": { out: { session_id: "session:N", initial_windows: [{ window_id: "window:WN", block_ids: ["block:BN"] }] } },
      "client ls": { out: { clients: [] } }, "focus": {},
    });
    const r = await s.term.launch({ ...launch, near: null });
    expect(r).toMatchObject({ ok: true, pane: { id: "block:BN", group: "session:N" } });
    expect((r as { warning?: string }).warning).toContain("Remote Control");
    expect(s.calls).toContainEqual(["new", "todos", "--window", "claude-abc12345", "-c", "/work", "--json", "--", "claude", "--resume", "abc12345-x"]);
  });

  test("launch reports a failed rex call", async () => {
    const r = await stub({ "ls": { out: { sessions: [] } }, "new": { ok: false, err: "boom" } }).term.launch({ ...launch, near: null });
    expect(r).toEqual({ ok: false, error: "rex new failed: boom" });
  });
});
