import type { Database } from "bun:sqlite";
import { WORK_STATUSES } from "./columns.ts";
import { detectAgent } from "./agents/index.ts";
import { fromCategory, resolveProject } from "./projects.ts";
import { normalizeTags } from "./tags.ts";
import { type Todo, openDb } from "./db.ts";
import { PRIORITIES, parsePriority } from "./priority.ts";
import {
  type PatchInput, DEFAULT_WAIT_REMIND, addTodo, moveTodo, attachSession, getTodo, listTodos, markDone, parseAgentStatus,
  parseAutoClose, parseRole, patchTodo,
} from "./store.ts";
import { parseDuration, parseWhenIso } from "./when.ts";

// Modern revisions declare the version per request in _meta; legacy ones negotiate it in `initialize`.
const MODERN = ["2026-07-28"];
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO = { name: "todos", version: "0.1.0" };
const INSTRUCTIONS = "Manage local todos, reminders, and linked sessions. Times accept 30m, 3h, tomorrow 9am, fri 5pm, eod.";

const str = { type: "string" } as const;
const PRIORITY = { type: "string", enum: PRIORITIES };
const WHEN = { type: "string", description: "30m, 3h, 2d, tomorrow 2pm, fri 10am, eod, 2026-12-10 15:00 (local); empty clears" };
const TAGS = { type: "array", items: str };
const LINKS = { type: "array", items: str, description: "URLs or owner/repo#123 PRs; replaces the current list. The first is the primary link." };
const COLUMN = { type: "string", description: `Board column: a column name, or a work status (${WORK_STATUSES.join(", ")}) for its first column` };
const PROJECT = { type: "string", description: "Project slug or name, such as general or on-call" };
const CATEGORY = { type: "string", description: "Deprecated, use project. feature and review become tags; other values name a project." };
const STATUS = { type: "string", enum: ["blocked", "waiting", "review", "clear"], description: "Agent status; clear removes it and waiting_on" };

export const tools = () => [
  {
    name: "list_todos",
    description: "List todos. Defaults to open and in-progress ones. Each todo has prs: state, draft, unresolved, turn, and turn_reason for each GitHub PR it references.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "all", "open", "in_progress", "done", "dismissed"] },
        project: PROJECT, category: CATEGORY, tag: str, priority: { ...PRIORITY, description: "Effective priority, including open dependencies" },
        agent_status: { type: "string", enum: ["blocked", "waiting_on_reply", "needs_review", "any"] },
        stale: { type: "boolean" }, query: { type: "string", description: "Case-insensitive title and notes match" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "add_todo",
    description: "Add a todo.",
    inputSchema: {
      type: "object",
      properties: {
        title: str, notes: str, project: PROJECT, category: CATEGORY, tags: TAGS, priority: PRIORITY,
        due: WHEN, remind: WHEN, every: { type: "string", description: "Repeat reminder: 30m, 3h, 1d" }, link: str, links: LINKS,
        column: COLUMN,
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "update_todo",
    description: "Update a todo. `status` sets the agent status. `waiting` records who you are waiting for and sets a reminder, by default at 9am the next business day. "
      + "`handoff` replaces the latest progress note.",
    inputSchema: {
      type: "object",
      properties: {
        id: str, status: STATUS, reason: str, waiting: str, handoff: str, remind: WHEN, due: WHEN, tags: TAGS,
        project: PROJECT, category: CATEGORY, link: str, links: LINKS, title: str, notes: str, priority: PRIORITY,
        auto_close: { type: "string", enum: ["pr", "off"] }, column: COLUMN,
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "complete_todo",
    description: "Mark a todo done.",
    inputSchema: { type: "object", properties: { id: str }, required: ["id"], additionalProperties: false },
  },
  {
    name: "attach_session",
    description: "Link an agent session to a todo. Agent and session default from CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: str, agent: str, session_id: str, cwd: str, pane_id: str,
        role: { type: "string", enum: ["orchestrator", "worker"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

type Args = Record<string, unknown>;
const when = (v: unknown) => (typeof v === "string" && v.trim() ? parseWhenIso(v) : null);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const s = (v: unknown) => (typeof v === "string" ? v : undefined);

function need(db: Database, id: unknown): Todo {
  const t = typeof id === "string" ? getTodo(db, id) : null;
  if (!t) throw new Error(`No todo with id ${String(id)}`);
  return t;
}

/** `project` plus the deprecated `category`, as a project slug and an extra tag. */
function projectArgs(db: Database, a: Args) {
  const legacy = s(a.category) ? fromCategory(a.category as string) : {};
  const ref = s(a.project) ?? legacy.project;
  return { project: ref ? resolveProject(db, ref).id : undefined, tag: legacy.tag };
}

function listFiltered(db: Database, a: Args) {
  const status = s(a.status) ?? "active";
  const q = s(a.query)?.toLowerCase();
  const priority = a.priority === undefined ? undefined : parsePriority(a.priority);
  const { project, tag } = projectArgs(db, a);
  return listTodos(db).filter((t) =>
    (status === "all" || (status === "active" ? t.status === "open" || t.status === "in_progress" : t.status === status))
    && (!project || t.project === project)
    && (!priority || t.effective_priority === priority)
    && (!tag || t.tags.includes(tag))
    && (!a.tag || t.tags.includes(String(a.tag).toLowerCase()))
    && (!a.agent_status || (a.agent_status === "any" ? !!t.agent_status : t.agent_status === a.agent_status))
    && (a.stale === undefined || t.stale === a.stale)
    && (!q || `${t.title} ${t.notes ?? ""}`.toLowerCase().includes(q)));
}

function updateTodo(db: Database, a: Args, by: string | null) {
  const t = need(db, a.id);
  const p: PatchInput = {};
  if (a.priority !== undefined) p.priority = parsePriority(a.priority);
  if (a.title !== undefined) p.title = String(a.title).trim() || (() => { throw new Error("Empty title"); })();
  if (a.notes !== undefined) p.notes = s(a.notes) || null;
  const { project, tag } = projectArgs(db, a);
  if (project) p.project = project;
  if (a.tags !== undefined) p.tags = normalizeTags(a.tags);
  if (tag) p.tags = normalizeTags([...(p.tags ?? t.tags), tag]);
  if (a.link !== undefined) p.link = s(a.link) || null;
  if (a.links !== undefined) p.links = strings(a.links);
  if (a.due !== undefined) p.due_at = when(a.due);
  if (a.remind !== undefined) p.remind_at = when(a.remind);
  if (a.handoff !== undefined) p.handoff = s(a.handoff) ?? null;
  if (a.auto_close !== undefined) p.auto_close = parseAutoClose(a.auto_close);
  if (a.waiting !== undefined) {
    if (!s(a.waiting)?.trim()) throw new Error("waiting needs a name");
    Object.assign(p, { agent_status: "waiting_on_reply", waiting_on: a.waiting, status_reason: null, status_by: by });
    p.remind_at ??= parseWhenIso(DEFAULT_WAIT_REMIND);
  } else if (a.status !== undefined) {
    Object.assign(p, { agent_status: parseAgentStatus(a.status), status_reason: s(a.reason) ?? null, status_by: by });
  }
  const out = patchTodo(db, t.id, p);
  return typeof a.column === "string" ? moveTodo(db, t.id, a.column) : out;
}

export function callTool(db: Database, name: string, a: Args, by: string | null): unknown {
  switch (name) {
    case "list_todos": return listFiltered(db, a);
    case "add_todo": {
      if (!s(a.title)?.trim()) throw new Error("title required");
      const every = s(a.every) ? parseDuration(a.every as string) : null;
      const { project, tag } = projectArgs(db, a);
      return addTodo(db, {
        title: (a.title as string).trim(), notes: s(a.notes) ?? null, project,
        priority: a.priority === undefined ? undefined : parsePriority(a.priority),
        tags: normalizeTags([...normalizeTags(a.tags ?? []), ...(tag ? [tag] : [])]), due_at: when(a.due), link: s(a.link) ?? null, links: a.links === undefined ? [] : strings(a.links), remind_every_minutes: every,
        remind_at: when(a.remind) ?? (every ? new Date(Date.now() + every * 60_000).toISOString() : null),
        column: s(a.column),
      });
    }
    case "update_todo": return updateTodo(db, a, by);
    case "complete_todo": return markDone(db, need(db, a.id).id);
    case "attach_session": {
      const t = need(db, a.id);
      const { agent, session_id } = detectAgent(process.env, s(a.agent), s(a.session_id));
      return attachSession(db, t.id, {
        agent, session_id, cwd: s(a.cwd) ?? null, pane_id: s(a.pane_id) ?? null,
        role: a.role === undefined ? undefined : parseRole(a.role),
      });
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

type Req = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Args & { _meta?: Args } };

/** Handle one JSON-RPC message; returns the response, or null for notifications. */
export function handle(db: Database, msg: Req, state: { client: string | null }): unknown {
  if (msg.id === undefined || msg.id === null) return null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message, data } });
  const meta = msg.params?._meta;
  const version = meta?.[META_VERSION];
  if (version !== undefined && !MODERN.includes(String(version))) {
    return error(-32022, "Unsupported protocol version", { supported: MODERN, requested: version });
  }
  const modern = version !== undefined;
  const done = (result: Args) => reply(modern ? { resultType: "complete", ...result } : result);
  const client = (meta?.[META_CLIENT] as { name?: string } | undefined)?.name;
  if (client) state.client = client;
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      state.client = (msg.params?.clientInfo as { name?: string } | undefined)?.name ?? state.client;
      return reply({
        protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
        capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS,
      });
    }
    case "server/discover":
      return done({ supportedVersions: MODERN, capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO }, instructions: INSTRUCTIONS });
    case "ping": return done({});
    case "tools/list": return done({ tools: tools() });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      if (!tools().some((t) => t.name === name)) return error(-32602, `Unknown tool: ${name}`);
      try {
        const out = callTool(db, name, (msg.params?.arguments ?? {}) as Args, state.client ?? "mcp");
        return done({ content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      } catch (e) {
        return done({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
  }
  return error(-32601, `Method not found: ${msg.method}`);
}

/** Newline-delimited JSON-RPC over stdin/stdout. Logs go to stderr only. */
export async function runMcp() {
  const db = openDb();
  const state = { client: null as string | null };
  const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
  for await (const line of console) {
    if (!line.trim()) continue;
    let msg: Req;
    try { msg = JSON.parse(line); } catch { out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    try {
      const res = handle(db, msg, state);
      if (res) out(res);
    } catch (e) {
      console.error(e);
      if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: (e as Error).message } });
    }
  }
}
