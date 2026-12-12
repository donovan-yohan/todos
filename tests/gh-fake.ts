// A fake gh for tests: answers auth, the batched GraphQL query from per-URL PR nodes, and notifications. No network.
import type { GhResult, GhRun } from "../src/github.ts";
import type { PrNode } from "../src/pr.ts";
import fixture from "./fixtures/github-batch.json";

type Data = Record<string, Record<string, PrNode | null>>;
const data = fixture.data as unknown as Data;
/** Synthetic PRs from the web and docs repositories, indexed by number. */
export const FIX = Object.fromEntries(
  [...Object.entries(data.r0!), ...Object.entries(data.r1!)].filter(([, v]) => v).map(([k, v]) => [Number(k.slice(1)), v!]),
) as Record<number, PrNode>;
export const VIEWER = { login: "demo-author" };

/** A copy of a fixture node at another URL, with overrides. */
export function prNode(url: string, over: Partial<PrNode> = {}, from = 101): PrNode {
  return { ...structuredClone(FIX[from]!), url, ...over };
}

export type FakeOpts = {
  /** PR nodes by URL; null or absent is a NOT_FOUND alias. */
  prs?: Record<string, PrNode | null>;
  auth?: "ok" | "logged-out" | "missing";
  notifications?: () => GhResult;
};

export function fakeGh(o: FakeOpts = {}) {
  const calls: string[][] = [];
  const run: GhRun = async (args) => {
    calls.push(args);
    if (o.auth === "missing") return { code: 127, stdout: "", stderr: "gh not found" };
    if (args[0] === "auth") return o.auth === "logged-out" ? { code: 1, stdout: "", stderr: "not logged in" } : { code: 0, stdout: "", stderr: "" };
    if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: VIEWER.login + "\n", stderr: "" };
    if (args[0] === "api" && args[1] === "graphql") return graphql(args[3]!.slice("query=".length), o.prs ?? {});
    if (args.includes("notifications?per_page=50")) return o.notifications?.() ?? { code: 1, stdout: "", stderr: "no notifications stub" };
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { run, calls, graphqlCalls: () => calls.filter((c) => c[1] === "graphql") };
}

function graphql(query: string, prs: Record<string, PrNode | null>): GhResult {
  const out: Data = {};
  const errors: { type: string; path: string[]; message: string }[] = [];
  const re = /(r\d+): repository\(owner:"([^"]+)", name:"([^"]+)"\)|(p\d+): pullRequest\(number:(\d+)\)/g;
  let repo: { alias: string; owner: string; name: string } | null = null;
  for (const m of query.matchAll(re)) {
    if (m[1]) { repo = { alias: m[1], owner: m[2]!, name: m[3]! }; out[repo.alias] = {}; continue; }
    const url = `https://github.com/${repo!.owner}/${repo!.name}/pull/${m[5]}`;
    const node = prs[url] ?? null;
    out[repo!.alias]![m[4]!] = node;
    if (!node) errors.push({ type: "NOT_FOUND", path: [repo!.alias, m[4]!], message: `Could not resolve to a PullRequest with the number of ${m[5]}.` });
  }
  const body = { data: { ...out, rateLimit: { cost: 1, remaining: 4999 } }, ...(errors.length ? { errors } : {}) };
  return { code: errors.length ? 1 : 0, stdout: JSON.stringify(body), stderr: errors.length ? `gh: ${errors[0]!.message}` : "" };
}

/** `gh api --include` output, as gh prints it: status line with \n, headers with \r\n, a blank line, the body. */
export function included(status: number, headers: Record<string, string>, body = ""): GhResult {
  const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  return {
    code: status === 200 ? 0 : 1,
    stdout: `HTTP/2.0 ${status} ${status === 200 ? "OK" : status === 304 ? "Not Modified" : "Error"}\n${head}\r\n${body}`,
    stderr: status === 200 ? "" : `gh: HTTP ${status}`,
  };
}
