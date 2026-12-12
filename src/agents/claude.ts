import type { AgentSpec } from "./types.ts";

export const claude: AgentSpec = {
  id: "claude",
  label: "Claude Code",
  icon: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 2v12M2.8 5l10.4 6M2.8 11l10.4-6"/></svg>`,
  bins: ["claude"],
  detect: (env) => (env.CLAUDE_CODE_SESSION_ID ? { session_id: env.CLAUDE_CODE_SESSION_ID } : null),
  resume: (id) => ["claude", "--resume", id],
  latest: ["claude", "--continue"],
};
