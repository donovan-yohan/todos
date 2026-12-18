import { describe, expect, test } from "bun:test";
import { DEFAULT_LINK_CONFIG } from "../src/config.ts";
import { describeUrl, linkify, prContext, references } from "../src/links.ts";

const ACME = { ...DEFAULT_LINK_CONFIG, linearWorkspace: "acme", linearPrefixes: ["ABC", "OPS"], githubOwner: "acme", githubDefaultRepo: "web", slackDomain: "acme" };
const refs = (text: string, cfg = ACME) => references([text], cfg).map((r) => [r.label, r.href, r.kind]);

describe("references", () => {
  test("a handoff can qualify its own PR and retain a malformed Notion slug", () => {
    const t = { title: "Review", links: [], handoff: "Merge acme/docs#9 (PR #9) https://notion.so/100%" };
    expect(references([t.handoff], ACME, prContext(t, ACME)).map(r => r.href))
      .toEqual(["https://github.com/acme/docs/pull/9", "https://notion.so/100%"]);
  });

  test("bare PRs use a unique matching card link, never an ambiguous default", () => {
    const url = "https://github.com/other/docs/pull/9";
    const links = [url, `${url}/files`];
    expect(references(["Merge PR #9 and PR 10"], ACME, links).map(r => r.href))
      .toEqual([url, "https://github.com/acme/web/pull/10"]);
    expect(references(["PR#9"], DEFAULT_LINK_CONFIG, [url])[0]?.href).toBe(url);
    expect(references(["PR#9"], ACME, [...links, "https://github.com/acme/api/pull/9"])).toEqual([]);
    expect(references(["PR#9"], ACME)[0]?.href).toBe("https://github.com/acme/web/pull/9");
  });

  test("Linear ids from the prefix list, case-insensitive, uppercase label", () => {
    expect(refs("fix ABC-1234 and abc-12")).toEqual([
      ["ABC-1234", "https://linear.app/acme/issue/ABC-1234", "linear"],
      ["ABC-12", "https://linear.app/acme/issue/ABC-12", "linear"],
    ]);
  });

  test("GitHub PR forms and repo refs", () => {
    const pull = (n: number, repo = "web", owner = "acme") => `https://github.com/${owner}/${repo}/pull/${n}`;
    expect(refs("PR 123")).toEqual([["PR 123", pull(123), "github"]]);
    expect(refs("see PR #123.")).toEqual([["PR 123", pull(123), "github"]]);
    expect(refs("pr-123")).toEqual([["PR 123", pull(123), "github"]]);
    expect(refs("octo/cat#5 and infra#12")).toEqual([
      ["octo/cat#5", pull(5, "cat", "octo"), "github"],
      ["infra#12", pull(12, "infra"), "github"],
    ]);
  });

  test("Slack channel and user ids", () => {
    expect(refs("in C0123ABCD ask U01AB2CD3E")).toEqual([
      ["C0123ABCD", "https://acme.slack.com/archives/C0123ABCD", "slack"],
      ["U01AB2CD3E", "https://acme.slack.com/team/U01AB2CD3E", "slack"],
    ]);
  });

  test("bare URLs get short labels", () => {
    const label = (u: string) => describeUrl(u, ACME).label;
    expect(label("https://github.com/acme/web/pull/123")).toBe("PR 123");
    expect(label("https://github.com/octo/cat/issues/12")).toBe("octo/cat#12");
    expect(label("https://linear.app/acme/issue/abc-42/some-title")).toBe("ABC-42");
    expect(label("https://acme.slack.com/archives/C0123ABCD/p1700000000123456")).toBe("Slack thread");
    expect(label("https://acme.slack.com/archives/C0123ABCD")).toBe("Slack C0123ABCD");
    expect(label("https://www.example.com/a/very/long/path/that/keeps/going")).toBe("example.com/a/very/long/path/that/…");
    expect(refs("go https://example.com/x, then")).toEqual([["example.com/x", "https://example.com/x", "url"]]);
  });

  test("false positives stay text", () => {
    expect(refs("SHA-256 #123 xABC-12 foo/ABC-3 CONFIGURED CHANNELS approve-12 C0FFEE")).toEqual([]);
    expect(refs("we#")).toEqual([]);
    expect(refs("expr 12 and spr 4")).toEqual([]);
  });

  test("ids inside URLs are not linked twice", () => {
    const segs = linkify("see https://linear.app/acme/issue/ABC-9 now", ACME);
    expect(segs.map((s) => s.text)).toEqual(["see ", "https://linear.app/acme/issue/ABC-9", " now"]);
    expect(segs[1]!.ref!.label).toBe("ABC-9");
    expect(refs("https://github.com/acme/web/pull/123 PR 123").length).toBe(1);
  });

  test("segments keep all text", () => {
    const text = "Ship ABC-1 then PR 2 in C0123ABCD.";
    expect(linkify(text, ACME).map((s) => s.text).join("")).toBe(text);
  });
});

describe("empty config", () => {
  const none = (text: string) => refs(text, DEFAULT_LINK_CONFIG);

  test("ids, PR numbers, bare repo refs, and Slack ids stay plain text", () => {
    expect(none("ABC-1 PR 123 pr-123 web#4 C0123ABCD U01AB2CD3E")).toEqual([]);
  });

  test("owner/repo#n and pasted URLs still link with short labels", () => {
    expect(none("octo/cat#5")).toEqual([["octo/cat#5", "https://github.com/octo/cat/pull/5", "github"]]);
    expect(none("https://github.com/octo/cat/pull/7 https://linear.app/team/issue/xyz-3/t https://team.slack.com/archives/C0123ABCD/p1700000000123456 https://example.com/a")
      .map((r) => [r[0], r[2]])).toEqual([["octo/cat#7", "github"], ["XYZ-3", "linear"], ["Slack thread", "slack"], ["example.com/a", "url"]]);
  });

  test("a partial config enables only what it names", () => {
    expect(refs("ABC-1 PR 2", { ...DEFAULT_LINK_CONFIG, linearWorkspace: "acme", linearPrefixes: ["ABC"] }).map((r) => r[0])).toEqual(["ABC-1"]);
    expect(refs("ABC-1 PR 2", { ...DEFAULT_LINK_CONFIG, githubOwner: "acme", githubDefaultRepo: "web" }).map((r) => r[0])).toEqual(["PR 2"]);
  });
});

test("Notion links get a short label and their own kind", () => {
  expect(describeUrl("https://app.notion.com/p/0123456789abcdef0123456789abcdef")).toEqual({ href: "https://app.notion.com/p/0123456789abcdef0123456789abcdef", label: "Notion page", kind: "notion" });
  expect(describeUrl("https://www.notion.so/acme/Travel-Guide-0123456789abcdef0123456789abcdef").label).toBe("Notion: Travel Guide");
  expect(describeUrl("https://acme.notion.site/0123456789abcdef0123456789abcdef?v=1").label).toBe("Notion page");
  expect(describeUrl("https://notion.example.com/x").kind).toBe("url");
});
