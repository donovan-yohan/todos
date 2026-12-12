import type { AgentSpec } from "./types.ts";

export const codex: AgentSpec = {
  id: "codex",
  label: "Codex",
  icon: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5l5.6 3.25v6.5L8 14.5l-5.6-3.25v-6.5z"/><path d="M5.4 6.4L7 8 5.4 9.6M8.2 9.8h2.4"/></svg>`,
  bins: ["codex"],
  detect: (env) => (env.CODEX_THREAD_ID ? { session_id: env.CODEX_THREAD_ID } : null),
  resume: (id) => ["codex", "resume", id],
  latest: ["codex", "resume", "--last"],
};
