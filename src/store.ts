import type { Database } from "bun:sqlite";
import { detectAgent } from "./agents/index.ts";
import { STATUS_OF, type WorkStatus, columnForStatus, firstOfType, listColumns, resolveColumn, topPosition } from "./columns.ts";
import { getConfig } from "./config.ts";
import { changeDependencies, readDependencies, type Dependencies, type DependencyChanges } from "./dependencies.ts";
import { addEvent, type EventKind } from "./events.ts";
import { qualifiedPrUrl } from "./links.ts";
import { todoPrRefs, todoTurn } from "./pr.ts";
import { GENERAL, resolveProject } from "./projects.ts";
import { normalizeTags } from "./tags.ts";
import { parsePriority, type Priority } from "./priority.ts";
import {
  AGENT_STATUSES, type AgentStatus, type PrState, type PrStatus, type SessionRole, type Todo, type TodoPr,
  type TodoSession, type TodoSource, type TodoStatus, newId, nowIso,
} from "./db.ts";

const COLS = `id, title, notes, status, priority, due_at, remind_at, reminded_at, source,
  created_at, updated_at, completed_at, last_activity_at, project, tags,
  link, links, remind_every_minutes, due_notified_at, agent_status, status_reason, status_by, status_at,
  waiting_on, handoff, handoff_at, pr_state, pr_checked_at, auto_close, pr_turn, column_id, position`;

type Row = Omit<Todo, keyof Dependencies | "tags" | "links" | "sessions" | "stale" | "work_status" | "prs" | "live_session"> & { tags: string; links: string };

// The pane columns keep their original rex_* names; the app sees them as pane_id and pane_group.
const SESSION_COLS = `rowid AS id, todo_id, agent, session_id, cwd, transcript_path, rex_block_id AS pane_id,
  rex_session_id AS pane_group, pane_closed, created_at, last_seen_at, role, parent_session_id`;

const STALE_MS = 24 * 3_600_000;
const time = (s: string | null) => (s ? Date.parse(s) || 0 : 0);

/** In progress or flagged by an agent, nothing meaningful for 24h, and no reminder still ahead. */
export function isStale(
  t: Pick<Todo, "status" | "agent_status" | "remind_at" | "status_at" | "handoff_at" | "last_activity_at" | "updated_at">, now = Date.now(),
) {
  if (t.status !== "open" && t.status !== "in_progress") return false;
  if (t.status !== "in_progress" && !t.agent_status) return false;
  if (time(t.remind_at) > now) return false;
  return Math.max(time(t.status_at), time(t.handoff_at), time(t.last_activity_at), time(t.updated_at)) < now - STALE_MS;
}

function hydrateAll(db: Database, rows: Row[]): Todo[] {
  if (!rows.length) return [];
  // Orchestrators first, then most recently seen: sessions[0] is what Open acts on.
  const sessions = db.query(
    `SELECT ${SESSION_COLS} FROM todo_sessions ORDER BY role = 'orchestrator' DESC, last_seen_at DESC`,
  ).all() as TodoSession[];
  const now = Date.now();
  const types = new Map(listColumns(db).map((c) => [c.id, c.type]));
  const prs = new Map(listPrStatuses(db).map((p) => [p.key, p]));
  const cfg = getConfig().links;
  const dependencies = readDependencies(db);
  return rows.map((r) => {
    const links = JSON.parse(r.links || "[]") as string[];
    const own = sessions.filter((x) => x.todo_id === r.id);
    return {
      ...r,
      ...dependencies(r.id, r.priority),
      work_status: (r.column_id && types.get(r.column_id)) || null,
      tags: normalizeTags(JSON.parse(r.tags || "[]")),
      links,
      sessions: own,
      live_session: own.some(isLive),
      prs: prs.size ? todoPrRefs({ links, title: r.title, notes: r.notes }, cfg).flatMap((x) => {
        const p = prs.get(x.key);
        return p ? [{ ...p, via: x.via } as TodoPr] : [];
      }) : [],
      stale: isStale(r, now),
    };
  });
}

/** A session counts as live while its pane was alive at the last sweep. Sessions that never had a pane are not live. */
export const isLive = (s: Pick<TodoSession, "pane_id" | "pane_closed">) => !!s.pane_id && !s.pane_closed;

// ---------- PR status rows ----------

type PrRow = Omit<PrStatus, "draft" | "viewer_is_author"> & { draft: number; viewer_is_author: number };
const PR_COLS = `key, url, owner, repo, number, title, state, draft, unresolved, threads_total, author, viewer_is_author, turn, turn_reason, updated_at, checked_at`;
const fromPrRow = (r: PrRow): PrStatus => ({ ...r, draft: !!r.draft, viewer_is_author: !!r.viewer_is_author });

export function listPrStatuses(db: Database): PrStatus[] {
  return (db.query(`SELECT ${PR_COLS} FROM pr_status ORDER BY key`).all() as PrRow[]).map(fromPrRow);
}

export function getPrStatus(db: Database, key: string): PrStatus | null {
  const r = db.query(`SELECT ${PR_COLS} FROM pr_status WHERE key = ?`).get(key) as PrRow | null;
  return r ? fromPrRow(r) : null;
}

export function upsertPrStatus(db: Database, p: PrStatus) {
  db.query(`INSERT OR REPLACE INTO pr_status (${PR_COLS}) VALUES (${PR_COLS.split(",").map(() => "?").join(", ")})`).run(
    p.key, p.url, p.owner, p.repo, p.number, p.title, p.state, Number(p.draft), p.unresolved, p.threads_total, p.author,
    Number(p.viewer_is_author), p.turn, p.turn_reason, p.updated_at, p.checked_at,
  );
}

/** Drop rows no open todo references that were last checked before `before`. Returns how many went. */
export function prunePrStatus(db: Database, keep: Set<string>, before: string) {
  const old = (db.query("SELECT key FROM pr_status WHERE checked_at < ?").all(before) as { key: string }[]).filter((r) => !keep.has(r.key));
  const q = db.query("DELETE FROM pr_status WHERE key = ?");
  for (const r of old) q.run(r.key);
  return old.length;
}

/** The session Open acts on: the orchestrator if any, else the most recently seen. */
export function openTarget(sessions: TodoSession[]): TodoSession | null {
  const recent = [...sessions].sort((a, b) => time(b.last_seen_at) - time(a.last_seen_at));
  return recent.find((s) => s.role === "orchestrator") ?? recent[0] ?? null;
}

export function listTodos(db: Database): Todo[] {
  return hydrateAll(db, db.query(`SELECT ${COLS} FROM todos ORDER BY created_at DESC`).all() as Row[]);
}

export function getTodo(db: Database, id: string): Todo | null {
  const r = db.query(`SELECT ${COLS} FROM todos WHERE id = ?`).get(id) as Row | null;
  return r ? hydrateAll(db, [r])[0]! : null;
}

export function getSessionById(db: Database, id: number): TodoSession | null {
  return (db.query(`SELECT ${SESSION_COLS} FROM todo_sessions WHERE rowid = ?`).get(id) as TodoSession) ?? null;
}

export type SessionKey = { agent: string; session_id?: string | null; pane_id?: string | null };

/** Every link for a session key: agent+session id, else the terminal pane. A session can link to many todos. */
export function sessionLinks(db: Database, k: SessionKey): TodoSession[] {
  if (k.session_id) {
    return db.query(`SELECT ${SESSION_COLS} FROM todo_sessions WHERE agent = ? AND session_id = ? ORDER BY last_seen_at DESC`)
      .all(k.agent, k.session_id) as TodoSession[];
  }
  if (k.pane_id) {
    return db.query(`SELECT ${SESSION_COLS} FROM todo_sessions WHERE rex_block_id = ? ORDER BY last_seen_at DESC`)
      .all(k.pane_id) as TodoSession[];
  }
  return [];
}

/** The link between a session and one todo, if any. Pane-only rows are unique per (todo, pane). */
export function findSession(db: Database, k: SessionKey, todoId?: string): TodoSession | null {
  const links = sessionLinks(db, k).filter((l) => !todoId || l.todo_id === todoId);
  if (todoId && !links.length && k.session_id && k.pane_id) {
    return (db.query(`SELECT ${SESSION_COLS} FROM todo_sessions WHERE todo_id = ? AND rex_block_id = ? AND session_id IS NULL`)
      .get(todoId, k.pane_id) as TodoSession) ?? null;
  }
  return links[0] ?? null;
}

/** The todos a session links to, as `id  title` lines for error messages. */
function listLinked(db: Database, links: TodoSession[]) {
  return [...links].sort((x, y) => x.id - y.id).map((l) => `  ${l.todo_id}  ${getTodo(db, l.todo_id)?.title ?? "(missing todo)"}`).join("\n");
}

export type SessionInfo = SessionKey & { cwd?: string | null; transcript_path?: string | null; role?: SessionRole };

export function parseRole(input: unknown): SessionRole {
  if (input === "orchestrator" || input === "worker") return input;
  throw new Error(`Unknown role "${String(input)}". Use orchestrator or worker.`);
}

/**
 * Link a session to a todo, keeping its links to other todos. Re-attaching updates that row. Without an explicit role, a session
 * keeps its role on the same todo and becomes a worker anywhere else. Workers point at the todo's orchestrator.
 */
export function attachSession(db: Database, todoId: string, s: SessionInfo) {
  const ts = nowIso();
  const cur = findSession(db, s, todoId);
  const role = s.role ? parseRole(s.role) : cur ? cur.role : "worker";
  const orch = db.query("SELECT rowid AS id FROM todo_sessions WHERE todo_id = ? AND role = 'orchestrator' ORDER BY last_seen_at DESC")
    .all(todoId) as { id: number }[];
  const parent = role === "worker" ? orch.find((o) => o.id !== cur?.id)?.id ?? null : null;
  let id: number;
  if (cur) {
    db.query(
      `UPDATE todo_sessions SET todo_id=?, session_id=COALESCE(?, session_id), cwd=COALESCE(?, cwd),
         transcript_path=COALESCE(?, transcript_path), rex_block_id=COALESCE(?, rex_block_id),
         pane_closed=0, last_seen_at=?, role=?, parent_session_id=? WHERE rowid=?`,
    ).run(todoId, s.session_id ?? null, s.cwd ?? null, s.transcript_path ?? null, s.pane_id ?? null, ts, role, parent, cur.id);
    id = cur.id;
  } else {
    id = Number(db.query(
      `INSERT INTO todo_sessions (todo_id, agent, session_id, cwd, transcript_path, rex_block_id, pane_closed, created_at,
         last_seen_at, role, parent_session_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(todoId, s.agent, s.session_id ?? null, s.cwd ?? null, s.transcript_path ?? null, s.pane_id ?? null, ts, ts, role, parent)
      .lastInsertRowid);
  }
  if (role === "orchestrator") {
    db.query("UPDATE todo_sessions SET parent_session_id = ? WHERE todo_id = ? AND role = 'worker'").run(id, todoId);
  }
  return getSessionById(db, id)!;
}

/** Remove the link to one todo. Without a todo id, remove the only link, or throw listing the candidates. */
export function detachSession(db: Database, k: SessionKey, todoId?: string) {
  const links = sessionLinks(db, k);
  const cur = todoId ? findSession(db, k, todoId) : links.length === 1 ? links[0] : null;
  if (!cur && !todoId && links.length > 1) {
    throw new Error(`This session links to ${links.length} todos. Pass the todo id:\n${listLinked(db, links)}`);
  }
  if (!cur) return false;
  db.query("DELETE FROM todo_sessions WHERE rowid = ?").run(cur.id);
  return true;
}

export function patchSession(
  db: Database, id: number,
  patch: Partial<Pick<TodoSession, "cwd" | "transcript_path" | "pane_id" | "pane_group" | "pane_closed">>,
) {
  const cur = getSessionById(db, id);
  if (!cur) return null;
  const n = { ...cur, ...patch };
  db.query(
    "UPDATE todo_sessions SET cwd=?, transcript_path=?, rex_block_id=?, rex_session_id=?, pane_closed=?, last_seen_at=? WHERE rowid=?",
  ).run(n.cwd, n.transcript_path, n.pane_id, n.pane_group, n.pane_closed, nowIso(), id);
  return getSessionById(db, id);
}

export type AddInput = {
  priority?: Priority;
  title: string;
  notes?: string | null;
  status?: TodoStatus;
  due_at?: string | null;
  remind_at?: string | null;
  source?: TodoSource;
  last_activity_at?: string | null;
  /** Project slug or name; general when omitted. */
  project?: string;
  tags?: string[];
  link?: string | null;
  links?: string[];
  dependencies?: DependencyChanges;
  remind_every_minutes?: number | null;
  /** Column id, name, or work status. Its type sets the status. */
  column?: string;
};

/** Accept only http(s) URLs so the UI can render links safely. */
export function parseLink(input: string | null | undefined): string | null {
  const s = input?.trim();
  if (!s) return null;
  const pr = qualifiedPrUrl(s);
  if (pr) return pr;
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`Invalid link "${s}". Use an http(s) URL.`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`Invalid link "${s}". Use an http(s) URL.`);
  return u.href;
}

/** Valid, deduped URLs in order. */
export function parseLinks(input: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of input) {
    const u = parseLink(raw);
    if (u && !out.includes(u)) out.push(u);
  }
  return out;
}

export function addTodo(db: Database, input: AddInput): Todo {
  return db.transaction(() => insertTodo(db, input)).immediate();
}

function insertTodo(db: Database, input: AddInput): Todo {
  const id = newId();
  const ts = nowIso();
  const col = input.column ? resolveColumn(db, input.column) : columnForStatus(db, input.status ?? "open");
  const status = STATUS_OF[col.type];
  const links = parseLinks([input.link, ...(input.links ?? [])]);
  db.query(
    `INSERT INTO todos (
      id, title, notes, status, priority, due_at, remind_at, reminded_at, source,
      created_at, updated_at, completed_at, last_activity_at, project, tags, link, links, remind_every_minutes, column_id, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.title, input.notes ?? null, status, input.priority === undefined ? "medium" : parsePriority(input.priority),
    input.due_at ?? null, input.remind_at ?? null,
    input.source ?? "manual",
    ts, ts, input.last_activity_at ?? (status === "in_progress" ? ts : null),
    resolveProject(db, input.project ?? GENERAL).id, JSON.stringify(normalizeTags(input.tags ?? [])),
    links[0] ?? null, JSON.stringify(links), input.remind_every_minutes ?? null, col.id, topPosition(db, col.id),
  );
  if (input.dependencies !== undefined) changeDependencies(db, id, input.dependencies);
  if (input.source === "claude") addEvent(db, { todo_id: id, kind: "started", title: input.title });
  return getTodo(db, id)!;
}

/** Put a todo in a column at `index` (0 is the top). The column's type sets its status. */
export function moveTodo(db: Database, id: string, ref: string, index = 0): Todo | null {
  if (!getTodo(db, id)) return null;
  const col = resolveColumn(db, ref);
  return db.transaction(() => {
    const ids = (db.query("SELECT id FROM todos WHERE column_id = ? AND id != ? ORDER BY position, created_at DESC").all(col.id, id) as { id: string }[])
      .map((r) => r.id);
    ids.splice(Math.max(0, Math.min(ids.length, index)), 0, id);
    const q = db.query("UPDATE todos SET position = ? WHERE id = ?");
    ids.forEach((x, i) => q.run(i + 1, x));
    return patchTodo(db, id, { column_id: col.id, position: ids.indexOf(id) + 1 });
  })();
}

export type PatchInput = Partial<{
  priority: Priority;
  dependencies: DependencyChanges;
  title: string; notes: string | null; status: TodoStatus;
  due_at: string | null; remind_at: string | null; reminded_at: string | null;
  completed_at: string | null; last_activity_at: string | null;
  project: string; tags: string[];
  link: string | null; links: string[]; remind_every_minutes: number | null; due_notified_at: string | null;
  agent_status: AgentStatus | null; status_reason: string | null; status_by: string | null;
  waiting_on: string | null; handoff: string | null; auto_close: "pr" | null;
  column_id: string; position: number;
}>;

const STATUS_ALIASES: Record<string, AgentStatus | null> = {
  blocked: "blocked", waiting: "waiting_on_reply", waiting_on_reply: "waiting_on_reply",
  review: "needs_review", needs_review: "needs_review", clear: null,
};

/** blocked, waiting, review, clear, or the stored names. null clears. */
export function parseAgentStatus(input: unknown): AgentStatus | null {
  if (input === null) return null;
  if (typeof input === "string" && input in STATUS_ALIASES) return STATUS_ALIASES[input]!;
  throw new Error(`Unknown status "${String(input)}". Use blocked, waiting, review, or clear (${AGENT_STATUSES.join(", ")}).`);
}

export function parseAutoClose(input: unknown): "pr" | null {
  if (input === null || input === "" || input === "off" || input === "none") return null;
  if (input === "pr") return "pr";
  throw new Error(`Unknown auto-close "${String(input)}". Use pr or off.`);
}

const text = (v: string | null | undefined) => v?.trim() || null;

export function patchTodo(db: Database, id: string, patch: PatchInput): Todo | null {
  // Acquire the write lock before reading. A competing edit could otherwise invalidate the snapshot.
  return db.transaction(() => updateTodo(db, id, patch)).immediate();
}

function updateTodo(db: Database, id: string, patch: PatchInput): Todo | null {
  const existing = getTodo(db, id);
  if (!existing) return null;
  const next = { ...existing, ...patch, updated_at: nowIso() };
  next.priority = parsePriority(next.priority);
  next.project = resolveProject(db, next.project).id;
  next.tags = normalizeTags(next.tags);
  // `links` replaces the list; a lone `link` is the old single-link form and replaces it with one entry.
  next.links = parseLinks(patch.links ?? (patch.link !== undefined ? [patch.link] : existing.links));
  next.link = next.links[0] ?? null;
  next.agent_status = parseAgentStatus(next.agent_status);
  next.auto_close = parseAutoClose(next.auto_close);
  for (const k of ["status_reason", "status_by", "waiting_on", "handoff"] as const) next[k] = text(next[k]);
  placeOnBoard(db, existing, next, patch);
  if (!next.agent_status) next.status_reason = null;
  if (next.agent_status !== "waiting_on_reply") next.waiting_on = null;
  if (next.agent_status !== existing.agent_status || next.status_reason !== existing.status_reason
    || next.waiting_on !== existing.waiting_on) next.status_at = next.updated_at;
  if (patch.handoff !== undefined) next.handoff_at = next.handoff ? next.updated_at : null;
  if (next.links.join("\n") !== existing.links.join("\n")) { next.pr_state = null; next.pr_checked_at = null; }
  if (patch.remind_at !== undefined && patch.remind_at !== existing.remind_at && patch.reminded_at === undefined) {
    next.reminded_at = null;
  }
  if (patch.due_at !== undefined && patch.due_at !== existing.due_at && patch.due_notified_at === undefined) {
    next.due_notified_at = null;
  }
  db.query(
    `UPDATE todos SET title=?, notes=?, status=?, priority=?, due_at=?, remind_at=?, reminded_at=?,
      updated_at=?, completed_at=?, last_activity_at=?, project=?, tags=?,
      link=?, links=?, remind_every_minutes=?, due_notified_at=?, agent_status=?, status_reason=?, status_by=?,
      status_at=?, waiting_on=?, handoff=?, handoff_at=?, pr_state=?, pr_checked_at=?, auto_close=?, column_id=?, position=?
     WHERE id=?`,
  ).run(
    next.title, next.notes, next.status, next.priority, next.due_at, next.remind_at, next.reminded_at,
    next.updated_at, next.completed_at, next.last_activity_at, next.project,
    JSON.stringify(next.tags), next.link, JSON.stringify(next.links), next.remind_every_minutes, next.due_notified_at,
    next.agent_status, next.status_reason, next.status_by, next.status_at, next.waiting_on,
    next.handoff, next.handoff_at, next.pr_state, next.pr_checked_at, next.auto_close, next.column_id, next.position, id,
  );
  if (patch.dependencies !== undefined) changeDependencies(db, id, patch.dependencies);
  logChanges(db, existing, next);
  return getTodo(db, id);
}

/** Auto-moves start only from these column types, never from backlog, done, or canceled. */
const OPEN_WORK: WorkStatus[] = ["todo", "in_progress", "waiting", "in_review"];

/** Whose move it is decides the column: Todo for mine, Waiting for theirs. A card in progress with a live session stays. */
function turnTarget(db: Database, t: Pick<Todo, "column_id" | "live_session">, want: "todo" | "waiting") {
  const cols = listColumns(db);
  const type = cols.find((c) => c.id === t.column_id)?.type;
  if (!type || !OPEN_WORK.includes(type) || (type === "in_progress" && t.live_session)) return null;
  const target = firstOfType(db, want);
  return target && target.id !== t.column_id ? target : null;
}

/**
 * Keep column and status in step. A column change sets the status; a status change alone moves the todo to that
 * status's column. Agent signals say whose move it is: blocked and needs review go to Todo, waiting goes to Waiting,
 * and clearing a waiting card moves it to Todo.
 */
function placeOnBoard(db: Database, existing: Todo, next: Todo, patch: PatchInput) {
  const cols = listColumns(db);
  const typeOf = (id: string | null) => cols.find((c) => c.id === id)?.type ?? null;
  const go = (id: string) => {
    next.column_id = id;
    next.position = patch.position ?? topPosition(db, id);
    next.status = STATUS_OF[typeOf(id)!];
  };
  if (patch.column_id !== undefined && patch.column_id !== existing.column_id) {
    if (!typeOf(patch.column_id)) throw new Error(`No column ${patch.column_id}`);
    go(patch.column_id);
    const to = typeOf(patch.column_id), from = typeOf(existing.column_id);
    if (patch.agent_status === undefined && to === "waiting" && next.agent_status !== "waiting_on_reply") next.agent_status = "waiting_on_reply";
    if (patch.agent_status === undefined && from === "waiting" && to !== "waiting" && next.agent_status === "waiting_on_reply") next.agent_status = null;
  } else if (next.status !== existing.status) {
    const t = typeOf(next.column_id);
    if (!t || STATUS_OF[t] !== next.status) go(columnForStatus(db, next.status).id);
  } else if (next.agent_status !== existing.agent_status) {
    const want = next.agent_status === "waiting_on_reply" ? "waiting"
      : next.agent_status === "blocked" || next.agent_status === "needs_review" ? "todo"
      : existing.agent_status === "waiting_on_reply" && typeOf(next.column_id) === "waiting" ? "todo"
      : null;
    const target = want && turnTarget(db, existing, want);
    if (target) go(target.id);
  }
  const closed = (s: string) => s === "done" || s === "dismissed";
  if (closed(next.status) && !closed(existing.status)) next.completed_at = patch.completed_at ?? nowIso();
  if (!closed(next.status) && closed(existing.status)) next.completed_at = null;
}

const SIGNAL_EVENT: Record<string, EventKind> = { blocked: "blocked", needs_review: "review", waiting_on_reply: "waiting" };

/** Agent signals and handoffs go to the activity log. */
function logChanges(db: Database, existing: Todo, next: Todo) {
  if (next.agent_status && next.agent_status !== existing.agent_status) {
    addEvent(db, { todo_id: next.id, kind: SIGNAL_EVENT[next.agent_status]!, title: next.title,
      detail: next.agent_status === "waiting_on_reply" ? next.waiting_on : next.status_reason, by: next.status_by });
  }
  if (next.handoff && next.handoff !== existing.handoff) addEvent(db, { todo_id: next.id, kind: "handoff", title: next.title, detail: next.handoff });
}

export function markDone(db: Database, id: string) {
  return patchTodo(db, id, { status: "done", completed_at: nowIso() });
}

export function markDismissed(db: Database, id: string) {
  return patchTodo(db, id, { status: "dismissed", completed_at: nowIso() });
}

export function dueReminders(db: Database, at = nowIso()): Todo[] {
  const rows = db.query(
    `SELECT ${COLS} FROM todos
     WHERE remind_at IS NOT NULL AND reminded_at IS NULL AND remind_at <= ?
       AND status IN ('open','in_progress')`,
  ).all(at) as Row[];
  return hydrateAll(db, rows);
}

export function dueDeadlines(db: Database, at = nowIso()): Todo[] {
  const rows = db.query(
    `SELECT ${COLS} FROM todos
     WHERE due_at IS NOT NULL AND due_notified_at IS NULL AND due_at <= ?
       AND status IN ('open','in_progress')`,
  ).all(at) as Row[];
  return hydrateAll(db, rows);
}

export function snoozeTodo(db: Database, id: string, remindAt: string) {
  return patchTodo(db, id, { remind_at: remindAt, reminded_at: null });
}

/**
 * Move the card by whose move it is on its PRs, only when that turn changed since last applied, or when its last live
 * session ended. Mine goes to Todo with a your_move event; theirs goes to Waiting. A hand move stays until the next change.
 * Without a PR turn, a session ending applies the agent signal instead. Returns true when anything changed.
 */
export function applyTurn(db: Database, id: string, opts: { sessionEnded?: boolean } = {}): boolean {
  const t = getTodo(db, id);
  if (!t || (t.status !== "open" && t.status !== "in_progress")) return false;
  const { turn, reason } = todoTurn(t.prs);
  const changed = turn !== t.pr_turn;
  if (!changed && !opts.sessionEnded) return false;
  if (changed) {
    db.query("UPDATE todos SET pr_turn = ? WHERE id = ?").run(turn, id);
    if (turn === "me") addEvent(db, { todo_id: id, kind: "your_move", title: t.title, detail: reason });
  }
  const want: "todo" | "waiting" | null = turn ? (turn === "me" ? "todo" : "waiting")
    : !opts.sessionEnded ? null
    : t.agent_status === "waiting_on_reply" ? "waiting"
    : t.agent_status ? "todo" : null;
  const target = want && turnTarget(db, t, want);
  // Into Waiting, keep the agent status: a PR waiting on review is not "waiting on reply". Out of Waiting, the usual clear applies.
  if (target) patchTodo(db, id, want === "waiting" ? { column_id: target.id, agent_status: t.agent_status } : { column_id: target.id });
  return changed || !!target;
}

/** PR polling bookkeeping; leaves updated_at alone so polling never counts as activity. */
export function setPrState(db: Database, id: string, state: PrState | null, checkedAt: string) {
  db.query("UPDATE todos SET pr_state = COALESCE(?, pr_state), pr_checked_at = ? WHERE id = ?").run(state, checkedAt, id);
}

export const DEFAULT_WAIT_REMIND = "next business day";

/**
 * The todo linked to the calling session: agent flags or env first, then the terminal pane. Throws if none, or if the
 * session links to several open todos.
 */
export function todoForSession(
  db: Database, env: Record<string, string | undefined>, flagAgent?: string, flagSession?: string, paneId: string | null = null,
): string {
  let links: TodoSession[] = [];
  try { links = sessionLinks(db, { ...detectAgent(env, flagAgent, flagSession), pane_id: paneId }); }
  catch (e) { if (!paneId) throw e; }
  if (!links.length && paneId) links = sessionLinks(db, { agent: "", pane_id: paneId });
  if (!links.length) throw new Error("This session is not linked to a todo. Pass the todo id, or run `todos attach <id>` first.");
  const open = links.filter((l) => { const t = getTodo(db, l.todo_id); return t && t.status !== "done" && t.status !== "dismissed"; });
  const ids = [...new Set((open.length ? open : links).map((l) => l.todo_id))];
  if (ids.length > 1) {
    throw new Error(`This session links to ${ids.length} todos. Pass the todo id:\n${listLinked(db, links.filter((l) => ids.includes(l.todo_id)))}`);
  }
  return ids[0]!;
}

/** Set or clear (null) the agent status. Clearing also clears waiting_on. */
export function setAgentStatus(db: Database, id: string, status: string | null, opts: { reason?: string | null; by?: string | null } = {}) {
  return patchTodo(db, id, { agent_status: parseAgentStatus(status), status_reason: opts.reason ?? null, status_by: opts.by ?? null });
}

/** Mark the todo as waiting on someone, with an optional thread link and a follow-up reminder. */
export function setWaiting(db: Database, id: string, who: string, opts: { link?: string | null; links?: string[]; remind_at: string; by?: string | null }) {
  if (!who.trim()) throw new Error("Say who you are waiting on.");
  const patch: PatchInput = {
    agent_status: "waiting_on_reply", waiting_on: who, status_reason: null, status_by: opts.by ?? null, remind_at: opts.remind_at,
  };
  // `links` is the final list; a lone `link` is added to the current ones, and null clears them.
  if (opts.links) patch.links = opts.links;
  else if (opts.link !== undefined) patch.links = opts.link ? [...(getTodo(db, id)?.links ?? []), opts.link] : [];
  return patchTodo(db, id, patch);
}
