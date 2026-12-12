// Request handlers shared by server.ts and tests: validation for creating todos, plus AI-assisted /api/parse and /api/capture.
import type { Database } from "bun:sqlite";
import type { DependencyChanges } from "./dependencies.ts";
import type { Priority } from "./priority.ts";
import { mergeParse, parseWithAI, type AiParse, type Merged } from "./ai.ts";
import { fromCategory } from "./projects.ts";
import { parseQuickAdd } from "./quickadd.ts";
import { addTodo, patchTodo } from "./store.ts";
import { normalizeTags } from "./tags.ts";
import { parseDuration, parseWhenIso } from "./when.ts";

export type AiFn = (text: string) => Promise<AiParse | null>;
export type TodoBody = {
  priority?: Priority;
  dependencies?: DependencyChanges;
  title?: string; notes?: string; due_at?: string | null; remind_at?: string | null;
  /** Project slug or name. `category` is the deprecated form: feature and review become tags. */
  project?: string; category?: string; tags?: string[] | string; link?: string | null; links?: string[]; every?: string | null;
  /** Board column id, name, or work status. */
  column?: string;
};

const json = (data: unknown, status = 200) => Response.json(data, { status });
const when = (v: string | null | undefined) => (v ? parseWhenIso(v) : null);
// Same rules as the CLI's --every: "", "off", or "none" clears; a duration alone starts the cycle from now.
const every = (v: string | null | undefined) => (v && !["off", "none"].includes(v.trim()) ? parseDuration(v) : null);
const firstRemind = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

/** Validate a POST /api/todos body and insert. Throws on bad dates or projects (the server maps that to 400). */
export function createTodo(db: Database, body: TodoBody) {
  if (!body.title?.trim()) return null;
  const repeat = every(body.every);
  const legacy = body.category ? fromCategory(body.category) : {};
  return addTodo(db, {
    title: body.title.trim(),
    priority: body.priority,
    notes: body.notes ?? null,
    due_at: when(body.due_at),
    remind_at: when(body.remind_at) ?? (repeat ? firstRemind(repeat) : null),
    remind_every_minutes: repeat,
    status: "open",
    source: "manual",
    project: body.project || legacy.project,
    tags: normalizeTags([...normalizeTags(body.tags ?? []), ...(legacy.tag ? [legacy.tag] : [])]),
    link: body.link ?? null,
    links: body.links,
    dependencies: body.dependencies,
    column: body.column || undefined,
  });
}

/** Regex tokens first; the model sees only the leftover title. Never throws. */
export async function smartParse(text: string, ai: AiFn = parseWithAI): Promise<Merged> {
  const regex = parseQuickAdd(text);
  let result: AiParse | null = null;
  try { if (regex.title) result = await ai(regex.title); } catch {}
  return mergeParse(regex, result);
}

async function bodyOf(req: Request): Promise<{ text: string; column?: string }> {
  const body = await req.json().catch(() => ({})) as { text?: unknown; column?: unknown };
  return { text: typeof body.text === "string" ? body.text : "", column: typeof body.column === "string" ? body.column : undefined };
}

export async function handleParse(req: Request, ai: AiFn = parseWithAI) {
  const { text } = await bodyOf(req);
  if (!text.trim()) return json({ error: "text required" }, 400);
  return json(await smartParse(text, ai));
}

/** Parse and create in one call. `onChange` runs after the insert so the server can push over SSE. */
export async function handleCapture(req: Request, db: Database, ai: AiFn = parseWithAI, onChange = () => {}) {
  const { text, column } = await bodyOf(req);
  if (!text.trim()) return json({ error: "text required" }, 400);
  const m = await smartParse(text, ai);
  let todo = createTodo(db, {
    title: m.title, project: m.project ?? undefined, tags: m.tags, due_at: m.due_at, remind_at: m.remind_at,
    links: m.links, priority: m.priority, every: m.every_minutes ? `${m.every_minutes}m` : undefined, column,
  });
  if (!todo) return json({ error: "title required" }, 400);
  if (m.waiting_on) todo = patchTodo(db, todo.id, { waiting_on: m.waiting_on, agent_status: "waiting_on_reply" }) ?? todo;
  onChange();
  return json(todo, 201);
}
