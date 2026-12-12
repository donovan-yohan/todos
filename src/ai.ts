// Client for ai/build/todos-ai --serve: Apple's on-device model fills capture fields the regex parser missed.
import { join } from "node:path";
import { getConfig } from "./config.ts";
import { knownProjects, matchProject, projectInText } from "./project-match.ts";
import type { QuickAdd } from "./quickadd.ts";
import { parseDuration, parseWhen } from "./when.ts";

/** What the helper returns: phrases verbatim from the text. Helpers built before projects return `category` instead. */
export type AiRaw = {
  title: string; project?: string | null; category?: string | null; tags: string[]; due: string | null; remind: string | null;
  every: string | null; waiting_on: string | null; link: string | null;
};
export type AiParse = Omit<QuickAdd, "links"> & { waiting_on: string | null; ms: number };
export type Merged = QuickAdd & { waiting_on: string | null; ai_filled: string[] };

const WORDS: Record<string, string> = { morning: "9am", noon: "12pm", afternoon: "2pm", evening: "6pm", tonight: "8pm" };
const UNITS: Record<string, string> = { minute: "m", min: "m", hour: "h", hr: "h", day: "d", week: "w" };

/** Rewrite common phrasings into forms src/when.ts accepts: "in 2 hours" -> "2h", "tomorrow afternoon" -> "tomorrow 2pm". */
export function normalizePhrase(phrase: string): string {
  let s = phrase.toLowerCase().trim().replace(/[.,!?]+$/, "");
  s = s.replace(/^(every|in|on|by|before|after|at|until|due|next|this)\s+/, "").replace(/^(every|next|this)\s+/, "");
  s = s.replace(/\bstandup\b\s*/g, "").replace(/\bend of (the )?day\b/, "eod").trim();
  if (/^(daily|day)$/.test(s)) return "1d";
  if (/^(weekly|week)$/.test(s)) return "1w";
  if (/^(hourly|hour)$/.test(s)) return "1h";
  const n = s.match(/^(an?|one|\d+)\s*(minute|min|hour|hr|day|week)s?$/);
  if (n) return `${/^\d+$/.test(n[1]!) ? n[1] : 1}${UNITS[n[2]!]}`;
  return s.replace(/\b(morning|noon|afternoon|evening|tonight)\b/, (w) => WORDS[w]!)
    .replace(/^(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s+(\w+)$/, "$2 $1");
}

function when(phrase: string | null, now: Date): string | null {
  if (!phrase) return null;
  for (const p of [phrase, normalizePhrase(phrase)]) {
    try { return parseWhen(p, now).toISOString(); } catch {}
  }
  return null;
}

function minutes(phrase: string | null): number | null {
  if (!phrase) return null;
  try { return parseDuration(normalizePhrase(phrase)); } catch { return null; }
}

const alnum = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WAIT_CUE = /\b(?:waiting on|waiting for|wait for|follow(?:ing)? up with|chase|ping|nudge|hear back from)\s+/i;

/** Map helper output to stored values. Unparseable phrases and values not present in the text are dropped. */
export function mapAi(raw: AiRaw, text: string, now = new Date(), ms = 0): AiParse {
  let { due, remind, every } = raw;
  // The model often copies one phrase into both fields or picks the wrong one; the wording decides.
  if (due && remind && due === remind) /remind|follow up|ping|nudge|check/i.test(text) ? (due = null) : (remind = null);
  if (due && !remind && /\bremind me\b/i.test(text)) [remind, due] = [due, null];
  if (remind && !every && /^every\b|^(daily|weekly|hourly)$/i.test(remind.trim())) [every, remind] = [remind, null];
  const due_at = when(due, now), remind_at = when(remind, now), every_minutes = minutes(every);
  // Remove phrases that became fields, with their leading preposition, in case the model left them in the title.
  let title = raw.title;
  for (const [p, ok] of [[due, due_at], [remind, remind_at], [every, every_minutes]] as const) {
    if (p && ok != null) title = title.replace(new RegExp(`(?:\\b(?:by|before|at|on|in|until|due)\\s+)?${escape(p)}`, "i"), " ");
  }
  title = title.replace(/\bremind me( to)?\b/i, " ").replace(/\s+/g, " ").replace(/^[\s,;:-]+|[\s,;:-]+$/g, "");
  const name = raw.waiting_on?.trim();
  const waiting_on = name && name.split(/\s+/).length <= 3 && new RegExp(WAIT_CUE.source + escape(name), "i").test(text) ? name : null;
  const link = raw.link && /^https?:\/\/\S+$/i.test(raw.link) && text.includes(raw.link) ? raw.link : null;
  const projects = knownProjects();
  const tags = [...new Set(raw.tags.map((t) => t.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-")))]
    .filter((t) => t && t.split("-").length <= 2 && t !== waiting_on?.toLowerCase() && !projects.some((p) => p.id === t)
      && alnum(text).includes(alnum(t))).slice(0, 3);
  return {
    title,
    project: matchProject(projects, raw.project ?? raw.category ?? "")?.id ?? null,
    tags, due_at, remind_at, every_minutes, link, waiting_on, ms,
  };
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter(Boolean);

/** Explicit regex tokens always win; the AI only fills fields the regex left empty. */
export function mergeParse(regex: QuickAdd, ai: AiParse | null): Merged {
  const out: Merged = { ...regex, tags: [...regex.tags], links: [...regex.links], waiting_on: null, ai_filled: [] };
  if (!ai) return out;
  const fill = <K extends "project" | "due_at" | "remind_at" | "every_minutes" | "link">(k: K) => {
    if (out[k] == null && ai[k] != null) {
      (out as Record<K, unknown>)[k] = ai[k];
      out.ai_filled.push(k);
    }
  };
  (["project", "due_at", "remind_at", "every_minutes", "link"] as const).forEach(fill);
  // The model often answers general for text that names a project; a whole-word slug or name in the title wins.
  if (regex.project == null && (out.project == null || out.project === "general")) {
    const named = projectInText(knownProjects(), regex.title);
    if (named) {
      out.project = named.id;
      if (!out.ai_filled.includes("project")) out.ai_filled.push("project");
    }
  }
  if (ai.link && !out.links.includes(ai.link)) out.links.push(ai.link);
  // Drop tags that are people's names: the waiting_on person or any capitalized word in the text.
  const names = new Set((regex.title.match(/\b\p{Lu}\p{Ll}+\b/gu) ?? []).map((w) => w.toLowerCase()));
  if (ai.waiting_on) names.add(ai.waiting_on.toLowerCase());
  const extra = ai.tags.filter((t) => !out.tags.includes(t) && !names.has(t));
  if (extra.length) { out.tags.push(...extra); out.ai_filled.push("tags"); }
  if (ai.waiting_on) { out.waiting_on = ai.waiting_on; out.ai_filled.push("waiting_on"); }
  // Take the AI title only when it removed phrases the AI turned into fields and invented no words.
  const known = new Set(words(regex.title));
  const fieldsFilled = out.ai_filled.some((k) => k !== "tags" && k !== "waiting_on" && k !== "project");
  if (fieldsFilled && ai.title && ai.title !== regex.title && words(ai.title).every((w) => known.has(w))) {
    out.title = ai.title;
    out.ai_filled.push("title");
  }
  return out;
}

type Pending = { resolve: (r: AiParse | null) => void; timer: Timer; text: string; now: Date };

/** Spawns the helper lazily, keeps it alive, respawns it after a crash, and times out slow requests. */
export function createAiClient(cmd: string[], timeoutMs = 3000) {
  let child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | null = null;
  let seq = 0;
  let disabledUntil = 0;
  const pending = new Map<number, Pending>();

  function settle(id: number, value: AiParse | null) {
    const p = pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(id);
    p.resolve(value);
  }

  function onLine(line: string) {
    let msg: { id?: number; ok?: boolean; result?: AiRaw; error?: string; ms?: number };
    try { msg = JSON.parse(line); } catch { return; }
    const p = msg.id == null ? undefined : pending.get(msg.id);
    if (!p) return;
    // An unavailable model will not recover in seconds; skip the round trip for a while.
    if (!msg.ok && msg.error?.startsWith("model unavailable")) disabledUntil = Date.now() + 10 * 60_000;
    settle(msg.id!, msg.ok && msg.result ? mapAi(msg.result, p.text, p.now, msg.ms ?? 0) : null);
  }

  async function read(proc: NonNullable<typeof child>) {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
  }

  function ensure() {
    if (child) return child;
    const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    child = proc;
    read(proc).catch(() => {});
    proc.exited.then(() => {
      if (child === proc) child = null;
      for (const id of [...pending.keys()]) settle(id, null);
    });
    return proc;
  }

  return {
    parse(text: string, now = new Date()): Promise<AiParse | null> {
      if (!text.trim() || Date.now() < disabledUntil) return Promise.resolve(null);
      const id = ++seq;
      return new Promise((resolve) => {
        const timer = setTimeout(() => settle(id, null), timeoutMs);
        pending.set(id, { resolve, timer, text, now });
        try {
          const proc = ensure();
          // `categories` carries the same slugs for helpers built before projects.
          const slugs = knownProjects().map((p) => p.id);
          const project_names = Object.fromEntries(knownProjects().map((p) => [p.id, p.name]));
          proc.stdin.write(JSON.stringify({ id, text, projects: slugs, project_names, categories: slugs, prefixes: getConfig().links.linearPrefixes }) + "\n");
          proc.stdin.flush();
        } catch {
          settle(id, null);
        }
      });
    },
    close() {
      child?.kill();
      child = null;
    },
  };
}

const BIN = process.env.TODOS_AI_BIN ?? join(import.meta.dir, "..", "ai", "build", "todos-ai");
let shared: ReturnType<typeof createAiClient> | null = null;

/** Parse capture text with the on-device model. Resolves null when the helper is missing, unavailable, slow, or crashed. */
export function parseWithAI(text: string, now = new Date()): Promise<AiParse | null> {
  shared ??= createAiClient([BIN, "--serve"]);
  return shared.parse(text, now);
}
