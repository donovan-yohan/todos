import type { AgentSpec, Env } from "../agents/index.ts";

/** A pane in the terminal app, and the group (session, workspace) it lives in when the terminal has one. */
export type PaneRef = { id: string; group: string | null };

export type TerminalResult =
  | { ok: true; detail: string; warning?: string; pane: PaneRef }
  | { ok: false; error: string };

export type LaunchOptions = { cwd: string; argv: string[]; label: string; near: PaneRef | null };

/** The terminal multiplexer that hosts agent panes. Callers never talk to its CLI directly. */
export interface Terminal {
  id: string;
  label: string;
  available(): boolean;
  /** Shown when available() is false. */
  missing: string;
  /** The pane the current process runs in, from the env the terminal sets. */
  paneFromEnv(env: Env): PaneRef | null;
  /** True when the pane still exists and runs that agent's process. */
  alive(pane: PaneRef, agent: AgentSpec): Promise<boolean>;
  /** Shows the pane. Null when the pane is gone or is not running that agent. */
  focus(pane: PaneRef, agent: AgentSpec): Promise<TerminalResult | null>;
  /** Runs argv in a new pane, next to `near` when the terminal can. */
  launch(opts: LaunchOptions): Promise<TerminalResult>;
}
