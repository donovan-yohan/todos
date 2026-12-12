import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = join(import.meta.dir, "../bin/todos.ts");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "todos-cli-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  const env = { ...process.env, TODOS_DB: join(dir, "t.db"), CLAUDE_CODE_SESSION_ID: "cli-s" } as Record<string, string>;
  delete env.REX_BLOCK; delete env.CODEX_THREAD_ID;
  const p = Bun.spawnSync(["bun", bin, ...args], { env });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
}

describe("one session, many todos", () => {
  test("start twice creates two untouched todos; id-optional commands need an id", () => {
    const a = run("start", "ABC-200 first", "--tag", "x").out;
    const b = run("start", "ABC-201 second").out;
    expect(a).not.toBe(b);
    const ls = JSON.parse(run("ls", "--json").out) as { id: string; title: string; tags: string[]; sessions: unknown[] }[];
    expect(ls.find((t) => t.id === a)).toMatchObject({ title: "ABC-200 first", tags: ["x"] });
    expect(ls.find((t) => t.id === b)!.title).toBe("ABC-201 second");
    expect(ls.every((t) => t.sessions.length === 1)).toBe(true);
    for (const args of [["status", "blocked"], ["wait", "Sam"], ["handoff", "done; next qa; http://x"]]) {
      const r = run(...args);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(`${a}  ABC-200 first`);
      expect(r.err).toContain(`${b}  ABC-201 second`);
    }
    expect(run("detach").code).not.toBe(0);
    expect(run("detach", a).out).toBe("detached");
    expect(run("handoff", "shipped; next qa; http://x").out).toBe(b);
    expect(run("status", "blocked").out).toBe(`${b} blocked`);
    expect(run("wait", "Sam").code).toBe(0);
  });

  test("attach to a second todo keeps the first link", () => {
    const a = run("start", "one").out;
    const b = run("add", "two").out;
    expect(run("attach", b).out).toBe(b);
    const ls = JSON.parse(run("ls", "--json").out) as { id: string; sessions: unknown[] }[];
    expect(ls.map((t) => t.sessions.length)).toEqual([1, 1]);
    expect(run("status", "blocked").code).not.toBe(0);
    expect(a).not.toBe(b);
  });
});
