import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import {
  PALETTE, addProject, deleteProject, fromCategory, getProject, listProjects, resolveProject, slugify, updateProject,
} from "../src/projects.ts";
import { parseQuickAdd } from "../src/quickadd.ts";
import { addTodo, getTodo } from "../src/store.ts";

let home: string;
let prev: { home?: string; db?: string };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "todos-projects-"));
  prev = { home: process.env.TODOS_HOME, db: process.env.TODOS_DB };
  process.env.TODOS_HOME = home;
  delete process.env.TODOS_DB;
});
afterEach(() => {
  process.env.TODOS_HOME = prev.home;
  if (prev.db !== undefined) process.env.TODOS_DB = prev.db;
  rmSync(home, { recursive: true, force: true });
});

const cli = (...args: string[]) => {
  const env: Record<string, string | undefined> = { ...process.env, TODOS_HOME: home };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../bin/todos.ts"), ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
};

describe("migration from categories", () => {
  test("on-call and general carry over, feature and review become tags, other categories become projects", () => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ categories: ["feature", "review", "on-call", "general", "home"] }));
    const old = new Database(join(home, "todos.db"), { create: true });
    old.exec(`CREATE TABLE todos (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT, status TEXT NOT NULL, due_at TEXT, remind_at TEXT, reminded_at TEXT,
      source TEXT NOT NULL, claude_session_id TEXT, cwd TEXT, transcript_path TEXT, rex_block_id TEXT,
      pane_closed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, last_activity_at TEXT,
      category TEXT NOT NULL DEFAULT 'general', tags TEXT NOT NULL DEFAULT '[]');
      INSERT INTO todos (id, title, status, source, created_at, updated_at, category, tags) VALUES
        ('f', 'feature', 'open', 'manual', '2026-01-01', '2026-01-01', 'feature', '["ui"]'),
        ('r', 'review', 'open', 'manual', '2026-01-01', '2026-01-01', 'review', '["review"]'),
        ('o', 'oncall', 'open', 'manual', '2026-01-01', '2026-01-01', 'on-call', '[]'),
        ('g', 'general', 'open', 'manual', '2026-01-01', '2026-01-01', 'general', '[]'),
        ('w', 'work', 'open', 'manual', '2026-01-01', '2026-01-01', 'work', '[]');`);
    old.close();

    const db = openDb();
    const shape = (id: string) => { const t = getTodo(db, id)!; return [t.project, t.tags]; };
    expect(shape("f")).toEqual(["general", ["ui", "feature"]]);
    expect(shape("r")).toEqual(["general", ["review"]]);
    expect(shape("o")).toEqual(["on-call", []]);
    expect(shape("g")).toEqual(["general", []]);
    expect(shape("w")).toEqual(["work", []]);
    const before = listProjects(db);
    expect(before.map((p) => p.id)).toEqual(["general", "on-call", "home", "work"]);
    expect(getProject(db, "general")!.color).toBe("#9a9a9a");
    expect(getProject(db, "on-call")!.color).toBe("#ff9f1c");
    expect(getProject(db, "home")!.color).toBe(PALETTE[0]!);

    // Reopening changes nothing: no second tag pass, no reseed, no recolor.
    updateProject(db, "home", { color: "#123456" });
    db.query("DELETE FROM projects WHERE id = 'on-call'").run();
    db.query("UPDATE todos SET project = 'general' WHERE id = 'o'").run();
    db.close();
    const again = openDb();
    expect(listProjects(again).map((p) => [p.id, p.color])).toEqual([["general", "#9a9a9a"], ["home", "#123456"], ["work", PALETTE[1]!]]);
    expect(getTodo(again, "f")!.tags).toEqual(["ui", "feature"]);
  });

  test("a fresh database gets general and on-call", () => {
    expect(listProjects(openDb()).map((p) => p.id)).toEqual(["general", "on-call"]);
  });
});

describe("projects", () => {
  test("slugs and colors: the next unused palette color, then cycling", () => {
    const db = openDb();
    expect(slugify("  Gallery Tab! ")).toBe("gallery-tab");
    const added = Array.from({ length: PALETTE.length + 2 }, (_, i) => addProject(db, { name: `Project ${i}` }));
    expect(added[0]).toMatchObject({ id: "project-0", name: "Project 0", archived: false });
    expect(added.map((p) => p.color)).toEqual([...PALETTE, PALETTE[0], PALETTE[1]]);
    expect(addProject(db, { id: "website" })).toMatchObject({ name: "Website", color: PALETTE[2] });
    expect(addProject(db, { id: "sandbox", color: "#ABCDEF" }).color).toBe("#abcdef");
    expect(() => addProject(db, { id: "website" })).toThrow(/already exists/);
    expect(() => addProject(db, { id: "x", color: "red" })).toThrow(/Invalid color/);
    expect(() => addProject(db, { id: "!!" })).toThrow(/slug required/);
  });

  test("resolve by slug, name, and ignoring hyphens", () => {
    const db = openDb();
    addProject(db, { id: "gallery-tab", name: "Gallery tab" });
    expect(resolveProject(db, "gallery-tab").id).toBe("gallery-tab");
    expect(resolveProject(db, "GALLERY TAB").id).toBe("gallery-tab");
    expect(resolveProject(db, "oncall").id).toBe("on-call");
    expect(() => resolveProject(db, "nope")).toThrow(/No project "nope". Projects: general, on-call, gallery-tab/);
  });

  test("delete moves todos to general or a chosen project; general stays", () => {
    const db = openDb();
    addProject(db, { id: "website" });
    addProject(db, { id: "garden" });
    const a = addTodo(db, { title: "a", project: "website" });
    expect(deleteProject(db, "website")).toBe(true);
    expect(getTodo(db, a.id)!.project).toBe("general");
    const b = addTodo(db, { title: "b", project: "on-call" });
    deleteProject(db, "on-call", "garden");
    expect(getTodo(db, b.id)!.project).toBe("garden");
    expect(deleteProject(db, "missing")).toBe(false);
    expect(() => deleteProject(db, "general")).toThrow(/can't be deleted/);
    expect(() => updateProject(db, "general", { archived: true })).toThrow(/can't be archived/);
    expect(updateProject(db, "garden", { archived: true })!.archived).toBe(true);
  });

  test("quick-add @slug matches projects the database knows", () => {
    const db = openDb();
    addProject(db, { id: "website" });
    listProjects(db);
    expect(parseQuickAdd("Fix the site @website").project).toBe("website");
    expect(parseQuickAdd("Fix @nope").title).toBe("Fix @nope");
  });

  test("the deprecated category maps to a project or a tag", () => {
    expect(fromCategory("review")).toEqual({ tag: "review" });
    expect(fromCategory("Feature")).toEqual({ tag: "feature" });
    expect(fromCategory("on-call")).toEqual({ project: "on-call" });
  });
});

describe("CLI", () => {
  test("--project, the --category alias, and project commands", () => {
    expect(cli("project", "add", "website", "--name", "Websites").out).toBe(`website  Websites  ${PALETTE[0]}`);
    const id = cli("add", "Site task", "--project", "website").out;
    const review = cli("add", "Old habit", "--category", "review").out;
    const oncall = cli("add", "Page", "--category", "on-call").out;
    expect(cli("add", "x", "--project", "nope").err).toMatch(/No project "nope"/);
    const all = JSON.parse(cli("ls", "--json").out) as { id: string; project: string; tags: string[] }[];
    const by = (x: string) => all.find((t) => t.id === x)!;
    expect(by(id).project).toBe("website");
    expect(by(review)).toMatchObject({ project: "general", tags: ["review"] });
    expect(by(oncall).project).toBe("on-call");
    expect(cli("ls", "--project", "website").out).toContain("(website)  Site task");
    expect(cli("ls", "--category", "review").out.split("\n")).toHaveLength(1);
    cli("edit", review, "--project", "website");
    expect(cli("projects").out.split("\n")).toEqual([
      "general  General  #9a9a9a  0", "on-call  On-call  #ff9f1c  1", `website  Websites  ${PALETTE[0]}  2`,
    ]);
    expect(cli("project", "edit", "website", "--archive").out).toContain("archived");
    expect(cli("projects").out).not.toContain("website");
    expect(cli("projects", "--all").out).toContain("archived");
    expect(cli("project", "rm", "website").out).toBe("deleted website");
    expect(cli("project", "rm", "general").err).toMatch(/can't be deleted/);
    expect((JSON.parse(cli("ls", "--json").out) as { project: string }[]).filter((t) => t.project === "general")).toHaveLength(2);
  });
});
