import index from "./ui/index.html";
import { getConfig } from "./src/config.ts";
import { dataVersion, openDb } from "./src/db.ts";
import { spawnGh, startPrWatch } from "./src/github.ts";
import { SWEEP_MS, sweepSessions } from "./src/sweep.ts";
import { parseDuration, parseWhenIso } from "./src/when.ts";
import {
  addTodo,
  getTodo,
  listTodos,
  markDismissed,
  markDone,
  moveTodo,
  getSessionById,
  openTarget,
  parseAgentStatus,
  parseAutoClose,
  patchSession,
  patchTodo,
  snoozeTodo,
} from "./src/store.ts";
import { deliverReminder, fireDueReminders } from "./src/reminders.ts";
import { AGENT_SPECS } from "./src/agents/index.ts";
import { openSession } from "./src/open.ts";
import { getTerminal } from "./src/terminal/index.ts";
import { parseWithAI } from "./src/ai.ts";
import { createTodo, handleCapture, handleParse, type TodoBody } from "./src/capture.ts";
import { addColumn, deleteColumn, listColumns, moveColumn, updateColumn } from "./src/columns.ts";
import { listEvents, markRead, markTodoRead } from "./src/events.ts";
import { addProject, deleteProject, fromCategory, listProjects, resolveProject, updateProject } from "./src/projects.ts";

const PORT = Number(process.env.PORT ?? 4747);
import { normalizeTags } from "./src/tags.ts";
const db = openDb();
type SseClient = { controller: ReadableStreamDefaultController<Uint8Array>; notifier: boolean };
const sseClients = new Set<SseClient>();
let lastVersion = dataVersion(db);
const encoder = new TextEncoder();

function send(payload: Uint8Array, filter: (c: SseClient) => boolean = () => true) {
  for (const client of sseClients) {
    if (!filter(client)) continue;
    try { client.controller.enqueue(payload); }
    catch { sseClients.delete(client); }
  }
}

const BOARD_EVENTS = ["todos", "columns", "events", "projects"];
function broadcast(event: string, data: unknown) {
  // The notifier app only needs reminder events, not the board on every change.
  send(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`), (c) => !c.notifier || !BOARD_EVENTS.includes(event));
}

const notifierConnected = () => [...sseClients].some((c) => c.notifier);
// Heartbeats keep idle streams open and surface dead clients through enqueue errors.
setInterval(() => send(encoder.encode(": ping\n\n")), 15_000);

/** Board state: projects, todos, columns, and the activity log. The notifier ignores all four. */
function pushTodos() {
  prWatch.nudge();
  broadcast("projects", listProjects(db));
  broadcast("todos", listTodos(db));
  broadcast("columns", listColumns(db));
  broadcast("events", listEvents(db));
}

setInterval(() => {
  const v = dataVersion(db);
  if (v !== lastVersion) {
    lastVersion = v;
    pushTodos();
  }
}, 300);

setInterval(async () => {
  const fired = await fireDueReminders(db, async (ev) => {
    const via = await deliverReminder(ev, { notifierConnected, broadcast });
    console.log(`${new Date().toISOString()} ${ev.kind} ${ev.id} via ${via}`);
  });
  if (fired.length) {
    lastVersion = dataVersion(db);
    pushTodos();
  }
}, 1000);

// GitHub PR status through gh, read only: batched GraphQL on start, every 10 minutes, and when notifications mention a PR.
const prWatch = startPrWatch(db, spawnGh, () => { lastVersion = dataVersion(db); pushTodos(); });

// Panes that died end their session's claim on the card, so it can move by whose move it is.
let sweeping = false;
async function sweepTick() {
  if (sweeping) return;
  sweeping = true;
  try {
    if ((await sweepSessions(db, getTerminal())).length) { lastVersion = dataVersion(db); pushTodos(); }
  } catch (e) { console.error(`session sweep failed: ${(e as Error).message}`); }
  finally { sweeping = false; }
}
sweepTick();
setInterval(sweepTick, SWEEP_MS);

// Staleness changes with time alone, so push when the set of stale todos changes.
let staleSig = "";
setInterval(() => {
  const sig = listTodos(db).filter((t) => t.stale).map((t) => t.id).join();
  if (sig !== staleSig) { staleSig = sig; pushTodos(); }
}, 60_000);

const json = (data: unknown, status = 200) => Response.json(data, { status });
const when = (v: string | null | undefined) => (v ? parseWhenIso(v) : null);
const every = (v: string | null | undefined) => (v && !["off", "none"].includes(v.trim()) ? parseDuration(v) : null);
const firstRemind = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const changed = () => { lastVersion = dataVersion(db); pushTodos(); };

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  error: (e) => json({ error: e.message }, 400),
  routes: {
    "/": index,
    "/api/config": {
      GET: () => {
        const t = getTerminal();
        return json({
          links: getConfig().links,
          priorityLabels: getConfig().priorityLabels,
          agents: AGENT_SPECS.map(({ id, label, icon, desktop }) => ({ id, label, icon, desktop: desktop?.label })),
          terminal: { id: t.id, label: t.label, available: t.available(), missing: t.missing },
          github: prWatch.config(),
        });
      },
    },
    "/api/todos": {
      GET: () => json(listTodos(db)),
      POST: async (req) => {
        const todo = createTodo(db, await req.json() as TodoBody);
        if (!todo) return json({ error: "title required" }, 400);
        changed();
        return json(todo, 201);
      },
    },
    "/api/parse": { POST: (req) => handleParse(req) },
    "/api/columns": {
      GET: () => json(listColumns(db)),
      POST: async (req) => {
        const body = await req.json() as { name?: string; type?: string; index?: number };
        const col = addColumn(db, { name: body.name ?? "", type: body.type, index: body.index });
        changed();
        return json(col, 201);
      },
    },
    "/api/projects": {
      GET: () => json(listProjects(db)),
      POST: async (req) => {
        const body = await req.json() as { id?: string; name?: string; color?: string };
        const project = addProject(db, { id: body.id, name: body.name, color: body.color });
        changed();
        return json(project, 201);
      },
    },
    "/api/events": { GET: () => json(listEvents(db)) },
    "/api/events/read": {
      POST: async (req) => {
        const body = await req.json().catch(() => ({})) as { ids?: number[] };
        const n = markRead(db, Array.isArray(body.ids) ? body.ids : undefined);
        if (n) changed();
        return json({ read: n });
      },
    },
    "/api/capture": { POST: (req) => handleCapture(req, db, parseWithAI, changed) },
  },
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/events") {
      let client: SseClient | null = null;
      const notifier = url.searchParams.get("client") === "notifier";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          client = { controller, notifier };
          sseClients.add(client);
          const first = notifier ? ": hello\n\n" : `event: projects\ndata: ${JSON.stringify(listProjects(db))}\n\n`
            + `event: columns\ndata: ${JSON.stringify(listColumns(db))}\n\n`
            + `event: events\ndata: ${JSON.stringify(listEvents(db))}\n\n`
            + `event: todos\ndata: ${JSON.stringify(listTodos(db))}\n\n`;
          controller.enqueue(encoder.encode(first));
        },
        cancel() { if (client) sseClients.delete(client); },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    const c = url.pathname.match(/^\/api\/columns\/([^/]+)(?:\/(move))?$/);
    if (c) {
      const id = decodeURIComponent(c[1]!);
      if (req.method === "PATCH" && !c[2]) {
        const col = updateColumn(db, id, await req.json() as { name?: string; type?: string; collapsed?: boolean });
        if (!col) return json({ error: "not found" }, 404);
        changed();
        return json(col);
      }
      if (req.method === "POST" && c[2] === "move") {
        const col = moveColumn(db, id, Number((await req.json() as { index?: number }).index ?? 0));
        if (!col) return json({ error: "not found" }, 404);
        changed();
        return json(col);
      }
      if (req.method === "DELETE" && !c[2]) {
        if (!deleteColumn(db, id, url.searchParams.get("to") ?? undefined)) return json({ error: "not found" }, 404);
        changed();
        return json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    }

    const pm = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (pm) {
      const id = decodeURIComponent(pm[1]!);
      if (req.method === "PATCH") {
        const project = updateProject(db, id, await req.json() as { name?: string; color?: string; archived?: boolean });
        if (!project) return json({ error: "not found" }, 404);
        changed();
        return json(project);
      }
      if (req.method === "DELETE") {
        if (!deleteProject(db, id, url.searchParams.get("to") || undefined)) return json({ error: "not found" }, 404);
        changed();
        return json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    }

    const m = url.pathname.match(/^\/api\/todos\/([^/]+)(?:\/(done|dismiss|open|snooze|move|seen))?$/);
    if (!m) return new Response("Not found", { status: 404 });
    const id = decodeURIComponent(m[1]!);
    const action = m[2];

    if (req.method === "PATCH" && !action) {
      const body = await req.json() as {
        dependencies?: TodoBody["dependencies"];
        priority?: TodoBody["priority"];
        title?: string; notes?: string | null; due_at?: string | null;
        remind_at?: string | null; status?: "open" | "in_progress" | "done" | "dismissed";
        project?: string; category?: string; tags?: string[] | string; link?: string | null; links?: string[]; every?: string | null;
        agent_status?: string | null; status_reason?: string | null; status_by?: string | null;
        waiting_on?: string | null; handoff?: string | null; auto_close?: string | null;
      };
      const patch: Parameters<typeof patchTodo>[2] = {};
      if (body.agent_status !== undefined) {
        patch.agent_status = parseAgentStatus(body.agent_status);
        patch.status_reason = null;
        patch.status_by = null;
      }
      if (body.waiting_on !== undefined) {
        patch.waiting_on = body.waiting_on;
        if (body.waiting_on?.trim() && body.agent_status === undefined) patch.agent_status = "waiting_on_reply";
      }
      for (const k of ["status_reason", "status_by", "handoff"] as const) if (body[k] !== undefined) patch[k] = body[k];
      if (body.auto_close !== undefined) patch.auto_close = parseAutoClose(body.auto_close);
      // `category` is the deprecated form: feature and review become tags, anything else names a project.
      const legacy = body.category ? fromCategory(body.category) : {};
      const projectRef = body.project ?? legacy.project;
      if (projectRef !== undefined) patch.project = resolveProject(db, projectRef).id;
      if (body.link !== undefined) patch.link = body.link;
      if (body.links !== undefined) patch.links = body.links;
      if (body.dependencies !== undefined) patch.dependencies = body.dependencies;
      if (body.priority !== undefined) patch.priority = body.priority;
      if (body.tags !== undefined) patch.tags = normalizeTags(body.tags);
      if (legacy.tag) patch.tags = normalizeTags([...(patch.tags ?? getTodo(db, id)?.tags ?? []), legacy.tag]);
      if (body.title !== undefined) patch.title = body.title;
      if (body.notes !== undefined) patch.notes = body.notes;
      if (body.status !== undefined) {
        patch.status = body.status;
        if (body.status === "done" || body.status === "dismissed") {
          patch.completed_at = new Date().toISOString();
        }
      }
      if (body.due_at !== undefined) patch.due_at = when(body.due_at);
      if (body.remind_at !== undefined) patch.remind_at = when(body.remind_at);
      if (body.every !== undefined) {
        patch.remind_every_minutes = every(body.every);
        if (patch.remind_every_minutes && body.remind_at === undefined) patch.remind_at = firstRemind(patch.remind_every_minutes);
      }
      const todo = patchTodo(db, id, patch);
      if (!todo) return json({ error: "not found" }, 404);
      lastVersion = dataVersion(db);
      pushTodos();
      return json(todo);
    }

    if (req.method === "POST" && action === "done") {
      const todo = markDone(db, id);
      if (!todo) return json({ error: "not found" }, 404);
      lastVersion = dataVersion(db);
      pushTodos();
      return json(todo);
    }
    if (req.method === "POST" && action === "move") {
      const body = await req.json() as { column?: string; index?: number };
      if (!body.column) return json({ error: "column required" }, 400);
      const todo = moveTodo(db, id, body.column, Number(body.index ?? 0));
      if (!todo) return json({ error: "not found" }, 404);
      changed();
      return json(todo);
    }
    if (req.method === "POST" && action === "seen") {
      if (markTodoRead(db, id)) changed();
      return json({ ok: true });
    }
    if (req.method === "POST" && action === "snooze") {
      const body = await req.json() as { for?: string };
      if (!body.for?.trim()) return json({ error: "for required" }, 400);
      const todo = snoozeTodo(db, id, parseWhenIso(body.for));
      if (!todo) return json({ error: "not found" }, 404);
      lastVersion = dataVersion(db);
      pushTodos();
      return json(todo);
    }
    if (req.method === "POST" && action === "dismiss") {
      const todo = markDismissed(db, id);
      if (!todo) return json({ error: "not found" }, 404);
      lastVersion = dataVersion(db);
      pushTodos();
      return json(todo);
    }
    if (req.method === "POST" && action === "open") {
      const todo = getTodo(db, id);
      if (!todo) return json({ error: "not found" }, 404);
      const sid = url.searchParams.get("session");
      const sess = sid ? getSessionById(db, Number(sid)) : openTarget(todo.sessions);
      if (!sess || sess.todo_id !== id) return json({ error: "no linked session" }, 404);
      const result = await openSession(sess, getTerminal());
      if (!result.ok) {
        const status = { unknown_agent: 400, unavailable: 501, no_cwd: 500, failed: 500 }[result.reason];
        return json({ ok: false, error: result.error }, status);
      }
      patchSession(db, sess.id, result.pane ? {
        pane_id: result.pane.id, pane_group: result.pane.group, ...(result.action === "resumed" ? { pane_closed: 0 } : {}),
      } : {});
      lastVersion = dataVersion(db);
      pushTodos();
      return json(result);
    }
    if (req.method === "GET" && !action) {
      const todo = getTodo(db, id);
      return todo ? json(todo) : json({ error: "not found" }, 404);
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`todos listening on http://127.0.0.1:${server.port}`);
