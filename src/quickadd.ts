import { type ProjectRef, knownProjects, matchProject } from "./project-match.ts";
import { parseDuration, parseWhen } from "./when.ts";
import { isPriority, type Priority } from "./priority.ts";

export type QuickAdd = {
  priority?: Priority;
  title: string;
  /** Project slug from an @token naming an existing project. */
  project: string | null;
  tags: string[];
  due_at: string | null;
  remind_at: string | null;
  every_minutes: number | null;
  link: string | null;
  /** Every bare URL in the input; link is the first. */
  links: string[];
};

const TAG = /^#([\p{L}\p{N}][\p{L}\p{N}_\-/.]*)$/u;
const URL_RE = /^https?:\/\/\S+$/i;
const KEYED = /^(due|remind|every|priority):(.*)$/i;

/** @slug or @name of an existing project; hyphens do not count, so @oncall finds on-call. */
function project(word: string, list: ProjectRef[]): string | null {
  const name = word.match(/^@([\w-]+)$/)?.[1];
  return name ? matchProject(list, name)?.id ?? null : null;
}

/**
 * One-line capture: `Recheck PR 123 @gallery-tab #review due:fri 5pm remind:3h`.
 * A due:/remind: value runs until the next token; the longest prefix that parses wins and
 * leftover words return to the title. Anything that fails to parse stays in the title.
 */
export function parseQuickAdd(input: string, now = new Date(), projects: ProjectRef[] = knownProjects()): QuickAdd {
  const isToken = (w: string) => TAG.test(w) || !!project(w, projects) || KEYED.test(w) || URL_RE.test(w);
  const words = input.trim().split(/\s+/).filter(Boolean);
  const out: QuickAdd = { title: "", project: null, tags: [], due_at: null, remind_at: null, every_minutes: null, link: null, links: [] };
  const title: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const tag = w.match(TAG)?.[1]?.toLowerCase();
    if (tag) {
      if (!out.tags.includes(tag)) out.tags.push(tag);
      continue;
    }
    const p = project(w, projects);
    if (p) {
      out.project = p;
      continue;
    }
    if (URL_RE.test(w)) {
      if (!out.links.includes(w)) out.links.push(w);
      out.link ??= w;
      continue;
    }
    const kv = w.match(KEYED);
    if (!kv) {
      title.push(w);
      continue;
    }
    const key = kv[1]!.toLowerCase();
    if (key === "priority") {
      const value = kv[2]!.toLowerCase();
      if (isPriority(value)) out.priority = value;
      else title.push(w);
      continue;
    }
    if (key === "every") {
      try { out.every_minutes = parseDuration(kv[2]!); } catch { title.push(w); }
      continue;
    }
    let end = i + 1;
    while (end < words.length && !isToken(words[end]!)) end++;
    const parts = [kv[2]!, ...words.slice(i + 1, end)].filter(Boolean);
    let at: Date | null = null;
    let used = parts.length;
    while (used > 0) {
      try { at = parseWhen(parts.slice(0, used).join(" "), now); break; } catch { used--; }
    }
    if (!at) {
      title.push(w);
      continue;
    }
    out[key === "due" ? "due_at" : "remind_at"] = at.toISOString();
    i += used - (kv[2] ? 1 : 0);
  }
  out.title = title.join(" ") || out.link || "";
  return out;
}
