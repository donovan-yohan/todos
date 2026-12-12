// Board columns. Each column has a work status (its type); the type decides the todo's status, so reminders, the
// digest, and agents keep working on status while the board shows any columns you like.
import type { Database } from "bun:sqlite";
import { newId, type TodoStatus } from "./db.ts";

export const WORK_STATUSES = ["backlog", "todo", "in_progress", "waiting", "in_review", "done", "canceled"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export const STATUS_OF: Record<WorkStatus, TodoStatus> = {
  backlog: "open", todo: "open", in_progress: "in_progress", waiting: "in_progress", in_review: "in_progress", done: "done", canceled: "dismissed",
};
/** Where a todo goes when only its status changes: the first column of the first type listed. */
const HOME: Record<TodoStatus, WorkStatus[]> = {
  open: ["todo", "backlog"], in_progress: ["in_progress", "in_review", "waiting"], done: ["done"], dismissed: ["canceled"],
};

export const DEFAULT_COLUMNS: { name: string; type: WorkStatus; collapsed?: boolean }[] = [
  { name: "Backlog", type: "backlog", collapsed: true }, { name: "Todo", type: "todo" }, { name: "In Progress", type: "in_progress" },
  { name: "Waiting", type: "waiting" }, { name: "Done", type: "done", collapsed: true }, { name: "Canceled", type: "canceled", collapsed: true },
];

export type Column = { id: string; name: string; type: WorkStatus; position: number; collapsed: boolean };
type Row = Omit<Column, "collapsed"> & { collapsed: number };

const ALIASES: Record<string, WorkStatus> = {
  "in-progress": "in_progress", "in progress": "in_progress", progress: "in_progress", started: "in_progress",
  "in-review": "in_review", "in review": "in_review", review: "in_review",
  cancelled: "canceled", dismissed: "canceled", unstarted: "todo", completed: "done", "waiting on": "waiting", blocked: "waiting",
};

export function parseWorkStatus(input: unknown): WorkStatus {
  const s = typeof input === "string" ? input.trim().toLowerCase() : "";
  if ((WORK_STATUSES as readonly string[]).includes(s)) return s as WorkStatus;
  if (s in ALIASES) return ALIASES[s]!;
  throw new Error(`Unknown work status "${String(input)}". Use one of: ${WORK_STATUSES.join(", ")}`);
}

export function listColumns(db: Database): Column[] {
  return (db.query("SELECT id, name, type, position, collapsed FROM board_columns ORDER BY position").all() as Row[])
    .map((r) => ({ ...r, collapsed: Boolean(r.collapsed) }));
}

export const getColumn = (db: Database, id: string) => listColumns(db).find((c) => c.id === id) ?? null;

/** A column by id, by name (any case), or by work status (its first column). */
export function resolveColumn(db: Database, ref: string): Column {
  const cols = listColumns(db);
  const want = ref.trim().toLowerCase();
  const hit = cols.find((c) => c.id === ref) ?? cols.find((c) => c.name.toLowerCase() === want);
  if (hit) return hit;
  let type: WorkStatus | null = null;
  try { type = parseWorkStatus(ref); } catch {}
  const byType = type && cols.find((c) => c.type === type);
  if (byType) return byType;
  throw new Error(`No column "${ref}". Columns: ${cols.map((c) => `${c.name} (${c.type})`).join(", ")}`);
}

export function columnForStatus(db: Database, status: TodoStatus): Column {
  const cols = listColumns(db);
  for (const type of HOME[status]) {
    const c = cols.find((x) => x.type === type);
    if (c) return c;
  }
  throw new Error(`No column for ${status} todos.`);
}

export const firstOfType = (db: Database, type: WorkStatus) => listColumns(db).find((c) => c.type === type) ?? null;

/** Every todo status needs a column to land in. */
function checkCoverage(cols: Pick<Column, "type">[]) {
  for (const [status, types] of Object.entries(HOME)) {
    if (!cols.some((c) => types.includes(c.type))) {
      throw new Error(`Keep at least one ${types.join(" or ")} column, so ${status} todos have somewhere to go.`);
    }
  }
}

function renumber(db: Database, ids: string[]) {
  const q = db.query("UPDATE board_columns SET position = ? WHERE id = ?");
  ids.forEach((id, i) => q.run(i + 1, id));
}

export function seedColumns(db: Database) {
  const q = db.query("INSERT INTO board_columns (id, name, type, position, collapsed) VALUES (?, ?, ?, ?, ?)");
  DEFAULT_COLUMNS.forEach((c, i) => q.run(newId(), c.name, c.type, i + 1, c.collapsed ? 1 : 0));
}

export function addColumn(db: Database, input: { name: string; type: unknown; index?: number }): Column {
  const name = input.name?.trim();
  if (!name) throw new Error("Column name required");
  const type = parseWorkStatus(input.type);
  const id = newId();
  db.query("INSERT INTO board_columns (id, name, type, position, collapsed) VALUES (?, ?, ?, ?, 0)").run(id, name, type, 1e9);
  const ids = listColumns(db).map((c) => c.id).filter((x) => x !== id);
  ids.splice(Math.max(0, Math.min(ids.length, input.index ?? ids.length)), 0, id);
  renumber(db, ids);
  return getColumn(db, id)!;
}

/** Rename, retype, or fold a column. A new type moves its todos to the matching status. */
export function updateColumn(db: Database, id: string, patch: { name?: string; type?: unknown; collapsed?: boolean }) {
  const cur = getColumn(db, id);
  if (!cur) return null;
  const name = patch.name === undefined ? cur.name : patch.name.trim();
  if (!name) throw new Error("Column name required");
  const type = patch.type === undefined ? cur.type : parseWorkStatus(patch.type);
  if (type !== cur.type) checkCoverage(listColumns(db).map((c) => (c.id === id ? { type } : c)));
  db.transaction(() => {
    db.query("UPDATE board_columns SET name = ?, type = ?, collapsed = ? WHERE id = ?")
      .run(name, type, patch.collapsed === undefined ? Number(cur.collapsed) : Number(patch.collapsed), id);
    if (STATUS_OF[type] !== STATUS_OF[cur.type]) syncStatuses(db, id, type);
  })();
  return getColumn(db, id);
}

export function moveColumn(db: Database, id: string, index: number) {
  const ids = listColumns(db).map((c) => c.id);
  const from = ids.indexOf(id);
  if (from === -1) return null;
  ids.splice(from, 1);
  ids.splice(Math.max(0, Math.min(ids.length, index)), 0, id);
  renumber(db, ids);
  return getColumn(db, id);
}

/** Delete a column, moving its todos to `to` (default: the first other column with the same status). */
export function deleteColumn(db: Database, id: string, to?: string) {
  const cols = listColumns(db);
  const cur = cols.find((c) => c.id === id);
  if (!cur) return false;
  const rest = cols.filter((c) => c.id !== id);
  checkCoverage(rest);
  const target = to ? rest.find((c) => c.id === to) : rest.find((c) => STATUS_OF[c.type] === STATUS_OF[cur.type]);
  if (!target) throw new Error(to ? `No column ${to}` : "No column to move its todos to");
  db.transaction(() => {
    const top = Number((db.query("SELECT MIN(position) AS p FROM todos WHERE column_id = ?").get(target.id) as { p: number | null }).p ?? 0);
    const moving = db.query("SELECT id FROM todos WHERE column_id = ? ORDER BY position").all(id) as { id: string }[];
    const q = db.query("UPDATE todos SET column_id = ?, position = ? WHERE id = ?");
    moving.forEach((t, i) => q.run(target.id, top - moving.length + i, t.id));
    if (STATUS_OF[target.type] !== STATUS_OF[cur.type]) syncStatuses(db, target.id, target.type);
    db.query("DELETE FROM board_columns WHERE id = ?").run(id);
    renumber(db, rest.map((c) => c.id));
  })();
  return true;
}

/** Set every todo in a column to the status its type implies. */
function syncStatuses(db: Database, columnId: string, type: WorkStatus) {
  const status = STATUS_OF[type];
  const ts = new Date().toISOString();
  const closed = status === "done" || status === "dismissed";
  db.query(`UPDATE todos SET status = ?, updated_at = ?, completed_at = ${closed ? "COALESCE(completed_at, ?)" : "NULL"} WHERE column_id = ? AND status != ?`)
    .run(...(closed ? [status, ts, ts, columnId, status] : [status, ts, columnId, status]));
}

/** Give every todo without a valid column one: existing rows on first run, or rows an older build wrote. */
export function placeUnplaced(db: Database) {
  const cols = listColumns(db);
  const rows = db.query(`SELECT id, status, agent_status FROM todos
    WHERE column_id IS NULL OR column_id NOT IN (SELECT id FROM board_columns) ORDER BY created_at`).all() as
    { id: string; status: TodoStatus; agent_status: string | null }[];
  if (!rows.length) return;
  const waiting = cols.find((c) => c.type === "waiting");
  const q = db.query("UPDATE todos SET column_id = ?, position = ? WHERE id = ?");
  db.transaction(() => {
    for (const r of rows) {
      const col = r.status === "in_progress" || r.status === "open"
        ? (r.agent_status === "waiting_on_reply" && waiting) || columnForStatus(db, r.status)
        : columnForStatus(db, r.status);
      if (STATUS_OF[col.type] !== r.status) db.query("UPDATE todos SET status = ? WHERE id = ?").run(STATUS_OF[col.type], r.id);
      q.run(col.id, topPosition(db, col.id), r.id);
    }
  })();
}

/** A position above every todo in the column. */
export function topPosition(db: Database, columnId: string) {
  const p = (db.query("SELECT MIN(position) AS p FROM todos WHERE column_id = ?").get(columnId) as { p: number | null }).p;
  return p === null ? 1 : p - 1;
}
