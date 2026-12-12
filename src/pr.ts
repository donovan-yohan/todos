/** GitHub PR status: which PRs a todo references, the batched GraphQL query, parsing, whose turn it is, and events. Pure. Two signals: PR status and unresolved review threads. */

import { DEFAULT_LINK_CONFIG, type LinkConfig } from "./config.ts";
import type { PrStatus, PrTurn, TodoPr } from "./db.ts";
import { describeUrl, references } from "./links.ts";

/** A todo's PR as the dashboard receives it. */
export type PrRow = TodoPr;
export type PrRef = { key: string; owner: string; repo: string; number: number; url: string };
export type Via = TodoPr["via"];

const PULL = /^https:\/\/github\.com\/([A-Za-z0-9][\w.-]*)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;

export const prKey = (owner: string, repo: string, n: number) => `${owner.toLowerCase()}/${repo.toLowerCase()}#${n}`;

export function parsePrUrl(href: string): PrRef | null {
  const m = PULL.exec(href);
  if (!m) return null;
  const [, owner, repo, n] = m as unknown as [string, string, string, string];
  return { key: prKey(owner, repo, Number(n)), owner, repo, number: Number(n), url: `https://github.com/${owner}/${repo}/pull/${n}` };
}

/** PRs a todo references: its links, then its title, then its notes. Deduped by key; the first mention wins. */
export function todoPrRefs(t: { links: string[]; title: string; notes: string | null }, cfg: LinkConfig = DEFAULT_LINK_CONFIG) {
  const out: (PrRef & { via: Via })[] = [];
  // A bare "PR 18" in text resolves to the default repo; when a link already names PR 18 in another repo, it means that one.
  const add = (href: string, via: Via) => {
    const r = parsePrUrl(href);
    if (!r || out.some((x) => x.key === r.key || (via !== "link" && x.number === r.number))) return;
    out.push({ ...r, via });
  };
  for (const l of t.links) add(l, "link");
  for (const r of references([t.title], cfg)) if (r.kind === "github") add(r.href, "title");
  for (const r of references([t.notes], cfg)) if (r.kind === "github") add(r.href, "notes");
  return out;
}

// ---------- query ----------

/** Per-PR fields: status, plus the review threads whose resolved flag and last commenter the rules read. */
export const PR_FIELDS = [
  "url title state isDraft mergedAt closedAt updatedAt author{login}",
  "reviewThreads(first:100){ totalCount nodes { isResolved comments(last:1){ nodes { author{login} } } } }",
].join(" ");

export const CHUNK = 30;
/** One GraphQL request; `keys` maps "r0.p12" alias paths to PR keys. */
export type QueryChunk = { query: string; keys: Record<string, string>; refs: Record<string, PrRef> };

/** Group PRs by repository and split them into requests of at most `size` PRs, each with rateLimit. */
export function buildQueries(refs: PrRef[], size = CHUNK): QueryChunk[] {
  const byRepo = new Map<string, PrRef[]>();
  for (const r of refs) {
    const k = `${r.owner.toLowerCase()}/${r.repo.toLowerCase()}`;
    if (!byRepo.get(k)?.some((x) => x.number === r.number)) byRepo.set(k, [...(byRepo.get(k) ?? []), r]);
  }
  const chunks: QueryChunk[] = [];
  let cur: { repos: [PrRef, PrRef[]][]; n: number } = { repos: [], n: 0 };
  const flush = () => {
    if (!cur.n) return;
    const keys: Record<string, string> = {}, byKey: Record<string, PrRef> = {};
    const body = cur.repos.map(([repo, prs], i) => {
      const fields = prs.map((p) => {
        keys[`r${i}.p${p.number}`] = p.key;
        byKey[p.key] = p;
        return `p${p.number}: pullRequest(number:${p.number}){ ${PR_FIELDS} }`;
      }).join(" ");
      return `r${i}: repository(owner:"${repo.owner}", name:"${repo.repo}") { ${fields} }`;
    }).join(" ");
    chunks.push({ query: `query { ${body} rateLimit { cost remaining } }`, keys, refs: byKey });
    cur = { repos: [], n: 0 };
  };
  for (const prs of byRepo.values()) {
    let rest = prs;
    while (rest.length) {
      const take = rest.slice(0, size - cur.n);
      cur.repos.push([take[0]!, take]);
      cur.n += take.length;
      rest = rest.slice(take.length);
      if (cur.n >= size) flush();
    }
  }
  flush();
  return chunks;
}

// ---------- parsing ----------

type Login = { login?: string } | null;
type Node<T> = { nodes?: (T | null)[] | null } | null | undefined;
/** A pullRequest node as the query returns it. */
export type PrNode = {
  url: string; title: string; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; mergedAt: string | null; closedAt: string | null;
  updatedAt: string | null; author: Login;
  reviewThreads?: { totalCount: number } & Node<{ isResolved: boolean; comments?: Node<{ author: Login }> }>;
};
export type Viewer = { login: string };
export type ParsedPr = { status: PrStatus; mergedAt: string | null };

const nodes = <T>(c: Node<T>): T[] => (c?.nodes ?? []).filter((x): x is T => !!x);

export const CODERABBIT = "coderabbitai";
/** Display name for a reviewer login. */
export const who = (login: string) => (login.toLowerCase() === CODERABBIT ? "CodeRabbit" : login);

const unique = (xs: string[]) => [...new Set(xs)];
/** Review threads not resolved. Outdated threads and threads the viewer spoke last in count; plain comments never do. */
const unresolvedThreads = (n: PrNode) => nodes(n.reviewThreads).filter((th) => !th.isResolved);

/**
 * Whose move it is on one PR, and why. Only PRs the viewer authored have a turn; merged and closed ones have none.
 * Draft is mine. Open with unresolved threads is mine. Open with none is theirs, in review.
 */
export function computeTurn(n: PrNode, v: Viewer): { turn: PrTurn | null; reason: string | null } {
  if (n.state !== "OPEN" || !v.login || n.author?.login !== v.login) return { turn: null, reason: null };
  if (n.isDraft) return { turn: "me", reason: "draft" };
  const open = unresolvedThreads(n);
  if (!open.length) return { turn: "them", reason: "in review" };
  const from = unique(open.map((th) => nodes(th.comments).at(-1)?.author?.login).filter((l): l is string => !!l && l !== v.login).map(who));
  return { turn: "me", reason: `${open.length} unresolved${from.length ? ` from ${from.join(", ")}` : ""}` };
}

export function toStatus(n: PrNode, ref: PrRef, v: Viewer, now: string): ParsedPr {
  const turn = computeTurn(n, v);
  return {
    mergedAt: n.mergedAt,
    status: {
      key: ref.key, url: n.url || ref.url, owner: ref.owner, repo: ref.repo, number: ref.number, title: n.title ?? "",
      state: n.state, draft: !!n.isDraft, unresolved: unresolvedThreads(n).length, threads_total: n.reviewThreads?.totalCount ?? 0,
      author: n.author?.login ?? null, viewer_is_author: !!v.login && n.author?.login === v.login,
      turn: turn.turn, turn_reason: turn.reason, updated_at: n.updatedAt ?? null, checked_at: now,
    },
  };
}

type GqlResponse = { data?: Record<string, Record<string, PrNode | null> | null> | null; errors?: { path?: string[]; message: string }[] };

/** Statuses for one chunk's response. A null alias is a missing PR or repo; it is reported and the rest still parse. */
export function parseBatch(res: GqlResponse, chunk: QueryChunk, v: Viewer, now: string) {
  if (!res?.data) throw new Error(res?.errors?.[0]?.message ?? "GitHub returned no data");
  const prs: ParsedPr[] = [], missing: { key: string; message: string }[] = [];
  for (const [path, key] of Object.entries(chunk.keys)) {
    const [ra, pa] = path.split(".") as [string, string];
    const node = res.data[ra]?.[pa];
    if (node) prs.push(toStatus(node, chunk.refs[key]!, v, now));
    else {
      const err = res.errors?.find((e) => e.path?.join(".") === path) ?? res.errors?.find((e) => e.path?.join(".") === ra);
      missing.push({ key, message: err?.message ?? "not found" });
    }
  }
  const rate = (res.data as { rateLimit?: { cost: number; remaining: number } }).rateLimit ?? null;
  return { prs, missing, cost: rate?.cost ?? null, remaining: rate?.remaining ?? null };
}

// ---------- events ----------

export type PrEventKind = "comments" | "merged" | "closed";

/** Events for what changed since the stored status. Nothing on first sighting. */
export function diffPr(prev: PrStatus | null, next: PrStatus): { kind: PrEventKind; detail: string | null }[] {
  if (!prev) return [];
  const out: { kind: PrEventKind; detail: string | null }[] = [];
  if (next.state !== prev.state && next.state === "MERGED") out.push({ kind: "merged", detail: null });
  if (next.state !== prev.state && next.state === "CLOSED") out.push({ kind: "closed", detail: null });
  if (next.state !== "OPEN") return out;
  if (next.unresolved > prev.unresolved) {
    const n = next.unresolved - prev.unresolved;
    out.push({ kind: "comments", detail: `${n} new unresolved thread${n === 1 ? "" : "s"}, ${next.unresolved} open` });
  }
  return out;
}

// ---------- words ----------

export const prLabel = (p: Pick<PrStatus, "url">, cfg: LinkConfig = DEFAULT_LINK_CONFIG) => describeUrl(p.url, cfg).label;
export const stateWord = (p: Pick<PrStatus, "state" | "draft">) =>
  p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : p.draft ? "draft" : "open";

/** The status words in display order: state, then unresolved threads on an open PR. */
export function prParts(p: Pick<PrStatus, "state" | "draft" | "unresolved">) {
  return [stateWord(p), p.state === "OPEN" && p.unresolved ? `${p.unresolved} unresolved` : null].filter((x): x is string => !!x);
}

/** `PR101 open, 2 unresolved, your move` for CLI lines. The turn shows for PRs the viewer authored. */
export const prSummary = (p: PrStatus, cfg: LinkConfig = DEFAULT_LINK_CONFIG) =>
  [`${prLabel(p, cfg).replace(/^PR /, "PR")} ${prParts(p).join(", ")}`, ...(p.turn ? [p.turn === "me" ? "your move" : "their move"] : [])].join(", ");

/** A todo's turn from the OPEN PRs in its links and title: me if any is mine, them if all are theirs. */
export function todoTurn(prs: TodoPr[]): { turn: PrTurn | null; reason: string | null; pr: TodoPr | null } {
  const open = prs.filter((p) => p.via !== "notes" && p.state === "OPEN");
  const mine = open.find((p) => p.turn === "me");
  if (mine) return { turn: "me", reason: mine.turn_reason, pr: mine };
  if (open.length && open.every((p) => p.turn === "them")) return { turn: "them", reason: open[0]!.turn_reason, pr: open[0]! };
  return { turn: null, reason: null, pr: null };
}

/** Why an own open PR needs the viewer: it is a draft, or it has unresolved threads. Null otherwise. */
export function needsYou(p: PrStatus) {
  if (p.state !== "OPEN" || !p.viewer_is_author) return null;
  return p.draft ? "draft" : p.unresolved ? `${p.unresolved} unresolved` : null;
}
