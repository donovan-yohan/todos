/** Shared with the UI. File loading is in config-file.ts. */
import { priorityLabels, type Priority } from "./priority.ts";

export type LinkConfig = {
  linearWorkspace: string;
  linearPrefixes: string[];
  githubOwner: string;
  githubDefaultRepo: string;
  slackDomain: string;
  /** Slack workspace id (T0000000000); deep links need it. */
  slackTeamId: string;
  /** "app" opens Slack and Linear links in the desktop app via deep links; "web" keeps https URLs. */
  openIn: { slack: OpenIn; linear: OpenIn };
};
export type OpenIn = "app" | "web";

/** Empty values disable the patterns that need them. */
export const DEFAULT_LINK_CONFIG: LinkConfig = {
  linearWorkspace: "",
  linearPrefixes: [],
  githubOwner: "",
  githubDefaultRepo: "",
  slackDomain: "",
  slackTeamId: "",
  openIn: { slack: "web", linear: "web" },
};

/** `categories` is legacy: projects replaced it, and the first open after the upgrade seeds a project from each entry. */
export type Config = { links: LinkConfig; categories: string[]; priorityLabels: Record<Priority, string> };

export function mergeLinkConfig(raw: unknown): LinkConfig {
  const c = { ...DEFAULT_LINK_CONFIG, openIn: { ...DEFAULT_LINK_CONFIG.openIn } };
  if (!raw || typeof raw !== "object") return c;
  const r = raw as Record<string, unknown>;
  for (const k of ["linearWorkspace", "githubOwner", "githubDefaultRepo", "slackDomain", "slackTeamId"] as const) {
    if (typeof r[k] === "string") c[k] = r[k].trim();
  }
  const o = r.openIn && typeof r.openIn === "object" ? (r.openIn as Record<string, unknown>) : {};
  for (const k of ["slack", "linear"] as const) if (o[k] === "app" || o[k] === "web") c.openIn[k] = o[k];
  if (Array.isArray(r.linearPrefixes)) c.linearPrefixes = r.linearPrefixes.filter((p) => typeof p === "string" && /^[A-Za-z]+$/.test(p));
  return c;
}

/** Old category names, lowercase words with hyphens; an absent or empty list is []. */
export function normalizeCategories(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const c of list) {
    const name = typeof c === "string" ? c.trim().toLowerCase() : "";
    if (/^[a-z0-9][a-z0-9-]*$/.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

export function normalizeConfig(raw: unknown): Config {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { links: mergeLinkConfig(r.links), categories: normalizeCategories(r.categories), priorityLabels: priorityLabels(r.priorityLabels) };
}

let current: Config = normalizeConfig({});
export const getConfig = () => current;
export const setConfig = (c: Config) => { current = c; };
