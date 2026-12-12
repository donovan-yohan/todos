import { Database } from "bun:sqlite";
import { listColumns, placeUnplaced, seedColumns, type WorkStatus } from "./columns.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "./config-file.ts";
import { migrateProjects } from "./projects.ts";
import { dbPath } from "./paths.ts";
import type { Priority } from "./priority.ts";

export { dbPath, logPath } from "./paths.ts";

export type TodoStatus = "open" | "in_progress" | "done" | "dismissed";
export type TodoSource = "manual" | "claude";

export type Todo = {
  id: string;
  title: string;
  notes: string | null;
  status: TodoStatus;
  priority: Priority;
  effective_priority: Priority;
  due_at: string | null;
  remind_at: string | null;
  reminded_at: string | null;
  source: TodoSource;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  last_activity_at: string | null;
  /** Project slug. */
  project: string;
  tags: string[];
  /** First of links, kept for compatibility. */
  link: string | null;
  links: string[];
  /** Direct task links survive closure. Only unfinished prerequisites block an open task. */
  blocked_by: string[];
  blocks: string[];
  is_blocked: boolean;
  remind_every_minutes: number | null;
  due_notified_at: string | null;
  agent_status: AgentStatus | null;
  status_reason: string | null;
  status_by: string | null;
  status_at: string | null;
  waiting_on: string | null;
  handoff: string | null;
  handoff_at: string | null;
  pr_state: PrState | null;
  pr_checked_at: string | null;
  auto_close: "pr" | null;
  /** Last whose-move-it-is turn applied to the card from its PRs. */
  pr_turn: PrTurn | null;
  sessions: TodoSession[];
  /** Any linked session has a pane that was alive at the last sweep. */
  live_session: boolean;
  /** Status of the GitHub PRs it references: links, then title, then notes. Unchecked PRs are left out. */
  prs: TodoPr[];
  stale: boolean;
  /** Board column and order within it; work_status is the column's type. */
  column_id: string | null;
  position: number | null;
  work_status: WorkStatus | null;
};

export const AGENT_STATUSES = ["blocked", "waiting_on_reply", "needs_review"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export type PrState = "open" | "merged" | "closed";
export type PrTurn = "me" | "them";

/** One GitHub PR as last read by the batched query; a row in pr_status. The table keeps older columns (review, CI, mergeable) that nothing writes or reads now. */
export type PrStatus = {
  /** owner/repo#number, lowercased owner and repo. */
  key: string;
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  /** Review threads not resolved, outdated ones included, as GitHub counts them. */
  unresolved: number;
  threads_total: number;
  author: string | null;
  viewer_is_author: boolean;
  turn: PrTurn | null;
  turn_reason: string | null;
  updated_at: string | null;
  checked_at: string;
};
/** Where a todo mentions the PR. Notes mentions show on the card but never move it or close it. */
export type TodoPr = PrStatus & { via: "link" | "title" | "notes" };
export type SessionRole = "orchestrator" | "worker";

export type TodoSession = {
  id: number;
  todo_id: string;
  agent: string;
  session_id: string | null;
  cwd: string | null;
  transcript_path: string | null;
  /** Terminal pane id and group, stored in the rex_block_id and rex_session_id columns. */
  pane_id: string | null;
  pane_group: string | null;
  pane_closed: number;
  created_at: string;
  last_seen_at: string;
  role: SessionRole;
  parent_session_id: number | null;
};

export function openDb() {
  const config = loadConfig();
  const path = dbPath();
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec("PRAGMA foreign_keys=ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      notes TEXT,
      status TEXT NOT NULL CHECK (status IN ('open','in_progress','done','dismissed')),
      due_at TEXT, remind_at TEXT, reminded_at TEXT,
      source TEXT NOT NULL CHECK (source IN ('manual','claude')),
      claude_session_id TEXT, cwd TEXT, transcript_path TEXT, rex_block_id TEXT,
      pane_closed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      completed_at TEXT, last_activity_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS todos_claude_session_id_uq
      ON todos(claude_session_id) WHERE claude_session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS todo_dependencies (
      blocker TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      blocked TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      PRIMARY KEY (blocker, blocked),
      CHECK (blocker <> blocked)
    );
    CREATE INDEX IF NOT EXISTS todo_dependencies_blocked ON todo_dependencies(blocked);
  `);
  // Legacy todos.claude_session_id/cwd/... columns stay but are no longer read or written.
  // An earlier draft of todo_sessions keyed rows by claude_session_id; rebuild it (rows are copied, todos untouched).
  const draft = (db.query("PRAGMA table_info(todo_sessions)").all() as { name: string }[])
    .some((c) => c.name === "claude_session_id");
  if (draft) {
    db.exec(`
      BEGIN;
      ALTER TABLE todo_sessions RENAME TO todo_sessions_draft;
      DROP INDEX IF EXISTS todo_sessions_todo_id;
      COMMIT;`);
  }
  const hadSessions = draft || db.query("SELECT 1 FROM sqlite_master WHERE name = 'todo_sessions'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS todo_sessions (
      todo_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT,
      cwd TEXT, transcript_path TEXT, rex_block_id TEXT,
      pane_closed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS todo_sessions_todo_id ON todo_sessions(todo_id);
    DROP INDEX IF EXISTS todo_sessions_agent_session_uq;
    CREATE UNIQUE INDEX IF NOT EXISTS todo_sessions_todo_agent_session_uq
      ON todo_sessions(todo_id, agent, session_id) WHERE session_id IS NOT NULL;
  `);
  if (!hadSessions) {
    db.exec(`
      INSERT OR IGNORE INTO todo_sessions
        (todo_id, agent, session_id, cwd, transcript_path, rex_block_id, pane_closed, created_at, last_seen_at)
      SELECT id, 'claude', claude_session_id, cwd, transcript_path, rex_block_id, pane_closed, created_at,
             COALESCE(last_activity_at, updated_at)
      FROM todos WHERE claude_session_id IS NOT NULL`);
  }
  if (draft) {
    db.exec(`
      INSERT OR IGNORE INTO todo_sessions
        (todo_id, agent, session_id, cwd, transcript_path, rex_block_id, pane_closed, created_at, last_seen_at)
      SELECT todo_id, 'claude', claude_session_id, cwd, transcript_path, rex_block_id, pane_closed, created_at, last_seen_at
      FROM todo_sessions_draft;
      DROP TABLE todo_sessions_draft;`);
  }
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const cols = columns("todos");
  const addMissing = (table: string, have: string[], defs: Record<string, string>) => {
    for (const [name, def] of Object.entries(defs)) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  addMissing("todos", cols, {
    priority: "TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent'))",
    column_id: "TEXT", position: "REAL",
    agent_status: "TEXT", status_reason: "TEXT", status_by: "TEXT", status_at: "TEXT", waiting_on: "TEXT",
    handoff: "TEXT", handoff_at: "TEXT", pr_state: "TEXT", pr_checked_at: "TEXT", auto_close: "TEXT", pr_turn: "TEXT",
  });
  addMissing("todo_sessions", columns("todo_sessions"), {
    role: "TEXT NOT NULL DEFAULT 'worker'", parent_session_id: "INTEGER", rex_session_id: "TEXT",
  });
  if (!cols.includes("tags")) db.exec("ALTER TABLE todos ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  if (!cols.includes("link")) db.exec("ALTER TABLE todos ADD COLUMN link TEXT");
  if (!cols.includes("links")) db.exec("ALTER TABLE todos ADD COLUMN links TEXT NOT NULL DEFAULT '[]'");
  db.exec("UPDATE todos SET links = json_array(link) WHERE link IS NOT NULL AND link != '' AND links = '[]'");
  if (!cols.includes("remind_every_minutes")) db.exec("ALTER TABLE todos ADD COLUMN remind_every_minutes INTEGER");
  if (!cols.includes("due_notified_at")) {
    db.exec("ALTER TABLE todos ADD COLUMN due_notified_at TEXT");
    // Deadlines that passed before deadline notifications existed stay quiet.
    const ts = nowIso();
    db.query("UPDATE todos SET due_notified_at = ? WHERE due_at IS NOT NULL AND due_at <= ?").run(ts, ts);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_columns (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, position REAL NOT NULL, collapsed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, todo_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      detail TEXT, by TEXT, created_at TEXT NOT NULL, read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS events_todo_id ON events(todo_id);
    CREATE TABLE IF NOT EXISTS pr_status (
      key TEXT PRIMARY KEY, url TEXT NOT NULL, owner TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT,
      state TEXT NOT NULL, draft INTEGER NOT NULL DEFAULT 0, review_decision TEXT,
      unresolved INTEGER NOT NULL DEFAULT 0, threads_total INTEGER NOT NULL DEFAULT 0, ci TEXT, mergeable TEXT, author TEXT,
      viewer_is_author INTEGER NOT NULL DEFAULT 0, viewer_review TEXT, viewer_review_at TEXT,
      review_requested INTEGER NOT NULL DEFAULT 0, head_committed_at TEXT, turn TEXT, turn_reason TEXT,
      updated_at TEXT, checked_at TEXT NOT NULL
    );
  `);
  // The legacy category column stays on old databases but is no longer read or written.
  migrateProjects(db, { hadProject: cols.includes("project"), hadCategory: cols.includes("category"), configCategories: config.categories });
  if (!listColumns(db).length) seedColumns(db);
  placeUnplaced(db);
  return db;
}

export function dataVersion(db: Database) {
  return Number(db.query("PRAGMA data_version").get()?.data_version ?? 0);
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}
