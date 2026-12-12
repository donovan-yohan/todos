import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
const pending = new Map<number, (v: any) => void>();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "todos-mcp-"));
  const env = { ...process.env, TODOS_DB: join(dir, "todos.db") };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  proc = Bun.spawn(["bun", join(import.meta.dir, "../bin/todos.ts"), "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  (async () => {
    let buf = "";
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        pending.get(msg.id)?.(msg);
      }
    }
  })();
});
afterAll(() => {
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
});

let next = 1;
function rpc(method: string, params?: unknown): Promise<any> {
  const id = next++;
  const p = new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => reject(new Error(`timeout on ${method}`)), 5000);
  });
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  proc.stdin.flush();
  return p;
}
const call = async (name: string, args: unknown) => {
  const r = (await rpc("tools/call", { name, arguments: args })).result;
  return { ...r, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

test("initialize, tools/list, add, update, list, complete over stdio", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test-client", version: "1" } });
  expect(init.result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "todos" } });
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const tools = (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name);
  expect(tools).toEqual(["list_todos", "add_todo", "update_todo", "complete_todo", "attach_session"]);

  const added = await call("add_todo", { title: "From MCP", project: "oncall", tags: ["A"], due: "2d", priority: "high" });
  expect(added.isError).toBe(false);
  expect(added.data).toMatchObject({ title: "From MCP", project: "on-call", tags: ["a"] });
  const id = added.data.id;
  expect(added.data.priority).toBe("high");
  expect((await call("update_todo", { id, priority: "urgent" })).data.priority).toBe("urgent");
  expect((await call("list_todos", { priority: "high" })).data).toEqual([]);
  expect((await call("update_todo", { id, priority: "top" })).isError).toBe(true);
  expect((await call("add_todo", { title: "bad", project: "nope" })).isError).toBe(true);
  const legacy = await call("add_todo", { title: "Old habit", category: "review" });
  expect(legacy.data).toMatchObject({ project: "general", tags: ["review"] });
  expect((await call("list_todos", { category: "review" })).data.map((t: { id: string }) => t.id)).toEqual([legacy.data.id]);
  expect((await call("update_todo", { id: legacy.data.id, project: "on-call" })).data.project).toBe("on-call");
  await call("complete_todo", { id: legacy.data.id });

  const waited = await call("update_todo", { id, waiting: "Sam", handoff: "Asked in thread" });
  expect(waited.data).toMatchObject({ agent_status: "waiting_on_reply", waiting_on: "Sam", status_by: "test-client", handoff: "Asked in thread" });
  expect(waited.data.remind_at).toBeTruthy();

  const listed = await call("list_todos", { agent_status: "any" });
  expect(listed.data.map((t: { id: string }) => t.id)).toEqual([id]);
  expect((await call("attach_session", { id, agent: "pi", session_id: "p1", role: "orchestrator" })).data).toMatchObject({ role: "orchestrator" });
  expect((await call("complete_todo", { id })).data.status).toBe("done");
  expect((await call("list_todos", {})).data).toEqual([]);

  expect((await rpc("tools/call", { name: "nope", arguments: {} })).error.code).toBe(-32602);
  expect((await rpc("nope/method")).error.code).toBe(-32601);
});

test("modern per-request version, discover, and version errors", async () => {
  const meta = (v: string) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": v } });
  const d = await rpc("server/discover", meta("2026-07-28"));
  expect(d.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"] });
  expect((await rpc("tools/list", meta("2026-07-28"))).result.resultType).toBe("complete");
  const bad = await rpc("tools/list", meta("1900-01-01"));
  expect(bad.error).toMatchObject({ code: -32022, data: { requested: "1900-01-01" } });
});
