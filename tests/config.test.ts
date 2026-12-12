import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LINK_CONFIG, normalizeConfig, setConfig } from "../src/config.ts";
import { loadConfig } from "../src/config-file.ts";
import { DEFAULT_LABELS } from "../src/priority.ts";
import { dbPath, todosHome } from "../src/paths.ts";

describe("paths", () => {
  test("TODOS_HOME, then XDG_DATA_HOME, then ~/.local/share", () => {
    expect(todosHome({ TODOS_HOME: "/x/h", XDG_DATA_HOME: "/x/d" }, "/u")).toBe("/x/h");
    expect(todosHome({ XDG_DATA_HOME: "/x/d" }, "/u")).toBe("/x/d/todos");
    expect(todosHome({}, "/u")).toBe("/u/.local/share/todos");
    expect(todosHome({ TODOS_HOME: "", XDG_DATA_HOME: "" }, "/u")).toBe("/u/.local/share/todos");
  });

  test("TODOS_DB overrides only the db file", () => {
    expect(dbPath({ TODOS_HOME: "/x/h" })).toBe("/x/h/todos.db");
    expect(dbPath({ TODOS_HOME: "/x/h", TODOS_DB: "/y/a.db" })).toBe("/y/a.db");
  });
});

describe("config", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "todos-config-"));
    prev = process.env.TODOS_HOME;
    process.env.TODOS_HOME = dir;
  });
  afterEach(() => {
    process.env.TODOS_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
    setConfig(normalizeConfig({}));
  });

  test("no file gives empty links and no legacy categories", () => {
    expect(loadConfig()).toEqual({ links: DEFAULT_LINK_CONFIG, categories: [], priorityLabels: DEFAULT_LABELS });
  });

  test("config.json overrides, and links.json sits underneath it", () => {
    writeFileSync(join(dir, "links.json"), JSON.stringify({ linearWorkspace: "old", linearPrefixes: ["OLD"], slackDomain: "old" }));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ links: { linearWorkspace: "acme", githubOwner: "acme" }, categories: ["Work", "home", "work", "bad name"] }));
    expect(loadConfig()).toEqual({
      links: { ...DEFAULT_LINK_CONFIG, linearWorkspace: "acme", linearPrefixes: ["OLD"], githubOwner: "acme", slackDomain: "old" },
      categories: ["work", "home"],
      priorityLabels: DEFAULT_LABELS,
    });
  });

  test("broken JSON falls back to defaults", () => {
    writeFileSync(join(dir, "config.json"), "{nope");
    expect(loadConfig()).toEqual({ links: DEFAULT_LINK_CONFIG, categories: [], priorityLabels: DEFAULT_LABELS });
  });

  test("priority labels can change without adding or reordering levels", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      priorityLabels: { other: "Never", low: " Tracking ", medium: "", high: 5, urgent: "ASAP" },
    }));
    expect(loadConfig().priorityLabels).toEqual({ urgent: "ASAP", high: "High", medium: "Medium", low: "Tracking" });
  });
});
