import type { AgentSpec } from "./types.ts";

export const pi: AgentSpec = {
  id: "pi",
  label: "pi",
  icon: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2.5 5c.6-.8 1.4-1 2.5-1h8.5M6.2 4.2c0 4-.6 6.8-1.8 8.6M10.4 4.2c-.2 3 0 6 .5 7.4.3.8 1.2 1 2.1.4"/></svg>`,
  bins: ["pi"],
  resume: (id) => ["pi", "--session", id],
  latest: ["pi", "--continue"],
};
