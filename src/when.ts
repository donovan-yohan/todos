const UNIT_MINUTES: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10080 };
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const HELP = "Try 30m, 3h, 2d, 1w, tomorrow, tomorrow 2pm, next business day, fri 10am, eod, or 2026-12-10 15:00.";

/** Relative duration like 30m, 3h, 2d, 1w, in minutes. */
export function parseDuration(input: string): number {
  const m = input.trim().toLowerCase().match(/^(\d+)\s*([mhdw])$/);
  if (!m || Number(m[1]) === 0) throw new Error(`Invalid duration "${input}". Use 30m, 3h, 2d, or 1w.`);
  return Number(m[1]) * UNIT_MINUTES[m[2]!]!;
}

function clock(input: string | undefined, raw: string): [number, number] {
  if (input === undefined) return [9, 0];
  const m = input.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  // A bare hour like "9" is ambiguous; require am/pm or HH:MM.
  if (!m || (!m[2] && !m[3])) throw new Error(`Can't parse time "${raw}". ${HELP}`);
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3]) {
    if (h < 1 || h > 12) throw new Error(`Can't parse time "${raw}". ${HELP}`);
    h = (h % 12) + (m[3] === "pm" ? 12 : 0);
  }
  if (h > 23 || min > 59) throw new Error(`Can't parse time "${raw}". ${HELP}`);
  return [h, min];
}

const at = (d: Date, days: number, h: number, min: number) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, min, 0, 0);

/** Parse human time input in local time. Callers store `.toISOString()`. */
export function parseWhen(input: string, now = new Date()): Date {
  const s = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^\d+\s*[mhdw]$/.test(s)) return new Date(now.getTime() + parseDuration(s) * 60_000);
  if (s === "eod") {
    const today = at(now, 0, 17, 0);
    return today > now ? today : at(now, 1, 17, 0);
  }
  const nbd = s.match(/^next business day(?: (.+))?$/);
  if (nbd) {
    const [h, min] = clock(nbd[1], input);
    for (let i = 1; ; i++) {
      const d = at(now, i, h, min);
      if (d.getDay() !== 0 && d.getDay() !== 6) return d;
    }
  }
  const word = s.match(/^([a-z]+)(?: (.+))?$/);
  if (word) {
    const [, name, time] = word;
    if (name === "tomorrow") return at(now, 1, ...clock(time, input));
    if (name === "today") return at(now, 0, ...clock(time, input));
    const wd = name!.length >= 3 ? WEEKDAYS.findIndex((d) => d.startsWith(name!)) : -1;
    if (wd >= 0) {
      const [h, min] = clock(time, input);
      for (let i = 0; i <= 7; i++) {
        const d = at(now, i, h, min);
        if (d.getDay() === wd && d > now) return d;
      }
    }
    throw new Error(`Can't parse time "${input}". ${HELP}`);
  }
  if (/^\d{4}-\d{2}-\d{2}t.*(z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(input.trim());
    if (!Number.isNaN(d.getTime())) return d;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/);
  if (m) {
    const [y, mo, d, hh = 0, mm = 0, ss = 0] = m.slice(1).map((x) => (x === undefined ? undefined : Number(x)));
    const local = new Date(y!, mo! - 1, d!, hh, mm, ss);
    if (local.getMonth() === mo! - 1 && local.getDate() === d && hh! < 24 && mm! < 60) return local;
  }
  throw new Error(`Can't parse time "${input}". ${HELP}`);
}

export const parseWhenIso = (input: string, now?: Date) => parseWhen(input, now).toISOString();
