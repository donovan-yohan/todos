// Each todo belongs to one project. The project slug works as an @token and a CSS class.
import type { Database } from "bun:sqlite";
import { normalizeTags } from "./tags.ts";
import { matchProject, setKnownProjects } from "./project-match.ts";

export const GENERAL = "general";
/** Neon colors handed out in order; once all are taken they cycle. */
export const PALETTE = [
  "#ff3df2", "#e8ff3a", "#5cffd6", "#a66bff", "#ff8a3d", "#6b9bff", "#ff5f7e", "#7dff7a", "#22e8ff", "#ffd23f",
];
const SEEDS: Record<string, { name: string; color: string }> = {
  general: { name: "General", color: "#9a9a9a" },
  "on-call": { name: "On-call", color: "#ff9f1c" },
};
/** The old categories that became tags. */
export const TAG_CATEGORIES = ["feature", "review"];

export type Project = { id: string; name: string; color: string; position: number; archived: boolean; created_at: string };
type Row = Omit<Project, "archived"> & { archived: number };

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
export const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function parseColor(input: string) {
  const c = input.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) throw new Error(`Invalid color "${input}". Use #rrggbb.`);
  return c;
}

/** Every project in sidebar order. Also refreshes the list quick-add and the AI mapping match against. */
export function listProjects(db: Database): Project[] {
  const list = (db.query("SELECT id, name, color, position, archived, created_at FROM projects ORDER BY position").all() as Row[])
    .map((r) => ({ ...r, archived: Boolean(r.archived) }));
  setKnownProjects(list.filter((p) => !p.archived));
  return list;
}

export const getProject = (db: Database, id: string) => listProjects(db).find((p) => p.id === id) ?? null;

/** A project by slug, then by name (any case), ignoring hyphens as a last resort. */
export function resolveProject(db: Database, ref: string): Project {
  const list = listProjects(db);
  const hit = matchProject(list, ref);
  if (hit) return hit;
  throw new Error(`No project "${ref}". Projects: ${list.filter((p) => !p.archived).map((p) => p.id).join(", ")}`);
}

/** The least-used palette color, earliest first. */
function nextColor(db: Database) {
  const used = new Map<string, number>();
  for (const p of listProjects(db)) used.set(p.color, (used.get(p.color) ?? 0) + 1);
  const min = Math.min(...PALETTE.map((c) => used.get(c) ?? 0));
  return PALETTE.find((c) => (used.get(c) ?? 0) === min)!;
}

const titleCase = (slug: string) => slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

export function addProject(db: Database, input: { id?: string; name?: string; color?: string }): Project {
  const id = slugify(input.id ?? input.name ?? "");
  if (!SLUG.test(id)) throw new Error("Project slug required: lowercase letters, digits, and hyphens.");
  if (getProject(db, id)) throw new Error(`Project "${id}" already exists.`);
  const seed = SEEDS[id];
  const name = input.name?.trim() || seed?.name || titleCase(id);
  const color = input.color ? parseColor(input.color) : seed?.color ?? nextColor(db);
  const top = (db.query("SELECT MAX(position) AS p FROM projects").get() as { p: number | null }).p ?? 0;
  db.query("INSERT INTO projects (id, name, color, position, archived, created_at) VALUES (?, ?, ?, ?, 0, ?)")
    .run(id, name, color, top + 1, new Date().toISOString());
  return getProject(db, id)!;
}

export function updateProject(db: Database, id: string, patch: { name?: string; color?: string; archived?: boolean }) {
  const cur = getProject(db, id);
  if (!cur) return null;
  const name = patch.name === undefined ? cur.name : patch.name.trim();
  if (!name) throw new Error("Project name required");
  if (patch.archived && id === GENERAL) throw new Error("The general project can't be archived.");
  const color = patch.color === undefined ? cur.color : parseColor(patch.color);
  const archived = patch.archived === undefined ? cur.archived : patch.archived;
  db.query("UPDATE projects SET name = ?, color = ?, archived = ? WHERE id = ?").run(name, color, Number(archived), id);
  return getProject(db, id);
}

/** Delete a project, moving its todos to `to` (default general). General can't be deleted. */
export function deleteProject(db: Database, id: string, to = GENERAL) {
  if (id === GENERAL) throw new Error("The general project can't be deleted.");
  if (!getProject(db, id)) return false;
  const target = resolveProject(db, to);
  if (target.id === id) throw new Error("Move its todos to another project.");
  db.transaction(() => {
    db.query("UPDATE todos SET project = ?, updated_at = ? WHERE project = ?").run(target.id, new Date().toISOString(), id);
    db.query("DELETE FROM projects WHERE id = ?").run(id);
  })();
  return true;
}

/** The deprecated --category value: feature and review became tags, anything else names a project. */
export function fromCategory(value: string): { project?: string; tag?: string } {
  const v = value.trim().toLowerCase();
  return TAG_CATEGORIES.includes(v) ? { tag: v } : { project: v };
}

/**
 * Schema and one-time migration, called by openDb. When the project column is new, each todo's category becomes its project,
 * except feature and review, which become tags on a general todo. A new projects table is seeded with general, on-call, and
 * the categories config.json listed. Any project value without a row gets one.
 */
export function migrateProjects(db: Database, opts: { hadProject: boolean; hadCategory: boolean; configCategories: string[] }) {
  const fresh = !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, position REAL NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  )`);
  if (!opts.hadProject) db.exec(`ALTER TABLE todos ADD COLUMN project TEXT NOT NULL DEFAULT '${GENERAL}'`);
  db.transaction(() => {
    if (!opts.hadProject && opts.hadCategory) {
      const rows = db.query("SELECT id, category, tags FROM todos").all() as { id: string; category: string | null; tags: string | null }[];
      const q = db.query("UPDATE todos SET project = ?, tags = ? WHERE id = ?");
      for (const r of rows) {
        const { project, tag } = fromCategory(r.category || GENERAL);
        const tags = normalizeTags([...JSON.parse(r.tags || "[]"), ...(tag ? [tag] : [])]);
        q.run(project && SLUG.test(project) ? project : GENERAL, JSON.stringify(tags), r.id);
      }
    }
    const seeds = fresh ? ["on-call", ...opts.configCategories.filter((c) => !TAG_CATEGORIES.includes(c))] : [];
    const orphans = db.query("SELECT DISTINCT project FROM todos WHERE project NOT IN (SELECT id FROM projects)").all() as { project: string }[];
    for (const id of [GENERAL, ...seeds, ...orphans.map((o) => o.project)]) {
      if (!SLUG.test(id)) { db.query("UPDATE todos SET project = ? WHERE project = ?").run(GENERAL, id); continue; }
      if (!getProject(db, id)) addProject(db, { id });
    }
  })();
}
