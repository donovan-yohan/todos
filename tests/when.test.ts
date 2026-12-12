import { describe, expect, test } from "bun:test";
import { parseDuration, parseWhen } from "../src/when.ts";

// Wednesday 2026-12-09 14:30 local.
const now = new Date(2026, 11, 9, 14, 30);
const local = (d: number, h: number, m = 0, mo = 11) => new Date(2026, mo, d, h, m);

describe("parseWhen", () => {
  test("relative", () => {
    expect(parseWhen("30m", now)).toEqual(new Date(+now + 30 * 60_000));
    expect(parseWhen("3h", now)).toEqual(new Date(+now + 3 * 3_600_000));
    expect(parseWhen("2d", now)).toEqual(new Date(+now + 2 * 86_400_000));
    expect(parseWhen(" 1W ", now)).toEqual(new Date(+now + 7 * 86_400_000));
  });
  test("tomorrow and today", () => {
    expect(parseWhen("tomorrow", now)).toEqual(local(10, 9));
    expect(parseWhen("tomorrow 2pm", now)).toEqual(local(10, 14));
    expect(parseWhen("Tomorrow 9:15am", now)).toEqual(local(10, 9, 15));
    expect(parseWhen("tomorrow 16:45", now)).toEqual(local(10, 16, 45));
    expect(parseWhen("today 12am", now)).toEqual(local(9, 0));
  });
  test("next business day skips weekends", () => {
    expect(parseWhen("next business day", now)).toEqual(local(10, 9));
    expect(parseWhen("next business day 2pm", now)).toEqual(local(10, 14));
    const friday = new Date(2026, 11, 11, 16, 0);
    expect(parseWhen("next business day", friday)).toEqual(local(14, 9));
    const saturday = new Date(2026, 11, 12, 10, 0);
    expect(parseWhen("Next Business Day", saturday)).toEqual(local(14, 9));
  });
  test("weekdays pick the next occurrence", () => {
    expect(parseWhen("fri", now)).toEqual(local(11, 9));
    expect(parseWhen("friday 10am", now)).toEqual(local(11, 10));
    expect(parseWhen("wed 5pm", now)).toEqual(local(9, 17));
    expect(parseWhen("wednesday", now)).toEqual(local(16, 9));
    expect(parseWhen("mon", now)).toEqual(local(14, 9));
  });
  test("eod", () => {
    expect(parseWhen("eod", now)).toEqual(local(9, 17));
    expect(parseWhen("eod", local(9, 18))).toEqual(local(10, 17));
  });
  test("absolute", () => {
    expect(parseWhen("2026-12-10 15:00", now)).toEqual(local(10, 15));
    expect(parseWhen("2026-12-10T15:00", now)).toEqual(local(10, 15));
    expect(parseWhen("2026-12-10", now)).toEqual(local(10, 0));
    expect(parseWhen("2026-12-10T15:00:00.000Z", now).toISOString()).toBe("2026-12-10T15:00:00.000Z");
  });
  test("errors", () => {
    for (const bad of ["", "soon", "tomorrow 9", "fri 13pm", "2026-02-31 10:00", "0h", "tu", "3 hours"]) {
      expect(() => parseWhen(bad, now)).toThrow(/Can't parse time|Invalid duration/);
    }
  });
});

describe("parseDuration", () => {
  test("relative only", () => {
    expect(parseDuration("3h")).toBe(180);
    expect(parseDuration("1w")).toBe(10080);
    expect(() => parseDuration("tomorrow")).toThrow(/Invalid duration/);
  });
});
