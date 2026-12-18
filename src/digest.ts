import type { Todo } from "./db.ts";
import { type LinkConfig, prContext, references } from "./links.ts";
import { needsYou, prLabel } from "./pr.ts";

export const DIGEST_GROUPS = [
  ["overdue", "Overdue"], ["today", "Due today"], ["attention", "Needs attention"],
  ["waiting", "Waiting on"], ["stale", "Stale"], ["in_progress", "In progress"],
] as const;
export type DigestGroup = (typeof DIGEST_GROUPS)[number][0];
export type DigestItem = { id: string; title: string; detail: string; link: string | null; links: string[]; url: string; refs: string[] };

const ms = (s: string | null) => (s ? Date.parse(s) : NaN);

export function age(from: string | null, now = Date.now()) {
  const m = Math.max(0, Math.round((now - ms(from)) / 60_000));
  if (Number.isNaN(m)) return "";
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

const STATUS_TEXT = { blocked: "blocked", waiting_on_reply: "waiting", needs_review: "needs review" } as const;

/** Each open todo lands in the first group that fits, in DIGEST_GROUPS order. */
export function groupDigest(todos: Todo[], now = new Date()): Record<DigestGroup, Todo[]> {
  const out = Object.fromEntries(DIGEST_GROUPS.map(([g]) => [g, [] as Todo[]])) as Record<DigestGroup, Todo[]>;
  const t0 = now.getTime(), eod = new Date(now).setHours(24, 0, 0, 0);
  for (const t of todos) {
    if (t.status !== "open" && t.status !== "in_progress") continue;
    const due = ms(t.due_at);
    if (due < t0) out.overdue.push(t);
    else if (due < eod) out.today.push(t);
    else if (t.agent_status === "waiting_on_reply") out.waiting.push(t);
    else if (t.agent_status) out.attention.push(t);
    else if (t.stale) out.stale.push(t);
    else if (t.status === "in_progress") out.in_progress.push(t);
  }
  return out;
}

function detailFor(g: DigestGroup, t: Todo, now: number) {
  const status = t.agent_status ? `${STATUS_TEXT[t.agent_status]}${t.status_reason ? ` · ${t.status_reason}` : ""}` : "";
  if (g === "overdue") return `due ${age(t.due_at, now)} ago${status ? ` · ${status}` : ""}`;
  if (g === "today") return `due ${new Date(t.due_at!).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  if (g === "waiting") return `waiting on ${t.waiting_on ?? "reply"} · ${age(t.status_at, now)}`;
  if (g === "attention") return `${status}${t.status_by ? ` · ${t.status_by}` : ""} · ${age(t.status_at, now)}`;
  if (g === "stale") {
    const last = Math.max(...[t.status_at, t.handoff_at, t.last_activity_at, t.updated_at].map((x) => ms(x) || 0));
    return `quiet ${age(new Date(last).toISOString(), now)}`;
  }
  return t.handoff ? `handoff: ${t.handoff}` : t.sessions[0] ? `in progress · ${t.sessions[0].agent}` : "in progress";
}

export type DigestPr = { key: string; label: string; url: string; why: string; todos: string[] };

/** Own open PRs that are drafts or have unresolved threads. One row per PR. */
export function prsNeedingYou(todos: Todo[], cfg?: LinkConfig): DigestPr[] {
  const out = new Map<string, DigestPr>();
  for (const t of todos) {
    if (t.status !== "open" && t.status !== "in_progress") continue;
    for (const p of t.prs ?? []) {
      const why = needsYou(p);
      if (!why) continue;
      const cur = out.get(p.key);
      if (cur) { if (!cur.todos.includes(t.id)) cur.todos.push(t.id); }
      else out.set(p.key, { key: p.key, label: prLabel(p, cfg), url: p.url, why, todos: [t.id] });
    }
  }
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function buildDigest(todos: Todo[], base: string, cfg?: LinkConfig, now = new Date()) {
  const groups = groupDigest(todos, now);
  const item = (g: DigestGroup, t: Todo): DigestItem => ({
    id: t.id, title: t.title, detail: detailFor(g, t, now.getTime()), link: t.link, links: t.links, url: `${base}/#${t.id}`,
    refs: references([t.title, t.notes, t.handoff, t.status_reason, t.waiting_on], cfg, prContext(t, cfg))
      .map((r) => r.href).filter((h) => !t.links.includes(h)),
  });
  const out = Object.fromEntries(DIGEST_GROUPS.map(([g]) => [g, groups[g].map((t) => item(g, t))])) as Record<DigestGroup, DigestItem[]>;
  return { ...out, prs: prsNeedingYou(todos, cfg) };
}

export function digestText(d: Record<DigestGroup, DigestItem[]> & { prs?: DigestPr[] }) {
  const parts: string[] = [];
  if (d.prs?.length) {
    parts.push(`PRs needing you (${d.prs.length})`);
    for (const p of d.prs) parts.push(`- ${p.label} · ${p.why} [${p.todos.join(", ")}]`, `  ${p.url}`);
    parts.push("");
  }
  for (const [g, label] of DIGEST_GROUPS) {
    if (!d[g].length) continue;
    parts.push(`${label} (${d[g].length})`);
    for (const i of d[g]) {
      parts.push(`- ${i.title} [${i.id}] · ${i.detail}`);
      parts.push(`  ${[...i.links, ...i.refs, i.url].filter(Boolean).join(" · ")}`);
    }
    parts.push("");
  }
  return parts.length ? parts.join("\n").trimEnd() : "Nothing needs attention.";
}
