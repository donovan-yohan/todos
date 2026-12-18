import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LINK_CONFIG, getConfig, setConfig } from "../src/config.ts";
import type { PrStatus } from "../src/db.ts";
import { openDb } from "../src/db.ts";
import { buildDigest, digestText } from "../src/digest.ts";
import { listEvents } from "../src/events.ts";
import {
  AUTH_HINT, checkAuth, matchNotifications, newNotifState, parseIncluded, pollNotifications, startPrWatch, syncPrs,
} from "../src/github.ts";
import {
  type PrNode, buildQueries, computeTurn, diffPr, parseBatch, parsePrUrl, needsYou, prSummary, stateWord, todoPrRefs, todoTurn,
} from "../src/pr.ts";
import { addTodo, attachSession, getPrStatus, getTodo, listPrStatuses, moveTodo, patchTodo } from "../src/store.ts";
import fixture from "./fixtures/github-batch.json";
import { FIX, VIEWER, fakeGh, included, prNode } from "./gh-fake.ts";

const WEB = "https://github.com/acme/web/pull";
const DOCS_PR = "https://github.com/acme/docs/pull/201";
const FIXTURE_URLS = [101, 102, 103, 104, 105, 106, 107, 404].map((n) => `${WEB}/${n}`).concat(DOCS_PR);
const NOW = "2026-12-10T08:00:00.000Z";

let dir: string;
let prev: string | undefined;
let db: Database;
const cfg0 = getConfig();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-gh-"));
  prev = process.env.TODOS_DB;
  process.env.TODOS_DB = join(dir, "todos.db");
  db = openDb();
  setConfig({ ...cfg0, links: { ...DEFAULT_LINK_CONFIG, githubOwner: "acme", githubDefaultRepo: "web" } });
});
afterEach(() => {
  setConfig(cfg0);
  db.close();
  if (prev === undefined) delete process.env.TODOS_DB;
  else process.env.TODOS_DB = prev;
  rmSync(dir, { recursive: true, force: true });
});

const where = (id: string) => getTodo(db, id)!.work_status;

describe("references and query building", () => {
  test("qualified text disambiguates bare mentions without an attached link", () => {
    const refs = todoPrRefs({ links: [], title: "Review acme/docs#9 (PR #9)", notes: "Merge PR #9" }, getConfig().links);
    expect(refs.map(r => r.key)).toEqual(["acme/docs#9"]);
  });

  test("an explicitly named second repo keeps its same-number PR", () => {
    const refs = todoPrRefs({ links: [`${WEB}/9`], title: "Also acme/docs#9", notes: null }, getConfig().links);
    expect(refs.map(r => r.key)).toEqual(["acme/web#9", "acme/docs#9"]);
  });

  test("a todo's PRs: links, then title, then notes, deduped by key", () => {
    const refs = todoPrRefs({
      links: [`${WEB}/101`, "https://example.com/x", `${WEB}/101#issuecomment-1`],
      title: "Ship PR 102 and docs#201", notes: "See acme/web#101 and PR 107",
    }, getConfig().links);
    expect(refs.map((r) => `${r.key}:${r.via}`)).toEqual([
      "acme/web#101:link", "acme/web#102:title", "acme/docs#201:title",
      "acme/web#107:notes",
    ]);
  });

  test("a bare PR number in text defers to a link with that number in another repo", () => {
    const refs = todoPrRefs({ links: ["https://github.com/acme/docs/pull/201"], title: "Docs PR 201 leftovers", notes: null }, getConfig().links);
    expect(refs.map((r) => r.key)).toEqual(["acme/docs#201"]);
  });

  test("groups PRs by repository, chunks at 30, and asks for the rate limit", () => {
    const refs = [
      ...Array.from({ length: 40 }, (_, i) => parsePrUrl(`${WEB}/${i + 1}`)!),
      ...Array.from({ length: 25 }, (_, i) => parsePrUrl(`https://github.com/o/other/pull/${i + 1}`)!),
    ];
    const chunks = buildQueries(refs);
    expect(chunks.map((c) => Object.keys(c.keys).length)).toEqual([30, 30, 5]);
    expect(chunks[0]!.query).toStartWith('query { r0: repository(owner:"acme", name:"web") { p1: pullRequest(number:1){ url title state');
    expect(chunks[1]!.query).toContain('r0: repository(owner:"acme", name:"web") { p31:');
    expect(chunks[1]!.query).toContain('r1: repository(owner:"o", name:"other") { p1:');
    expect(chunks.every((c) => c.query.endsWith("rateLimit { cost remaining } }"))).toBe(true);
    for (const dropped of ["reviews", "reviewRequests", "commits", "statusCheckRollup", "mergeable", "reviewDecision", "comments(last:20)", "latestOpinionatedReviews"]) {
      expect(chunks[0]!.query).not.toContain(dropped);
    }
    expect(chunks[1]!.keys["r1.p5"]).toBe("o/other#5");
    expect(new Set(chunks.flatMap((c) => Object.values(c.keys))).size).toBe(65);
  });
});

describe("parsing a synthetic batch response", () => {
  const [chunk] = buildQueries(FIXTURE_URLS.map((u) => parsePrUrl(u)!));
  const parsed = parseBatch(fixture as never, chunk!, VIEWER, NOW);
  const by = (n: number) => parsed.prs.find((p) => p.status.number === n)!.status;

  test("a null alias is reported per PR and the rest parse", () => {
    expect(parsed.prs.length).toBe(8);
    expect(parsed.missing).toEqual([{ key: "acme/web#404", message: "Could not resolve to a PullRequest with the number of 404." }]);
    expect(parsed.cost).toBe(2);
  });

  test("the four states: open, draft, merged, closed", () => {
    expect([101, 103, 104, 105].map((n) => [by(n).state, by(n).draft, stateWord(by(n))])).toEqual([
      ["OPEN", false, "open"], ["OPEN", true, "draft"], ["MERGED", false, "merged"], ["CLOSED", false, "closed"],
    ]);
    expect(by(101)).toMatchObject({ viewer_is_author: true, author: "demo-author", checked_at: NOW });
    expect(by(107)).toMatchObject({ viewer_is_author: false, author: "demo-reviewer" });
  });

  test("unresolved counts every unresolved thread", () => {
    expect(by(201)).toMatchObject({ unresolved: 3, threads_total: 5 });
    expect(by(102)).toMatchObject({ unresolved: 0, threads_total: 1 });
    expect(by(107)).toMatchObject({ unresolved: 1, threads_total: 3 });
  });

  test("a response without data throws", () => {
    expect(() => parseBatch({ errors: [{ message: "Bad credentials" }] }, chunk!, VIEWER, NOW)).toThrow("Bad credentials");
  });

  test("CLI summary: state and unresolved, plus the turn for own PRs", () => {
    expect(prSummary(by(201), getConfig().links)).toBe("acme/docs#201 open, 3 unresolved, your move");
    expect(prSummary(by(101), getConfig().links)).toBe("PR101 open, their move");
    expect(prSummary(by(103), getConfig().links)).toBe("PR103 draft, your move");
    expect(prSummary(by(107), getConfig().links)).toBe("PR107 open, 1 unresolved");
    expect(prSummary(by(104), getConfig().links)).toBe("PR104 merged");
  });
});

describe("whose move it is", () => {
  const turn = (n: PrNode) => computeTurn(n, VIEWER);
  /** Own open PR 101 with no threads. */
  const own = (over: Partial<PrNode> = {}) => prNode(`${WEB}/101`, over);
  const thread = (login: string | null, o: { isResolved?: boolean; isOutdated?: boolean } = {}) =>
    ({ isResolved: false, ...o, comments: { nodes: login ? [{ author: { login } }] : [] } });
  const threads = (...nodes: ReturnType<typeof thread>[]) => ({ reviewThreads: { totalCount: nodes.length, nodes } }) as Partial<PrNode>;

  test("only the viewer's open PRs have a turn", () => {
    expect([101, 102, 103, 104, 105, 106, 107, 201].map((n) => {
      const r = turn(FIX[n]!);
      return `${n}:${r.turn}:${r.reason}`;
    })).toEqual([
      "101:them:in review", "102:null:null", "103:me:draft", "104:null:null", "105:null:null",
      "106:null:null", "107:null:null", "201:me:3 unresolved from CodeRabbit",
    ]);
  });

  test("draft is mine, even with unresolved threads", () => {
    expect(turn(own({ isDraft: true }))).toEqual({ turn: "me", reason: "draft" });
    expect(turn(own({ isDraft: true, ...threads(thread("demo-editor")) })).reason).toBe("draft");
  });

  test("open with unresolved threads is mine; outdated threads and threads where I spoke last count", () => {
    const t = threads(thread("coderabbitai"), thread("coderabbitai"), thread("demo-editor"), thread(VIEWER.login),
      { ...thread("demo-editor"), isOutdated: true } as never, thread(null), thread("demo-guest", { isResolved: true }));
    expect(turn(own(t))).toEqual({ turn: "me", reason: "6 unresolved from CodeRabbit, demo-editor" });
    expect(turn(own(threads(thread(VIEWER.login))))).toEqual({ turn: "me", reason: "1 unresolved" });
  });

  test("resolved threads and plain comments do not count: open with none is theirs, in review", () => {
    expect(turn(own(threads(thread("demo-editor", { isResolved: true }))))).toEqual({ turn: "them", reason: "in review" });
    const chatty = { ...own(), comments: { nodes: [{ author: { login: "demo-guest" }, createdAt: "2026-12-10T01:00:00Z" }] }, reviews: { nodes: [{ author: { login: "demo-guest" }, state: "CHANGES_REQUESTED" }] } } as PrNode;
    expect(turn(chatty)).toEqual({ turn: "them", reason: "in review" });
  });

  test("someone else's PR has no turn, review requested or not", () => {
    const theirs = prNode(`${WEB}/106`, threads(thread(VIEWER.login), thread("demo-writer")), 106);
    expect(turn(theirs)).toEqual({ turn: null, reason: null });
    expect(turn({ ...theirs, isDraft: true })).toEqual({ turn: null, reason: null });
  });

  test("merged or closed has no turn", () => {
    expect(turn(own({ state: "MERGED" }))).toEqual({ turn: null, reason: null });
    expect(turn(own({ state: "CLOSED", isDraft: true, ...threads(thread("demo-editor")) }))).toEqual({ turn: null, reason: null });
  });

  test("a todo's turn: mine if any open PR is mine, theirs if all are, notes never count", () => {
    const p = (turn: "me" | "them" | null, state = "OPEN", via: "link" | "title" | "notes" = "link") =>
      ({ turn, turn_reason: turn ? `${turn} reason` : null, state, via }) as never;
    expect(todoTurn([p("them"), p("me")]).turn).toBe("me");
    expect(todoTurn([p("them"), p(null, "MERGED")])).toMatchObject({ turn: "them", reason: "them reason" });
    expect(todoTurn([p("them"), p("me", "OPEN", "notes")]).turn).toBe("them");
    expect(todoTurn([p(null, "MERGED")]).turn).toBeNull();
  });
});

describe("event diffing", () => {
  const base: PrStatus = {
    key: "o/r#1", url: "https://github.com/o/r/pull/1", owner: "o", repo: "r", number: 1, title: "t", state: "OPEN", draft: false,
    unresolved: 0, threads_total: 0, author: "demo-author", viewer_is_author: true, turn: "them", turn_reason: "in review", updated_at: null, checked_at: NOW,
  };
  const kinds = (prev: PrStatus | null, next: Partial<PrStatus>) => diffPr(prev, { ...base, ...next }).map((e) => e.kind);

  test("nothing on first sighting", () => {
    expect(kinds(null, { state: "MERGED", unresolved: 4 })).toEqual([]);
  });

  test("merged, closed, and a higher unresolved count; nothing else", () => {
    expect(diffPr(base, { ...base, unresolved: 2 })).toEqual([{ kind: "comments", detail: "2 new unresolved threads, 2 open" }]);
    expect(diffPr(base, { ...base, unresolved: 1 })).toEqual([{ kind: "comments", detail: "1 new unresolved thread, 1 open" }]);
    expect(kinds({ ...base, unresolved: 3 }, { unresolved: 1 })).toEqual([]);
    expect(kinds({ ...base, unresolved: 3 }, { unresolved: 3 })).toEqual([]);
    expect(kinds(base, { state: "MERGED" })).toEqual(["merged"]);
    expect(kinds(base, { state: "CLOSED", unresolved: 5 })).toEqual(["closed"]);
    expect(kinds(base, { draft: true, turn: "me", turn_reason: "draft" })).toEqual([]);
  });
});

describe("syncPrs", () => {
  const url = `${WEB}/101`;

  test("stores status, hydrates prs in link order, logs events with the todo title and PR number", async () => {
    const t = addTodo(db, { title: "Ship gallery", links: [`${WEB}/103`, url], notes: "related: PR 107" });
    const gh = fakeGh({ prs: { [url]: prNode(url), [`${WEB}/103`]: FIX[103]!, [`${WEB}/107`]: FIX[107]! } });
    const r = await syncPrs(db, gh.run, VIEWER);
    expect(r).toMatchObject({ fetched: 3, cost: 1, changed: true });
    expect(gh.graphqlCalls().length).toBe(1);
    expect(getTodo(db, t.id)!.prs.map((p) => `${p.number}:${p.via}`)).toEqual(["103:link", "101:link", "107:notes"]);
    expect(listEvents(db).filter((e) => e.kind !== "your_move")).toEqual([]);
    const threads = { totalCount: 2, nodes: [{ isResolved: false, comments: { nodes: [{ author: { login: "demo-editor" } }] } }, { isResolved: false, comments: { nodes: [] } }] };
    const gh2 = fakeGh({ prs: { [url]: prNode(url, { reviewThreads: threads }), [`${WEB}/103`]: FIX[103]!, [`${WEB}/107`]: FIX[107]! } });
    await syncPrs(db, gh2.run, VIEWER);
    const evs = listEvents(db).filter((e) => e.kind === "comments");
    expect(evs.map((e) => [e.kind, e.title, e.detail])).toEqual([["comments", "Ship gallery", "acme/web#101 · 2 new unresolved threads, 2 open"]]);
    // Merging logs a merged event; no approved, CI or conflict kinds are ever emitted.
    await syncPrs(db, fakeGh({ prs: { [url]: prNode(url, { state: "MERGED", reviewThreads: threads }), [`${WEB}/103`]: FIX[103]!, [`${WEB}/107`]: FIX[107]! } }).run, VIEWER);
    expect(new Set(listEvents(db).map((e) => e.kind))).toEqual(new Set(["comments", "merged", "your_move"]));
  });

  test("a missing PR does not fail the batch", async () => {
    const t = addTodo(db, { title: "x", links: [url, `${WEB}/404`] });
    const r = await syncPrs(db, fakeGh({ prs: { [url]: prNode(url) } }).run, VIEWER);
    expect(r.missing.map((m) => m.key)).toEqual(["acme/web#404"]);
    expect(getTodo(db, t.id)!.prs.map((p) => p.number)).toEqual([101]);
    // The missing PR leaves pr_state unknown rather than guessing.
    expect(getTodo(db, t.id)!.pr_state).toBe("open");
  });

  test("only the given keys are fetched", async () => {
    addTodo(db, { title: "a", link: url });
    addTodo(db, { title: "b", link: `${WEB}/103` });
    const gh = fakeGh({ prs: { [url]: prNode(url), [`${WEB}/103`]: FIX[103]! } });
    await syncPrs(db, gh.run, VIEWER, { keys: ["acme/web#103"] });
    expect(gh.graphqlCalls()[0]!.join(" ")).not.toContain("p101");
    expect(listPrStatuses(db).map((p) => p.number)).toEqual([103]);
  });

  test("turn moves: mine to Todo with a your_move event, theirs to Waiting, hand moves stick until the next change", async () => {
    const t = addTodo(db, { title: "Gallery", link: url });
    const them = fakeGh({ prs: { [url]: prNode(url) } });
    await syncPrs(db, them.run, VIEWER);
    expect([where(t.id), getTodo(db, t.id)!.pr_turn, getTodo(db, t.id)!.agent_status]).toEqual(["waiting", "them", null]);
    expect(listEvents(db).map((e) => e.kind)).toEqual([]);
    moveTodo(db, t.id, "In Progress");
    await syncPrs(db, them.run, VIEWER);
    expect(where(t.id)).toBe("in_progress");
    const mine = fakeGh({ prs: { [url]: prNode(url, { reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, comments: { nodes: [{ author: { login: "demo-editor" } }] } }] } }) } });
    await syncPrs(db, mine.run, VIEWER);
    expect(where(t.id)).toBe("todo");
    expect(listEvents(db).find((e) => e.kind === "your_move")).toMatchObject({ title: "Gallery", detail: "1 unresolved from demo-editor" });
  });

  test("a card in progress with a live session stays; backlog and done never move", async () => {
    const a = addTodo(db, { title: "a", link: url, status: "in_progress" });
    attachSession(db, a.id, { agent: "claude", session_id: "s", pane_id: "block:1" });
    const b = addTodo(db, { title: "b", link: url, column: "Backlog" });
    await syncPrs(db, fakeGh({ prs: { [url]: prNode(url, { isDraft: true }) } }).run, VIEWER);
    expect([where(a.id), getTodo(db, a.id)!.pr_turn]).toEqual(["in_progress", "me"]);
    expect(where(b.id)).toBe("backlog");
  });

  test("pr_status rows nobody references are pruned after 7 days", async () => {
    const t = addTodo(db, { title: "a", link: url });
    await syncPrs(db, fakeGh({ prs: { [url]: prNode(url) } }).run, VIEWER, { now: new Date("2026-12-01T00:00:00Z") });
    patchTodo(db, t.id, { links: [] });
    addTodo(db, { title: "b", link: `${WEB}/103` });
    await syncPrs(db, fakeGh({ prs: { [`${WEB}/103`]: FIX[103]! } }).run, VIEWER, { now: new Date("2026-12-05T00:00:00Z") });
    expect(getPrStatus(db, "acme/web#101")).not.toBeNull();
    await syncPrs(db, fakeGh({ prs: { [`${WEB}/103`]: FIX[103]! } }).run, VIEWER, { now: new Date("2026-12-09T00:00:00Z") });
    expect(getPrStatus(db, "acme/web#101")).toBeNull();
  });
});

describe("notifications", () => {
  const notif = (url: string, updated: string, type = "PullRequest") => ({ updated_at: updated, subject: { type, url } });
  const api = (n: number, repo = "acme/web") => `https://api.github.com/repos/${repo}/pulls/${n}`;

  test("parses gh --include output for 200 and 304", () => {
    const ok = parseIncluded(included(200, { ETag: 'W/"abc"', "X-Poll-Interval": "60" }, "[]").stdout)!;
    expect(ok).toEqual({ status: 200, headers: { etag: 'W/"abc"', "x-poll-interval": "60" }, body: "[]" });
    expect(parseIncluded(included(304, { ETag: '"abc"' }).stdout)!.status).toBe(304);
    expect(parseIncluded("")).toBeNull();
  });

  test("matches subject.url to tracked PRs updated after our last check", () => {
    const checked = new Map<string, string | null>([
      ["acme/web#101", "2026-12-10T07:00:00Z"], ["acme/docs#201", null],
      ["acme/web#102", "2026-12-10T07:00:00Z"],
    ]);
    expect(matchNotifications([
      notif(api(101), "2026-12-10T07:20:00Z"), notif(api(102), "2026-12-10T06:00:00Z"), notif(api(201, "acme/docs"), "2026-12-01T00:00:00Z"),
      notif(api(9999), "2026-12-10T08:00:00Z"), notif("https://api.github.com/repos/acme/web/issues/101", "2026-12-10T08:00:00Z", "Issue"),
    ], checked)).toEqual(["acme/web#101", "acme/docs#201"]);
  });

  test("200 stores ETag and Last-Modified and sends them next time; 304 matches nothing", async () => {
    let n = 0;
    const gh = fakeGh({
      notifications: () => (n++ === 0
        ? included(200, { ETag: 'W/"e1"', "Last-Modified": "Thu, 10 Dec 2026 07:20:35 GMT", "X-Poll-Interval": "90" },
          JSON.stringify([notif(api(101), "2026-12-10T07:20:35Z")]))
        : included(304, { ETag: '"e1"', "X-Poll-Interval": "60" })),
    });
    const st = newNotifState();
    const checked = new Map([["acme/web#101", "2026-12-10T07:00:00Z"]]);
    expect(await pollNotifications(gh.run, st, checked)).toEqual({ status: 200, keys: ["acme/web#101"] });
    expect(st).toEqual({ etag: 'W/"e1"', lastModified: "Thu, 10 Dec 2026 07:20:35 GMT", pollSec: 90 });
    expect(await pollNotifications(gh.run, st, checked)).toEqual({ status: 304, keys: [] });
    expect(gh.calls[1]).toEqual(["api", "--include", "notifications?per_page=50", "-H", 'If-None-Match: W/"e1"', "-H", "If-Modified-Since: Thu, 10 Dec 2026 07:20:35 GMT"]);
    expect(st.etag).toBe('W/"e1"');
  });

  test("errors throw so the caller backs off", async () => {
    const gh = fakeGh({ notifications: () => included(401, {}) });
    await expect(pollNotifications(gh.run, newNotifState(), new Map())).rejects.toThrow("HTTP 401");
    const dead = fakeGh({ notifications: () => ({ code: 1, stdout: "", stderr: "connection refused" }) });
    await expect(pollNotifications(dead.run, newNotifState(), new Map())).rejects.toThrow("connection refused");
  });
});

describe("gh availability", () => {
  test("missing or logged out: unavailable with the hint", async () => {
    expect(await checkAuth(fakeGh({ auth: "missing" }).run)).toEqual({ available: false, hint: AUTH_HINT, reason: "gh is not installed" });
    expect(await checkAuth(fakeGh({ auth: "logged-out" }).run)).toMatchObject({ available: false, reason: "gh is not logged in" });
    expect(await checkAuth(fakeGh().run)).toEqual({ available: true, viewer: "demo-author" });
  });

  test("the watcher logs one line, reports the hint, and never queries GitHub", async () => {
    addTodo(db, { title: "a", link: `${WEB}/101` });
    const gh = fakeGh({ auth: "logged-out" });
    const logs: string[] = [];
    const w = startPrWatch(db, gh.run, () => {}, (m) => logs.push(m));
    await w.ready;
    w.nudge();
    w.stop();
    expect(w.config()).toEqual({ available: false, hint: AUTH_HINT });
    expect(gh.graphqlCalls()).toEqual([]);
    expect(logs).toEqual([`github: gh is not logged in; PR polling is off. ${AUTH_HINT}.`]);
  });

  test("with gh, the watcher syncs on start", async () => {
    const t = addTodo(db, { title: "a", link: `${WEB}/101` });
    const gh = fakeGh({ prs: { [`${WEB}/101`]: prNode(`${WEB}/101`) } });
    let changes = 0;
    const w = startPrWatch(db, gh.run, () => changes++, () => {});
    await w.ready;
    w.stop();
    expect(w.config()).toEqual({ available: true, viewer: "demo-author" });
    expect(gh.graphqlCalls().length).toBe(1);
    expect(changes).toBe(1);
    expect(getTodo(db, t.id)!.prs[0]!.number).toBe(101);
  });
});

describe("digest", () => {
  test("PRs needing you: own open PRs with unresolved threads, and drafts", async () => {
    addTodo(db, { title: "Docs", link: DOCS_PR });
    addTodo(db, { title: "Review", link: `${WEB}/102` });
    addTodo(db, { title: "Draft", link: `${WEB}/103` });
    addTodo(db, { title: "Theirs", link: `${WEB}/107` });
    addTodo(db, { title: "Fine", link: `${WEB}/101` });
    addTodo(db, { title: "Merged", link: `${WEB}/104` });
    await syncPrs(db, fakeGh({ prs: {
      [DOCS_PR]: FIX[201]!, [`${WEB}/102`]: FIX[102]!, [`${WEB}/103`]: FIX[103]!, [`${WEB}/107`]: FIX[107]!, [`${WEB}/101`]: FIX[101]!, [`${WEB}/104`]: FIX[104]!,
    } }).run, VIEWER);
    const { listTodos } = await import("../src/store.ts");
    const d = buildDigest(listTodos(db), "http://127.0.0.1:4747", getConfig().links);
    expect(d.prs.map((p) => `${p.label}: ${p.why}`)).toEqual(["acme/docs#201: 3 unresolved", "PR 103: draft"]);
    expect(needsYou(getPrStatus(db, "acme/web#107")!)).toBeNull();
    const text = digestText(d);
    expect(text).toStartWith("PRs needing you (2)\n- acme/docs#201 · 3 unresolved [");
    expect(text).toContain("\n- PR 103 · draft [");
    expect(text).toContain(`  ${DOCS_PR}`);
  });
});
