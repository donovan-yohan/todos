import { describe, expect, test } from "bun:test";
import { createAiClient, mapAi, mergeParse, normalizePhrase, type AiRaw } from "../src/ai.ts";
import { knownProjects, projectInText, setKnownProjects } from "../src/project-match.ts";
import { parseQuickAdd } from "../src/quickadd.ts";

// Wednesday 2026-12-09 14:30 local.
const now = new Date(2026, 11, 9, 14, 30);
const iso = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();
const raw = (r: Partial<AiRaw>): AiRaw => ({
  title: "", project: null, tags: [], due: null, remind: null, every: null, waiting_on: null, link: null, ...r,
});

describe("normalizePhrase", () => {
  test.each([
    ["in 2 hours", "2h"], ["tomorrow afternoon", "tomorrow 2pm"], ["before standup friday", "friday"],
    ["every 3 hours", "3h"], ["daily", "1d"], ["by end of day", "eod"], ["5pm friday", "friday 5pm"], ["next fri", "fri"],
  ])("%s -> %s", (input, out) => expect(normalizePhrase(input)).toBe(out));
});

describe("mapAi", () => {
  const text = "follow up with Sam on ABC-123 tomorrow afternoon";

  test("maps phrases to UTC ISO and cleans tags", () => {
    const r = mapAi(raw({ title: "follow up with Sam on ABC-123", project: "general", tags: ["ABC-123", "#Billing Sync", "ship-the-whole-thing", "invented", "sam", "on", "follow"],
      remind: "tomorrow afternoon", every: "every 3 hours", waiting_on: "Sam" }), text, now);
    expect(r.remind_at).toBe(iso(10, 14));
    expect(r.every_minutes).toBe(180);
    expect(r.tags).toEqual(["abc-123", "on", "follow"]);
    expect(r.waiting_on).toBe("Sam");
    expect(r.project).toBe("general");
  });

  test("drops phrases that do not parse and values absent from the text", () => {
    const r = mapAi(raw({ title: "x", project: "bogus", due: "sometime soon", waiting_on: "Bob", link: "https://evil.example" }), text, now);
    expect(r).toMatchObject({ due_at: null, project: null, waiting_on: null, link: null });
  });

  test("an old helper's category maps through the project names", () => {
    expect(mapAi(raw({ project: undefined, category: "oncall" }), text, now).project).toBe("on-call");
    expect(mapAi(raw({ project: undefined, category: "review" }), text, now).project).toBeNull();
  });

  test("one phrase in both due and remind keeps the one the wording asks for", () => {
    expect(mapAi(raw({ due: "tomorrow", remind: "tomorrow" }), text, now)).toMatchObject({ due_at: null, remind_at: iso(10, 9) });
    expect(mapAi(raw({ due: "fri", remind: "fri" }), "ship the release fri", now)).toMatchObject({ due_at: iso(11, 9), remind_at: null });
  });

  test("fixes field mix-ups and strips mapped phrases from the title", () => {
    expect(mapAi(raw({ title: "remind me to check the sync", due: "in 2 hours" }), "remind me in 2 hours to check the sync", now))
      .toMatchObject({ title: "check the sync", due_at: null, remind_at: iso(9, 16, 30) });
    expect(mapAi(raw({ title: "ping Sarah", remind: "every 3 hours", waiting_on: "Sarah", tags: ["review", "db"] }), "waiting on Sarah for the db, ping her every 3 hours", now))
      .toMatchObject({ remind_at: null, every_minutes: 180, waiting_on: "Sarah", tags: ["db"] });
    expect(mapAi(raw({ title: "fix the bug by fri 5pm", due: "fri 5pm" }), "fix the bug by fri 5pm", now).title).toBe("fix the bug");
    expect(mapAi(raw({ title: "x", waiting_on: "check on deploy" }), "check on deploy of PR 124", now).waiting_on).toBeNull();
  });
});

describe("mergeParse", () => {
  test("explicit tokens win and AI fills the gaps", () => {
    const regex = parseQuickAdd("Review PR 123 before standup friday @on-call #billing remind:3h", now);
    const ai = mapAi(raw({ title: "Review PR 123", project: "general", tags: ["pr-123", "billing"], due: "before standup friday", remind: "in 1 hour" }),
      regex.title, now);
    const m = mergeParse(regex, ai);
    expect(m.project).toBe("on-call");
    expect(m.remind_at).toBe(regex.remind_at);
    expect(m.due_at).toBe(iso(11, 9));
    expect(m.tags).toEqual(["billing", "pr-123"]);
    expect(m.title).toBe("Review PR 123");
    expect(m.ai_filled).toEqual(["due_at", "tags", "title"]);
  });

  test("keeps the regex title when the AI invents words or fills no field", () => {
    const regex = parseQuickAdd("check the billing sync", now);
    expect(mergeParse(regex, mapAi(raw({ title: "Verify billing", remind: "2h" }), regex.title, now)).title).toBe("check the billing sync");
    expect(mergeParse(regex, mapAi(raw({ title: "check billing" }), regex.title, now)).title).toBe("check the billing sync");
  });

  test("a project named in the title beats the model's general", () => {
    const prev = knownProjects();
    setKnownProjects([{ id: "general", name: "General" }, { id: "garden", name: "Garden" }, { id: "gallery-tab", name: "Gallery tab" }]);
    try {
      const text = "follow up with Tom about garden watering schedule next tuesday afternoon";
      const regex = parseQuickAdd(text, now);
      for (const project of ["general", null]) {
        const m = mergeParse(regex, mapAi(raw({ title: regex.title, project }), regex.title, now));
        expect(m.project).toBe("garden");
        expect(m.ai_filled).toContain("project");
      }
      const tab = parseQuickAdd("fix gallery-tab thumbnails", now);
      expect(mergeParse(tab, mapAi(raw({ title: tab.title, project: "general" }), tab.title, now)).project).toBe("gallery-tab");
      const explicit = parseQuickAdd("garden review @general", now);
      expect(mergeParse(explicit, mapAi(raw({ title: explicit.title }), explicit.title, now)).project).toBe("general");
    } finally { setKnownProjects(prev); }
  });

  test("null AI result returns the regex parse", () => {
    const regex = parseQuickAdd("Buy milk #home", now);
    expect(mergeParse(regex, null)).toEqual({ ...regex, waiting_on: null, ai_filled: [] });
  });
});

// A stand-in for todos-ai --serve: answers, hangs, or crashes depending on the text.
const STUB = `
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const req = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (req.text === "crash") process.exit(1);
    if (req.text === "hang") continue;
    if (req.text === "off") { console.log(JSON.stringify({ id: req.id, ok: false, error: "model unavailable: appleIntelligenceNotEnabled", ms: 0 })); continue; }
    console.log(JSON.stringify({ id: req.id, ok: true, ms: 5, result: { title: req.text, project: req.projects.includes("on-call") ? "on-call" : null, tags: [], due: "fri 5pm", remind: null, every: null, waiting_on: null, link: null } }));
  }
}`;

describe("createAiClient", () => {
  test("parses, times out, and restarts after a crash", async () => {
    const client = createAiClient([process.execPath, "-e", STUB], 500);
    try {
      expect(await client.parse("review it", now)).toMatchObject({ project: "on-call", due_at: iso(11, 17), ms: 5 });
      expect(await client.parse("hang", now)).toBeNull();
      expect(await client.parse("crash", now)).toBeNull();
      expect((await client.parse("again", now))?.title).toBe("again");
      expect(await client.parse("off", now)).toBeNull();
      expect(await client.parse("skipped while unavailable", now)).toBeNull();
    } finally {
      client.close();
    }
  });

  test("a missing helper resolves null", async () => {
    expect(await createAiClient(["/nonexistent/todos-ai", "--serve"]).parse("x")).toBeNull();
  });
});

describe("projectInText", () => {
  const list = [
    { id: "general", name: "General" }, { id: "on-call", name: "On-call" }, { id: "gallery-tab", name: "Gallery tab" },
    { id: "gallery", name: "Gallery" }, { id: "garden", name: "Garden" },
  ];
  test.each([
    ["garden watering schedule", "garden"], ["GARDEN review", "garden"], ["on call handoff", "on-call"], ["oncall", null],
    ["the gallery tab thumbnails", "gallery-tab"], ["gallery-tab bug", "gallery-tab"], ["gallery export", "gallery"],
    ["general cleanup", null], ["kindergarten", null], ["gardener", null], ["buy milk", null],
  ])("%s -> %s", (text, want) => expect(projectInText(list, text)?.id ?? null).toBe(want));
});
