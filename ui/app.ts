import { DEFAULT_LINK_CONFIG, type LinkConfig, normalizeConfig } from "../src/config.ts";
import type { Dependencies } from "../src/dependencies.ts";
import { DEFAULT_LABELS, PRIORITIES, type Priority } from "../src/priority.ts";
import { ACTIVITY_LIMIT, filterBoard, type QuickKey, type View } from "../src/filters.ts";
import { describeUrl, linkify, openUrl, prContext, references } from "../src/links.ts";
import { byBoardPosition, myPr, rankNext, waitedSince, type NextReason } from "../src/next.ts";
import { type PrRow, parsePrUrl, prLabel, prParts, todoTurn } from "../src/pr.ts";
import { setKnownProjects } from "../src/project-match.ts";
import { parseQuickAdd } from "../src/quickadd.ts";

// ---------- types ----------

type Status = "open" | "in_progress" | "done" | "dismissed";
type Session = {
  id: number; agent: string; session_id: string | null; cwd: string | null;
  pane_id?: string | null; pane_closed: number; last_seen_at: string; role?: "orchestrator" | "worker";
};
type AgentInfo = { id: string; label: string; icon: string; desktop?: string };
type TerminalInfo = { id: string; label: string; available: boolean; missing: string };
type Todo = Dependencies & {
  priority: Priority;
  id: string; title: string; notes: string | null; status: Status;
  due_at: string | null; remind_at: string | null; reminded_at: string | null;
  created_at: string; updated_at: string; completed_at: string | null; last_activity_at: string | null;
  project: string; tags: string[]; link: string | null; links?: string[]; remind_every_minutes: number | null;
  sessions: Session[];
  agent_status?: "blocked" | "waiting_on_reply" | "needs_review" | null;
  status_reason?: string | null; status_by?: string | null; status_at?: string | null; waiting_on?: string | null;
  handoff?: string | null; handoff_at?: string | null; pr_state?: "open" | "merged" | "closed" | null;
  pr_checked_at?: string | null; auto_close?: "pr" | null; stale?: boolean;
  prs?: PrRow[]; pr_turn?: "me" | "them" | null; live_session?: boolean;
  column_id: string | null; position: number | null; work_status?: string | null;
};
type Column = { id: string; name: string; type: string; position: number; collapsed: boolean };
type Project = { id: string; name: string; color: string; position: number; archived: boolean };
type Ev = {
  id: number; todo_id: string; kind: string; title: string; detail: string | null; by: string | null;
  created_at: string; read_at: string | null;
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const captureEl = $<HTMLInputElement>("capture");
const previewEl = $("preview");
const searchEl = $<HTMLInputElement>("search");
const countColumnsSummary = $("count-columns-summary");
const countColumnsEl = $("count-columns-options");
const filtersEl = $("filters");
const boardEl = $("board");
const nextEl = $("next");
const eventsEl = $("events");
const readAllEl = $("read-all");
const wsEl = $("workspace");
const winLayer = $("windows");
const zoneEl = $("dropzone");
const flyingEl = $("flying");
const toastEl = $("toast");

// ---------- motion ----------

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const motionOn = () => !reduced.matches;

/** A damped spring sampled into a CSS linear() curve: a little overshoot, then it settles. */
function spring(stiffness: number, damping: number) {
  const w0 = Math.sqrt(stiffness), zeta = damping / (2 * w0), wd = w0 * Math.sqrt(1 - zeta * zeta);
  const x = (t: number) => 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t));
  let end = 0;
  for (let t = 0; t < 3; t += 1 / 240) if (Math.abs(x(t) - 1) > 0.002) end = t;
  const pts = Array.from({ length: 49 }, (_, i) => (i === 48 ? 1 : +x((end * i) / 48).toFixed(4)));
  const ok = CSS.supports("transition-timing-function", "linear(0, 1)");
  return { easing: ok ? `linear(${pts.join(", ")})` : "cubic-bezier(.34, 1.3, .64, 1)", ms: Math.round(end * 1000) };
}
const MOVE = spring(240, 23);
const SETTLE = spring(170, 19);
const EASE = "cubic-bezier(.2, .8, .2, 1)";
document.documentElement.style.setProperty("--spring", SETTLE.easing);
document.documentElement.style.setProperty("--spring-ms", `${SETTLE.ms}ms`);

const ENTER: Keyframe[] = [{ transform: "translateY(10px) scale(.96)" }, { transform: "none" }];
const running = new WeakMap<Element, Animation>();
const fades = new WeakMap<Element, Animation>();
const ghosts = new WeakMap<Element, HTMLElement>();

// Read both values before any DOM changes or animation cancellations.
function snapshot(el: HTMLElement) {
  return { rect: el.getBoundingClientRect(), opacity: getComputedStyle(el).opacity };
}

function enter(el: HTMLElement, delay: number) {
  const ghost = ghosts.get(el);
  const opacity = ghost?.isConnected ? getComputedStyle(ghost).opacity : "0";
  ghost?.remove();
  // Let CSS supply the current rank at the end. The movement spring overshoots, so fade separately.
  fades.set(el, el.animate([{ opacity }, {}], { duration: 240, delay, easing: "ease-out", fill: "backwards" }));
  running.set(el, el.animate(ENTER, { duration: SETTLE.ms, delay, easing: SETTLE.easing, fill: "backwards" }));
}

/** Fade a copy of `el` out from where it was, so its old place can close up underneath. */
function ghostOut(el: HTMLElement, { rect: r, opacity }: ReturnType<typeof snapshot>, ms = 170) {
  fades.get(el)?.cancel();
  if (!r.height || Number(opacity) === 0) return;
  const g = el.cloneNode(true) as HTMLElement;
  g.removeAttribute("id");
  g.removeAttribute("data-revealed");
  g.classList.remove("sel");
  Object.assign(g.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  flyingEl.append(g);
  ghosts.set(el, g);
  const cleanup = () => {
    g.remove();
    if (ghosts.get(el) === g) ghosts.delete(el);
  };
  g.animate([{ opacity, transform: "none" }, { opacity: 0, transform: "translateY(-6px) scale(.94)" }],
    { duration: ms, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }).finished.then(cleanup, cleanup);
}

/** Keyed list reconcile for the side panes: leavers fade out in place, stayers glide, newcomers drop in. */
function reconcile(container: HTMLElement, next: HTMLElement[]) {
  const animate = motionOn() && container.isConnected;
  const prev = [...container.children] as HTMLElement[];
  const keep = new Set(next);
  const first = new Map<HTMLElement, ReturnType<typeof snapshot>>();
  if (animate) for (const el of prev) first.set(el, snapshot(el));
  for (const el of prev) {
    if (keep.has(el)) continue;
    const r = first.get(el);
    if (r) ghostOut(el, r, 140);
    el.remove();
  }
  for (const el of prev) running.get(el)?.cancel();
  for (let i = next.length - 1; i >= 0; i--) {
    const el = next[i]!, ref = next[i + 1] ?? null;
    if (el.parentNode !== container || el.nextElementSibling !== ref) container.insertBefore(el, ref);
  }
  if (!animate) return;
  let n = 0;
  for (const el of next) {
    const a = first.get(el)?.rect;
    if (!a) { enter(el, Math.min(n++ * 22, 200)); continue; }
    const b = el.getBoundingClientRect();
    const dx = a.left - b.left, dy = a.top - b.top;
    if (Math.abs(dx) > .5 || Math.abs(dy) > .5) {
      running.set(el, el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: MOVE.ms, easing: MOVE.easing }));
    }
  }
}

// ---------- state ----------

let todos: Todo[] = [];
let columns: Column[] = [];
let projects: Project[] = [];
let events: Ev[] = [];
let loaded = false;
let firstPaint = true;
let search = "";
let selectedId: string | null = null;
let sidebarHoverId: string | null = null;
let linkCfg: LinkConfig = DEFAULT_LINK_CONFIG;
let labels = DEFAULT_LABELS;
let cfgRev = 0;
let agents: AgentInfo[] = [];
let term: TerminalInfo = { id: "", label: "", available: true, missing: "" };
let github: { available: boolean; hint?: string } = { available: true };
let frame = 0;
let view = loadView();
let board = filterBoard(todos, events, columns, projects, view, search);
const cardNodes = new Map<string, HTMLElement>();
const colNodes = new Map<string, HTMLElement>();
const NEON = ["#ff3df2", "#e8ff3a", "#a66bff", "#ff5f7e", "#5cffd6", "#6b9bff"];
const WORK_TYPES: [string, string][] = [
  ["backlog", "Backlog"], ["todo", "Todo"], ["in_progress", "In progress"], ["waiting", "Waiting"],
  ["in_review", "In review"], ["done", "Done"], ["canceled", "Canceled"],
];
const SHOW_MAX = 60;
const DEFAULT_COUNT_TYPES = new Set(["todo", "in_progress", "waiting"]);
const COUNT_COLUMNS_KEY = "todos.countColumns";
const countColumnOverrides = loadCountColumns();

function emptyView(): View { return { quick: "all", projects: [], tags: [] }; }
function loadView(): View {
  // Older saves kept categories in `cats`; on-call and general carry over as projects.
  try {
    const { cats, ...v } = JSON.parse(localStorage.getItem("todos.board") || "{}");
    return { ...emptyView(), ...(Array.isArray(cats) ? { projects: cats } : {}), ...v };
  } catch { return emptyView(); }
}
const saveView = () => localStorage.setItem("todos.board", JSON.stringify(view));

function loadCountColumns(): Map<string, boolean> {
  try { return new Map(JSON.parse(localStorage.getItem(COUNT_COLUMNS_KEY) ?? "[]")); }
  catch { return new Map(); }
}

// ---------- formatting ----------

const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);
const live = (t: Todo) => t.status === "open" || t.status === "in_progress";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const everyText = (min: number) => (min % 1440 === 0 ? `${min / 1440}d` : min % 60 === 0 ? `${min / 60}h` : `${min}m`);
const linksOf = (t: Todo) => t.links ?? (t.link ? [t.link] : []);
const contextOf = (t: Todo) => prContext({ ...t, links: linksOf(t) }, linkCfg);
const colOf = (t: Todo) => columns.find((c) => c.id === t.column_id) ?? null;
const typeOf = (t: Todo) => colOf(t)?.type ?? null;
const todoById = (id: string) => todos.find((t) => t.id === id) ?? null;

function tagColor(tag: string) {
  let h = 0;
  for (const ch of tag) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return NEON[h % NEON.length]!;
}
function span(abs: number) {
  const mins = Math.round(abs / 60_000), hours = Math.round(abs / 3_600_000), days = Math.round(abs / 86_400_000);
  return mins < 1 ? "now" : mins < 60 ? `${mins}m` : hours < 48 ? `${hours}h` : `${days}d`;
}
function rel(iso: string | null | undefined): string {
  const t = ms(iso);
  if (Number.isNaN(t)) return "";
  const diff = t - Date.now(), unit = span(Math.abs(diff));
  return unit === "now" ? "now" : diff >= 0 ? `in ${unit}` : `${unit} ago`;
}
const since = (iso: string | null | undefined) => (iso ? span(Math.max(0, Date.now() - ms(iso))) : "");
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function shortWhen(iso: string) {
  const d = new Date(iso);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  const day = days === 0 ? "today" : days === 1 ? "tomorrow" : days > 1 && days < 7
    ? d.toLocaleDateString(undefined, { weekday: "short" }) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${day} ${clock(iso)}`;
}
function toLocalInput(iso: string | null) {
  const t = ms(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The href is the desktop deep link when openIn is app; the https URL stays in data-web for Cmd/Ctrl-click. */
const refA = (r: { href: string; label: string; kind: string }, cls = "ref", tabbable = false) => {
  const open = openUrl(r.href, linkCfg);
  const app = open !== r.href ? ` data-web="${esc(r.href)}" title="Cmd/Ctrl-click opens ${esc(r.href)}"` : "";
  return `<a class="${cls} k-${r.kind}" href="${esc(open)}"${app} target="_blank" rel="noopener noreferrer"${tabbable ? "" : ' tabindex="-1"'}>${vico(r.kind)}${esc(r.label)}</a>`;
};
const linked = (text: string | null | undefined, links: string[], { tabbable = false, pill = false } = {}) =>
  linkify(text ?? "", linkCfg, links).map((s) => (s.ref ? refA(s.ref, pill ? "ref pill" : "ref", tabbable) : esc(s.text))).join("");

// ---------- agents and link kinds ----------

/** Agents come from /api/config; a stored agent that is no longer registered keeps its raw id and this icon. */
const GENERIC_AGENT = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M5 7l2 1.5L5 10M8.5 10.5H11"/></svg>`;
const agentOf = (id: string): AgentInfo => agents.find((a) => a.id === id) ?? { id, label: id, icon: GENERIC_AGENT };
const shortCwd = (cwd: string | null) => (cwd ?? "").replace(/^\/(?:Users|home)\/[^/]+/, "~");
const desktopFor = (s: Session) => s.session_id && agentOf(s.agent).desktop;
const canOpen = (s: Session) => term.available || !!desktopFor(s);
const paneHint = (s: Session) => term.available && s.pane_id && !s.pane_closed ? "pane" : desktopFor(s) ? "desktop" : s.pane_closed ? "pane closed" : "resume";
const sessionTip = (s: Session) => `${agentOf(s.agent).label}${s.cwd ? ` · ${shortCwd(s.cwd)}` : ""}`;

/** Vendor marks from Simple Icons (CC0), drawn in the link's color. Plain URLs and unknown hosts get none. */
const mark = (d: string) => `<svg class="vico" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
const VENDOR_ICON: Record<string, string> = {
  slack: mark("M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"),
  linear: mark("M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"),
  notion: mark("M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"),
  github: mark("M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"),
};
const vico = (kind: string) => VENDOR_ICON[kind] ?? "";
const KIND_ORDER = ["slack", "linear", "github", "notion", "url"];

// ---------- PR status ----------

const glyph = (cls: string, body: string) =>
  `<svg class="pg ${cls}" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const PR_GLYPH = {
  merged: glyph("g-merged", `<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="8" r="1.6"/><path d="M4.5 5.1v5.8M4.9 5c.7 2.1 2.6 3 5 3"/>`),
  comment: glyph("g-comment", `<path d="M2.5 3.5h11v7.5H8l-3.5 2.5V11h-2z"/>`),
};

/** Tooltip text: the status words, then whose move it is. */
function prTip(p: PrRow) {
  const turn = p.turn && p.turn_reason ? ` · ${p.turn === "me" ? "your move" : "their move"}: ${p.turn_reason}` : "";
  return `${prLabel(p, linkCfg)} · ${prParts(p).join(" · ")}${turn}`;
}

/** After a PR pill: the state (none for Open) and the unresolved thread count. */
function prCluster(p: PrRow) {
  const open = p.state === "OPEN";
  const parts = [
    p.state === "MERGED" ? PR_GLYPH.merged : p.state === "CLOSED" ? `<span class="pclosed card-text">closed</span>` : p.draft ? `<span class="pdraft card-text">draft</span>` : "",
    open && p.unresolved > 0 ? `<span class="pcount">${PR_GLYPH.comment}${cardText(String(p.unresolved))}</span>` : "",
  ].join("");
  return parts ? `<span class="prc" title="${esc(prTip(p))}">${parts}</span>` : "";
}

const prFor = (t: Todo, href: string) => {
  const key = parsePrUrl(href)?.key;
  return key ? t.prs?.find((p) => p.key === key) ?? null : null;
};

/** One icon per linked session, at most three, then +n. */
function agentIcons(t: Todo) {
  const n = t.sessions.length;
  if (!n) return "";
  const icons = t.sessions.slice(0, 3).map((s) => `<span class="aico" title="${esc(sessionTip(s))}">${agentOf(s.agent).icon}</span>`).join("");
  return `<span class="agents">${icons}${n > 3 ? `<span class="more-n">+${n - 3}</span>` : ""}</span>`;
}

function sidebarLink(e: MouseEvent) {
  const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
  const id = link?.closest<HTMLElement>(".right .item[data-todo]")?.dataset.todo;
  if (id && todoById(id)) reveal(id);
  return link;
}

document.addEventListener("auxclick", (e) => {
  if (e.button === 1) sidebarLink(e);
}, true);
document.addEventListener("click", (e) => {
  const a = sidebarLink(e);
  if (!a?.dataset.web || !(e.metaKey || e.ctrlKey)) return;
  e.preventDefault();
  e.stopPropagation();
  const web = document.createElement("a");
  Object.assign(web, { href: a.dataset.web, target: "_blank", rel: "noopener noreferrer" });
  web.click();
}, true);

const isOverdue = (t: Todo) => live(t) && ms(t.due_at) < Date.now();
const unreadFor = (id: string) => events.some((e) => e.todo_id === id && !e.read_at);

const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

/** 0 (calm) to 4 (act now); sets how saturated a card shows its project color. Closed cards use none. */
function urgency(t: Todo): number {
  return live(t) ? Math.max(baseUrgency(t), prUrgency(t)) : 0;
}

/** PRs raise a card, never lower it: my move, or my own open PR with unresolved threads. A draft adds nothing. */
function prUrgency(t: Todo): number {
  const open = (t.prs ?? []).filter((p) => p.state === "OPEN" && p.via !== "notes");
  if (open.some((p) => p.viewer_is_author && !p.draft && p.unresolved > 0)) return 3;
  return 0;
}

function baseUrgency(t: Todo): number {
  const due = ms(t.due_at) - Date.now(), type = typeOf(t);
  if (isOverdue(t) || t.agent_status === "blocked" || board.reminders.has(t.id)) return 4;
  if (due < 24 * 3_600_000 || t.agent_status === "needs_review") return 3;
  if (due < 72 * 3_600_000) return 2;
  if (t.stale || !type || type === "backlog") return 0;
  return type === "in_progress" ? 2 : 1;
}

const projectStyle = document.head.appendChild(document.createElement("style"));
/** Project colors come from /api/projects and the projects SSE event, as .p-<slug> { --c } rules. */
function setProjects(list: Project[]) {
  projects = list;
  setKnownProjects(list.filter((p) => !p.archived));
  const css = list.map((p) => `.p-${p.id} { --c: ${p.color}; }`).join("\n");
  if (projectStyle.textContent !== css) projectStyle.textContent = css;
  filtersEl.dataset.v = "";
}

function whenFor(t: Todo): { text: string; urgent: boolean } {
  if (!live(t)) return { text: rel(t.completed_at), urgent: false };
  if (t.due_at) return { text: `due ${rel(t.due_at)}`, urgent: isOverdue(t) };
  if (t.remind_at && !t.reminded_at) return { text: `remind ${rel(t.remind_at)}`, urgent: false };
  if (t.remind_every_minutes) return { text: `every ${everyText(t.remind_every_minutes)}`, urgent: false };
  return { text: since(t.created_at), urgent: false };
}

function metaFor(t: Todo): { html: string; cls: string } | null {
  if (!live(t)) return null;
  const turn = todoTurn(t.prs ?? []);
  if (turn.turn === "me" && turn.reason && turn.pr) {
    return { html: `${esc(prLabel(turn.pr, linkCfg))} · ${esc(turn.reason)}`, cls: "sig-review" };
  }
  const reason = t.status_reason ? ` · ${linked(t.status_reason, contextOf(t))}` : "";
  if (t.agent_status === "blocked") return { html: `blocked${reason}`, cls: "sig-blocked" };
  if (t.agent_status === "needs_review") return { html: `needs review${reason}`, cls: "sig-review" };
  if (t.agent_status === "waiting_on_reply") return { html: `waiting on ${t.waiting_on ? linked(t.waiting_on, contextOf(t)) : "reply"} · ${since(t.status_at)}`, cls: "sig-waiting" };
  if (t.pr_state === "merged") return { html: "merged · done?", cls: "merged" };
  if (t.pr_state === "closed") return { html: "PR closed", cls: "" };
  if (turn.turn === "them" && turn.reason && typeOf(t) === "waiting") return { html: esc(turn.reason), cls: "merged" };
  if (t.stale) return { html: "quiet for a day", cls: "quiet" };
  return null;
}

// ---------- api ----------

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const fail = (e: unknown) => flash(e instanceof Error ? e.message : String(e), true);
const post = (path: string, body?: unknown) => api(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const patchTodo = (id: string, body: unknown) => api(`/api/todos/${id}`, { method: "PATCH", body: JSON.stringify(body) });
const patchCol = (id: string, body: unknown) => api(`/api/columns/${id}`, { method: "PATCH", body: JSON.stringify(body) });

let toastTimer = 0;
function flash(msg: string, err = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle("err", err);
  if (toastEl.hidden) {
    toastEl.hidden = false;
    if (motionOn()) toastEl.animate([{ opacity: 0, transform: "translate(-50%, 8px)" }, { opacity: 1, transform: "translate(-50%, 0)" }], { duration: SETTLE.ms, easing: SETTLE.easing });
  }
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(async () => {
    if (motionOn()) await toastEl.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160 }).finished;
    toastEl.hidden = true;
  }, err ? 5000 : 2200);
}

// ---------- filters ----------

const QUICK: { key: QuickKey; label: string; ico: string }[] = [
  { key: "all", label: "Everything", ico: "◇" },
  { key: "attention", label: "Needs me", ico: "!" },
  { key: "due", label: "Due soon", ico: "◷" },
  { key: "agents", label: "With agents", ico: "⌘" },
  { key: "waiting", label: "Waiting on others", ico: "…" },
  { key: "blocked", label: "Blocked by tasks", ico: "⊘" },
  { key: "quiet", label: "Gone quiet", ico: "◌" },
  { key: "recent", label: "Added recently", ico: "+" },
];

const filtersActive = () => view.quick !== "all" || view.projects.length > 0 || view.tags.length > 0 || !!view.priorities?.length || !!search;

function renderFilters() {
  const countedColumns = new Set(columns.filter((c) => countColumnOverrides.get(c.id) ?? DEFAULT_COUNT_TYPES.has(c.type)).map((c) => c.id));
  const options = columns.map((c) =>
    `<label><input type="checkbox" data-column="${esc(c.id)}" />${esc(c.name)}</label>`
  ).join("");
  if (countColumnsEl.dataset.v !== options) {
    countColumnsEl.dataset.v = options;
    countColumnsEl.innerHTML = options;
  }
  for (const input of countColumnsEl.querySelectorAll<HTMLInputElement>("input")) {
    input.checked = countedColumns.has(input.dataset.column!);
  }
  const counted = todos.filter((t) => t.column_id && countedColumns.has(t.column_id));
  const count = (f: (t: Todo) => boolean) => counted.filter(f).length;
  const tagCounts = new Map(view.tags.map((g) => [g, 0]));
  for (const t of counted) for (const g of t.tags) tagCounts.set(g, (tagCounts.get(g) ?? 0) + 1);
  const tags = [...tagCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .filter(([g], i) => i < 12 || view.tags.includes(g));
  // Archived and empty projects stay hidden unless they are a selected filter.
  const shownProjects = projects.map((p) => ({ p, n: count((t) => t.project === p.id) }))
    .filter(({ p, n }) => view.projects.includes(p.id) || (!p.archived && n > 0));
  const selected = view.priorities ?? [];
  const html = `<div class="fgroup" data-g="quick"><p>Views</p><span class="hl"></span>${QUICK.map((q) =>
    `<button type="button" class="qf${view.quick === q.key ? " on" : ""}" data-quick="${q.key}"><span class="ico">${q.ico}</span>${q.label}<i>${count(board.quick[q.key]) || ""}</i></button>`).join("")}</div>`
    + `<div class="fgroup priorities"><p>Priority<button type="button" data-hide-low>${selected.length ? "Reset" : "Hide " + esc(labels.low)}</button></p>`
    + PRIORITIES.map((key) => `<button type="button" data-priority="${key}" aria-pressed="${selected.includes(key)}"
        class="qf level-${key}${selected.includes(key) ? " on" : ""}"><span class="dot"></span>${esc(labels[key])}<i>${count((t) => t.effective_priority === key) || ""}</i></button>`).join("") + "</div>"
    + (shownProjects.length ? `<div class="fgroup"><p>Projects</p>${shownProjects.map(({ p, n }) =>
      `<button type="button" class="qf p-${p.id}${view.projects.includes(p.id) ? " on" : ""}" data-project="${esc(p.id)}"><span class="dot"></span>${esc(p.name)}<i>${n || ""}</i></button>`).join("")}</div>` : "")
    + (tags.length ? `<div class="fgroup"><p>Tags</p>${tags.map(([g, n]) =>
      `<button type="button" class="qf tagf${view.tags.includes(g) ? " on" : ""}" data-tag="${esc(g)}" style="--c:${tagColor(g)}"><span class="ico">#</span>${esc(g)}<i>${n || ""}</i></button>`).join("")}</div>` : "")
    + (filtersActive() ? `<button type="button" class="clear" data-clear="1">Clear filters</button>` : "");
  if (filtersEl.dataset.v === html) return;
  const hl = filtersEl.querySelector<HTMLElement>(".hl");
  const from = hl && hl.style.opacity === "1" ? { top: hl.offsetTop, height: hl.offsetHeight } : null;
  filtersEl.dataset.v = html;
  filtersEl.innerHTML = html;
  placeHighlight(from);
}

/** The views highlight glides from the old choice to the new one. */
function placeHighlight(from: { top: number; height: number } | null) {
  const hl = filtersEl.querySelector<HTMLElement>(".hl");
  const on = filtersEl.querySelector<HTMLElement>("[data-g=quick] .qf.on");
  if (!hl || !on) return;
  Object.assign(hl.style, { top: `${on.offsetTop}px`, height: `${on.offsetHeight}px`, opacity: "1" });
  if (from && motionOn() && from.top !== on.offsetTop) {
    hl.animate([{ transform: `translateY(${from.top - on.offsetTop}px)` }, { transform: "none" }], { duration: MOVE.ms, easing: MOVE.easing });
  }
}

const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
countColumnsEl.addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  const column = columns.find((c) => c.id === input.dataset.column);
  if (!column) return;
  if (input.checked === DEFAULT_COUNT_TYPES.has(column.type)) countColumnOverrides.delete(column.id);
  else countColumnOverrides.set(column.id, input.checked);
  localStorage.setItem(COUNT_COLUMNS_KEY, JSON.stringify([...countColumnOverrides]));
  renderFilters();
});
filtersEl.addEventListener("click", (e) => {
  const d = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset;
  if (!d) return;
  if (d.quick) view.quick = d.quick === view.quick ? "all" : d.quick;
  if (d.project) view.projects = toggle(view.projects, d.project);
  if (d.tag) view.tags = toggle(view.tags, d.tag);
  if (d.priority) view.priorities = toggle(view.priorities ?? [], d.priority);
  if (d.hideLow !== undefined) view.priorities = view.priorities?.length ? [] : PRIORITIES.filter((key) => key !== "low");
  if (d.clear) { view = emptyView(); search = searchEl.value = ""; }
  saveView();
  render();
});
searchEl.addEventListener("input", () => { search = searchEl.value.trim(); render(); });

// ---------- board ----------

/** Cards in a column, in board order. */
function cardsIn(col: Column, pool = todos) {
  return pool.filter((t) => t.column_id === col.id)
    .sort(byBoardPosition);
}

function colNode(c: Column) {
  let el = colNodes.get(c.id);
  if (!el) {
    el = document.createElement("section");
    el.className = "col";
    el.dataset.col = c.id;
    el.innerHTML = `<header class="col-head"><span class="wi"></span><span class="col-name"></span><span class="col-count"></span>`
      + `<span class="col-tools"><button type="button" data-tool="add" title="Add a todo here">+</button>`
      + `<button type="button" data-tool="menu" title="Column options">⋯</button></span></header>`
      + `<div class="addrow" hidden><input data-add="1" placeholder="Add to this column" spellcheck="false" /></div>`
      + `<div class="cards"></div>`;
    colNodes.set(c.id, el);
  }
  el.classList.toggle("folded", c.collapsed);
  el.querySelector(".wi")!.className = `wi t-${c.type}`;
  setText(el.querySelector(".col-name")!, c.name);
  el.title = c.collapsed ? `${c.name}: click to open` : "";
  return el;
}

// Keep the selection target inline so the empty part of a text row still moves the card.
const cardText = (html: string) => html ? `<span class="card-text">${html}</span>` : "";

function cardNode(t: Todo) {
  let el = cardNodes.get(t.id);
  if (!el) {
    el = document.createElement("article");
    el.className = "card";
    el.tabIndex = 0;
    el.dataset.id = t.id;
    el.id = `todo-${t.id}`;
    el.innerHTML = `<div class="line"><span class="dot"></span><span class="title"></span><span class="when card-text"></span></div>`
      + `<div class="meta"></div><div class="desc"></div><div class="foot"></div>`;
    cardNodes.set(t.id, el);
  }
  el.className = `card p-${t.project} s-${t.status}${isOverdue(t) ? " overdue" : ""}${selectedId === t.id ? " sel" : ""}`;
  el.dataset.u = String(urgency(t));
  el.toggleAttribute("data-sidebar-hover", t.id === sidebarHoverId);
  applyFocusRank(el, t.id);
  const title = el.querySelector<HTMLElement>(".title")!;
  const context = contextOf(t);
  const titleKey = JSON.stringify([cfgRev, t.title, context]);
  if (title.dataset.v !== titleKey) { title.dataset.v = titleKey; title.innerHTML = cardText(linked(t.title, context)); }
  const when = whenFor(t), whenEl = el.querySelector<HTMLElement>(".when")!;
  setText(whenEl, when.text);
  whenEl.classList.toggle("urgent", when.urgent);
  const m = metaFor(t), meta = el.querySelector<HTMLElement>(".meta")!;
  meta.className = `meta ${m?.cls ?? ""}`;
  const metaHtml = cardText(m?.html ?? "");
  if (meta.innerHTML !== metaHtml) meta.innerHTML = metaHtml;
  const desc = el.querySelector<HTMLElement>(".desc")!;
  const notes = live(t) ? (t.handoff || (t.notes ?? "").split("\n").filter((l) => l.trim()).slice(0, 2).join(" ")).trim() : "";
  const descKey = JSON.stringify([cfgRev, notes, context]);
  if (desc.dataset.v !== descKey) { desc.dataset.v = descKey; desc.innerHTML = cardText(linked(notes, context, { pill: true })); }
  const level = t.effective_priority;
  const priority = live(t) && (level !== "medium" || level !== t.priority)
    ? `<span class="priority level-${level}">${cardText(esc(labels[level]) + (level !== t.priority ? " · inherited" : ""))}</span>` : "";
  const foot = priority + (t.project !== "general" ? `<span class="pchip">${cardText(esc(projectName(t.project)))}</span>` : "") + dependencyBadges(t) + footLinks(t)
    + t.tags.map((g) => `<span class="tag" style="--c:${tagColor(g)}">${cardText(`#${esc(g)}`)}</span>`).join("")
    + agentIcons(t);
  const footEl = el.querySelector<HTMLElement>(".foot")!;
  if (footEl.dataset.v !== `${cfgRev}:${foot}`) { footEl.dataset.v = `${cfgRev}:${foot}`; footEl.innerHTML = foot; }
  return el;
}

const directions = { blocked_by: "Blocked by", blocks: "Blocks" };
const relations = Object.keys(directions) as (keyof typeof directions)[];

function dependencyBadges(t: Todo) {
  if (!live(t)) return "";
  return relations.map((key) => {
    const tasks = t[key].map(todoById).filter((task): task is Todo => !!task && live(task));
    if (!tasks.length) return "";
    const names = tasks.map((task) => task.title).join("\n");
    return `<span class="tag ${key}" title="${esc(names)}">${cardText(`${directions[key]} ${tasks.length}`)}</span>`;
  }).join("");
}

/** Link pills; a PR pill carries its status cluster, and more than two PRs collapse to the first plus +n. */
function footLinks(t: Todo) {
  const links = linksOf(t);
  const prs = links.filter((l) => parsePrUrl(l));
  const hidden = prs.length > 2 ? prs.slice(1) : [];
  return links.map((l) => {
    if (hidden.includes(l)) return l === hidden[0] ? `<span class="more-n card-text" title="${esc(hidden.map((h) => { const p = prFor(t, h); return p ? prTip(p) : describeUrl(h, linkCfg).label; }).join("\n"))}">+${hidden.length}</span>` : "";
    const pill = refA(describeUrl(l, linkCfg), "ref pill");
    const p = parsePrUrl(l) ? prFor(t, l) : null;
    return p ? `<span class="prpill">${pill}${prCluster(p)}</span>` : pill;
  }).join("");
}

function setText(el: Element, text: string) {
  if (el.textContent !== text) el.textContent = text;
}

/**
 * Board-wide FLIP. Every card's old screen position is read first (mid-flight positions included), the DOM is
 * rebuilt, then cards that moved spring from their old place, new ones drop in, and leavers fade where they were.
 */
function renderBoard() {
  const animate = motionOn() && !firstPaint;
  const before = new Map<string, ReturnType<typeof snapshot>>();
  if (animate) for (const [id, el] of cardNodes) if (el.isConnected) before.set(id, snapshot(el));
  for (const el of cardNodes.values()) running.get(el)?.cancel();

  const shown = new Set<string>();
  const order: HTMLElement[] = [];
  for (const c of columns) {
    const el = colNode(c);
    order.push(el);
    const all = cardsIn(c, board.todos);
    setText(el.querySelector(".col-count")!, String(todos.filter((t) => t.column_id === c.id).length));
    const list = el.querySelector<HTMLElement>(".cards")!;
    // Keep the selected card visible even when it falls past the column's card limit.
    const visible = c.collapsed ? [] : all.filter((t, i) => i < SHOW_MAX || t.id === selectedId);
    const nodes = visible.map(cardNode);
    for (const t of visible) shown.add(t.id);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!, ref = nodes[i + 1] ?? null;
      if (node.parentNode !== list || node.nextElementSibling !== ref) list.insertBefore(node, ref);
    }
    const extra = all.length - visible.length;
    let more = list.querySelector<HTMLElement>(":scope > .more");
    if (extra > 0 && !c.collapsed) {
      more ??= Object.assign(document.createElement("div"), { className: "more" });
      setText(more, `${extra} more`);
      list.append(more);
    } else more?.remove();
  }
  for (const [id, el] of cardNodes) {
    if (shown.has(id)) continue;
    const r = before.get(id);
    if (r) ghostOut(el, r);
    el.remove();
    if (!todoById(id)) cardNodes.delete(id);
  }
  for (const [id, el] of colNodes) if (!columns.some((c) => c.id === id)) { el.remove(); colNodes.delete(id); }
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!, ref = order[i + 1] ?? null;
    if (node.parentNode !== boardEl || node.nextElementSibling !== ref) boardEl.insertBefore(node, ref);
  }

  if (!motionOn()) return;
  let n = 0;
  for (const c of columns) {
    for (const node of colNodes.get(c.id)!.querySelectorAll<HTMLElement>(".card")) {
      const a = before.get(node.dataset.id!)?.rect;
      if (!a) {
        if (node.dataset.id === selectedId) continue;
        const delay = Math.min(n++ * (firstPaint ? 14 : 24), firstPaint ? 260 : 220);
        enter(node, delay);
        continue;
      }
      const b = node.getBoundingClientRect();
      const dx = a.left - b.left, dy = a.top - b.top;
      const dh = a.height - b.height;
      if (Math.abs(dx) > .5 || Math.abs(dy) > .5 || Math.abs(dh) > .5) {
        const start: Keyframe = { transform: `translate(${dx}px, ${dy}px)` };
        const end: Keyframe = { transform: "none" };
        if (Math.abs(dh) > .5) {
          // Offset the height change so the siblings' own movement isn't applied twice.
          Object.assign(start, { height: `${a.height}px`, marginBottom: `${-dh}px`, overflow: "clip", flexShrink: 0 });
          Object.assign(end, { height: `${b.height}px`, marginBottom: "0px", overflow: "clip", flexShrink: 0 });
        }
        running.set(node, node.animate([start, end], { duration: MOVE.ms, easing: MOVE.easing }));
      }
    }
  }
}

function columnMenu(c: Column, anchor: HTMLElement) {
  document.querySelector(".colmenu")?.remove();
  const m = document.createElement("div");
  m.className = "colmenu";
  const i = columns.findIndex((x) => x.id === c.id);
  m.innerHTML = `<button data-m="rename">Rename</button><button data-m="fold">${c.collapsed ? "Open" : "Fold"}</button>`
    + (i > 0 ? `<button data-m="left">Move left</button>` : "") + (i < columns.length - 1 ? `<button data-m="right">Move right</button>` : "")
    + `<p>Work status</p>${WORK_TYPES.map(([v, l]) => `<button data-type="${v}" class="${v === c.type ? "on" : ""}">${l}</button>`).join("")}`
    + `<button data-m="delete" class="danger">Delete column</button>`;
  const r = anchor.getBoundingClientRect();
  Object.assign(m.style, { left: `${Math.min(r.left, innerWidth - 200)}px`, top: `${r.bottom + 6}px` });
  document.body.append(m);
  if (motionOn()) m.animate([{ opacity: 0, transform: "translateY(-4px) scale(.98)" }, { opacity: 1, transform: "none" }], { duration: SETTLE.ms, easing: SETTLE.easing });
  const close = () => m.remove();
  setTimeout(() => document.addEventListener("click", function off(e) {
    if (!m.contains(e.target as Node)) { close(); document.removeEventListener("click", off); }
  }), 0);
  m.addEventListener("click", (e) => {
    const d = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset;
    if (!d) return;
    close();
    if (d.type) return void patchCol(c.id, { type: d.type }).catch(fail);
    if (d.m === "rename") {
      const name = prompt("Column name", c.name)?.trim();
      if (name && name !== c.name) patchCol(c.id, { name }).catch(fail);
    } else if (d.m === "fold") toggleFold(c);
    else if (d.m === "left" || d.m === "right") post(`/api/columns/${c.id}/move`, { index: i + (d.m === "left" ? -1 : 1) }).catch(fail);
    else if (d.m === "delete") {
      const n = cardsIn(c).length;
      if (confirm(`Delete "${c.name}"?${n ? ` Its ${n} card${n > 1 ? "s" : ""} move to a column with the same status.` : ""}`)) {
        api(`/api/columns/${c.id}`, { method: "DELETE" }).catch(fail);
      }
    }
  });
}

/** Right-click on empty board space: add a column where the pointer is, before any column whose middle is right of it. */
function newColumnMenu(x: number, y: number) {
  closeMenu();
  document.querySelector(".colmenu")?.remove();
  const index = columns.filter((c) => {
    const r = colNodes.get(c.id)?.getBoundingClientRect();
    return r && r.left + r.width / 2 < x;
  }).length;
  const m = document.createElement("div");
  m.className = "colmenu";
  m.innerHTML = `<button type="button" data-m="new">New column here</button>`;
  const place = () => {
    const w = m.offsetWidth, h = m.offsetHeight, pad = 8;
    Object.assign(m.style, { left: `${Math.max(pad, Math.min(x, innerWidth - w - pad))}px`, top: `${y + h > innerHeight - pad ? Math.max(pad, y - h) : y}px` });
  };
  document.body.append(m);
  place();
  if (motionOn()) m.animate([{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "none" }], { duration: SETTLE.ms, easing: SETTLE.easing });
  const off = (e: Event) => { if (!m.contains(e.target as Node)) close(); };
  const close = () => { m.remove(); removeEventListener("pointerdown", off, true); };
  addEventListener("pointerdown", off, true);
  m.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  m.querySelector("button")!.addEventListener("click", () => {
    m.innerHTML = `<form class="newcol-form"><input name="name" placeholder="Column name" spellcheck="false" required />`
      + `<select name="type">${WORK_TYPES.map(([v, l]) => `<option value="${v}"${v === "todo" ? " selected" : ""}>${l}</option>`).join("")}</select>`
      + `<button type="submit" data-m="add">Add column</button></form>`;
    place();
    const f = m.querySelector("form")!;
    f.querySelector("input")!.focus();
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      const data = new FormData(f);
      post("/api/columns", { name: String(data.get("name")).trim(), type: data.get("type"), index }).then(close, fail);
    });
  });
  m.querySelector("button")!.focus();
}

/** Folding is local first so the column animates at once; the server keeps it for next time. */
function toggleFold(c: Column) {
  c.collapsed = !c.collapsed;
  render();
  patchCol(c.id, { collapsed: c.collapsed }).catch(fail);
}

boardEl.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (suppressClick) return;
  const colEl = target.closest<HTMLElement>(".col");
  const c = colEl ? columns.find((x) => x.id === colEl.dataset.col) : null;
  if (!c || !colEl) return;
  if (c.collapsed) return toggleFold(c);
  const tool = target.closest<HTMLElement>("[data-tool]")?.dataset.tool;
  if (tool === "add") {
    const row = colEl.querySelector<HTMLElement>(".addrow")!;
    row.hidden = !row.hidden;
    if (!row.hidden) row.querySelector("input")!.focus();
    return;
  }
  if (tool === "menu") return columnMenu(c, target.closest<HTMLElement>("[data-tool]")!);
  if (target.closest(".col-head") && e.detail === 2) return toggleFold(c);
  const card = target.closest<HTMLElement>(".card");
  if (!card || target.closest("a")) return;
  const selection = getSelection();
  if (selection && !selection.isCollapsed && card.contains(selection.anchorNode)) return;
  openTicket(card.dataset.id!, card.getBoundingClientRect());
});
boardEl.addEventListener("keydown", (e) => {
  const input = e.target as HTMLInputElement;
  if (!input.dataset.add) return;
  const colEl = input.closest<HTMLElement>(".col")!;
  if (e.key === "Enter" && input.value.trim()) {
    e.preventDefault();
    const text = input.value.trim();
    input.value = "";
    post("/api/capture", { text, column: colEl.dataset.col }).catch((err) => { input.value = text; fail(err); });
  } else if (e.key === "Escape") {
    e.stopPropagation();
    input.value = "";
    input.closest<HTMLElement>(".addrow")!.hidden = true;
  }
});
boardEl.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement;
  if (target.closest("a, input, select, textarea")) return;
  const card = target.closest<HTMLElement>(".card");
  if (!card) {
    e.preventDefault();
    return newColumnMenu(e.clientX, e.clientY);
  }
  e.preventDefault();
  // A keyboard-opened contextmenu reports a point outside the card; anchor to the card then.
  const r = card.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  cardMenu(card, inside ? e.clientX : undefined, inside ? e.clientY : undefined);
});

// ---------- card menu ----------

let menuEl: HTMLElement | null = null;
let menuCard: HTMLElement | null = null;

/** Links on a todo: its links plus references in title and notes, deduped, Slack then Linear then GitHub then the rest. */
function cardLinks(t: Todo) {
  const seen = new Set<string>();
  const refs = [...linksOf(t).map((l) => describeUrl(l, linkCfg)), ...references([t.title, t.notes], linkCfg, contextOf(t))].filter((r) => {
    const keys = [r.href, ...(r.kind === "linear" || r.kind === "github" ? [`${r.kind}:${r.label.toLowerCase()}`] : [])];
    if (keys.some((k) => seen.has(k))) return false;
    keys.forEach((k) => seen.add(k));
    return true;
  });
  return refs.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

const cardUrl = (id: string) => `${location.protocol.startsWith("http") ? location.origin : "http://127.0.0.1:4747"}/#${id}`;
const copy = (text: string, what: string) =>
  navigator.clipboard.writeText(text).then(() => flash(`Copied ${what}`), () => flash(`Could not copy ${what}`, true));

function menuHtml(t: Todo) {
  const agentRows = t.sessions.map((s) => {
    const off = canOpen(s) ? "" : ` aria-disabled="true" title="${esc(term.missing)}"`;
    const a = agentOf(s.agent), hint = paneHint(s);
    return `<button type="button" role="menuitem" class="mi" data-session="${s.id}"${off || ` title="${esc(sessionTip(s))}"`}>`
      + `<span class="mico">${a.icon}</span><span class="ml">${esc(a.label)}</span>`
      + (s.role ? `<span class="role${s.role === "orchestrator" ? " orch" : ""}">${s.role}</span>` : "")
      + `<span class="msub">${esc(shortCwd(s.cwd))}</span><span class="mhint h-${hint.replace(" ", "-")}">${hint}</span></button>`;
  }).join("");
  const linkRows = cardLinks(t).map((r) => {
    const open = openUrl(r.href, linkCfg);
    const web = open !== r.href ? ` data-web="${esc(r.href)}"` : "";
    return `<a role="menuitem" class="mi k-${r.kind}" href="${esc(open)}"${web} title="${esc(r.href)}" target="_blank" rel="noopener noreferrer">`
      + `<span class="mico">${vico(r.kind)}</span><span class="ml">${esc(r.label)}</span>`
      + `${r.kind === "github" ? (() => { const p = prFor(t, r.href); return p ? prCluster(p) : ""; })() : ""}</a>`;
  }).join("");
  const item = (m: string, label: string) => `<button type="button" role="menuitem" class="mi" data-m="${m}"><span class="ml">${label}</span></button>`;
  return (agentRows ? `<p>Agents</p>${agentRows}` : "") + (linkRows ? `<p>Links</p>${linkRows}` : "")
    + `<p>Card</p>${item("details", "Open details")}${item("copy-id", "Copy id")}${item("copy-link", "Copy link")}`;
}

function closeMenu(refocus = false) {
  if (!menuEl) return;
  const m = menuEl, card = menuCard;
  menuEl = menuCard = null;
  removeEventListener("pointerdown", onMenuOutside, true);
  removeEventListener("scroll", onMenuScroll, true);
  removeEventListener("wheel", onMenuScroll, true);
  removeEventListener("blur", onMenuBlur);
  removeEventListener("resize", onMenuBlur);
  if (refocus && card?.isConnected) card.focus({ preventScroll: true });
  if (!motionOn()) return void m.remove();
  m.style.pointerEvents = "none";
  m.animate([{ opacity: 1 }, { opacity: 0, transform: "scale(.97)" }], { duration: 110, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" })
    .finished.then(() => m.remove(), () => m.remove());
}
const onMenuOutside = (e: Event) => { if (menuEl && !menuEl.contains(e.target as Node)) closeMenu(); };
const onMenuScroll = (e: Event) => { if (menuEl && !menuEl.contains(e.target as Node)) closeMenu(); };
const onMenuBlur = () => closeMenu();

/** Opens at the pointer, or at the card when x and y are missing (keyboard), and stays inside the viewport. */
function cardMenu(card: HTMLElement, x?: number, y?: number) {
  const t = todoById(card.dataset.id!);
  if (!t) return;
  closeMenu();
  document.querySelector(".colmenu")?.remove();
  selectCard(t.id);
  const m = document.createElement("div");
  m.className = "colmenu cardmenu";
  m.setAttribute("role", "menu");
  m.setAttribute("aria-label", t.title);
  m.innerHTML = menuHtml(t);
  document.body.append(m);
  const r = card.getBoundingClientRect();
  const px = x ?? r.left + 16, py = y ?? r.top + Math.min(r.height, 28);
  const w = m.offsetWidth, h = m.offsetHeight, pad = 8;
  const left = Math.max(pad, Math.min(px, innerWidth - w - pad));
  const top = py + h > innerHeight - pad ? Math.max(pad, py - h) : py;
  Object.assign(m.style, { left: `${left}px`, top: `${top}px`, transformOrigin: `${px - left}px ${py - top}px` });
  menuEl = m;
  menuCard = card;
  if (motionOn()) m.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }], { duration: SETTLE.ms, easing: SETTLE.easing });
  addEventListener("pointerdown", onMenuOutside, true);
  addEventListener("scroll", onMenuScroll, true);
  addEventListener("wheel", onMenuScroll, { capture: true, passive: true });
  addEventListener("blur", onMenuBlur);
  addEventListener("resize", onMenuBlur);
  m.addEventListener("keydown", onMenuKey);
  m.addEventListener("click", (e) => onMenuClick(e, t.id));
  menuItems(m)[0]?.focus({ preventScroll: true });
}

const menuItems = (m: HTMLElement) => [...m.querySelectorAll<HTMLElement>(".mi:not([aria-disabled=true])")];

function onMenuKey(e: KeyboardEvent) {
  const m = e.currentTarget as HTMLElement;
  e.stopPropagation();
  const items = menuItems(m), i = items.indexOf(document.activeElement as HTMLElement);
  const go = (n: number) => items[(n + items.length) % items.length]?.focus();
  if (e.key === "ArrowDown") go(i + 1);
  else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
  else if (e.key === "Home") go(0);
  else if (e.key === "End") go(-1);
  else if (e.key === "Escape") closeMenu(true);
  else if (e.key === "Tab") closeMenu(true);
  else if (e.key === "Enter" || e.key === " ") {
    if (i < 0) return;
    items[i]!.click();
  } else return;
  e.preventDefault();
}

function onMenuClick(e: MouseEvent, id: string) {
  const el = (e.target as HTMLElement).closest<HTMLElement>(".mi");
  if (!el) return;
  if (el.getAttribute("aria-disabled") === "true") { e.preventDefault(); return void flash(term.missing, true); }
  // Links open through their own href; the document handler swaps in data-web on Cmd/Ctrl-click.
  if (el.tagName === "A") return void closeMenu();
  closeMenu(el.dataset.m !== "details" && !el.dataset.session);
  const d = el.dataset;
  if (d.session) return void openSession(id, Number(d.session));
  if (d.m === "details") { const card = cardNodes.get(id); openTicket(id, card?.isConnected ? card.getBoundingClientRect() : null); }
  else if (d.m === "copy-id") copy(id, id);
  else if (d.m === "copy-link") copy(cardUrl(id), "link");
}

// ---------- drag and drop ----------

type Drag = {
  id: string; card: HTMLElement; clone: HTMLElement | null; startX: number; startY: number; dx: number; dy: number;
  home: { parent: HTMLElement; next: Element | null }; strip: HTMLElement | null; x: number; y: number;
};
let drag: Drag | null = null;
let suppressClick = false;

boardEl.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement;
  const card = target.closest<HTMLElement>(".card");
  if (!card || target.closest("a, button, input, .card-text")) return;
  const r = card.getBoundingClientRect();
  drag = {
    id: card.dataset.id!, card, clone: null, startX: e.clientX, startY: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top,
    home: { parent: card.parentElement!, next: card.nextElementSibling }, strip: null, x: e.clientX, y: e.clientY,
  };
});

addEventListener("selectstart", (e) => { if (drag) e.preventDefault(); });

addEventListener("pointermove", (e) => {
  if (!drag) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (!drag.clone) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    lift(drag);
  }
  drag.clone!.style.left = `${e.clientX - drag.dx}px`;
  drag.clone!.style.top = `${e.clientY - drag.dy}px`;
  track(drag);
});

function lift(d: Drag) {
  const r = d.card.getBoundingClientRect();
  const clone = d.card.cloneNode(true) as HTMLElement;
  clone.removeAttribute("id");
  clone.removeAttribute("data-revealed");
  clone.classList.add("lifted");
  clone.classList.remove("sel");
  Object.assign(clone.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  document.body.append(clone);
  d.clone = clone;
  d.card.classList.add("placeholder");
  document.body.classList.add("dragging");
  if (motionOn()) clone.animate([{ transform: "none" }, { transform: "rotate(1.6deg) scale(1.035)" }], { duration: SETTLE.ms, easing: SETTLE.easing, fill: "forwards" });
  else clone.style.transform = "rotate(1.6deg) scale(1.035)";
  autoScroll();
}

/** Move the placeholder to where the pointer is; siblings spring aside. */
function track(d: Drag) {
  const under = document.elementFromPoint(d.x, d.y) as HTMLElement | null;
  const colEl = under?.closest<HTMLElement>(".col") ?? null;
  for (const el of boardEl.querySelectorAll(".col.drop")) if (el !== colEl) el.classList.remove("drop");
  if (!colEl) return;
  colEl.classList.add("drop");
  if (colEl.classList.contains("folded")) { d.strip = colEl; return; }
  d.strip = null;
  const list = colEl.querySelector<HTMLElement>(".cards")!;
  const cards = [...list.querySelectorAll<HTMLElement>(":scope > .card")].filter((c) => c !== d.card);
  const ref = cards.find((c) => { const r = c.getBoundingClientRect(); return d.y < r.top + r.height / 2; }) ?? list.querySelector(":scope > .more");
  if (d.card.parentElement === list && d.card.nextElementSibling === ref) return;
  if (d.card.parentElement === list && !ref && d.card === cards.at(-1)?.nextElementSibling) return;
  const siblings = new Set([...cards, ...(d.card.parentElement?.querySelectorAll<HTMLElement>(":scope > .card") ?? [])]);
  const before = new Map<HTMLElement, DOMRect>();
  for (const el of siblings) before.set(el, el.getBoundingClientRect());
  for (const el of siblings) running.get(el)?.cancel();
  list.insertBefore(d.card, ref ?? null);
  if (!motionOn()) return;
  for (const [el, a] of before) {
    if (el === d.card) continue;
    const b = el.getBoundingClientRect();
    const dy = a.top - b.top, dx = a.left - b.left;
    if (Math.abs(dy) > .5 || Math.abs(dx) > .5) running.set(el, el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: MOVE.ms, easing: MOVE.easing }));
  }
}

/** Scroll the board or a column while the pointer rests near an edge. */
function autoScroll() {
  if (!drag?.clone) return;
  const edge = 56, step = (dist: number) => Math.ceil(((edge - dist) / edge) * 14);
  const b = boardEl.getBoundingClientRect();
  if (drag.x < b.left + edge) boardEl.scrollLeft -= step(drag.x - b.left);
  else if (drag.x > b.right - edge) boardEl.scrollLeft += step(b.right - drag.x);
  const list = (document.elementFromPoint(drag.x, drag.y) as HTMLElement | null)?.closest(".col")?.querySelector<HTMLElement>(".cards");
  if (list) {
    const r = list.getBoundingClientRect();
    if (drag.y < r.top + edge) list.scrollTop -= step(drag.y - r.top);
    else if (drag.y > r.bottom - edge) list.scrollTop += step(r.bottom - drag.y);
  }
  requestAnimationFrame(autoScroll);
}

addEventListener("pointerup", () => { if (drag) drop(drag, false); });
addEventListener("pointercancel", () => { if (drag) drop(drag, true); });

function drop(d: Drag, cancel: boolean) {
  drag = null;
  if (!d.clone) return;
  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 0);
  document.body.classList.remove("dragging");
  for (const el of boardEl.querySelectorAll(".col.drop")) el.classList.remove("drop");
  const clone = d.clone;
  const t = todoById(d.id);
  if (cancel || !t) {
    d.home.parent.insertBefore(d.card, d.home.next?.parentElement === d.home.parent ? d.home.next : null);
    return settle(clone, d.card, d.card.getBoundingClientRect());
  }
  if (d.strip) {
    const colId = d.strip.dataset.col!;
    const r = d.strip.getBoundingClientRect();
    clone.getAnimations().forEach((a) => a.cancel());
    const done = () => { clone.remove(); d.card.classList.remove("placeholder"); };
    if (motionOn()) {
      clone.animate([{ transform: "rotate(1.6deg) scale(1.035)", opacity: 1 },
        { transform: `translate(${r.left + r.width / 2 - (d.x - d.dx) - clone.offsetWidth / 2}px, ${Math.min(r.top + 80, d.y) - (d.y - d.dy)}px) scale(.2)`, opacity: 0 }],
      { duration: 260, easing: "cubic-bezier(.5, 0, .75, 0)", fill: "forwards" }).finished.then(done, done);
    } else done();
    return commitMove(t, colId, null, null);
  }
  const list = d.card.parentElement!;
  const colId = list.closest<HTMLElement>(".col")!.dataset.col!;
  const cards = [...list.querySelectorAll<HTMLElement>(":scope > .card")];
  const i = cards.indexOf(d.card);
  settle(clone, d.card, d.card.getBoundingClientRect());
  commitMove(t, colId, cards[i - 1]?.dataset.id ?? null, cards[i + 1]?.dataset.id ?? null);
}

/** The lifted card springs down into its slot, then the real card takes its place. */
function settle(clone: HTMLElement, card: HTMLElement, to: DOMRect) {
  const from = clone.getBoundingClientRect();
  clone.getAnimations().forEach((a) => a.cancel());
  const finish = () => { clone.remove(); card.classList.remove("placeholder"); };
  if (!motionOn()) return finish();
  const fx = parseFloat(clone.style.left), fy = parseFloat(clone.style.top);
  clone.animate([
    { transform: `translate(${from.left - fx - (from.width - clone.offsetWidth) / 2}px, ${from.top - fy - (from.height - clone.offsetHeight) / 2}px) rotate(1.6deg) scale(1.035)` },
    { transform: `translate(${to.left - fx}px, ${to.top - fy}px)` },
  ], { duration: SETTLE.ms, easing: SETTLE.easing, fill: "forwards" }).finished.then(finish, finish);
}

/**
 * Apply the move locally so nothing jumps, then tell the server. The index counts every card in the column,
 * including ones the current filter hides, so it is taken from the visible neighbours.
 */
function commitMove(t: Todo, colId: string, prevId: string | null, nextId: string | null) {
  const col = columns.find((c) => c.id === colId)!;
  const full = cardsIn(col).filter((x) => x.id !== t.id);
  let index = 0;
  if (prevId) index = full.findIndex((x) => x.id === prevId) + 1;
  else if (nextId) index = Math.max(0, full.findIndex((x) => x.id === nextId));
  full.splice(index, 0, t);
  full.forEach((x, i) => { x.position = i + 1; });
  const from = typeOf(t);
  t.column_id = colId;
  t.status = ({ done: "done", canceled: "dismissed", backlog: "open", todo: "open" } as Record<string, Status>)[col.type] ?? "in_progress";
  if (from === "waiting" && col.type !== "waiting" && t.agent_status === "waiting_on_reply") t.agent_status = null;
  if (col.type === "waiting" && !t.agent_status) t.agent_status = "waiting_on_reply";
  if (!live(t)) t.completed_at ??= new Date().toISOString();
  render();
  post(`/api/todos/${t.id}/move`, { column: colId, index }).catch((e) => { fail(e); refetch(); });
}

addEventListener("keydown", (e) => {
  if (e.key === "Escape" && drag?.clone) { e.preventDefault(); e.stopImmediatePropagation(); drop(drag, true); }
}, true);

// ---------- right: next up and activity ----------

const NEXT_CLASS: Record<NextReason, string> = {
  overdue: "urgent", blocked: "urgent", "needs review": "sig-review", "your move": "sig-review",
  reminder: "sig-waiting", "due today": "sig-waiting", "in progress": "", "up next": "faint",
};

function nextLabel(t: Todo, reason: NextReason) {
  if (reason === "overdue") return `overdue ${since(t.due_at)}`;
  if (reason === "due today" && t.due_at) return `due ${clock(t.due_at)}`;
  return reason;
}

// ---------- focus mode ----------

/** Focus mode: the top Next up card is at full opacity, each lower rank 20% less, and the rest sit at 20% shrunk to their title. */
const FOCUS_KEY = "todos.focus";
let focusOn = localStorage.getItem(FOCUS_KEY) === "1";
let focusRank = new Map<string, number>();
const FOCUS_STEPS = 4;
function setFocus(on: boolean) {
  focusOn = on;
  localStorage.setItem(FOCUS_KEY, on ? "1" : "0");
  syncFocusUi();
  render();
}
function syncFocusUi() {
  document.body.classList.toggle("focus", focusOn);
  for (const h of document.querySelectorAll<HTMLElement>(".pane h2")) {
    h.classList.add("ftoggle");
    h.title = focusOn ? "Focus mode on: click to show every card" : "Click for focus mode";
    h.setAttribute("aria-pressed", String(focusOn));
  }
}
function applyFocusRank(el: HTMLElement, id: string) {
  const r = focusOn ? focusRank.get(id) ?? Infinity : -1;
  const min = focusOn && r >= FOCUS_STEPS;
  el.style.setProperty("--focus-opacity", !focusOn ? "" : min ? ".2" : String(1 - r / 5));
  el.classList.toggle("fmin", min);
}
syncFocusUi();
const rightSidebar = document.querySelector<HTMLElement>(".app > .right")!;
rightSidebar.addEventListener("click", (e) => {
  const h = (e.target as HTMLElement).closest(".pane h2");
  if (!h || (e.target as HTMLElement).closest("button")) return;
  setFocus(!focusOn);
});

function setSidebarHover(target: EventTarget | null) {
  const row = target instanceof Element
    ? target.closest<HTMLElement>("#next .item[data-todo], #events :is(.k-reminder, .k-due)[data-todo]")
    : null;
  const id = row?.dataset.todo ?? null;
  if (id === sidebarHoverId) return;
  if (sidebarHoverId) cardNodes.get(sidebarHoverId)?.removeAttribute("data-sidebar-hover");
  sidebarHoverId = id;
  if (id) cardNodes.get(id)?.setAttribute("data-sidebar-hover", "");
}
rightSidebar.addEventListener("pointerover", (e) => {
  if (e.pointerType !== "touch") setSidebarHover(e.target);
});
rightSidebar.addEventListener("pointerout", (e) => {
  if (e.pointerType !== "touch") setSidebarHover(e.relatedTarget);
});

const itemNodes = new Map<string, HTMLElement>();
function item(key: string, html: string, cls: string) {
  let el = itemNodes.get(key);
  if (!el) { el = document.createElement("div"); el.dataset.key = key; itemNodes.set(key, el); }
  el.className = `item ${cls}`;
  if (el.innerHTML !== html) el.innerHTML = html;
  return el;
}

const KIND: Record<string, string> = {
  reminder: "Reminder", due: "Due", blocked: "Blocked", review: "Needs review", waiting: "Waiting",
  handoff: "Handoff", merged: "PR merged", done: "Done", started: "Started",
  your_move: "Your move", comments: "New unresolved threads", closed: "PR closed",
  // Legacy kinds: no longer emitted, still in stored events.
  approved: "Approved", changes_requested: "Changes requested", ci_failed: "CI failed",
  ci_fixed: "CI fixed", conflict: "Merge conflict", review_requested: "Review requested", new_commits: "New commits",
};

/** The timing that matters for a todo, relative ("due in 2h", "reminded 8h ago"), with the exact time in the tooltip. */
function timing(t: Todo, skipFired = false): { html: string; cls: string } | null {
  const bits: { text: string; at: string; cls: string }[] = [];
  const eod = new Date().setHours(24, 0, 0, 0);
  if (t.due_at) {
    const due = ms(t.due_at);
    bits.push(isOverdue(t) ? { text: `overdue ${since(t.due_at)}`, at: t.due_at, cls: "urgent" }
      : { text: `due ${rel(t.due_at)}`, at: t.due_at, cls: due < eod ? "soon" : "" });
  }
  const fired = t.reminded_at;
  if (fired && (!t.remind_at || ms(t.remind_at) <= ms(fired))) { if (!skipFired) bits.push({ text: `reminded ${rel(fired)}`, at: fired, cls: "soon" }); }
  else if (t.remind_at && !t.reminded_at) bits.push({ text: `remind ${rel(t.remind_at)}`, at: t.remind_at, cls: "" });
  if (t.remind_every_minutes) bits.push({ text: `every ${everyText(t.remind_every_minutes)}`, at: "", cls: "" });
  if (!bits.length) return null;
  const html = bits.map((b) => `<span class="${b.cls}"${b.at ? ` title="${esc(shortWhen(b.at))}"` : ""}>${esc(b.text)}</span>`).join(" · ");
  return { html, cls: bits.some((b) => b.cls === "urgent") ? "urgent" : bits.some((b) => b.cls === "soon") ? "soon" : "" };
}

/** With no due date or reminder: how long it has sat in its current state. */
function ageOf(t: Todo): { html: string; cls: string } {
  const flagged = t.agent_status === "blocked" || t.agent_status === "needs_review", pr = !flagged && myPr(t);
  const at = flagged || pr ? waitedSince(t) : typeOf(t) === "in_progress" ? (t.last_activity_at ?? t.updated_at) : t.created_at;
  const word = flagged ? "flagged" : pr ? (pr.turn_reason ? `${pr.turn_reason},` : "your move") : typeOf(t) === "in_progress" ? "active" : "added";
  return { html: `<span title="${esc(shortWhen(at))}">${word} ${esc(rel(at))}</span>`, cls: "" };
}

function renderSide(next: { t: Todo; reason: NextReason }[]) {
  reconcile(nextEl, next.length ? next.map(({ t, reason }) => item(`n:${t.id}`,
    `<span class="dot"></span><button type="button" class="t">${esc(t.title)}</button><span class="why ${NEXT_CLASS[reason]}">${esc(nextLabel(t, reason))}</span>`
      + `<span class="tm">${t.effective_priority === "medium" ? "" : `<span class="level-${t.effective_priority}">${esc(labels[t.effective_priority])}</span> · `}${(timing(t) ?? ageOf(t)).html}</span>`, `p-${t.project}`)).concat()
    : [item("n:empty", "Nothing pressing.", "empty")]);
  for (const el of nextEl.children) {
    const id = (el as HTMLElement).dataset.key?.slice(2);
    const t = id && board.byId.get(id);
    if (t) Object.assign((el as HTMLElement).dataset, { todo: t.id, u: String(urgency(t)) });
  }
  const list = board.events.slice(0, ACTIVITY_LIMIT);
  reconcile(eventsEl, list.length ? list.map((e) => {
    const t = board.byId.get(e.todo_id);
    const acts = !e.read_at && (e.kind === "reminder" || e.kind === "due") && t && live(t)
      ? `<div class="acts"><button class="opt" data-snooze="1h">1h</button><button class="opt" data-snooze="3h">3h</button><button class="opt" data-snooze="tomorrow 9am">Tomorrow</button><button class="opt" data-done="1">Done</button></div>` : "";
    const sub = e.detail ? `<div class="sub">${linked(e.detail, t ? contextOf(t) : [], { tabbable: true })}</div>` : "";
    const timed = (e.kind === "reminder" || e.kind === "due") && t ? timing(t, true) : null;
    const tm = timed ? `<span class="tm">${timed.html}</span>` : "";
    const el = item(`e:${e.id}`, `<span class="mark"></span><button type="button" class="t"><span class="kind">${KIND[e.kind] ?? e.kind}</span> ${esc(e.title)}</button>`
      + `<span class="ago" title="${esc(shortWhen(e.created_at))}">${since(e.created_at)}${since(e.created_at) === "now" ? "" : " ago"}</span>${tm}${sub}${acts}`, `ev k-${e.kind}${e.read_at ? "" : " unread"}`);
    el.dataset.todo = e.todo_id;
    el.dataset.ev = String(e.id);
    return el;
  }) : [item("e:empty", "No activity yet.", "empty")]);
  readAllEl.hidden = !board.events.some((e) => !e.read_at);
  setText(readAllEl, filtersActive() ? "Mark matches read" : "Mark all read");
}

function onSideClick(e: MouseEvent) {
  const target = e.target as HTMLElement;
  if (target.closest("a")) return;
  const el = target.closest<HTMLElement>(".item");
  const id = el?.dataset.todo;
  if (!el || !id) return;
  const d = target.closest<HTMLElement>("button")?.dataset;
  const evId = el.dataset.ev ? Number(el.dataset.ev) : null;
  if (evId) post("/api/events/read", { ids: [evId] }).catch(() => {});
  if (d?.snooze) return void post(`/api/todos/${id}/snooze`, { for: d.snooze }).then(() => flash(`Snoozed ${d.snooze}`), fail);
  if (d?.done) return void post(`/api/todos/${id}/done`).catch(fail);
  reveal(id);
}
nextEl.addEventListener("click", onSideClick);
eventsEl.addEventListener("click", onSideClick);
readAllEl.addEventListener("click", () => {
  const ids = board.events.filter((e) => !e.read_at).map((e) => e.id);
  post("/api/events/read", { ids }).catch(fail);
});

/** Show a card: clear filters or open its folded column if they hide it, scroll to it, and pulse. */
function reveal(id: string) {
  const t = todoById(id);
  if (!t) return flash(`No todo ${id}`, true);
  if (!board.byId.has(id)) { view = emptyView(); search = searchEl.value = ""; saveView(); }
  const c = colOf(t);
  if (c?.collapsed) { c.collapsed = false; patchCol(c.id, { collapsed: false }).catch(() => {}); }
  selectCard(id);
  render();
  const el = cardNodes.get(id);
  if (!el?.isConnected) return;
  focusCard(el);
  el.removeAttribute("data-revealed");
  if (motionOn()) {
    void el.offsetWidth;
    el.setAttribute("data-revealed", "");
  }
}

// ---------- ticket windows ----------

type Side = "left" | "right";
/** One dock is one pane of tabs. A split tree can later replace `docks` without touching panels or windows. */
type Pane = { tabs: string[]; active: string; size: number };
type Float = { id: string; x: number; y: number; w: number; h: number };
type Layout = { docks: Partial<Record<Side, Pane>>; floats: Float[] };
type Zone = { side: Side; tab: boolean };

const SIDES: Side[] = ["left", "right"];
const BAR_H = 36, DOCK_MIN = 280, EDGE = 72, LAYOUT_KEY = "todos.windows";
let layout: Layout = { docks: {}, floats: [] };
let restored = false;
/** One panel per open ticket. It moves between windows and docks, so unsaved edits travel with it. */
const panels = new Map<string, HTMLElement>();
const winEls = new Map<string, HTMLElement>();
/** Tickets flying into a dock; the dock leaves their panel in the window until it lands. */
const arriving = new Set<string>();

const dockOf = (s: Side) => wsEl.querySelector<HTMLElement>(`.dock[data-side=${s}]`)!;
const dividerOf = (s: Side) => wsEl.querySelector<HTMLElement>(`.divider[data-side=${s}]`)!;
const floatOf = (id: string) => layout.floats.find((f) => f.id === id);
const sideOf = (id: string) => SIDES.find((s) => layout.docks[s]?.tabs.includes(id)) ?? null;
const other = (s: Side): Side => (s === "left" ? "right" : "left");

function clampDock(s: Side, n: number) {
  const W = wsEl.clientWidth, rest = layout.docks[other(s)]?.size ?? 0;
  return Math.round(Math.max(DOCK_MIN, Math.min(n, W * .7, W - rest - 240)));
}

/** Keep the title bar on screen. */
function clampFloat(f: Float) {
  f.w = Math.min(f.w, innerWidth - 16);
  f.h = Math.min(f.h, innerHeight - 16);
  f.x = Math.round(Math.max(0, Math.min(f.x, innerWidth - f.w)));
  f.y = Math.round(Math.max(0, Math.min(f.y, innerHeight - BAR_H)));
  return f;
}

const saveLayout = () => localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
function loadLayout(): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "{}");
    const docks: Layout["docks"] = {};
    for (const s of SIDES) {
      const p = raw.docks?.[s];
      if (p && Array.isArray(p.tabs)) docks[s] = { tabs: p.tabs.filter((x: unknown) => typeof x === "string"), active: String(p.active ?? ""), size: Number(p.size) || 0 };
    }
    const floats: Float[] = (Array.isArray(raw.floats) ? raw.floats : []).filter((f: any) => f && typeof f.id === "string")
      .map((f: any) => ({ id: f.id, x: Number(f.x) || 0, y: Number(f.y) || 0, w: Number(f.w) || 560, h: Number(f.h) || 640 }));
    return { docks, floats };
  } catch { return { docks: {}, floats: [] }; }
}

/** Runs once the first todos arrive; ids that no longer exist drop out. No animation. */
function restoreLayout() {
  restored = true;
  const saved = loadLayout(), seen = new Set<string>();
  const keep = (id: string) => {
    if (seen.has(id) || !todoById(id)) return false;
    seen.add(id);
    return true;
  };
  for (const s of SIDES) {
    const p = saved.docks[s];
    const tabs = p ? p.tabs.filter(keep) : [];
    if (p && tabs.length) layout.docks[s] = { tabs, active: tabs.includes(p.active) ? p.active : tabs[0]!, size: p.size };
  }
  for (const s of SIDES) { const p = layout.docks[s]; if (p) p.size = clampDock(s, p.size || wsEl.clientWidth * .4); }
  layout.floats = saved.floats.filter((f) => keep(f.id)).map(clampFloat);
  for (const f of layout.floats) mountWindow(f);
  renderDocks(false);
  saveLayout();
}

function newFloat(id: string): Float {
  const ws = wsEl.getBoundingClientRect(), n = layout.floats.length % 6;
  const w = Math.min(560, innerWidth - 32), h = Math.min(Math.round(innerHeight * .8), 720, innerHeight - 32);
  return clampFloat({ id, w, h, x: ws.left + (ws.width - w) / 2 + n * 28, y: (innerHeight - h) / 2 + n * 28 });
}

function openTicket(id: string, from?: DOMRect | null) {
  if (!todoById(id)) return flash(`No todo ${id}`, true);
  selectCard(id);
  if (unreadFor(id)) post(`/api/todos/${id}/seen`).catch(() => {});
  const side = sideOf(id);
  if (side) activate(side, id);
  else if (floatOf(id)) {
    raise(id);
    if (motionOn()) winEls.get(id)?.animate([{ scale: "1" }, { scale: "1.015" }, { scale: "1" }], { duration: 260, easing: EASE });
  } else {
    const f = newFloat(id);
    layout.floats.push(f);
    const el = mountWindow(f);
    if (motionOn()) {
      const start = from?.width ? `translate(${from.left - f.x}px, ${from.top - f.y}px) scale(${from.width / f.w}, ${from.height / f.h})`
        : "translate(0, 10px) scale(.96)";
      el.animate([{ transform: start, opacity: from?.width ? 1 : 0 }, { transform: "none", opacity: 1 }], { duration: SETTLE.ms, easing: SETTLE.easing });
      el.querySelector(".twin-body")!.animate([{ opacity: 0 }, { opacity: 0, offset: .25 }, { opacity: 1 }], { duration: SETTLE.ms * .8, easing: "ease-out" });
    }
    saveLayout();
  }
  render();
}

function closeTicket(id: string) {
  const side = sideOf(id), panel = panels.get(id);
  const a = document.activeElement, hadFocus = !!(panel?.contains(a) || winEls.get(id)?.contains(a));
  panels.delete(id);
  if (side) {
    const pane = layout.docks[side]!, i = pane.tabs.indexOf(id);
    pane.tabs.splice(i, 1);
    if (pane.active === id) pane.active = pane.tabs[Math.min(i, pane.tabs.length - 1)] ?? "";
    if (!pane.tabs.length) delete layout.docks[side];
    panel?.remove();
    renderDocks();
  } else {
    layout.floats = layout.floats.filter((f) => f.id !== id);
    const el = winEls.get(id);
    winEls.delete(id);
    if (el) flyHome(el, id);
  }
  saveLayout();
  if (hadFocus || document.activeElement === document.body) cardNodes.get(id)?.focus({ preventScroll: true });
}

/** Shrink back into the card when it is on screen; otherwise fade and scale down in place. */
function flyHome(el: HTMLElement, id: string) {
  el.style.pointerEvents = "none";
  el.classList.remove("front");
  const done = () => el.remove();
  if (!motionOn()) return done();
  const card = cardNodes.get(id), b = boardEl.getBoundingClientRect();
  const to = card?.isConnected ? card.getBoundingClientRect() : null;
  const r = el.getBoundingClientRect();
  const home = to && to.width && to.bottom > b.top && to.top < b.bottom && to.right > b.left && to.left < b.right;
  const end = home ? { transform: `translate(${to.left - r.left}px, ${to.top - r.top}px) scale(${to.width / r.width}, ${to.height / r.height})`, opacity: .3 }
    : { transform: `translate(${r.width * .03}px, ${r.height * .03}px) scale(.94)`, opacity: 0 };
  el.querySelector(".twin-body")?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" });
  el.animate([{ transform: "none", opacity: 1 }, end], { duration: home ? 260 : 170, easing: "cubic-bezier(.4, 0, .2, 1)", fill: "forwards" }).finished.then(done, done);
}

const RESIZE_EDGES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const MIN_W = 360, MIN_H = 260;

/** Drag an edge or corner; the opposite edge stays put. */
function resizeWindow(e: PointerEvent, el: HTMLElement, f: Float, dir: string) {
  e.preventDefault();
  const h = e.target as HTMLElement, start = { ...f }, sx = e.clientX, sy = e.clientY;
  h.setPointerCapture(e.pointerId);
  document.body.classList.add("win-resizing");
  document.body.dataset.rz = dir;
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - sx, dy = ev.clientY - sy;
    if (dir.includes("e")) f.w = Math.min(innerWidth - start.x, Math.max(MIN_W, start.w + dx));
    if (dir.includes("s")) f.h = Math.min(innerHeight - start.y, Math.max(MIN_H, start.h + dy));
    if (dir.includes("w")) { const w = Math.max(MIN_W, Math.min(start.x + start.w, start.w - dx)); f.x = start.x + start.w - w; f.w = w; }
    if (dir.includes("n")) { const hh = Math.max(MIN_H, Math.min(start.y + start.h, start.h - dy)); f.y = start.y + start.h - hh; f.h = hh; }
    Object.assign(el.style, { width: `${f.w}px`, height: `${f.h}px`, translate: `${f.x}px ${f.y}px` });
  };
  const up = () => {
    h.removeEventListener("pointermove", move);
    h.removeEventListener("pointerup", up);
    h.removeEventListener("pointercancel", up);
    document.body.classList.remove("win-resizing");
    delete document.body.dataset.rz;
    saveLayout();
  };
  h.addEventListener("pointermove", move);
  h.addEventListener("pointerup", up);
  h.addEventListener("pointercancel", up);
}

function mountWindow(f: Float) {
  const el = document.createElement("div");
  el.className = "twin";
  el.dataset.id = f.id;
  el.setAttribute("role", "dialog");
  el.tabIndex = -1;
  el.innerHTML = `<div class="twin-bar"><span class="wi"></span><span class="tt"></span><button type="button" class="x" data-close="1" aria-label="Close">×</button></div><div class="twin-body"></div>`
    + RESIZE_EDGES.map((d) => `<i class="rz rz-${d}" data-rz="${d}" aria-hidden="true"></i>`).join("");
  const panel = panelFor(f.id);
  panel.hidden = false;
  el.querySelector(".twin-body")!.append(panel);
  Object.assign(el.style, { width: `${f.w}px`, height: `${f.h}px`, translate: `${f.x}px ${f.y}px` });
  winLayer.append(el);
  winEls.set(f.id, el);
  chrome(el, f.id);
  raise(f.id);
  return el;
}

/** z-order follows the floats array; the last one is on top. */
function raise(id: string) {
  const i = layout.floats.findIndex((f) => f.id === id);
  if (i < 0) return;
  const moved = i !== layout.floats.length - 1;
  layout.floats.push(...layout.floats.splice(i, 1));
  layout.floats.forEach((f, n) => {
    const el = winEls.get(f.id);
    if (!el) return;
    el.style.zIndex = String(n + 1);
    el.classList.toggle("front", n === layout.floats.length - 1);
  });
  if (moved) saveLayout();
}

/** The column dot and title on a window's bar or a dock tab. */
function chrome(el: HTMLElement, id: string) {
  const t = todoById(id);
  if (!t) return;
  el.querySelector(".wi")!.className = `wi t-${typeOf(t) ?? "todo"}`;
  setText(el.querySelector(".tt")!, t.title);
  el.title = t.title;
}

function setDockWidth(s: Side, size: number) {
  const dock = dockOf(s);
  dock.style.width = `${size}px`;
  dock.querySelector<HTMLElement>(".dock-in")!.style.width = `${size}px`;
}

/** Docks follow `layout.docks`: tabs in order, the active panel shown, a new dock grows in and an empty one shrinks away. */
function renderDocks(animate = true) {
  for (const s of SIDES) {
    const pane = layout.docks[s], dock = dockOf(s);
    if (!pane) { collapseDock(s, animate); continue; }
    const opening = dock.hidden || !!dock.dataset.closing;
    if (dock.dataset.closing) { delete dock.dataset.closing; dock.getAnimations().forEach((a) => a.cancel()); }
    dock.hidden = dividerOf(s).hidden = false;
    setDockWidth(s, pane.size);
    const bar = dock.querySelector<HTMLElement>(".tabs")!, body = dock.querySelector<HTMLElement>(".dock-body")!;
    const tabs = pane.tabs.map((id) => {
      const tab = bar.querySelector<HTMLElement>(`:scope > .tab[data-id="${CSS.escape(id)}"]`) ?? tabNode(id);
      tab.classList.toggle("on", id === pane.active);
      tab.setAttribute("aria-selected", String(id === pane.active));
      chrome(tab, id);
      return tab;
    });
    for (const el of [...bar.children]) if (!tabs.includes(el as HTMLElement)) el.remove();
    tabs.forEach((tab, i) => { if (bar.children[i] !== tab) bar.insertBefore(tab, bar.children[i] ?? null); });
    for (const id of pane.tabs) {
      if (arriving.has(id)) continue;
      const p = panelFor(id);
      if (p.parentElement !== body) body.append(p);
      p.hidden = id !== pane.active;
    }
    for (const p of [...body.children] as HTMLElement[]) if (!pane.tabs.includes(p.dataset.todo!)) p.remove();
    if (opening && animate && motionOn()) dock.animate([{ width: "0px" }, { width: `${pane.size}px` }], { duration: MOVE.ms, easing: MOVE.easing });
  }
}

function collapseDock(s: Side, animate: boolean) {
  const dock = dockOf(s);
  if (dock.hidden || dock.dataset.closing) return;
  dividerOf(s).hidden = true;
  const done = () => {
    if (layout.docks[s]) return;
    delete dock.dataset.closing;
    dock.hidden = true;
    dock.querySelector(".tabs")!.replaceChildren();
    dock.querySelector(".dock-body")!.replaceChildren();
  };
  if (!animate || !motionOn()) return done();
  dock.dataset.closing = "1";
  dock.animate([{ width: `${dock.offsetWidth}px` }, { width: "0px" }], { duration: 240, easing: EASE, fill: "forwards" }).finished
    .then(() => { if (dock.dataset.closing) { done(); dock.getAnimations().forEach((a) => a.cancel()); } }, () => {});
}

function tabNode(id: string) {
  const tab = document.createElement("div");
  tab.className = "tab";
  tab.dataset.id = id;
  tab.setAttribute("role", "tab");
  tab.innerHTML = `<span class="wi"></span><span class="tt"></span><button type="button" class="x" data-close="1" aria-label="Close tab" tabindex="-1">×</button>`;
  return tab;
}

function activate(s: Side, id: string) {
  const pane = layout.docks[s];
  if (!pane || pane.active === id) return;
  pane.active = id;
  renderDocks();
  saveLayout();
}

function panelFor(id: string) {
  let p = panels.get(id);
  if (!p) {
    p = buildPanel(id);
    panels.set(id, p);
    const t = todoById(id);
    if (t) updatePanel(p, t, true);
  }
  return p;
}

/** Every open panel, window bar, and tab. Fields being edited keep their text. */
function updateTickets() {
  for (const id of [...panels.keys()]) {
    const t = todoById(id);
    if (!t) { if (!arriving.has(id)) closeTicket(id); continue; }
    updatePanel(panels.get(id)!, t, false);
  }
  for (const [id, el] of winEls) chrome(el, id);
  for (const s of SIDES) for (const tab of dockOf(s).querySelectorAll<HTMLElement>(".tab")) chrome(tab, tab.dataset.id!);
}

function buildPanel(id: string) {
  const p = document.createElement("div");
  p.className = "tpanel";
  p.dataset.todo = id;
  const field = (label: string, f: string, ph: string) => `<label>${label}<input data-f="${f}" placeholder="${ph}" spellcheck="false" /></label>`;
  p.innerHTML = `<div class="panel-head"><span class="wi"></span><select data-col aria-label="Column"></select></div>
    <div class="details-in">
      <input class="f-title" data-f="title" aria-label="Title" />
      <div class="meta"></div>
      <textarea data-f="notes" rows="4" placeholder="Notes"></textarea>
      <label class="linkbox">Links, one per line<textarea data-f="links" rows="2" placeholder="https://…" spellcheck="false"></textarea></label>
      <div class="fields">${field("Tags", "tags", "a, b")}${field("Due", "due_at", "fri 5pm")}${field("Remind", "remind_at", "3h")}${field("Repeat", "every", "3h")}</div>
      <div class="fields"><label class="projbox">Project<select data-project aria-label="Project"></select></label>
        <label>Priority<select data-level aria-label="Priority"></select></label></div>
      <div class="inherited"></div>
      <div class="fields">${relations.map((key) => `<label>${directions[key]}<select data-dependency="${key}" aria-label="${directions[key]}"></select></label>`).join("")}</div>
      <div class="dependencies"></div>
      <div class="controls">
        <span class="snooze">snooze${[["1h", "1h"], ["3h", "3h"], ["Tomorrow", "tomorrow 9am"]].map(([l, v]) => `<button type="button" class="opt" data-snooze="${v}">${l}</button>`).join("")}</span>
        <span class="grow"></span><button type="button" class="opt" data-act="clear" hidden>Clear status</button>
        <button type="button" class="opt" data-act="open" hidden>Open session</button>
      </div>
      <div class="info"></div>
      <div class="sessions"></div>
    </div>`;
  p.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("a")) return;
    const d = target.closest<HTMLElement>("button")?.dataset;
    if (!d) return;
    if (d.related) return openTicket(d.related);
    if (d.remove && d.direction) return void patchTodo(id, { dependencies: { [`remove_${d.direction}`]: [d.remove] } }).catch(fail);
    if (d.snooze) return void post(`/api/todos/${id}/snooze`, { for: d.snooze }).then(() => flash(`Snoozed ${d.snooze}`), fail);
    if (d.session) return void openSession(id, Number(d.session));
    if (d.act === "clear") return void patchTodo(id, { agent_status: null }).catch(fail);
    if (d.act === "open") return void openSession(id);
  });
  p.addEventListener("input", (e) => {
    const el = e.target as HTMLElement;
    if (el.dataset.f) el.dataset.dirty = "1";
  });
  p.addEventListener("change", (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.f && el.dataset.dirty) return void saveField(id, el);
    if (el.dataset.dependency && el.value) {
      const other = el.value;
      el.value = "";
      return void patchTodo(id, { dependencies: { [el.dataset.dependency]: [other] } }).catch(fail);
    }
    if (el.matches("[data-project]")) return void chooseProject(id, el as unknown as HTMLSelectElement);
    if (el.matches("[data-level]")) return void patchTodo(id, { priority: el.value }).catch((e) => { fail(e); schedule(); });
    if (el.matches("[data-col]")) {
      const t = todoById(id);
      if (t) commitMove(t, el.value, null, null);
    }
  });
  return p;
}

function updateDependencies(p: HTMLElement, t: Todo) {
  const linked = new Set([t.id, ...t.blocks, ...t.blocked_by]);
  const choices = todos.filter((x) => live(x) && !linked.has(x.id))
    .sort((a, b) => Number(b.project === t.project) - Number(a.project === t.project) || a.title.localeCompare(b.title));
  const options = `<option value="">${choices.length ? "Add task…" : "No other tasks"}</option>`
    + choices.map((x) => `<option value="${esc(x.id)}">${esc(x.title)} · ${esc(projectName(x.project))} · ${esc(x.id)}</option>`).join("");
  for (const select of p.querySelectorAll<HTMLSelectElement>("[data-dependency]")) {
    if (select.dataset.v !== options) { select.dataset.v = options; select.innerHTML = options; }
    select.disabled = !choices.length;
  }
  const list = p.querySelector<HTMLElement>(".dependencies")!;
  const html = relations.flatMap((key) => t[key].map((id) => {
    const other = todoById(id);
    if (!other) return "";
    const title = esc(other.title), label = directions[key];
    return `<div class="dependency"><span>${label}</span>`
      + `<button type="button" data-related="${esc(id)}" title="${esc(projectName(other.project))} · ${esc(id)}">${title}</button>`
      + (live(other) ? "" : `<span>${other.status}</span>`)
      + `<button type="button" data-direction="${key}" data-remove="${esc(id)}" aria-label="Remove ${label} link to ${title}" title="Remove link">×</button></div>`;
  })).join("");
  if (list.dataset.v !== html) { list.dataset.v = html; list.innerHTML = html; }
}

function updatePanel(p: HTMLElement, t: Todo, force: boolean) {
  const values: Record<string, string> = {
    title: t.title, notes: t.notes ?? "", links: linksOf(t).join("\n"), tags: t.tags.join(", "), due_at: toLocalInput(t.due_at),
    remind_at: t.reminded_at ? "" : toLocalInput(t.remind_at), every: t.remind_every_minutes ? everyText(t.remind_every_minutes) : "",
  };
  for (const input of p.querySelectorAll<HTMLInputElement>("[data-f]")) {
    if (!force && (input.dataset.dirty || document.activeElement === input)) continue;
    const v = values[input.dataset.f!] ?? "";
    if (input.value !== v) input.value = v;
  }
  const sel = p.querySelector<HTMLSelectElement>("[data-col]")!;
  const opts = columns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
  if (sel.dataset.v !== opts) { sel.dataset.v = opts; sel.innerHTML = opts; }
  sel.value = t.column_id ?? "";
  p.querySelector(".panel-head .wi")!.className = `wi t-${typeOf(t) ?? "todo"}`;
  const psel = p.querySelector<HTMLSelectElement>("[data-project]")!;
  const popts = projects.filter((x) => !x.archived || x.id === t.project).map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join("")
    + `<option value="${NEW_PROJECT}">New project…</option>`;
  if (psel.dataset.v !== popts) { psel.dataset.v = popts; psel.innerHTML = popts; }
  psel.value = t.project;
  psel.className = `p-${t.project}`;
  const level = p.querySelector<HTMLSelectElement>("[data-level]")!;
  const optsPriority = PRIORITIES.map((key) => `<option value="${key}">${esc(labels[key])}</option>`).join("");
  if (level.dataset.v !== optsPriority) { level.dataset.v = optsPriority; level.innerHTML = optsPriority; }
  level.value = t.priority;
  level.className = `level-${t.priority}`;
  setText(p.querySelector<HTMLElement>(".inherited")!, t.priority === t.effective_priority ? ""
    : `Inherits ${labels[t.effective_priority]} while blocking another task.`);
  updateDependencies(p, t);
  const m = metaFor(t), meta = p.querySelector<HTMLElement>(".details-in > .meta")!;
  meta.className = `meta ${m?.cls ?? ""}`;
  if (meta.innerHTML !== (m?.html ?? "")) meta.innerHTML = m?.html ?? "";
  p.querySelector<HTMLElement>(".snooze")!.hidden = !live(t);
  p.querySelector<HTMLElement>("[data-act=clear]")!.hidden = !t.agent_status;
  p.querySelector<HTMLElement>("[data-act=open]")!.hidden = !t.sessions.length || !canOpen(t.sessions[0]!);
  const info = p.querySelector<HTMLElement>(".info")!;
  const html = infoLines(t).map((l) => `<div>${l}</div>`).join("");
  if (info.innerHTML !== html) info.innerHTML = html;
  const sessions = p.querySelector<HTMLElement>(".sessions")!;
  const sig = JSON.stringify([cfgRev, term.available, ...t.sessions.map((s) => [s.id, s.agent, s.session_id, s.cwd, s.pane_closed, s.role])]);
  if (sessions.dataset.v === sig) return;
  sessions.dataset.v = sig;
  sessions.innerHTML = t.sessions.map((s) => `<div class="sess"><span class="aico" title="${esc(agentOf(s.agent).label)}">${agentOf(s.agent).icon}</span>`
    + `<span>${esc(agentOf(s.agent).label)}</span>`
    + (s.role ? `<span class="role${s.role === "orchestrator" ? " orch" : ""}">${s.role}</span>` : "")
    + `<span class="faint">${esc(shortCwd(s.cwd))}${s.pane_closed ? " · pane closed" : ""}</span>`
    + (canOpen(s) ? `<button type="button" class="opt" data-session="${s.id}">Open</button>` : "") + `</div>`).join("");
}

function infoLines(t: Todo): string[] {
  const out: string[] = [];
  const who = (iso?: string | null, by?: string | null) => `<span class="faint">${by ? `${esc(by)} · ` : ""}${rel(iso ?? null)}</span>`;
  if (t.handoff) out.push(`<b>Handoff</b> ${linked(t.handoff, contextOf(t), { pill: true, tabbable: true })} ${who(t.handoff_at)}`);
  for (const p of t.prs ?? []) {
    out.push(`<b>${esc(prLabel(p, linkCfg))}</b> · ${esc(prParts(p).join(" · "))}`
      + ` <span class="faint">· ${p.updated_at ? `updated ${rel(p.updated_at)}` : `checked ${rel(p.checked_at)}`}</span>`);
  }
  if (t.auto_close === "pr") out.push(`<b>Auto-close</b> <span class="faint">${t.pr_state === "merged" ? "PRs merged" : "when every linked PR merges"}</span>`);
  if (!github.available && github.hint && cardLinks(t).some((r) => parsePrUrl(r.href))) out.push(`<b>PRs</b> <span class="faint">${esc(github.hint)}</span>`);
  if (t.agent_status) out.push(`<b>Status</b> ${who(t.status_at, t.status_by)}`);
  const refs = references([t.notes], linkCfg, contextOf(t));
  if (refs.length) out.push(`<b>Refs</b> ${refs.map((r) => refA(r, "ref pill", true)).join(" · ")}`);
  out.push(`<b>Created</b> <span class="faint">${rel(t.created_at)}${t.completed_at ? ` · closed ${rel(t.completed_at)}` : ""}</span>`);
  return out;
}

async function openSession(id: string, sessionRowId?: number) {
  try {
    const r = await post(`/api/todos/${id}/open${sessionRowId ? `?session=${sessionRowId}` : ""}`);
    flash(r.warning || r.detail || "Opened");
  } catch (e) { fail(e); }
}

async function saveField(id: string, input: HTMLInputElement | HTMLTextAreaElement) {
  const f = input.dataset.f!, v = input.value.trim();
  if (f === "title" && !v) return flash("Title can't be empty", true);
  const body = f === "links" ? { links: v.split("\n").map((l) => l.trim()).filter(Boolean) }
    : f === "every" ? { every: v } : f === "title" || f === "tags" ? { [f]: v } : { [f]: v || null };
  try {
    await patchTodo(id, body);
    delete input.dataset.dirty;
  } catch (e) { fail(e); }
}

// ---------- window and tab dragging ----------

type WinDrag = { id: string; el: HTMLElement; f: Float; ox: number; oy: number; sx: number; sy: number; lifted: boolean; zone: Zone | null; home: { x: number; y: number } | null };
type TabDrag = { id: string; side: Side; tab: HTMLElement; sx: number; sy: number; ox: number; moved: boolean };
let winDrag: WinDrag | null = null;
let tabDrag: TabDrag | null = null;

winLayer.addEventListener("pointerdown", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>(".twin");
  const f = el && floatOf(el.dataset.id!);
  if (!el || !f) return;
  raise(f.id);
  const rz = (e.target as HTMLElement).closest<HTMLElement>(".rz")?.dataset.rz;
  if (rz && e.button === 0) return resizeWindow(e, el, f, rz);
  const bar = (e.target as HTMLElement).closest(".twin-bar");
  if (!bar || e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
  e.preventDefault();
  winDrag = { id: f.id, el, f, ox: e.clientX - f.x, oy: e.clientY - f.y, sx: e.clientX, sy: e.clientY, lifted: false, zone: null, home: { x: f.x, y: f.y } };
});
winLayer.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>(".twin");
  if (el && (e.target as HTMLElement).closest("[data-close]")) closeTicket(el.dataset.id!);
});

function liftWin(d: WinDrag) {
  d.lifted = true;
  d.el.getAnimations().forEach((a) => a.finish());
  d.el.style.transformOrigin = `${d.ox}px ${d.oy}px`;
  d.el.classList.add("lifted");
  document.body.classList.add("dragging");
}

function moveWin(x: number, y: number) {
  const d = winDrag!;
  if (!d.lifted) {
    if (Math.hypot(x - d.sx, y - d.sy) < 4) return;
    liftWin(d);
  }
  d.f.x = x - d.ox;
  d.f.y = y - d.oy;
  d.el.style.translate = `${d.f.x}px ${d.f.y}px`;
  setZone(zoneAt(x, y));
}

/** Left or right of the workspace, or over an existing dock, which takes the window as a tab. */
function zoneAt(x: number, y: number): Zone | null {
  const ws = wsEl.getBoundingClientRect();
  if (y < ws.top || y > ws.bottom) return null;
  const left = layout.docks.left ? dockOf("left").getBoundingClientRect().right : ws.left + EDGE;
  const right = layout.docks.right ? dockOf("right").getBoundingClientRect().left : ws.right - EDGE;
  if (x < left) return { side: "left", tab: !!layout.docks.left };
  if (x > right) return { side: "right", tab: !!layout.docks.right };
  return null;
}

function setZone(z: Zone | null) {
  const d = winDrag!;
  if (z?.side === d.zone?.side && z?.tab === d.zone?.tab) return;
  d.zone = z;
  for (const s of SIDES) dockOf(s).classList.toggle("tab-target", !!z?.tab && z.side === s);
  if (!z) return hideZone();
  const ws = wsEl.getBoundingClientRect(), w = clampDock(z.side, ws.width * .4);
  showZone(z.tab ? dockOf(z.side).getBoundingClientRect() : new DOMRect(z.side === "left" ? ws.left : ws.right - w, ws.top, w, ws.height));
}

function showZone(r: DOMRect) {
  const fresh = zoneEl.hidden || !!zoneEl.dataset.out;
  delete zoneEl.dataset.out;
  zoneEl.getAnimations().forEach((a) => a.cancel());
  if (fresh) zoneEl.style.transition = "none";
  zoneEl.hidden = false;
  Object.assign(zoneEl.style, { left: `${r.left + 6}px`, top: `${r.top + 6}px`, width: `${r.width - 12}px`, height: `${r.height - 12}px` });
  if (!fresh) return;
  void zoneEl.offsetWidth;
  zoneEl.style.transition = "";
  if (motionOn()) zoneEl.animate([{ opacity: 0, transform: "scale(.97)" }, { opacity: 1, transform: "none" }], { duration: SETTLE.ms, easing: SETTLE.easing });
}

function hideZone() {
  if (zoneEl.hidden || zoneEl.dataset.out) return;
  if (!motionOn()) { zoneEl.hidden = true; return; }
  zoneEl.dataset.out = "1";
  zoneEl.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, fill: "forwards" }).finished.then(() => {
    if (!zoneEl.dataset.out) return;
    delete zoneEl.dataset.out;
    zoneEl.hidden = true;
    zoneEl.getAnimations().forEach((a) => a.cancel());
  }, () => {});
}

function dropWin(cancel: boolean) {
  const d = winDrag!;
  winDrag = null;
  document.body.classList.remove("dragging");
  for (const s of SIDES) dockOf(s).classList.remove("tab-target");
  hideZone();
  if (!d.lifted) return;
  if (!cancel && d.zone) return dockTicket(d.id, d.zone.side);
  if (cancel && d.home) Object.assign(d.f, d.home);
  const from = d.el.getBoundingClientRect();
  clampFloat(d.f);
  d.el.classList.remove("lifted");
  d.el.style.translate = `${d.f.x}px ${d.f.y}px`;
  const dx = from.left - d.f.x, dy = from.top - d.f.y;
  if (motionOn() && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
    d.el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: SETTLE.ms, easing: SETTLE.easing });
  }
  saveLayout();
}

/** The window flies from where it is into the dock's rect while a new dock grows in; then its panel moves in. */
function dockTicket(id: string, s: Side) {
  const el = winEls.get(id);
  layout.floats = layout.floats.filter((f) => f.id !== id);
  winEls.delete(id);
  const pane = layout.docks[s] ??= { tabs: [], active: id, size: clampDock(s, wsEl.clientWidth * .4) };
  if (!pane.tabs.includes(id)) pane.tabs.push(id);
  pane.active = id;
  saveLayout();
  if (!el || !motionOn()) { el?.remove(); return renderDocks(false); }
  arriving.add(id);
  renderDocks();
  // .dock-in has the dock's full width and hugs the outer edge, so its rect is final while the dock grows.
  const to = dockOf(s).querySelector(".dock-in")!.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  el.classList.remove("lifted", "front");
  el.classList.add("landing");
  Object.assign(el.style, { transition: "none", scale: "1", transformOrigin: "0 0" });
  const done = () => {
    el.remove();
    arriving.delete(id);
    if (panels.has(id)) renderDocks(false);
  };
  el.animate([
    { translate: `${r.left}px ${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, borderRadius: "12px" },
    { translate: `${to.left}px ${to.top}px`, width: `${to.width}px`, height: `${to.height}px`, borderRadius: "0px" },
  ], { duration: SETTLE.ms, easing: SETTLE.easing, fill: "forwards" }).finished.then(done, done);
}

wsEl.addEventListener("pointerdown", (e) => {
  const target = e.target as HTMLElement;
  const div = target.closest<HTMLElement>(".divider");
  if (div && e.button === 0) return startResize(e, div);
  const tab = target.closest<HTMLElement>(".tab");
  if (!tab) return;
  if (e.button === 1) e.preventDefault();
  if (e.button !== 0 || target.closest("button")) return;
  const r = tab.getBoundingClientRect();
  tabDrag = { id: tab.dataset.id!, side: tab.closest<HTMLElement>(".dock")!.dataset.side as Side, tab, sx: e.clientX, sy: e.clientY, ox: e.clientX - r.left, moved: false };
});
wsEl.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const tab = target.closest<HTMLElement>(".tab");
  if (!tab) return;
  if (target.closest("[data-close]")) return closeTicket(tab.dataset.id!);
  activate(tab.closest<HTMLElement>(".dock")!.dataset.side as Side, tab.dataset.id!);
});
wsEl.addEventListener("auxclick", (e) => {
  const tab = (e.target as HTMLElement).closest<HTMLElement>(".tab");
  if (tab && e.button === 1) { e.preventDefault(); closeTicket(tab.dataset.id!); }
});

/** Within the bar a tab reorders live; pulled away from it, it becomes a floating window under the pointer. */
function moveTab(x: number, y: number) {
  const d = tabDrag!;
  if (!d.moved && Math.hypot(x - d.sx, y - d.sy) < 5) return;
  d.moved = true;
  const pane = layout.docks[d.side];
  if (!pane) { tabDrag = null; return; }
  const bar = d.tab.parentElement!, b = bar.getBoundingClientRect();
  if (y < b.top - 24 || y > b.bottom + 24 || x < b.left - 24 || x > b.right + 24) return detach(d, x, y);
  const tabs = [...bar.children] as HTMLElement[];
  const rest = tabs.filter((t) => t !== d.tab);
  const ref = rest.find((t) => { const r = t.getBoundingClientRect(); return x < r.left + r.width / 2; }) ?? null;
  if (d.tab.nextElementSibling === ref || (!ref && bar.lastElementChild === d.tab)) return;
  const before = new Map(tabs.map((t) => [t, t.getBoundingClientRect().left]));
  for (const t of tabs) running.get(t)?.cancel();
  bar.insertBefore(d.tab, ref);
  pane.tabs = ([...bar.children] as HTMLElement[]).map((t) => t.dataset.id!);
  if (!motionOn()) return;
  for (const t of rest) {
    const dx = before.get(t)! - t.getBoundingClientRect().left;
    if (Math.abs(dx) > .5) running.set(t, t.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: MOVE.ms, easing: MOVE.easing }));
  }
}

function detach(d: TabDrag, x: number, y: number) {
  tabDrag = null;
  const pane = layout.docks[d.side]!;
  pane.tabs = pane.tabs.filter((id) => id !== d.id);
  if (pane.active === d.id) pane.active = pane.tabs[0] ?? "";
  if (!pane.tabs.length) delete layout.docks[d.side];
  const f = newFloat(d.id);
  const ox = Math.min(d.ox + 12, f.w - 60), oy = BAR_H / 2;
  Object.assign(f, { x: x - ox, y: y - oy });
  layout.floats.push(f);
  const el = mountWindow(f);
  renderDocks();
  winDrag = { id: d.id, el, f, ox, oy, sx: x, sy: y, lifted: false, zone: null, home: null };
  liftWin(winDrag);
  moveWin(x, y);
  if (motionOn()) el.animate([{ opacity: 0, transform: "scale(.92)" }, { opacity: 1, transform: "none" }], { duration: 180, easing: EASE });
  saveLayout();
}

function startResize(e: PointerEvent, div: HTMLElement) {
  const s = div.dataset.side as Side, pane = layout.docks[s];
  if (!pane) return;
  e.preventDefault();
  const ws = wsEl.getBoundingClientRect();
  document.body.classList.add("resizing");
  const move = (ev: PointerEvent) => {
    pane.size = clampDock(s, s === "left" ? ev.clientX - ws.left : ws.right - ev.clientX);
    setDockWidth(s, pane.size);
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
    document.body.classList.remove("resizing");
    saveLayout();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}

addEventListener("pointermove", (e) => {
  if (winDrag) moveWin(e.clientX, e.clientY);
  else if (tabDrag) moveTab(e.clientX, e.clientY);
});
addEventListener("pointerup", () => {
  if (winDrag) dropWin(false);
  if (tabDrag) { if (tabDrag.moved) saveLayout(); tabDrag = null; }
});
addEventListener("pointercancel", () => {
  if (winDrag) dropWin(true);
  tabDrag = null;
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && winDrag?.lifted) { e.preventDefault(); e.stopImmediatePropagation(); dropWin(true); }
}, true);
addEventListener("resize", () => {
  for (const f of layout.floats) {
    clampFloat(f);
    const el = winEls.get(f.id);
    if (el) Object.assign(el.style, { width: `${f.w}px`, height: `${f.h}px`, translate: `${f.x}px ${f.y}px` });
  }
  for (const s of SIDES) { const p = layout.docks[s]; if (p) { p.size = clampDock(s, p.size); setDockWidth(s, p.size); } }
});

/** The floating window that holds focus, else the top one. Docked tabs stay open on Escape. */
function focusedTicket(target: Element): string | null {
  const win = target.closest<HTMLElement>(".twin");
  if (win) return win.dataset.id!;
  return target.closest(".dock") ? null : layout.floats.at(-1)?.id ?? null;
}

const NEW_PROJECT = "+new"; // never a slug

/** Patch the todo's project; "New project…" prompts for a name and creates it first. */
async function chooseProject(id: string, sel: HTMLSelectElement) {
  const t = todoById(id);
  let slug = sel.value;
  if (slug === NEW_PROJECT) {
    const name = prompt("New project name")?.trim();
    if (!name) { sel.value = t?.project ?? "general"; return; }
    try { slug = (await post("/api/projects", { name })).id; } catch (e) { sel.value = t?.project ?? "general"; return fail(e); }
  }
  if (t && slug !== t.project) patchTodo(id, { project: slug }).catch(fail);
}

// ---------- capture ----------

const chipNodes = new Map<string, HTMLElement>();
const linkChip = (r: { label: string; kind: string }) => `${vico(r.kind) || "↗ "}${esc(r.label)}`;
function chip(key: string, html: string, cls: string, color?: string) {
  let el = chipNodes.get(key);
  if (!el) { el = document.createElement("span"); chipNodes.set(key, el); }
  el.className = `chip ${cls}`;
  if (color) el.style.setProperty("--c", color);
  if (el.innerHTML !== html) el.innerHTML = html;
  return el;
}

let aiParse: { text: string; m: Record<string, any> } | null = null;
let aiTimer: Timer | undefined;
let aiInflight = "";

function aiChips(q: ReturnType<typeof parseQuickAdd>) {
  const m = aiParse && aiParse.text === captureEl.value.trim() ? aiParse.m : null;
  if (!m) return [];
  const filled = new Set<string>(m.ai_filled);
  const out: HTMLElement[] = [];
  if (filled.has("project")) out.push(chip("a:project", `<span class="dot"></span>${esc(projectName(m.project))}`, `ai p-${m.project}`));
  if (filled.has("tags")) for (const t of m.tags as string[]) if (!q.tags.includes(t)) out.push(chip(`a:t:${t}`, `#${esc(t)}`, "ai tag", tagColor(t)));
  if (filled.has("due_at")) out.push(chip("a:due", `due ${shortWhen(m.due_at)}`, "ai when"));
  if (filled.has("remind_at")) out.push(chip("a:remind", `remind ${shortWhen(m.remind_at)}`, "ai when"));
  if (filled.has("every_minutes")) out.push(chip("a:every", `every ${everyText(m.every_minutes)}`, "ai when"));
  if (filled.has("link")) out.push(chip("a:link", linkChip(describeUrl(m.link, linkCfg)), "ai link"));
  if (filled.has("waiting_on")) out.push(chip("a:wait", `waiting on ${esc(m.waiting_on)}`, "ai"));
  return out;
}

function renderPreview() {
  const q = parseQuickAdd(captureEl.value);
  reconcile(previewEl, [
    ...(q.priority ? [chip("p:priority", esc(labels[q.priority]), `level-${q.priority}`)] : []),
    ...(q.project ? [chip("p:project", `<span class="dot"></span>${esc(projectName(q.project))}`, `p-${q.project}`)] : []),
    ...q.tags.map((t) => chip(`p:t:${t}`, `#${esc(t)}`, "tag", tagColor(t))),
    ...(q.due_at ? [chip("p:due", `due ${shortWhen(q.due_at)}`, "when")] : []),
    ...(q.remind_at ? [chip("p:remind", `remind ${shortWhen(q.remind_at)}`, "when")] : []),
    ...(q.every_minutes ? [chip("p:every", `every ${everyText(q.every_minutes)}`, "when")] : []),
    ...q.links.map((l) => chip(`p:link:${l}`, linkChip(describeUrl(l, linkCfg)), "link")),
    ...references([q.title], linkCfg, prContext(q, linkCfg)).map((r) => chip(`p:r:${r.href}`, linkChip(r), `ref k-${r.kind}`)),
    ...aiChips(q),
  ]);
}

function scheduleAiParse() {
  clearTimeout(aiTimer);
  const text = captureEl.value.trim();
  if (aiParse && aiParse.text !== text) aiParse = null;
  if (text.split(/\s+/).length < 3 || text === aiInflight || aiParse?.text === text) return;
  aiTimer = setTimeout(async () => {
    aiInflight = text;
    try {
      const m = await api("/api/parse", { method: "POST", body: JSON.stringify({ text }) });
      if (captureEl.value.trim() === text) { aiParse = { text, m }; renderPreview(); }
    } catch {} finally { if (aiInflight === text) aiInflight = ""; }
  }, 350);
}

async function submitCapture() {
  const text = captureEl.value.trim();
  if (!text || !parseQuickAdd(text).title) return;
  clearTimeout(aiTimer);
  captureEl.value = "";
  aiParse = null;
  renderPreview();
  try { await post("/api/capture", { text }); } catch (e) { captureEl.value = text; renderPreview(); fail(e); }
}
captureEl.addEventListener("input", () => { renderPreview(); scheduleAiParse(); });

// ---------- keyboard ----------

function visibleGrid(): HTMLElement[][] {
  return columns.filter((c) => !c.collapsed).map((c) => [...colNodes.get(c.id)!.querySelectorAll<HTMLElement>(".card")]);
}

function selectCard(id: string | null) {
  if (id === selectedId) return;
  if (selectedId) cardNodes.get(selectedId)?.classList.remove("sel");
  selectedId = id;
  if (id) cardNodes.get(id)?.classList.add("sel");
}

boardEl.addEventListener("focusin", (e) => {
  const card = (e.target as HTMLElement).closest<HTMLElement>(".card");
  if (!card) return;
  running.get(card)?.cancel();
  selectCard(card.dataset.id!);
});

function focusCard(el: HTMLElement | undefined) {
  if (!el?.isConnected) return;
  running.get(el)?.cancel();
  selectCard(el.dataset.id!);
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: motionOn() ? "smooth" : "auto" });
}

function step(card: HTMLElement | null, dx: number, dy: number) {
  const grid = visibleGrid().filter((g) => g.length);
  if (!grid.length) return;
  let ci = card ? grid.findIndex((g) => g.includes(card)) : -1;
  if (ci < 0) return focusCard(grid[0]![0]);
  let ri = grid[ci]!.indexOf(card!);
  if (dy) ri = Math.max(0, Math.min(grid[ci]!.length - 1, ri + dy));
  if (dx) { ci = Math.max(0, Math.min(grid.length - 1, ci + dx)); ri = Math.min(ri, grid[ci]!.length - 1); }
  focusCard(grid[ci]![ri]);
}

/** Move the focused card to the next or previous open column, keeping it focused. */
function shift(id: string, dir: number) {
  const t = todoById(id);
  const open = columns.filter((c) => !c.collapsed);
  const i = open.findIndex((c) => c.id === t?.column_id);
  const to = open[i + dir];
  if (!t || !to) return;
  commitMove(t, to.id, null, null);
  requestAnimationFrame(() => focusCard(cardNodes.get(id)));
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const target = e.target as HTMLElement;
  if (target.matches("input, textarea, select")) {
    const input = target as HTMLInputElement;
    if (e.key === "Escape") {
      e.preventDefault();
      const win = input.closest<HTMLElement>(".twin");
      if (input.closest(".tpanel")) {
        // Unsaved edits: Escape only blurs, which saves them. Docked tabs never close on Escape.
        const dirty = !!input.dataset.dirty;
        input.blur();
        if (win && !dirty) closeTicket(win.dataset.id!);
        else if (win) win.focus({ preventScroll: true });
      }
      else if (input.value) { input.value = ""; input.dispatchEvent(new Event("input")); }
      else input.blur();
    } else if (e.key === "Enter" && input === captureEl) {
      e.preventDefault();
      submitCapture();
    } else if (e.key === "Enter" && input.closest(".tpanel") && input.tagName === "INPUT") {
      e.preventDefault();
      input.blur();
    } else if (input === searchEl && (e.key === "Enter" || e.key === "ArrowDown")) {
      e.preventDefault();
      step(null, 0, 1);
    }
    return;
  }
  const card = target.closest<HTMLElement>(".card");
  const id = card?.dataset.id ?? selectedId ?? undefined;
  switch (e.key) {
    case "/": searchEl.focus(); searchEl.select(); break;
    case "n": case "c": captureEl.focus(); break;
    case "ArrowDown": case "j": step(card, 0, 1); break;
    case "ArrowUp": case "k": step(card, 0, -1); break;
    case "ArrowLeft": case "h": step(card, -1, 0); break;
    case "ArrowRight": case "l": step(card, 1, 0); break;
    case "[": if (!id) return; shift(id, -1); break;
    case "]": if (!id) return; shift(id, 1); break;
    case "Enter": if (!card) return; openTicket(card.dataset.id!, card.getBoundingClientRect()); break;
    case "x": {
      if (!id) return;
      const t = todoById(id), done = columns.find((c) => c.type === "done");
      if (t && done) commitMove(t, done.id, null, null);
      break;
    }
    case "o": if (!id) return; openSession(id); break;
    case "m": case "F10": {
      if (e.key === "F10" && !e.shiftKey) return;
      const el = card ?? (id ? cardNodes.get(id) : undefined);
      if (!el?.isConnected) return;
      cardMenu(el);
      break;
    }
    case "s": if (!id) return; post(`/api/todos/${id}/snooze`, { for: "3h" }).then(() => flash("Snoozed 3h"), fail); break;
    case "e":
      if (!id) return;
      openTicket(id, cardNodes.get(id)?.isConnected ? cardNodes.get(id)!.getBoundingClientRect() : null);
      panels.get(id)?.querySelector<HTMLInputElement>("[data-f=title]")?.focus();
      break;
    case "Escape": {
      const open = focusedTicket(target);
      if (open) closeTicket(open);
      else if (filtersActive()) { view = emptyView(); search = searchEl.value = ""; saveView(); render(); }
      else {
        (document.activeElement as HTMLElement | null)?.blur();
        selectCard(null);
      }
      break;
    }
    default: return;
  }
  e.preventDefault();
});

// ---------- render and live data ----------

function render() {
  cancelAnimationFrame(frame);
  frame = 0;
  if (!loaded || drag?.clone) return;
  board = filterBoard(todos, events, columns, projects, view, search);
  const next = rankNext(board.todos, columns, board.events).slice(0, 6);
  focusRank = focusOn ? new Map(next.map((n, i) => [n.t.id, i])) : new Map();
  renderFilters();
  renderBoard();
  renderSide(next);
  if (!restored) restoreLayout();
  updateTickets();
  firstPaint = false;
  if (pendingHash) { const id = pendingHash; pendingHash = null; reveal(id); }
}
const schedule = () => { frame ||= requestAnimationFrame(render); };

let pendingHash: string | null = null;
function readHash() {
  pendingHash = decodeURIComponent(location.hash.slice(1)) || null;
  if (pendingHash) schedule();
}

async function refetch() {
  try {
    const [p, t, c, e] = await Promise.all([api("/api/projects"), api("/api/todos"), api("/api/columns"), api("/api/events")]);
    setProjects(p);
    [todos, columns, events] = [t, c, e];
    schedule();
  } catch {}
}

function connect() {
  const es = new EventSource("/events");
  let got = 0;
  const ready = () => { if (++got >= 4 || loaded) { loaded = true; schedule(); } };
  es.addEventListener("projects", (ev) => { setProjects(JSON.parse((ev as MessageEvent).data)); ready(); });
  es.addEventListener("columns", (ev) => { columns = JSON.parse((ev as MessageEvent).data); ready(); });
  es.addEventListener("events", (ev) => { events = JSON.parse((ev as MessageEvent).data); ready(); });
  es.addEventListener("todos", (ev) => { todos = JSON.parse((ev as MessageEvent).data); ready(); });
  es.addEventListener("reminder", (ev) => {
    const r = JSON.parse((ev as MessageEvent).data) as { title: string; kind: string };
    flash(r.kind === "due" ? r.title : `Reminder: ${r.title}`);
  });
  es.onerror = () => { es.close(); setTimeout(connect, 1000); };
}

fetch("/api/config").then((r) => (r.ok ? r.json() : null)).then((d) => {
  if (!d?.links) return;
  const config = normalizeConfig(d);
  linkCfg = config.links;
  labels = config.priorityLabels;
  renderPreview();
  if (Array.isArray(d.agents)) agents = d.agents;
  if (d.terminal) term = d.terminal;
  if (d.github) github = d.github;
  cfgRev++;
  schedule();
}, () => {});

addEventListener("hashchange", readHash);
addEventListener("resize", () => placeHighlight(null));
setInterval(schedule, 30_000);
connect();
readHash();

// ---------- hold Space to pan ----------

/** Hold Space and drag anywhere to pan: sideways scrolls the board, up and down scrolls the column under the pointer. */
let spaceHeld = false;
let pan: { x: number; y: number; left: number; col: HTMLElement | null; top: number } | null = null;
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);
const endPan = () => { pan = null; document.body.classList.remove("pan-drag"); };
const releaseSpace = () => { spaceHeld = false; endPan(); document.body.classList.remove("panning"); };
addEventListener("keydown", (e) => {
  if (e.code !== "Space" || typing(e.target) || e.target === countColumnsSummary || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  if (!spaceHeld) { spaceHeld = true; document.body.classList.add("panning"); }
}, true);
addEventListener("keyup", (e) => {
  if (e.code !== "Space" || !spaceHeld) return;
  e.preventDefault();
  releaseSpace();
}, true);
addEventListener("blur", releaseSpace);
addEventListener("pointerdown", (e) => {
  if (!spaceHeld || e.button !== 0) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const under = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.matches(".cards")) as HTMLElement | undefined;
  pan = { x: e.clientX, y: e.clientY, left: boardEl.scrollLeft, col: under ?? null, top: under?.scrollTop ?? 0 };
  document.body.classList.add("pan-drag");
}, true);
addEventListener("pointermove", (e) => {
  if (!pan) return;
  e.stopImmediatePropagation();
  boardEl.scrollLeft = pan.left - (e.clientX - pan.x);
  if (pan.col) pan.col.scrollTop = pan.top - (e.clientY - pan.y);
}, true);
addEventListener("pointerup", (e) => { if (pan) { e.stopImmediatePropagation(); endPan(); } }, true);
addEventListener("pointercancel", endPan, true);
addEventListener("click", (e) => { if (spaceHeld) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);

// ---------- sidebars ----------

/** Show or hide each sidebar from the header buttons or [ and ]; remembered across reloads. */
const SB_KEY = "todos.sidebars";
const appEl = document.querySelector<HTMLElement>(".app")!;
function setSidebar(side: "left" | "right", show: boolean) {
  appEl.classList.toggle(`no-${side}`, !show);
  document.querySelector(`.sbtoggle[data-sb="${side}"]`)?.classList.toggle("off", !show);
  localStorage.setItem(SB_KEY, JSON.stringify({ left: !appEl.classList.contains("no-left"), right: !appEl.classList.contains("no-right") }));
}
const toggleSidebar = (side: "left" | "right") => setSidebar(side, appEl.classList.contains(`no-${side}`));
{
  const saved = (() => { try { return JSON.parse(localStorage.getItem(SB_KEY) || "{}"); } catch { return {}; } })();
  appEl.style.transition = "none";
  if (saved.left === false) setSidebar("left", false);
  if (saved.right === false) setSidebar("right", false);
  requestAnimationFrame(() => requestAnimationFrame(() => { appEl.style.transition = ""; }));
}
for (const b of document.querySelectorAll<HTMLElement>(".sbtoggle")) b.addEventListener("click", () => toggleSidebar(b.dataset.sb as "left" | "right"));
addEventListener("keydown", (e) => {
  if ((e.key !== "[" && e.key !== "]") || typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  toggleSidebar(e.key === "[" ? "left" : "right");
});

// ---------- copy id ----------

/** Cmd+Shift+C copies the id of the card under the pointer, else the focused card, ticket window, or side item. */
let hoverId: string | null = null;
const idOf = (el: Element | null) => {
  const n = el?.closest<HTMLElement>(".card, .twin, .tpanel, .item[data-todo], .tab[data-id]");
  return n ? (n.dataset.todo ?? n.dataset.id ?? null) : null;
};
document.addEventListener("pointerover", (e) => { hoverId = idOf(e.target as Element); });
document.addEventListener("pointerleave", () => { hoverId = null; });
addEventListener("keydown", (e) => {
  if (!e.metaKey || !e.shiftKey || e.altKey || e.ctrlKey || e.key.toLowerCase() !== "c") return;
  const id = hoverId ?? idOf(document.activeElement) ?? selectedId;
  if (!id || !todoById(id)) return;
  e.preventDefault();
  e.stopPropagation();
  copy(id, id);
}, true);
