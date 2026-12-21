export type Env = Record<string, string | undefined>;

/** One agent harness. Add a file per agent and list it in index.ts. */
export type AgentSpec = {
  id: string;
  label: string;
  /** Inline 16x16 SVG drawn with currentColor. */
  icon: string;
  /** Process names that identify a live pane running this agent. */
  bins: string[];
  /** Recognizes this agent from its own environment variables; null when the env is not this agent's. */
  detect?: (env: Env) => { session_id: string | null } | null;
  /** Try a native app before launching a new pane. False falls back to the CLI. */
  desktop?: { label: string; open: (sessionId: string) => Promise<boolean> };
  /** Command that resumes one session. */
  resume: (sessionId: string) => string[];
  /** Command that resumes the most recent session in the cwd. */
  latest: string[];
};
