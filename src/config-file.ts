import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, normalizeConfig, setConfig } from "./config.ts";
import { configPath, todosHome } from "./paths.ts";

const readJson = (path: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
};

/** Reads config.json, with a legacy links.json merged under it, and makes it the active config. */
export function loadConfig(): Config {
  const base = readJson(join(todosHome(), "links.json"));
  const file = readJson(configPath());
  const links = { ...base, ...((file.links as object | undefined) ?? {}) };
  const c = normalizeConfig({ ...file, links });
  setConfig(c);
  return c;
}
