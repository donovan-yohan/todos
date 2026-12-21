import { describe, expect, test } from "bun:test";
import { hermes } from "../src/agents/hermes.ts";
import { openSession, type OpenableSession } from "../src/open.ts";
import type { LaunchOptions, PaneRef, Terminal, TerminalResult } from "../src/terminal/index.ts";

/** A terminal that records calls; `livePanes` lists pane ids that focus finds running the agent. */
function fakeTerminal(opts: { available?: boolean; livePanes?: string[]; launch?: TerminalResult } = {}) {
  const focused: PaneRef[] = [];
  const launched: LaunchOptions[] = [];
  const term: Terminal = {
    id: "fake", label: "Fake", missing: "Fake terminal is missing.",
    available: () => opts.available ?? true,
    paneFromEnv: () => null,
    alive: async (pane) => !!opts.livePanes?.includes(pane.id),
    focus: async (pane) => {
      focused.push(pane);
      return opts.livePanes?.includes(pane.id) ? { ok: true, detail: `Focused ${pane.id}`, pane: { ...pane, group: "g1" } } : null;
    },
    launch: async (o) => {
      launched.push(o);
      return opts.launch ?? { ok: true, detail: "Launched", pane: { id: "p-new", group: "g2" } };
    },
  };
  return { term, focused, launched };
}

const sess = (o: Partial<OpenableSession> = {}): OpenableSession => ({
  agent: "claude", session_id: "abc12345-x", cwd: "/work", pane_id: null, pane_group: null, pane_closed: 0, ...o,
});

describe("openSession", () => {
  test("opens the linked Hermes session without Rex or a working directory", async () => {
    const f = fakeTerminal({ available: false });
    const desktop = { label: "Hermes Desktop", open: async (id: string) => id === "local-123" };
    const r = await openSession(sess({ agent: "hermes", session_id: "local-123", cwd: null }), f.term, [{ ...hermes, desktop }]);
    expect(r).toEqual({ ok: true, action: "focused", detail: "Opened in Hermes Desktop", pane: null });
    expect(f.launched).toEqual([]);
  });

  test("reuses a live Hermes pane but prefers Desktop over a new pane", async () => {
    const f = fakeTerminal({ livePanes: ["live"] });
    const opened: string[] = [];
    const desktop = { label: "Hermes Desktop", open: async (id: string) => { opened.push(id); return true; } };
    const specs = [{ ...hermes, desktop }];
    await openSession(sess({ agent: "hermes", pane_id: "live", session_id: "first" }), f.term, specs);
    await openSession(sess({ agent: "hermes", pane_id: "gone", session_id: "second" }), f.term, specs);
    expect(opened).toEqual(["second"]);
    expect(f.launched).toEqual([]);
  });

  test("falls back to Hermes CLI when Desktop cannot open the link or the ID is missing", async () => {
    const f = fakeTerminal();
    const opened: string[] = [];
    const desktop = { label: "Hermes Desktop", open: async (id: string) => { opened.push(id); return false; } };
    for (const session_id of ["h1", null]) {
      await openSession(sess({ agent: "hermes", session_id }), f.term, [{ ...hermes, desktop }]);
    }
    expect(opened).toEqual(["h1"]);
    expect(f.launched.map((o) => o.argv)).toEqual([["hermes", "--resume", "h1"], ["hermes", "--continue"]]);
  });

  test("focuses a live pane", async () => {
    const f = fakeTerminal({ livePanes: ["p1"] });
    const r = await openSession(sess({ pane_id: "p1", pane_group: "g0" }), f.term);
    expect(r).toMatchObject({ ok: true, action: "focused", pane: { id: "p1", group: "g1" } });
    expect(f.focused).toEqual([{ id: "p1", group: "g0" }]);
    expect(f.launched).toEqual([]);
  });

  test("resumes by session id when the pane is gone, next to the old pane", async () => {
    const f = fakeTerminal();
    const r = await openSession(sess({ pane_id: "p1", pane_group: "g0" }), f.term);
    expect(r).toMatchObject({ ok: true, action: "resumed", pane: { id: "p-new", group: "g2" } });
    expect(f.launched).toEqual([{ cwd: "/work", argv: ["claude", "--resume", "abc12345-x"], label: "claude-abc12345", near: { id: "p1", group: "g0" } }]);
  });

  test("skips focus for a closed pane", async () => {
    const f = fakeTerminal({ livePanes: ["p1"] });
    await openSession(sess({ pane_id: "p1", pane_closed: 1 }), f.term);
    expect(f.focused).toEqual([]);
    expect(f.launched.length).toBe(1);
  });

  test("launches the agent's latest session without a session id", async () => {
    const f = fakeTerminal();
    await openSession(sess({ agent: "codex", session_id: null }), f.term);
    expect(f.launched[0]).toMatchObject({ argv: ["codex", "resume", "--last"], label: "codex-latest", near: null });
  });

  test("no cwd and no live pane is an error", async () => {
    const f = fakeTerminal();
    expect(await openSession(sess({ cwd: null }), f.term)).toEqual({ ok: false, reason: "no_cwd", error: "No cwd to resume in" });
    expect(f.launched).toEqual([]);
  });

  test("unknown agent is an error and touches nothing", async () => {
    const f = fakeTerminal();
    const r = await openSession(sess({ agent: "gone-agent" }), f.term);
    expect(r).toMatchObject({ ok: false, reason: "unknown_agent" });
    expect((r as { error: string }).error).toContain('"gone-agent"');
    expect(f.focused.length + f.launched.length).toBe(0);
  });

  test("unavailable terminal returns its missing text", async () => {
    const f = fakeTerminal({ available: false, livePanes: ["p1"] });
    expect(await openSession(sess({ pane_id: "p1" }), f.term)).toEqual({ ok: false, reason: "unavailable", error: "Fake terminal is missing." });
    expect(f.focused.length + f.launched.length).toBe(0);
  });

  test("launch failures pass through", async () => {
    const f = fakeTerminal({ launch: { ok: false, error: "no room" } });
    expect(await openSession(sess(), f.term)).toEqual({ ok: false, reason: "failed", error: "no room" });
  });
});
