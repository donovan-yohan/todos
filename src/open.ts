import { type AgentSpec, AGENT_SPECS, agentSpec } from "./agents/index.ts";
import type { PaneRef, Terminal } from "./terminal/index.ts";

export type OpenableSession = {
  agent: string;
  session_id: string | null;
  cwd: string | null;
  pane_id: string | null;
  pane_group: string | null;
  pane_closed: number;
};

export type OpenResult =
  | { ok: true; action: "focused" | "resumed"; detail: string; warning?: string; pane: PaneRef }
  | { ok: false; reason: "unknown_agent" | "unavailable" | "no_cwd" | "failed"; error: string };

/** Focus the session's live pane, else resume the session (or the agent's latest) in a new pane. */
export async function openSession(s: OpenableSession, terminal: Terminal, agents: readonly AgentSpec[] = AGENT_SPECS): Promise<OpenResult> {
  const spec = agentSpec(s.agent, agents);
  if (!spec) {
    return { ok: false, reason: "unknown_agent", error: `Unknown agent "${s.agent}". Supported: ${agents.map((a) => a.id).join(", ")}.` };
  }
  if (!terminal.available()) return { ok: false, reason: "unavailable", error: terminal.missing };

  const near = s.pane_id ? { id: s.pane_id, group: s.pane_group } : null;
  if (near && !s.pane_closed) {
    const r = await terminal.focus(near, spec);
    if (r) return r.ok ? { ...r, action: "focused" } : { ok: false, reason: "failed", error: r.error };
  }

  if (!s.cwd) return { ok: false, reason: "no_cwd", error: "No cwd to resume in" };
  const argv = s.session_id ? spec.resume(s.session_id) : spec.latest;
  const r = await terminal.launch({ cwd: s.cwd, argv, label: `${spec.id}-${(s.session_id ?? "latest").slice(0, 8)}`, near });
  return r.ok ? { ...r, action: "resumed" } : { ok: false, reason: "failed", error: r.error };
}
