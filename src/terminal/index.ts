import { rexTerminal } from "./rex.ts";
import type { Terminal } from "./types.ts";

export type { LaunchOptions, PaneRef, Terminal, TerminalResult } from "./types.ts";

/** The one terminal implementation in use. Swap it here to move off Rex. */
export const getTerminal = (): Terminal => rexTerminal();
