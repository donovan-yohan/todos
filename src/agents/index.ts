import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { cursor } from "./cursor.ts";
import { hermes } from "./hermes.ts";
import { pi } from "./pi.ts";
import type { AgentSpec, Env } from "./types.ts";

export type { AgentSpec, Env };
export type Agent = string;

/** Registered agents, in detection order. To add one, create src/agents/<id>.ts and list it here. */
export const AGENT_SPECS: readonly AgentSpec[] = [claude, codex, cursor, hermes, pi];
export const AGENTS: readonly string[] = AGENT_SPECS.map((a) => a.id);

export const agentSpec = (id: string, specs: readonly AgentSpec[] = AGENT_SPECS) => specs.find((a) => a.id === id) ?? null;

export function parseAgent(input: unknown, specs: readonly AgentSpec[] = AGENT_SPECS): Agent {
  if (typeof input === "string" && agentSpec(input, specs)) return input;
  throw new Error(`Unknown agent "${String(input)}". Use one of: ${specs.map((a) => a.id).join(", ")}`);
}

/** --agent/--session flags win; otherwise the first agent whose detect matches the env. */
export function detectAgent(env: Env, flagAgent?: string, flagSession?: string, specs: readonly AgentSpec[] = AGENT_SPECS) {
  let spec: AgentSpec | null = null;
  let found: { session_id: string | null } | null = null;
  if (flagAgent) {
    spec = agentSpec(parseAgent(flagAgent, specs), specs);
    found = spec?.detect?.(env) ?? null;
  } else {
    for (const s of specs) {
      found = s.detect?.(env) ?? null;
      if (found) { spec = s; break; }
    }
  }
  if (!spec) throw new Error(`Cannot tell which agent this is. Pass --agent (${specs.map((a) => a.id).join("|")}) and optionally --session ID.`);
  return { agent: spec.id, session_id: flagSession || (found?.session_id ?? null) };
}
