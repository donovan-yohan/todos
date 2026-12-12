import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/** Data home: TODOS_HOME, else $XDG_DATA_HOME/todos, else ~/.local/share/todos. */
export function todosHome(env: Env = process.env, home: string = homedir()): string {
  if (env.TODOS_HOME) return env.TODOS_HOME;
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "todos");
}

/** TODOS_DB overrides only the database file. */
export const dbPath = (env: Env = process.env) => env.TODOS_DB || join(todosHome(env), "todos.db");
export const logPath = (env: Env = process.env) => join(todosHome(env), "hook.log");
export const configPath = (env: Env = process.env) => join(todosHome(env), "config.json");
