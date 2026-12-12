import type { AgentSpec } from "./types.ts";

export const cursor: AgentSpec = {
  id: "cursor",
  label: "Cursor",
  icon: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M3.5 2.5l9 5-3.9 1.1L6.9 12.5z"/><path d="M8.6 8.6l3 3.4" stroke-linecap="round"/></svg>`,
  bins: ["agent", "cursor-agent"],
  resume: (id) => ["agent", "--resume", id],
  latest: ["agent", "--continue"],
};
