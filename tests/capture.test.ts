import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import type { AiParse } from "../src/ai.ts";
import { handleCapture, handleParse, type AiFn } from "../src/capture.ts";
import { listTodos } from "../src/store.ts";

const remindAt = new Date(2026, 11, 10, 14).toISOString();
const ai = (p: Partial<AiParse>): AiFn => async () => ({
  title: "follow up with Sam", project: "general", tags: [], due_at: null, remind_at: null, every_minutes: null, link: null,
  waiting_on: null, ms: 1, ...p,
});
const post = (text: unknown) => new Request("http://x/api", { method: "POST", body: JSON.stringify({ text }) });
// openDb reads TODOS_DB, so point it at a temp dir before any test opens a database.
let dir: string, prev: string | undefined;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "todos-capture-")); prev = process.env.TODOS_DB; process.env.TODOS_DB = join(dir, "t.db"); });
afterAll(() => { prev === undefined ? delete process.env.TODOS_DB : (process.env.TODOS_DB = prev); rmSync(dir, { recursive: true, force: true }); });
let n = 0;
const mem = () => { process.env.TODOS_DB = join(dir, `t${++n}.db`); return openDb(); };

describe("POST /api/parse", () => {
  test("explicit priority survives capture and ordinary prose has no automatic trigger", async () => {
    const db = mem();
    const plain = await handleCapture(post("Review ASAP"), db, async () => null);
    expect(await plain.json()).toMatchObject({ title: "Review ASAP", priority: "medium" });
    const urgent = await handleCapture(post("Review priority:urgent #review"), db, async () => null);
    expect(await urgent.json()).toMatchObject({ title: "Review", priority: "urgent", tags: ["review"] });
    db.close();
  });
  test("AI fills gaps", async () => {
    const r = await handleParse(post("follow up with Sam tomorrow afternoon"), ai({ remind_at: remindAt, waiting_on: "Sam" }));
    const body = await r.json() as any;
    expect(body.remind_at).toBe(remindAt);
    expect(body.ai_filled).toEqual(expect.arrayContaining(["remind_at", "waiting_on", "project", "title"]));
  });
  test("regex tokens win", async () => {
    const body = await (await handleParse(post("ping Sam @oncall remind:3h"), ai({ project: "general", remind_at: remindAt }))).json() as any;
    expect(body.project).toBe("on-call");
    expect(body.remind_at).not.toBe(remindAt);
    expect(body.ai_filled).not.toContain("remind_at");
    expect(body.ai_filled).not.toContain("project");
  });
  test("AI null or throw falls back to regex", async () => {
    for (const f of [async () => null, async () => { throw new Error("boom"); }] as AiFn[]) {
      const body = await (await handleParse(post("call Sam #ops"), f)).json() as any;
      expect(body).toMatchObject({ title: "call Sam", tags: ["ops"], ai_filled: [] });
    }
  });
  test("empty text is a 400", async () => expect((await handleParse(post("  "), ai({}))).status).toBe(400));
});

describe("POST /api/capture", () => {
  test("creates one todo from merged fields", async () => {
    const db = mem();
    let pushed = 0;
    const r = await handleCapture(post("follow up with Sam tomorrow afternoon #acme"),
      db, ai({ remind_at: remindAt, waiting_on: "Sam" }), () => pushed++);
    expect(r.status).toBe(201);
    const t = await r.json() as any;
    expect(t).toMatchObject({ title: "follow up with Sam", remind_at: remindAt, tags: ["acme"], waiting_on: "Sam", agent_status: "waiting_on_reply" });
    expect(listTodos(db)).toHaveLength(1);
    expect(pushed).toBe(1);
  });
  test("AI failure still creates the regex todo", async () => {
    const db = mem();
    const r = await handleCapture(post("buy milk due:fri 5pm"), db, async () => null);
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).title).toBe("buy milk");
  });
  test("rejects empty text and token-only text without creating", async () => {
    const db = mem();
    expect((await handleCapture(post(""), db, ai({}))).status).toBe(400);
    expect((await handleCapture(post("#tag"), db, async () => null)).status).toBe(400);
    expect(listTodos(db)).toHaveLength(0);
  });
});
