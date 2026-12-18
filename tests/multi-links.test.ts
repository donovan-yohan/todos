import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCapture, type AiFn } from "../src/capture.ts";
import { DEFAULT_LINK_CONFIG, type LinkConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { syncPrs } from "../src/github.ts";
import { VIEWER, fakeGh, prNode } from "./gh-fake.ts";
import { openUrl } from "../src/links.ts";
import { addTodo, getTodo, patchTodo } from "../src/store.ts";

const bin = join(import.meta.dir, "../bin/todos.ts");
let dir: string, prevDb: string | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "todos-links-")); prevDb = process.env.TODOS_DB; process.env.TODOS_DB = join(dir, "t.db"); });
afterEach(() => { prevDb === undefined ? delete process.env.TODOS_DB : (process.env.TODOS_DB = prevDb); rmSync(dir, { recursive: true, force: true }); });

const run = (...args: string[]) => {
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: "s1" } as Record<string, string>;
  const p = Bun.spawnSync(["bun", bin, ...args], { env });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
};
const ls = (id: string) => (JSON.parse(run("ls", "--json", "--all").out) as { id: string; link: string | null; links: string[] }[]).find((t) => t.id === id)!;

describe("links column", () => {
  test("repository-qualified PR links round-trip as canonical URLs", () => {
    const id = run("start", "Review PR #9", "--link", "acme/docs#9").out;
    expect(ls(id).links).toEqual(["https://github.com/acme/docs/pull/9"]);
    expect(run("edit", id, "--unlink", "acme/docs#9", "--link", "other/docs#9").code).toBe(0);
    expect(ls(id).links).toEqual(["https://github.com/other/docs/pull/9"]);
    expect(run("add", "Invalid", "--link", "docs#9").code).not.toBe(0);
  });

  test("migrates link into links and keeps link as links[0]", () => {
    const db = openDb();
    const t = addTodo(db, { title: "old", link: "https://example.com/a" });
    db.exec("ALTER TABLE todos DROP COLUMN links");
    db.close();
    const again = openDb();
    expect(getTodo(again, t.id)).toMatchObject({ link: "https://example.com/a", links: ["https://example.com/a"] });
    expect(patchTodo(again, t.id, { links: ["https://example.com/b", "https://example.com/a", "https://example.com/b"] })!)
      .toMatchObject({ link: "https://example.com/b", links: ["https://example.com/b", "https://example.com/a"] });
    expect(patchTodo(again, t.id, { link: null })!).toMatchObject({ link: null, links: [] });
  });

  test("--link repeats and dedupes; --unlink removes one; --link '' clears", () => {
    const id = run("add", "x", "--link", "https://example.com/a", "--link", "https://example.com/b", "--link", "https://example.com/a").out;
    expect(ls(id)).toMatchObject({ link: "https://example.com/a", links: ["https://example.com/a", "https://example.com/b"] });
    run("edit", id, "--link", "https://example.com/c");
    expect(ls(id).links).toEqual(["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
    run("edit", id, "--unlink", "https://example.com/a");
    expect(ls(id)).toMatchObject({ link: "https://example.com/b", links: ["https://example.com/b", "https://example.com/c"] });
    run("edit", id, "--link", "");
    expect(ls(id)).toMatchObject({ link: null, links: [] });
  });

  test("wait --link appends", () => {
    const id = run("start", "t", "--link", "https://example.com/a").out;
    expect(run("wait", id, "Sam", "--link", "https://example.com/b").code).toBe(0);
    expect(ls(id).links).toEqual(["https://example.com/a", "https://example.com/b"]);
  });
});

describe("capture", () => {
  const ai: AiFn = async () => null;
  test("every URL in the text becomes a link", async () => {
    const db = openDb();
    const res = await handleCapture(new Request("http://x", { method: "POST", body: JSON.stringify({ text: "Review https://example.com/a and https://example.com/b" }) }), db, ai);
    expect(await res.json()).toMatchObject({ link: "https://example.com/a", links: ["https://example.com/a", "https://example.com/b"] });
  });
});

describe("PR merge detection with several PRs", () => {
  const A = "https://github.com/o/r/pull/1", B = "https://github.com/o/r/pull/2";
  const gh = (states: Record<string, "OPEN" | "MERGED">) => fakeGh({ prs: Object.fromEntries(Object.entries(states).map(([u, st]) =>
    [u, prNode(u, { state: st, mergedAt: st === "MERGED" ? "2026-12-09T15:00:00Z" : null })])) });
  test("merged only when all are merged; auto-close then", async () => {
    const db = openDb();
    const t = addTodo(db, { title: "prs", links: [A, "https://example.com/doc", B] });
    patchTodo(db, t.id, { auto_close: "pr" });
    await syncPrs(db, gh({ [A]: "MERGED", [B]: "OPEN" }).run, VIEWER);
    expect(getTodo(db, t.id)).toMatchObject({ pr_state: "open", work_status: "waiting" });
    expect(getTodo(db, t.id)!.prs.map((p) => p.number)).toEqual([1, 2]);
    await syncPrs(db, gh({ [A]: "MERGED", [B]: "MERGED" }).run, VIEWER);
    expect(getTodo(db, t.id)).toMatchObject({ pr_state: "merged", status: "done" });
  });
});

describe("deep links", () => {
  const cfg = (o: Partial<LinkConfig> = {}): LinkConfig => ({
    ...DEFAULT_LINK_CONFIG, slackTeamId: "T0000000000", linearWorkspace: "acme", openIn: { slack: "app", linear: "app" }, ...o,
  });
  const base = "https://acme.slack.com";
  test("slack channel and user deep link; message and thread permalinks stay https", () => {
    expect(openUrl(`${base}/archives/C0000000001`, cfg())).toBe("slack://channel?team=T0000000000&id=C0000000001");
    expect(openUrl(`${base}/team/U0000000002`, cfg())).toBe("slack://user?team=T0000000000&id=U0000000002");
    // Message and thread permalinks stay https so they land on the message, not just the channel.
    const msg = `${base}/archives/C0000000001/p1700000000123456`;
    expect(openUrl(msg, cfg())).toBe(msg);
    const thread = `${msg}?thread_ts=1700000000.000100&cid=C0000000001`;
    expect(openUrl(thread, cfg())).toBe(thread);
  });
  test("missing team id falls back to https", () => {
    const u = `${base}/archives/C0000000001/p1700000000123456`;
    expect(openUrl(u, cfg({ slackTeamId: "" }))).toBe(u);
  });
  test("linear url and id", () => {
    expect(openUrl("https://linear.app/acme/issue/abc-123/some-title", cfg())).toBe("linear://acme/issue/ABC-123");
    expect(openUrl("abc-123", cfg())).toBe("linear://acme/issue/ABC-123");
  });
  test("openIn web keeps https", () => {
    const web = cfg({ openIn: { slack: "web", linear: "web" } });
    for (const u of [`${base}/archives/C0000000001`, "https://linear.app/acme/issue/ABC-123"]) expect(openUrl(u, web)).toBe(u);
    expect(openUrl("https://example.com/x", cfg())).toBe("https://example.com/x");
  });
});
