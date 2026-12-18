/** Finds references in free text and turns them into links. Pure, so the UI bundles it too. */

import { type LinkConfig, DEFAULT_LINK_CONFIG } from "./config.ts";

export type { LinkConfig };

export type LinkKind = "linear" | "github" | "slack" | "notion" | "url";
export type Ref = { href: string; label: string; kind: LinkKind };
export type Segment = { text: string; ref?: Ref };

export const PULL = /^https:\/\/github\.com\/([A-Za-z0-9][\w.-]*)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
const qualified = /([A-Za-z0-9][\w.-]*)\/((?!\.{1,2}#)[\w.-]+)#(\d+)/;
const ghPull = (owner: string, repo: string, n: string) => `https://github.com/${owner}/${repo}/pull/${n}`;

export function qualifiedPrUrl(text: string) {
  const m = qualified.exec(text);
  return m?.[0] === text ? ghPull(m[1]!, m[2]!, m[3]!) : null;
}

/** Short display label and kind for a URL. */
export function describeUrl(url: string, c: LinkConfig = DEFAULT_LINK_CONFIG): Ref {
  let u: URL;
  try { u = new URL(url); } catch { return { href: url, label: url, kind: "url" }; }
  const host = u.hostname.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 4 && (parts[2] === "pull" || parts[2] === "issues") && /^\d+$/.test(parts[3]!)) {
    const [owner, repo, kind, n] = parts as [string, string, string, string];
    const isDefault = !!c.githubOwner && owner === c.githubOwner && repo === c.githubDefaultRepo;
    return { href: url, label: isDefault && kind === "pull" ? `PR ${n}` : `${owner}/${repo}#${n}`, kind: "github" };
  }
  if (host === "linear.app" && parts[1] === "issue" && parts[2]) return { href: url, label: parts[2].toUpperCase(), kind: "linear" };
  if (host.endsWith("slack.com") && parts[0] === "archives" && parts[1]) {
    return { href: url, label: parts[2]?.startsWith("p") ? "Slack thread" : `Slack ${parts[1]}`, kind: "slack" };
  }
  if (host === "notion.so" || host === "notion.com" || host.endsWith(".notion.so") || host.endsWith(".notion.com") || host.endsWith(".notion.site")) {
    return { href: url, label: notionTitle(parts), kind: "notion" };
  }
  const path = u.pathname === "/" ? "" : u.pathname;
  return { href: url, label: host + (path.length > 24 ? `${path.slice(0, 23)}…` : path), kind: "url" };
}

/** The page title from a slug like "Travel-Guide-0123...ef"; an id-only URL like /p/<id> has none. */
function notionTitle(parts: string[]): string {
  let last: string;
  try { last = decodeURIComponent(parts.at(-1) ?? ""); } catch { return "Notion page"; }
  const title = last.replace(/-?[0-9a-f]{32}$/i, "").replace(/-/g, " ").trim();
  return title && title !== "p" && !/^[0-9a-f]{32}$/i.test(last.replace(/-/g, "")) ? `Notion: ${title}` : "Notion page";
}

// Not preceded by a word char, slash, dot, or hyphen, so ids inside paths and words stay text.
const B = "(?<![\\w/.-])";
const E = "(?![\\w-])";

type Pattern = { re: RegExp; ref: (m: RegExpExecArray) => Ref | undefined };

function patterns(c: LinkConfig, links: string[] | null): Pattern[] {
  const slack = (path: string, id: string): Ref => ({ href: `https://${c.slackDomain}.slack.com/${path}/${id}`, label: id, kind: "slack" });
  const list: Pattern[] = [
    {
      re: /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g,
      ref: (m) => describeUrl(m[0], c),
    },
    {
      re: new RegExp(`${B}${qualified.source}${E}`, "g"),
      ref: (m) => ({ href: ghPull(m[1]!, m[2]!, m[3]!), label: m[0], kind: "github" }),
    },
    {
      re: new RegExp(`${B}(?:pr\\s?#?|pr-)(\\d+)${E}`, "gi"),
      ref: (m) => {
        if (!links) return undefined;
        const n = m[1]!;
        let match: string | undefined;
        for (const link of links) {
          const pr = PULL.exec(link);
          if (!pr || pr[3] !== n) continue;
          const url = ghPull(pr[1]!, pr[2]!, n);
          if (match && match.toLowerCase() !== url.toLowerCase()) return undefined;
          match = url;
        }
        if (match) return describeUrl(match, c);
        if (c.githubOwner && c.githubDefaultRepo) return describeUrl(ghPull(c.githubOwner, c.githubDefaultRepo, n), c);
      },
    },
  ];
  if (c.githubOwner && c.githubDefaultRepo) {
    list.push({
      re: new RegExp(`${B}([A-Za-z][\\w.-]*)#(\\d+)${E}`, "g"),
      ref: (m) => ({ href: ghPull(c.githubOwner, m[1]!, m[2]!), label: m[0], kind: "github" }),
    });
  }
  if (c.slackDomain) {
    list.push(
      { re: new RegExp(`${B}([CG](?=[A-Z0-9]*\\d)[A-Z0-9]{8,10})${E}`, "g"), ref: (m) => slack("archives", m[1]!) },
      { re: new RegExp(`${B}([UW](?=[A-Z0-9]*\\d)[A-Z0-9]{8,10})${E}`, "g"), ref: (m) => slack("team", m[1]!) },
    );
  }
  if (c.linearWorkspace && c.linearPrefixes.length) {
    list.push({
      re: new RegExp(`${B}((?:${c.linearPrefixes.join("|")})-\\d+)${E}`, "gi"),
      ref: (m) => {
        const id = m[1]!.toUpperCase();
        return { href: `https://linear.app/${c.linearWorkspace}/issue/${id}`, label: id, kind: "linear" };
      },
    });
  }
  return list;
}

/** Split text into plain and linked segments, left to right; URLs win ties so ids inside them are not linked twice. */
export function linkify(text: string, c: LinkConfig = DEFAULT_LINK_CONFIG, links: string[] | null = []): Segment[] {
  const ps = patterns(c, links);
  const out: Segment[] = [];
  let pos = 0;
  while (pos < text.length) {
    let best: { m: RegExpExecArray; p: Pattern } | null = null;
    for (const p of ps) {
      p.re.lastIndex = pos;
      const m = p.re.exec(text);
      if (m && (!best || m.index < best.m.index)) best = { m, p };
    }
    if (!best) break;
    if (best.m.index > pos) out.push({ text: text.slice(pos, best.m.index) });
    out.push({ text: best.m[0], ref: best.p.ref(best.m) });
    pos = best.m.index + best.m[0].length;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

/** Collect only explicit PRs before resolving bare numbers, regardless of mention order. */
export function prContext(t: {
  title: string; notes?: string | null; links: string[];
  handoff?: string | null; status_reason?: string | null; waiting_on?: string | null;
}, c: LinkConfig = DEFAULT_LINK_CONFIG) {
  const urls = [...t.links];
  for (const text of [t.title, t.notes, t.handoff, t.status_reason, t.waiting_on]) {
    if (!text || !/#|\/pull\//.test(text)) continue;
    for (const { ref } of linkify(text, c, null)) if (ref && PULL.test(ref.href)) urls.push(ref.href);
  }
  return urls;
}

/** Distinct links found across the given texts, in order. */
export function references(texts: (string | null | undefined)[], c: LinkConfig = DEFAULT_LINK_CONFIG, links: string[] = []): Ref[] {
  const seen = new Map<string, Ref>();
  for (const t of texts) if (t) for (const s of linkify(t, c, links)) if (s.ref && !seen.has(s.ref.href)) seen.set(s.ref.href, s.ref);
  return [...seen.values()];
}

const enc = encodeURIComponent;

/**
 * The URL a click should open. With openIn "app" this is a desktop deep link, else the https URL unchanged.
 * Slack documents only channel, user, and file links (https://docs.slack.dev/interactivity/deep-linking/), so a message or
 * thread permalink opens its channel. Slack needs slackTeamId; without it the https URL stays.
 */
export function openUrl(url: string, c: LinkConfig = DEFAULT_LINK_CONFIG): string {
  const bare = c.linearWorkspace && /^[A-Za-z]+-\d+$/.test(url);
  if (bare) return c.openIn.linear === "app" ? `linear://${c.linearWorkspace}/issue/${url.toUpperCase()}` : url;
  let u: URL;
  try { u = new URL(url); } catch { return url; }
  const host = u.hostname.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (c.openIn.linear === "app" && host === "linear.app" && parts[0] && parts[1] === "issue" && parts[2]) {
    return `linear://${parts[0]}/issue/${parts[2].toUpperCase()}`;
  }
  if (c.openIn.slack === "app" && c.slackTeamId && host.endsWith("slack.com")) {
    const team = enc(c.slackTeamId);
    // Slack documents no message deep link; a message permalink keeps https, which Slack hands to the app at that message.
    if (parts[0] === "archives" && parts[1] && !parts[2]) return `slack://channel?team=${team}&id=${enc(parts[1])}`;
    if (parts[0] === "team" && parts[1]) return `slack://user?team=${team}&id=${enc(parts[1])}`;
  }
  return url;
}
