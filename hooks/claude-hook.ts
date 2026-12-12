#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { openDb, logPath } from "../src/db.ts";
import { handleHookEvent, type HookEvent } from "../src/hook-logic.ts";
import { getTerminal } from "../src/terminal/index.ts";

function logError(err: unknown): void {
  try {
    const line = `${new Date().toISOString()} ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`;
    appendFileSync(logPath(), line);
  } catch {
    // never break Claude
  }
}

async function main(): Promise<void> {
  try {
    const raw = await Bun.stdin.text();
    if (!raw.trim()) return;
    const event = JSON.parse(raw) as HookEvent;
    const db = openDb();
    handleHookEvent(db, event, getTerminal().paneFromEnv(process.env));
  } catch (err) {
    logError(err);
  }
}

await main();
process.exit(0);
