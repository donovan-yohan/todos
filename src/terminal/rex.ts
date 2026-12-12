import { $ } from "bun";

import type { AgentSpec } from "../agents/index.ts";
import type { LaunchOptions, PaneRef, Terminal, TerminalResult } from "./types.ts";

/** Rex panes are blocks and their group is the Rex session. Rex is optional: Open works only when `rex` is on PATH. */
const MISSING = "The rex CLI is not installed or not on PATH, so sessions cannot be opened.";
const REMOTE_CONTROL_WARNING = "Turn on Remote Control in Rex Settings > General so Open can switch to the pane.";
const SCRATCH_SESSION = "todos";

export type RexRun = (args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
export type RexDeps = { run: RexRun; forward: () => Promise<void>; available: () => boolean };

const defaultDeps: RexDeps = {
  run: async (args) => {
    const r = await $`rex ${args}`.quiet().nothrow();
    return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() };
  },
  forward: async () => { await $`open -a Rex`.quiet().nothrow(); },
  available: () => Bun.which("rex") !== null,
};

type Proc = { name?: string; path?: string; argv0?: string; invoked_path?: string };
type ProcessInfo = { child?: Proc | null; foreground?: Proc | null };
type Inspect = { session_id?: string; block?: { block_id: string; window_id?: string } };
type Created = { session_id?: string; initial_windows?: { window_id: string; block_ids: string[] }[]; window_id?: string; block_ids?: string[] };

function runsAgent(proc: ProcessInfo | null, agent: AgentSpec) {
  if (!proc) return false;
  return [proc.foreground, proc.child].some((p) =>
    [p?.argv0, p?.name, p?.invoked_path, p?.path].some((n) => n && agent.bins.includes(n.split("/").pop()!.split(" ")[0]!)));
}

async function readJson<T>(d: RexDeps, args: string[]): Promise<T | null> {
  const r = await d.run(args);
  if (!r.ok) return null;
  try { return JSON.parse(r.out) as T; } catch { return null; }
}

/** The Rex.app client that can switch the visible session; the most recently connected one. */
async function appClient(d: RexDeps) {
  const r = await readJson<{ clients?: { client_id: string; info?: { kind?: string }; connected_at?: string }[] }>(d, ["client", "ls", "--json"]);
  const apps = (r?.clients ?? []).filter((c) => c.info?.kind === "app").sort((x, y) => (y.connected_at ?? "").localeCompare(x.connected_at ?? ""));
  return apps[0]?.client_id ?? null;
}

/** Makes Rex.app show the window. False when the app is missing or Remote Control is off. */
async function selectWindow(d: RexDeps, session: string | null | undefined, window: string | null | undefined) {
  const client = await appClient(d);
  if (!client || !session || !window) return false;
  return (await d.run(["-C", client, "do", "session.select", `session_id=${session}`, `window_id=${window}`, "--json"])).ok;
}

/** The block's inspect info when it exists and runs the agent, else null. */
async function probe(d: RexDeps, pane: PaneRef, agent: AgentSpec) {
  const info = await readJson<Inspect>(d, ["block", "inspect", pane.id, "--json"]);
  if (!info?.block?.block_id) return null;
  return runsAgent(await readJson<ProcessInfo>(d, ["block", "call", "-b", pane.id, "process"]), agent) ? info : null;
}

const warn = (switched: boolean) => (switched ? {} : { warning: REMOTE_CONTROL_WARNING });

export function rexTerminal(d: RexDeps = defaultDeps): Terminal {
  return {
    id: "rex",
    label: "Rex",
    missing: MISSING,
    available: d.available,
    paneFromEnv: (env) => (env.REX_BLOCK ? { id: env.REX_BLOCK, group: null } : null),

    alive: async (pane, agent) => !!(await probe(d, pane, agent)),

    async focus(pane: PaneRef, agent: AgentSpec): Promise<TerminalResult | null> {
      const info = await probe(d, pane, agent);
      if (!info?.block) return null;
      if (!(await d.run(["focus", pane.id])).ok) return { ok: false, error: `rex focus failed for ${pane.id}` };
      const switched = await selectWindow(d, info.session_id, info.block.window_id);
      await d.forward();
      return { ok: true, detail: `Focused ${pane.id}`, pane: { id: pane.id, group: info.session_id ?? null }, ...warn(switched) };
    },

    /** Goes into the pane's Rex session if it still exists, else a session named "todos", else a new one. */
    async launch({ cwd, argv, label, near }: LaunchOptions): Promise<TerminalResult> {
      const sessions = (await readJson<{ sessions?: { session_id: string; label: string }[] }>(d, ["ls", "--json"]))?.sessions ?? [];
      const target = sessions.find((s) => s.session_id === near?.group) ?? sessions.find((s) => s.label === SCRATCH_SESSION);
      const r = target
        ? await d.run(["window", "new", "-s", target.session_id, label, "-c", cwd, "--json", "--", ...argv])
        : await d.run(["new", SCRATCH_SESSION, "--window", label, "-c", cwd, "--json", "--", ...argv]);
      if (!r.ok) return { ok: false, error: `rex ${target ? "window new" : "new"} failed: ${r.err.trim() || r.out.trim()}` };
      let created: Created;
      try { created = JSON.parse(r.out); } catch { return { ok: false, error: "rex returned invalid JSON" }; }
      const win = created.initial_windows?.[0] ?? created;
      const block = win.block_ids?.[0];
      const group = target?.session_id ?? created.session_id ?? null;
      if (!block) return { ok: false, error: "rex returned no block id" };
      const switched = await selectWindow(d, group, win.window_id);
      await d.run(["focus", block]);
      await d.forward();
      return { ok: true, detail: `Resumed in ${block}`, pane: { id: block, group }, ...warn(switched) };
    },
  };
}
