import { describe, expect, test } from "bun:test";
import { AGENT_SPECS, AGENTS, type AgentSpec, agentSpec, detectAgent, parseAgent } from "../src/agents/index.ts";
import { openSession } from "../src/open.ts";
import type { LaunchOptions, Terminal } from "../src/terminal/index.ts";

describe("agent registry", () => {
  test("registered ids, labels, and icons", () => {
    expect(AGENTS).toEqual(["claude", "codex", "cursor", "hermes", "pi"]);
    for (const a of AGENT_SPECS) {
      expect(a.label.length).toBeGreaterThan(0);
      expect(a.icon).toStartWith("<svg");
      expect(a.icon).toContain("currentColor");
      expect(a.icon.length).toBeLessThan(400);
      expect(a.bins.length).toBeGreaterThan(0);
      expect(a.resume("s1")).toContain("s1");
    }
  });

  test("detectAgent from env and flags", () => {
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" })).toEqual({ agent: "claude", session_id: "c1" });
    expect(detectAgent({ CODEX_THREAD_ID: "x1" })).toEqual({ agent: "codex", session_id: "x1" });
    expect(detectAgent({ HERMES_SESSION_ID: "h1" })).toEqual({ agent: "hermes", session_id: "h1" });
    expect(detectAgent({ HERMES_SESSION_ID: "h1" }, "hermes", "h2")).toEqual({ agent: "hermes", session_id: "h2" });
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" })).toEqual({ agent: "claude", session_id: "c1" });
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" }, "claude")).toEqual({ agent: "claude", session_id: "c1" });
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" }, "cursor")).toEqual({ agent: "cursor", session_id: null });
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" }, "claude", "s9")).toEqual({ agent: "claude", session_id: "s9" });
    expect(detectAgent({}, "pi", "s")).toEqual({ agent: "pi", session_id: "s" });
    expect(() => detectAgent({})).toThrow(/--agent/);
    expect(() => detectAgent({}, "nope")).toThrow(/Unknown agent "nope"/);
  });

  test("a new spec works without other edits", async () => {
    const zed: AgentSpec = {
      id: "zed", label: "Zed", icon: "<svg/>", bins: ["zed"],
      detect: (env) => (env.ZED_SESSION ? { session_id: env.ZED_SESSION } : null),
      resume: (id) => ["zed", "attach", id], latest: ["zed", "last"],
    };
    const specs = [...AGENT_SPECS, zed];
    expect(parseAgent("zed", specs)).toBe("zed");
    expect(detectAgent({ ZED_SESSION: "z1" }, undefined, undefined, specs)).toEqual({ agent: "zed", session_id: "z1" });
    const launched: LaunchOptions[] = [];
    const term: Terminal = {
      id: "fake", label: "Fake", missing: "", available: () => true, paneFromEnv: () => null, alive: async () => false, focus: async () => null,
      launch: async (o) => { launched.push(o); return { ok: true, detail: "ok", pane: { id: "p", group: null } }; },
    };
    const r = await openSession({ agent: "zed", session_id: "z1", cwd: "/w", pane_id: null, pane_group: null, pane_closed: 0 }, term, specs);
    expect(r.ok).toBe(true);
    expect(launched[0]!.argv).toEqual(["zed", "attach", "z1"]);
  });

  test("an unknown stored agent has no spec and cannot be parsed", () => {
    expect(agentSpec("retired")).toBeNull();
    expect(() => parseAgent("retired")).toThrow(/Use one of: claude, codex/);
  });
});
