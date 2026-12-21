#!/usr/bin/env bun
import { AGENTS, detectAgent } from "../src/agents/index.ts";
import { getTerminal } from "../src/terminal/index.ts";
import { getConfig } from "../src/config.ts";
import { loadConfig } from "../src/config-file.ts";
import { openDb, type Todo } from "../src/db.ts";
import { buildDigest, digestText } from "../src/digest.ts";
import { listEvents } from "../src/events.ts";
import { ACTIVITY_LIMIT, filterBoard, QUICK_KEYS } from "../src/filters.ts";
import { WORK_STATUSES, listColumns } from "../src/columns.ts";
import { myPr, rankNext } from "../src/next.ts";
import { addProject, deleteProject, fromCategory, listProjects, resolveProject, updateProject } from "../src/projects.ts";
import { normalizeTags } from "../src/tags.ts";
import { PRIORITIES, parsePriority, comparePriority } from "../src/priority.ts";
import { prContext, references } from "../src/links.ts";
import { prLabel, prSummary } from "../src/pr.ts";
import { trackedPrs } from "../src/github.ts";
import {
  DEFAULT_WAIT_REMIND, addTodo, moveTodo, attachSession, detachSession, getPrStatus, getTodo, listTodos, markDismissed, markDone,
  parseAutoClose, parseLink, parseLinks, parseRole, patchTodo, setAgentStatus, setWaiting, snoozeTodo, todoForSession,
} from "../src/store.ts";
import { parseDuration, parseWhenIso } from "../src/when.ts";

function usage(): never {
  console.error(`Usage:
  todos move <id> <column|work status> [--bottom]   (work statuses: ${WORK_STATUSES.join(", ")})
  todos columns
  todos add "title" [--column C] [--project P] [--tag T]... [--due WHEN] [--remind WHEN] [--every DURATION] [--link URL]... [--note "..."]
  todos start "title" [--project P] [--tag T]... [--due WHEN] [--remind WHEN] [--every DURATION] [--link URL]... [--note "..."] [--agent A] [--session ID]
      (always creates a new todo and links this session to it as orchestrator; use edit to retitle)
  todos attach <id> [--role worker|orchestrator] [--agent A] [--session ID]   (adds a link; keeps this session's other links)
  todos detach [id] [--agent A] [--session ID]   (removes the link to id; without id, the only link)
  (agent is detected from CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID or HERMES_SESSION_ID; otherwise pass --agent)
Agents: ${AGENTS.join(", ")}
  todos status [id] blocked|waiting|review|clear [--reason "..."]
  todos wait [id] "<who>" [--link URL]... [--remind WHEN]   (waiting on a reply; reminder defaults to ${DEFAULT_WAIT_REMIND})
  todos handoff [id] "<progress note>"
  (status, wait, and handoff use the todo linked to this session when id is omitted; with several links, pass the id)
  todos digest [--json]
  todos next [offset] [filters] [--json]   (skip offset matching cards in Next up; default 0)
  todos activity [filters] [--json]   (show matching notifications without marking them read)
  filters: [--project P]... [--tag T]... [--view V] [--search TEXT] [dependency filters]
  V: ${QUICK_KEYS.join(", ")}
  todos prs [--json]   (every PR open todos reference: state, unresolved, whose move, todo ids)
  todos mcp   (stdio MCP server)
  todos edit <id> [--title T] [--project P] [--tag T]... [--untag T]... [--due WHEN] [--remind WHEN] [--every DURATION|off] [--link URL]... [--unlink URL]... [--note "..."] [--auto-close pr|off]
  todos snooze <id> WHEN
  todos ls [--json] [--project P] [--tag T] [dependency filters] [--all]   (hides done and dismissed unless --all)
  add, start, edit: [--blocked-by ID]... [--blocks ID]...   (one link shows on both todos)
  add, start, edit: [--priority P]   (low, medium, high, urgent; default medium)
  ls, next, activity: [--priority P | --min-priority P]   (matches effective priority)
  edit: [--remove-blocked-by ID]... [--remove-blocks ID]...
  dependency filters: [--blocked | --unblocked] [--blocked-by ID] [--blocks ID]
      (blocked requires an unfinished prerequisite; ID filters match direct links even after completion)
  todos projects [--all]   (slug, name, color, open todos; --all shows archived)
  todos project add <slug> [--name N] [--color #rrggbb]   (color defaults to the next unused neon)
  todos project edit <slug> [--name N] [--color #rrggbb] [--archive|--unarchive]
  todos project rm <slug> [--to SLUG]   (its todos move to --to, default general)
  todos done <id>
  todos dismiss <id>
P: project slug or name. Projects: ${projectList()}
WHEN: 30m, 3h, 2d, 1w, tomorrow, tomorrow 2pm, next business day, fri 10am, eod, 2026-12-10 15:00 (local time; "" clears)
DURATION: 30m, 3h, 2d, 1w
LINK: URL or owner/repo#123; repeatable, appended and deduped; --link "" clears all; edit --unlink removes one`);
  process.exit(1);
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) fail(`Missing value for ${name}`);
  args.splice(i, 2);
  return v;
}

function takeAll(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let v; (v = takeFlag(args, name)) !== undefined; ) out.push(v);
  return out;
}

function takeBool(args: string[], name: string) {
  const i = args.indexOf(name);
  if (i !== -1) args.splice(i, 1);
  return i !== -1;
}

const projectList = () => listProjects(db).filter((p) => !p.archived).map((p) => p.id).join(", ");

/** --project, plus the hidden deprecated --category: feature and review become tags, anything else names a project. */
function projectFlags(args: string[]) {
  const raw = takeFlag(args, "--project");
  const legacy = fromCategory(takeFlag(args, "--category") ?? "");
  const ref = raw ?? legacy.project;
  return { project: ref ? guard(() => resolveProject(db, ref).id) : undefined, tags: legacy.tag ? [legacy.tag] : [] };
}

function guard<T>(f: () => T): T {
  try { return f(); } catch (e) { return fail((e as Error).message); }
}

function dt(raw: string | undefined) {
  if (raw === undefined) return undefined;
  return raw.trim() ? guard(() => parseWhenIso(raw)) : null;
}

function every(raw: string | undefined) {
  if (raw === undefined) return undefined;
  return ["", "off", "none"].includes(raw.trim()) ? null : guard(() => parseDuration(raw));
}

/** Repeatable --link values appended to `base`; an empty value clears everything before it. Undefined when no flag was given. */
function links(raw: string[], base: string[] = [], remove: string[] = []): string[] | undefined {
  if (!raw.length && !remove.length) return undefined;
  return guard(() => {
    let out = base;
    for (const v of raw) out = v.trim() ? parseLinks([...out, v]) : [];
    const gone = remove.map((u) => parseLink(u));
    return out.filter((u) => !gone.includes(u));
  });
}

function priorityFlag(args: string[], name = "--priority") {
  const value = takeFlag(args, name);
  if (args.includes(name)) fail(`Use ${name} only once`);
  return value === undefined ? undefined : guard(() => parsePriority(value));
}

function priorityFilter(args: string[]) {
  const exact = priorityFlag(args), min = priorityFlag(args, "--min-priority");
  if (exact && min) fail("Choose --priority or --min-priority");
  return exact ? [exact] : min ? PRIORITIES.filter((p) => comparePriority(p, min) <= 0) : [];
}

function priorityText(t: Todo) {
  const labels = getConfig().priorityLabels;
  if (t.effective_priority !== t.priority) return ` priority=${labels[t.effective_priority]} (inherited, set to ${labels[t.priority]})`;
  return t.priority === "medium" ? "" : ` priority=${labels[t.priority]}`;
}

function dependencyFlags(args: string[]) {
  return { blocked_by: takeAll(args, "--blocked-by"), blocks: takeAll(args, "--blocks") };
}

function dependencyFilter(args: string[]) {
  const blocked = takeBool(args, "--blocked"), unblocked = takeBool(args, "--unblocked");
  if (blocked && unblocked) fail("Choose --blocked or --unblocked");
  const by = takeFlag(args, "--blocked-by"), target = takeFlag(args, "--blocks");
  return (t: Todo) => (!blocked || t.is_blocked)
    && (!unblocked || (!t.is_blocked && t.status !== "done" && t.status !== "dismissed"))
    && (by === undefined || t.blocked_by.includes(by))
    && (target === undefined || t.blocks.includes(target));
}

/** Flags shared by add, start, and edit. */
function timing(args: string[]) {
  const tm = {
    due: dt(takeFlag(args, "--due")),
    remind: dt(takeFlag(args, "--remind")),
    every: every(takeFlag(args, "--every")),
    links: takeAll(args, "--link"),
  };
  // --every alone starts the cycle one interval from now.
  if (tm.every && tm.remind === undefined) tm.remind = new Date(Date.now() + tm.every * 60_000).toISOString();
  return tm;
}

function currentSession(args: string[]) {
  try {
    const { agent, session_id } = detectAgent(process.env, takeFlag(args, "--agent"), takeFlag(args, "--session"));
    return { agent, session_id, cwd: process.cwd(), pane_id: getTerminal().paneFromEnv(process.env)?.id ?? null };
  } catch (e) { return fail((e as Error).message); }
}

/** Positional args with an optional leading todo id; without it, the todo linked to this session. */
function target(args: string[], want: number) {
  const agent = takeFlag(args, "--agent"), session = takeFlag(args, "--session");
  let by: string | null = null;
  try { by = detectAgent(process.env, agent, session).agent; } catch {}
  if (args.length === want + 1) return { id: args.shift()!, rest: args, by };
  if (args.length !== want) usage();
  const pane = getTerminal().paneFromEnv(process.env)?.id ?? null;
  return { id: guard(() => todoForSession(db, process.env, agent, session, pane)), rest: args, by };
}

function applyTiming(patch: Parameters<typeof patchTodo>[2], tm: ReturnType<typeof timing>) {
  if (tm.due !== undefined) patch.due_at = tm.due;
  if (tm.remind !== undefined) patch.remind_at = tm.remind;
  if (tm.every !== undefined) patch.remind_every_minutes = tm.every;
}

const argv = process.argv.slice(2);
const cmd = argv.shift();
loadConfig();
const db = openDb();
if (!cmd) usage();

if (cmd === "add") {
  const priority = priorityFlag(argv);
  const dependencies = dependencyFlags(argv);
  const tm = timing(argv);
  const note = takeFlag(argv, "--note");
  const pf = projectFlags(argv);
  const tags = [...takeAll(argv, "--tag"), ...pf.tags];
  const column = takeFlag(argv, "--column");
  const title = argv.join(" ").trim();
  if (!title) usage();
  console.log(
    guard(() => addTodo(db, {
      title, notes: note ?? null, due_at: tm.due ?? null, remind_at: tm.remind ?? null,
      remind_every_minutes: tm.every ?? null, links: links(tm.links),
      source: "manual", status: "open", project: pf.project, tags, column, dependencies, priority,
    })).id,
  );
} else if (cmd === "move") {
  const bottom = takeBool(argv, "--bottom");
  const [id, ...rest] = argv;
  if (!id || !rest.length) usage();
  const ref = rest.join(" ");
  const index = bottom ? Number.MAX_SAFE_INTEGER : 0;
  const todo = guard(() => moveTodo(db, id, ref, index));
  if (!todo) fail(`Not found: ${id}`);
  console.log(`${todo.id} ${listColumns(db).find((c) => c.id === todo.column_id)?.name} (${todo.work_status})`);
} else if (cmd === "columns") {
  const counts = new Map<string, number>();
  for (const t of listTodos(db)) counts.set(t.column_id ?? "", (counts.get(t.column_id ?? "") ?? 0) + 1);
  for (const c of listColumns(db)) console.log(`${c.name}  (${c.type})  ${counts.get(c.id) ?? 0}${c.collapsed ? "  folded" : ""}`);
} else if (cmd === "ls") {
  const json = takeBool(argv, "--json");
  const all = takeBool(argv, "--all");
  const priorities = priorityFilter(argv);
  const matchesDependencies = dependencyFilter(argv);
  const pf = projectFlags(argv);
  const tags = [takeFlag(argv, "--tag")?.trim().toLowerCase(), ...pf.tags].filter(Boolean) as string[];
  if (argv.length) usage();
  const board = listTodos(db);
  const todos = board.filter(
    (t) =>
      matchesDependencies(t) &&
      (!priorities.length || priorities.includes(t.effective_priority)) &&
      (all || (t.status !== "done" && t.status !== "dismissed")) &&
      (!pf.project || t.project === pf.project) &&
      tags.every((g) => t.tags.includes(g)),
  );
  const cfg = getConfig().links;
  const cols = new Map(listColumns(db).map((c) => [c.id, c.name]));
  if (json) console.log(JSON.stringify(todos, null, 2));
  else {
    const closed = new Set(board.filter((t) => t.status === "done" || t.status === "dismissed").map((t) => t.id));
    const ids = (list: string[]) => list.map((id) => closed.has(id) ? `${id}(closed)` : id).join(",");
    for (const t of todos) {
      const due = t.due_at ? ` due=${t.due_at}` : "";
      const rem = t.remind_at && !t.reminded_at ? ` remind=${t.remind_at}` : "";
      const sess = t.sessions.length ? ` sessions=${t.sessions.length}` : "";
      const tags = t.tags.length ? ` ${t.tags.map((x) => `#${x}`).join(" ")}` : "";
      const st = t.agent_status ? ` ${t.agent_status}${t.waiting_on ? `=${t.waiting_on}` : ""}` : "";
      const refs = references([t.title, t.notes, t.handoff, t.status_reason, t.waiting_on, ...t.links], cfg, prContext(t, cfg)).map((r) => ` ${r.href}`).join("");
      const prs = t.prs.map((p) => `  ${prSummary(p, cfg)}`).join("");
      const by = t.blocked_by.length ? ` blocked-by=${ids(t.blocked_by)}` : "";
      const blocks = t.blocks.length ? ` blocks=${ids(t.blocks)}` : "";
      console.log(`${t.id}  [${cols.get(t.column_id ?? "") ?? t.status}]  (${t.project})  ${t.title}${tags}${priorityText(t)}${st}${by}${blocks}${due}${rem}${sess}${t.stale ? " stale" : ""}${refs}${prs}`);
    }
  }
} else if (cmd === "done" || cmd === "dismiss") {
  const id = argv[0];
  if (!id) usage();
  const todo = cmd === "done" ? markDone(db, id) : markDismissed(db, id);
  if (!todo) fail(`Not found: ${id}`);
  console.log(todo.id);
} else if (cmd === "edit") {
  const id = argv.shift();
  if (!id || id.startsWith("--")) usage();
  const existing = getTodo(db, id);
  if (!existing) fail(`Not found: ${id}`);
  const title = takeFlag(argv, "--title");
  const pf = projectFlags(argv);
  const add = [...takeAll(argv, "--tag"), ...pf.tags];
  const remove = normalizeTags(takeAll(argv, "--untag"));
  const tm = timing(argv);
  const unlink = takeAll(argv, "--unlink");
  const note = takeFlag(argv, "--note");
  const autoClose = takeFlag(argv, "--auto-close");
  const priority = priorityFlag(argv);
  const dependencies = {
    ...dependencyFlags(argv),
    remove_blocked_by: takeAll(argv, "--remove-blocked-by"),
    remove_blocks: takeAll(argv, "--remove-blocks"),
  };
  if (argv.length) usage();
  const patch: Parameters<typeof patchTodo>[2] = { dependencies };
  if (priority) patch.priority = priority;
  if (title !== undefined) patch.title = title.trim() || fail("Empty title");
  if (pf.project) patch.project = pf.project;
  if (add.length || remove.length) {
    patch.tags = normalizeTags([...existing.tags, ...add]).filter((t) => !remove.includes(t));
  }
  applyTiming(patch, tm);
  const next = links(tm.links, existing.links, unlink);
  if (next) patch.links = next;
  if (note !== undefined) patch.notes = note;
  if (autoClose !== undefined) patch.auto_close = guard(() => parseAutoClose(autoClose));
  console.log(guard(() => patchTodo(db, id, patch))!.id);
} else if (cmd === "snooze") {
  const id = argv.shift();
  const raw = argv.join(" ");
  if (!id || !raw.trim()) usage();
  const todo = snoozeTodo(db, id, guard(() => parseWhenIso(raw)));
  if (!todo) fail(`Not found: ${id}`);
  console.log(`${todo.id} remind=${todo.remind_at}`);
} else if (cmd === "attach" || cmd === "detach") {
  const role = takeFlag(argv, "--role");
  const sess = { ...currentSession(argv), role: role === undefined ? undefined : guard(() => parseRole(role)) };
  if (cmd === "detach") {
    const id = argv[0];
    if (!guard(() => detachSession(db, sess, id))) fail(id ? `This session is not linked to ${id}.` : "This session is not linked to a todo.");
    console.log("detached");
  } else {
    const id = argv[0];
    if (!id) usage();
    if (!getTodo(db, id)) fail(`Not found: ${id}`);
    attachSession(db, id, sess);
    console.log(id);
  }
} else if (cmd === "start") {
  const priority = priorityFlag(argv);
  const dependencies = dependencyFlags(argv);
  const pf = projectFlags(argv);
  const tags = [...takeAll(argv, "--tag"), ...pf.tags];
  const note = takeFlag(argv, "--note");
  const tm = timing(argv);
  const sess = currentSession(argv);
  const title = argv.join(" ").trim();
  if (!title) usage();
  const todo = guard(() => addTodo(db, {
    title, notes: note ?? null, status: "in_progress", source: "claude", project: pf.project, tags, dependencies, priority,
    due_at: tm.due ?? null, remind_at: tm.remind ?? null, remind_every_minutes: tm.every ?? null, links: links(tm.links),
  }));
  attachSession(db, todo.id, { ...sess, role: "orchestrator" });
  console.log(todo.id);
} else if (cmd === "status") {
  const reason = takeFlag(argv, "--reason");
  const { id, rest, by } = target(argv, 1);
  const todo = guard(() => setAgentStatus(db, id, rest[0]!, { reason, by }));
  if (!todo) fail(`Not found: ${id}`);
  console.log(`${todo.id} ${todo.agent_status ?? "clear"}`);
} else if (cmd === "wait") {
  const urls = takeAll(argv, "--link");
  const remind = dt(takeFlag(argv, "--remind") ?? DEFAULT_WAIT_REMIND) ?? fail("--remind needs a time");
  const { id, rest, by } = target(argv, 1);
  const todo = guard(() => setWaiting(db, id, rest[0]!, { links: links(urls, getTodo(db, id)?.links), remind_at: remind, by }));
  if (!todo) fail(`Not found: ${id}`);
  console.log(`${todo.id} waiting on ${todo.waiting_on} remind=${todo.remind_at}`);
} else if (cmd === "handoff") {
  const { id, rest } = target(argv, 1);
  if (!rest[0]!.trim()) fail("Empty handoff");
  const todo = patchTodo(db, id, { handoff: rest[0]! });
  if (!todo) fail(`Not found: ${id}`);
  console.log(todo.id);
} else if (cmd === "digest") {
  const json = takeBool(argv, "--json");
  const d = buildDigest(listTodos(db), `http://127.0.0.1:${process.env.PORT ?? 4747}`, getConfig().links);
  console.log(json ? JSON.stringify(d, null, 2) : digestText(d));
} else if (cmd === "next" || cmd === "activity" || cmd === "notifications") {
  const projects = takeAll(argv, "--project").map((ref) => guard(() => resolveProject(db, ref).id));
  const tags = normalizeTags(takeAll(argv, "--tag"));
  const quick = takeFlag(argv, "--view") ?? "all";
  if (!QUICK_KEYS.some((key) => key === quick)) fail(`Unknown view "${quick}". Use ${QUICK_KEYS.join(", ")}.`);
  const search = takeFlag(argv, "--search") ?? "";
  const priorities = priorityFilter(argv);
  const matchesDependencies = dependencyFilter(argv);
  const json = takeBool(argv, "--json");
  if (argv.length > (cmd === "next" ? 1 : 0)) usage();
  const columns = listColumns(db);
  const board = filterBoard(listTodos(db).filter(matchesDependencies), listEvents(db), columns, listProjects(db), { projects, tags, quick, priorities }, search);
  if (cmd !== "next") {
    const activity = board.events.slice(0, ACTIVITY_LIMIT);
    if (json) console.log(JSON.stringify(activity, null, 2));
    else if (!activity.length) console.log("No activity yet.");
    else for (const e of activity) console.log(`${e.todo_id}  ${e.read_at ? "" : "[unread] "}${e.kind} · ${e.title}${e.detail ? " · " + e.detail : ""}`);
    process.exit(0);
  }
  const raw = argv[0] ?? "0";
  const offset = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(offset)) fail("Offset must be a non-negative integer.");
  const next = rankNext(board.todos, columns, board.events)[offset];
  if (!next) console.log(json ? "null" : offset === 0 ? "Nothing pressing." : `No Next up item at offset ${offset}.`);
  else {
    const { t, reason } = next;
    const pr = reason === "your move" ? myPr(t) : null;
    const detail = pr?.turn_reason ?? t.status_reason ?? t.handoff;
    const links = [...new Set([...t.links, ...(pr ? [pr.url] : [])])];
    const url = `http://127.0.0.1:${process.env.PORT ?? 4747}/#${t.id}`;
    if (json) console.log(JSON.stringify({ id: t.id, title: t.title, project: t.project, priority: t.priority,
      effective_priority: t.effective_priority, reason, detail, links, url }, null, 2));
    else {
      console.log(`${t.id}  ${t.title} · ${reason}${priorityText(t)}`);
      if (detail) console.log(detail);
      console.log([url, ...links].join(" · "));
    }
  }
} else if (cmd === "prs") {
  const json = takeBool(argv, "--json");
  const cfg = getConfig().links;
  const rows = [...trackedPrs(db, cfg).values()].map(({ ref, todoIds }) => ({ key: ref.key, url: ref.url, todos: todoIds, status: getPrStatus(db, ref.key) }));
  if (json) console.log(JSON.stringify(rows.map((r) => ({ ...r.status, key: r.key, url: r.url, todos: r.todos })), null, 2));
  else if (!rows.length) console.log("No open todo references a PR.");
  else {
    for (const { url, todos: ids, status: p } of rows) {
      if (!p) { console.log(`${prLabel({ url }, cfg)}  not checked yet  todos=${ids.join(",")}`); continue; }
      console.log(`${prSummary(p, cfg)}  todos=${ids.join(",")}`);
    }
  }
} else if (cmd === "projects") {
  const all = takeBool(argv, "--all");
  const open = new Map<string, number>();
  for (const t of listTodos(db)) if (t.status === "open" || t.status === "in_progress") open.set(t.project, (open.get(t.project) ?? 0) + 1);
  for (const p of listProjects(db)) {
    if (p.archived && !all) continue;
    console.log(`${p.id}  ${p.name}  ${p.color}  ${open.get(p.id) ?? 0}${p.archived ? "  archived" : ""}`);
  }
} else if (cmd === "project") {
  const sub = argv.shift();
  if (sub === "add") {
    const name = takeFlag(argv, "--name"), color = takeFlag(argv, "--color");
    if (argv.length !== 1) usage();
    const p = guard(() => addProject(db, { id: argv[0], name, color }));
    console.log(`${p.id}  ${p.name}  ${p.color}`);
  } else if (sub === "edit") {
    const name = takeFlag(argv, "--name"), color = takeFlag(argv, "--color");
    const archive = takeBool(argv, "--archive"), unarchive = takeBool(argv, "--unarchive");
    if (argv.length !== 1 || (archive && unarchive)) usage();
    const id = guard(() => resolveProject(db, argv[0]!).id);
    const p = guard(() => updateProject(db, id, { name, color, archived: archive ? true : unarchive ? false : undefined }))!;
    console.log(`${p.id}  ${p.name}  ${p.color}${p.archived ? "  archived" : ""}`);
  } else if (sub === "rm") {
    const to = takeFlag(argv, "--to");
    if (argv.length !== 1) usage();
    const id = guard(() => resolveProject(db, argv[0]!).id);
    guard(() => deleteProject(db, id, to));
    console.log(`deleted ${id}`);
  } else usage();
} else if (cmd === "mcp") {
  db.close();
  await (await import("../src/mcp.ts")).runMcp();
} else usage();
