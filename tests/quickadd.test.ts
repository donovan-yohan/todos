import { describe, expect, test } from "bun:test";
import { parseQuickAdd } from "../src/quickadd.ts";

// Wednesday 2026-12-09 14:30 local.
const now = new Date(2026, 11, 9, 14, 30);
const iso = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();
const q = (s: string) => parseQuickAdd(s, now);

describe("parseQuickAdd", () => {
  test("plain text is the title", () => {
    expect(q("  Buy   milk ")).toEqual({
      title: "Buy milk", project: null, tags: [], due_at: null, remind_at: null, every_minutes: null, link: null, links: [],
    });
  });

  test("tags repeat, lowercase, and dedupe", () => {
    const r = q("Ship it #UI #v1 #ui");
    expect(r.title).toBe("Ship it");
    expect(r.tags).toEqual(["ui", "v1"]);
  });

  test("projects by slug or name, and the oncall alias", () => {
    const list = [{ id: "general", name: "General" }, { id: "on-call", name: "On-call" }, { id: "gallery-tab", name: "Gallery tab" }];
    const p = (s: string) => parseQuickAdd(s, now, list);
    expect(p("Fix @gallery-tab").project).toBe("gallery-tab");
    expect(p("Fix @gallerytab").project).toBe("gallery-tab");
    expect(p("Page @oncall").project).toBe("on-call");
    expect(p("Page @On-Call").project).toBe("on-call");
    expect(p("Note @general").project).toBe("general");
    const unknown = p("Ping @bob about @review");
    expect(unknown.project).toBeNull();
    expect(unknown.title).toBe("Ping @bob about @review");
  });

  test("multi-word due and remind run until the next token", () => {
    const r = q("Recheck PR 123 @on-call #billing due:fri 5pm remind:3h");
    expect(r).toMatchObject({
      title: "Recheck PR 123", project: "on-call", tags: ["billing"],
      due_at: iso(11, 17), remind_at: new Date(+now + 3 * 3_600_000).toISOString(),
    });
    expect(q("due:tomorrow 2pm #x Call").due_at).toBe(iso(10, 14));
    expect(q("Call due: 2026-12-10 15:00").due_at).toBe(iso(10, 15));
  });

  test("words after a parsed time return to the title", () => {
    const r = q("due:tomorrow call mom");
    expect(r.due_at).toBe(iso(10, 9));
    expect(r.title).toBe("call mom");
  });

  test("unparseable times stay in the title", () => {
    const r = q("Lunch due:someday soon remind:never #food");
    expect(r.title).toBe("Lunch due:someday soon remind:never");
    expect(r.due_at).toBeNull();
    expect(r.remind_at).toBeNull();
    expect(r.tags).toEqual(["food"]);
    expect(q("Ping every:often").title).toBe("Ping every:often");
  });

  test("every takes a duration", () => {
    const r = q("Reply in thread every:3h");
    expect(r.every_minutes).toBe(180);
    expect(r.title).toBe("Reply in thread");
  });

  test("every bare URL goes into links, the first is the link", () => {
    const r = q("Read https://example.com/a?b=1 and http://x.dev");
    expect(r.link).toBe("https://example.com/a?b=1");
    expect(r.links).toEqual(["https://example.com/a?b=1", "http://x.dev"]);
    expect(r.title).toBe("Read and");
    expect(q("https://example.com/only").title).toBe("https://example.com/only");
  });

  test("a URL ends a due value", () => {
    const r = q("due:fri https://example.com Review");
    expect(r.due_at).toBe(iso(11, 9));
    expect(r.link).toBe("https://example.com");
    expect(r.title).toBe("Review");
  });

  test("tokens only, no title", () => {
    expect(q("#a @general").title).toBe("");
  });
});
