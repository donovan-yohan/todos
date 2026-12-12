#!/usr/bin/env bun
// Copy the built Todos.app to ~/Applications/Todos.app. Run `bun run build:desktop` first.
import { $ } from "bun";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const built = join(import.meta.dir, "..", "desktop", "src-tauri", "target", "release", "bundle", "macos", "Todos.app");
const target = join(homedir(), "Applications", "Todos.app");
if (!existsSync(built)) throw new Error(`No build at ${built}. Run bun run build:desktop.`);

await $`pkill -x todos-desktop`.nothrow().quiet();
if (existsSync(target)) rmSync(target, { recursive: true });
await $`ditto ${built} ${target}`;
await $`codesign --verify --verbose ${target}`;
console.log(`Installed ${target}`);
