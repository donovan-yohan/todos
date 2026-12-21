import { $ } from "bun";
import type { AgentSpec } from "./types.ts";

async function openDesktop(id: string) {
  // Hermes decodes the path before routing it. Only accept a single session ID.
  if (!/^[\w-]+$/.test(id)) return false;
  const url = `hermes://open/${id}`;
  for (const bundle of ["com.nousresearch.hermes", "com.nousresearch.hermes-bundled"]) {
    const r = await $`/usr/bin/open -b ${bundle} ${url}`.quiet().nothrow();
    if (r.exitCode === 0) return true;
  }
  return false;
}

export const hermes: AgentSpec = {
  id: "hermes",
  label: "Hermes",
  icon: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4v9M11 4v9M6 8.5h5"/><path d="M6 5.5C4.5 4 3 3.6 1.5 3.8 2.2 5.4 3.6 6.6 6 7"/></svg>`,
  bins: ["hermes"],
  detect: (env) => (env.HERMES_SESSION_ID ? { session_id: env.HERMES_SESSION_ID } : null),
  desktop: process.platform === "darwin" ? { label: "Hermes Desktop", open: openDesktop } : undefined,
  resume: (id) => ["hermes", "--resume", id],
  latest: ["hermes", "--continue"],
};
