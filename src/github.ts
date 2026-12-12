// GitHub PR status through the gh CLI, read only. One batched GraphQL query per 30 PRs; the notifications feed says when to run it.
import type { Database } from "bun:sqlite";
import { getConfig, type LinkConfig } from "./config.ts";
import type { PrState } from "./db.ts";
import { addEvent } from "./events.ts";
import { type PrRef, type Viewer, buildQueries, diffPr, parseBatch, prKey, prLabel, todoPrRefs } from "./pr.ts";
import { applyTurn, getPrStatus, getTodo, listTodos, markDone, patchTodo, prunePrStatus, setPrState, upsertPrStatus } from "./store.ts";

export const GH_TIMEOUT_MS = 20_000;
export const FULL_SYNC_MS = 10 * 60_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
const NUDGE_MS = 3_000;
const PRUNE_AFTER_MS = 7 * 24 * 3_600_000;
export const AUTH_HINT = "Run gh auth login to see PR status";

export type GhResult = { code: number; stdout: string; stderr: string };
/** Runs `gh <args>`. Must never throw; a missing gh is code 127. */
export type GhRun = (args: string[], timeoutMs?: number) => Promise<GhResult>;

export const spawnGh: GhRun = async (args, timeoutMs = GH_TIMEOUT_MS) => {
  if (!Bun.which("gh")) return { code: 127, stdout: "", stderr: "gh not found" };
  try {
    const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    clearTimeout(timer);
    return { code, stdout, stderr };
  } catch (e) { return { code: 127, stdout: "", stderr: (e as Error).message }; }
};

export type GhAuth = { available: true; viewer: string } | { available: false; hint: string; reason: string };

/** `gh auth status`, then the viewer login. */
export async function checkAuth(run: GhRun): Promise<GhAuth> {
  const st = await run(["auth", "status", "--hostname", "github.com"]);
  if (st.code !== 0) return { available: false, hint: AUTH_HINT, reason: st.code === 127 ? "gh is not installed" : "gh is not logged in" };
  const me = await run(["api", "user", "--jq", ".login"]);
  const viewer = me.stdout.trim();
  if (me.code !== 0 || !viewer) return { available: false, hint: AUTH_HINT, reason: `gh api user failed: ${me.stderr.trim()}` };
  return { available: true, viewer };
}

/** Every PR referenced by an open todo, with the todos that reference it. */
export function trackedPrs(db: Database, cfg: LinkConfig = getConfig().links) {
  const out = new Map<string, { ref: PrRef; todoIds: string[] }>();
  for (const t of listTodos(db)) {
    if (t.status !== "open" && t.status !== "in_progress") continue;
    for (const r of todoPrRefs(t, cfg)) {
      const cur = out.get(r.key);
      if (cur) cur.todoIds.push(t.id);
      else out.set(r.key, { ref: r, todoIds: [t.id] });
    }
  }
  return out;
}

const local = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Merged only when every PR is merged and known; any open PR means open; an unknown PR leaves the state unchanged. */
function combine(states: (PrState | null)[]): PrState | null {
  if (states.every((s) => s === "merged")) return "merged";
  if (states.includes("open")) return "open";
  return states.includes(null) ? null : "closed";
}

export type SyncResult = { changed: boolean; fetched: number; missing: { key: string; message: string }[]; cost: number; remaining: number | null };

/**
 * Fetch the given PRs (default: all tracked) in batched queries and store them. Logs an event per change on every open todo
 * that references the PR, sets each todo's pr_state from the PRs in its links and title, auto-closes when they all merged and
 * the todo opted in, and moves cards by turn. A chunk that fails throws; chunks before it are kept.
 */
export async function syncPrs(db: Database, run: GhRun, viewer: Viewer, opts: { keys?: Iterable<string>; now?: Date } = {}): Promise<SyncResult> {
  const now = (opts.now ?? new Date()).toISOString();
  const cfg = getConfig().links;
  const tracked = trackedPrs(db, cfg);
  const want = opts.keys ? new Set(opts.keys) : null;
  const refs = [...tracked.values()].map((x) => x.ref).filter((r) => !want || want.has(r.key));
  const res: SyncResult = { changed: false, fetched: 0, missing: [], cost: 0, remaining: null };
  const touched = new Set<string>();
  const mergedAt = new Map<string, string>();
  for (const chunk of buildQueries(refs)) {
    const r = await run(["api", "graphql", "-f", `query=${chunk.query}`], GH_TIMEOUT_MS);
    // gh exits 1 when the response has errors, a missing PR included, but still prints the partial data.
    let body: Parameters<typeof parseBatch>[0];
    try { body = JSON.parse(r.stdout); } catch { throw new Error(`gh api graphql failed: ${r.stderr.trim() || `exit ${r.code}`}`); }
    const parsed = parseBatch(body, chunk, viewer, now);
    res.cost += parsed.cost ?? 0;
    res.remaining = parsed.remaining;
    res.missing.push(...parsed.missing);
    for (const { status, mergedAt: at } of parsed.prs) {
      const prev = getPrStatus(db, status.key);
      upsertPrStatus(db, status);
      res.fetched++;
      if (at) mergedAt.set(status.key, at);
      for (const id of tracked.get(status.key)?.todoIds ?? []) {
        touched.add(id);
        const t = getTodo(db, id);
        if (!t) continue;
        for (const e of diffPr(prev, status)) {
          addEvent(db, { todo_id: id, kind: e.kind, title: t.title, detail: [prLabel(status, cfg), e.detail].filter(Boolean).join(" · ") });
          res.changed = true;
        }
      }
      if (!prev || (Object.keys(status) as (keyof typeof status)[]).some((k) => k !== "checked_at" && prev[k] !== status[k])) res.changed = true;
    }
  }
  for (const id of touched) if (settleTodo(db, id, now, mergedAt)) res.changed = true;
  if (!want) prunePrStatus(db, new Set(tracked.keys()), new Date(Date.parse(now) - PRUNE_AFTER_MS).toISOString());
  return res;
}

/** pr_state, auto-close, and the turn move for one todo after its PRs were fetched. */
function settleTodo(db: Database, id: string, now: string, mergedAt: Map<string, string>): boolean {
  const t = getTodo(db, id);
  if (!t || (t.status !== "open" && t.status !== "in_progress")) return false;
  const refs = todoPrRefs(t, getConfig().links).filter((r) => r.via !== "notes");
  if (!refs.length) return false;
  const byKey = new Map(t.prs.map((p) => [p.key, p]));
  const state = combine(refs.map((r) => {
    const s = byKey.get(r.key)?.state;
    return s === "MERGED" ? "merged" : s === "CLOSED" ? "closed" : s === "OPEN" ? "open" : null;
  }));
  setPrState(db, id, state, now);
  let changed = !!state && state !== t.pr_state;
  if (state === "merged" && t.auto_close === "pr") {
    const last = refs.map((r) => mergedAt.get(r.key) ?? "").sort().pop() || now;
    patchTodo(db, id, { handoff: `PR merged ${local(last)}` });
    markDone(db, id);
    return true;
  }
  if (applyTurn(db, id)) changed = true;
  return changed;
}

// ---------- notifications ----------

export type NotifState = { etag: string | null; lastModified: string | null; pollSec: number };
export const newNotifState = (): NotifState => ({ etag: null, lastModified: null, pollSec: 60 });

/** Splits `gh api --include` output: an HTTP status line, headers, a blank line, then the body. */
export function parseIncluded(out: string): { status: number; headers: Record<string, string>; body: string } | null {
  const m = /^HTTP\/[\d.]+ (\d{3})/.exec(out);
  if (!m) return null;
  const lines = out.split(/\r?\n/);
  const headers: Record<string, string> = {};
  let i = 1;
  for (; i < lines.length && lines[i] !== ""; i++) {
    const c = lines[i]!.indexOf(":");
    if (c > 0) headers[lines[i]!.slice(0, c).trim().toLowerCase()] = lines[i]!.slice(c + 1).trim();
  }
  return { status: Number(m[1]), headers, body: lines.slice(i + 1).join("\n") };
}

const PULLS = /\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/;
type Notification = { updated_at?: string; subject?: { type?: string; url?: string | null } };

/** Tracked PRs with a notification newer than our last check of that PR. `checked` maps tracked keys to checked_at. */
export function matchNotifications(list: Notification[], checked: Map<string, string | null>): string[] {
  const out = new Set<string>();
  for (const n of list) {
    const m = n.subject?.type === "PullRequest" ? PULLS.exec(n.subject.url ?? "") : null;
    if (!m) continue;
    const key = prKey(m[1]!, m[2]!, Number(m[3]));
    if (!checked.has(key)) continue;
    const at = checked.get(key);
    if (!at || Date.parse(n.updated_at ?? "") > Date.parse(at)) out.add(key);
  }
  return [...out];
}

/**
 * One conditional GET /notifications. GitHub answers 304 to If-None-Match with the ETag it last sent; that costs no rate
 * limit, and gh exits 1 with "gh: HTTP 304" on stderr while stdout still has the status line. If-Modified-Since rides along.
 */
export async function pollNotifications(run: GhRun, st: NotifState, checked: Map<string, string | null>): Promise<{ status: 200 | 304; keys: string[] }> {
  const args = ["api", "--include", "notifications?per_page=50"];
  if (st.etag) args.push("-H", `If-None-Match: ${st.etag}`);
  if (st.lastModified) args.push("-H", `If-Modified-Since: ${st.lastModified}`);
  const r = await run(args, GH_TIMEOUT_MS);
  const res = parseIncluded(r.stdout);
  if (!res) throw new Error(`gh api notifications failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  const poll = Number(res.headers["x-poll-interval"]);
  if (poll > 0) st.pollSec = poll;
  if (res.status === 304) return { status: 304, keys: [] };
  if (res.status !== 200) throw new Error(`gh api notifications: HTTP ${res.status}`);
  st.etag = res.headers.etag ?? null;
  st.lastModified = res.headers["last-modified"] ?? null;
  let list: Notification[];
  try { list = JSON.parse(res.body); } catch { throw new Error("gh api notifications returned invalid JSON"); }
  return { status: 200, keys: Array.isArray(list) ? matchNotifications(list, checked) : [] };
}

// ---------- watcher ----------

export type PrWatch = {
  /** For /api/config. */
  config(): { available: true; viewer: string | null } | { available: false; hint: string };
  /** Call after any board change; a newly referenced PR is fetched 3 seconds later. */
  nudge(): void;
  stop(): void;
  /** Resolves after the first auth check and full sync. */
  ready: Promise<void>;
};

/**
 * Auth check and full sync on start and every 10 minutes; the notifications feed every X-Poll-Interval seconds (60) between
 * them, re-fetching PRs it mentions; errors back off exponentially to 10 minutes. Without gh, polling stays off.
 */
export function startPrWatch(db: Database, run: GhRun, onChange: () => void, log: (msg: string) => void = console.log): PrWatch {
  let auth: GhAuth | null = null;
  let failures = 0;
  let busy = false;
  let stopped = false;
  let pollTimer: Timer | undefined, nudgeTimer: Timer | undefined;
  const pending = new Set<string>();
  let fullPending = false;
  let known = new Set<string>();
  const notif = newNotifState();

  const fail = (what: string, e: unknown) => {
    failures++;
    if (failures === 1 || failures % 5 === 0) log(`github: ${what} failed (${failures}x): ${(e as Error).message}`);
  };

  async function sync(keys: string[] | null) {
    if (auth?.available !== true) return;
    if (busy) {
      if (keys) keys.forEach((k) => pending.add(k));
      else fullPending = true;
      return;
    }
    busy = true;
    try {
      const r = await syncPrs(db, run, { login: auth.viewer }, keys ? { keys } : {});
      failures = 0;
      if (r.changed) onChange();
    } catch (e) {
      fail("PR sync", e);
      if (keys) keys.forEach((k) => pending.add(k));
    } finally { busy = false; }
    if (stopped) return;
    if (fullPending) { fullPending = false; pending.clear(); await sync(null); }
    else if (pending.size) { const next = [...pending]; pending.clear(); await sync(next); }
  }

  async function full() {
    const was = auth?.available;
    auth = await checkAuth(run);
    if (auth.available !== true) {
      if (was !== false) log(`github: ${auth.reason}; PR polling is off. ${auth.hint}.`);
      return;
    }
    if (was === false) log(`github: gh available as ${auth.viewer}; PR polling is on`);
    known = new Set(trackedPrs(db).keys());
    await sync(null);
  }

  function schedulePoll() {
    if (stopped) return;
    const delay = failures ? Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** failures) : Math.max(60, notif.pollSec) * 1000;
    pollTimer = setTimeout(async () => {
      if (auth?.available === true) {
        try {
          const tracked = trackedPrs(db);
          const checked = new Map([...tracked.keys()].map((k) => [k, getPrStatus(db, k)?.checked_at ?? null]));
          const r = await pollNotifications(run, notif, checked);
          failures = 0;
          if (r.keys.length) await sync(r.keys);
        } catch (e) { fail("notifications poll", e); }
      }
      schedulePoll();
    }, delay);
  }

  const ready = full().catch((e) => fail("startup", e)).then(() => { schedulePoll(); });
  const fullTimer = setInterval(() => { full().catch((e) => fail("full sync", e)); }, FULL_SYNC_MS);

  return {
    ready,
    // Before the first check finishes, report available so the UI does not flash the hint.
    config: () => (!auth ? { available: true, viewer: null } : auth.available ? { available: true, viewer: auth.viewer } : { available: false, hint: AUTH_HINT }),
    nudge() {
      if (auth?.available !== true) return;
      const keys = new Set(trackedPrs(db).keys());
      const fresh = [...keys].filter((k) => !known.has(k));
      known = keys;
      if (!fresh.length) return;
      fresh.forEach((k) => pending.add(k));
      clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        const next = [...pending];
        pending.clear();
        if (next.length) void sync(next);
      }, NUDGE_MS);
    },
    stop() {
      stopped = true;
      clearTimeout(pollTimer);
      clearTimeout(nudgeTimer);
      clearInterval(fullTimer);
    },
  };
}
