#!/usr/bin/env bun
// Install or remove the user LaunchAgents for the server and the notifier app.
// Usage: bun scripts/agents.ts install|uninstall [--dry-run DIR]
import { $ } from "bun";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { todosHome } from "../src/paths.ts";

const home = homedir();
const repo = join(import.meta.dir, "..");
const logs = todosHome();
const PATH = [join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", join(home, ".local", "bin")].join(":");
const notifierExe = join(home, "Applications", "Todos Notifier.app", "Contents", "MacOS", "Todos Notifier");

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const plist = (label: string, args: string[], log: string, cwd?: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
${cwd ? `  <key>WorkingDirectory</key><string>${xml(cwd)}</string>\n` : ""}  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(PATH)}</string>${process.env.TODOS_HOME ? `<key>TODOS_HOME</key><string>${xml(process.env.TODOS_HOME)}</string>` : ""}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;

const agents = [
  { label: "local.todos.server", body: plist("local.todos.server", [process.execPath, "server.ts"], join(logs, "server.log"), repo) },
  // Running the bundle's executable directly keeps it under launchd, so KeepAlive restarts it.
  { label: "local.todos.notifier", body: plist("local.todos.notifier", [notifierExe], join(logs, "notifier.log")) },
];

const [cmd, flag, dryDir] = process.argv.slice(2);
const dry = flag === "--dry-run";
if (dry && !dryDir) throw new Error("--dry-run needs a directory");
const dir = dry ? dryDir! : join(home, "Library", "LaunchAgents");
const domain = `gui/${userInfo().uid}`;

if (cmd === "install") {
  if (!existsSync(notifierExe)) console.warn(`Warning: ${notifierExe} is missing. Run \`bun run build:notifier\` first.`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  for (const a of agents) {
    const path = join(dir, `${a.label}.plist`);
    writeFileSync(path, a.body);
    if (dry) { console.log(`wrote ${path}`); continue; }
    await $`launchctl bootout ${domain}/${a.label}`.quiet().nothrow();
    await $`launchctl bootstrap ${domain} ${path}`;
    console.log(`loaded ${a.label}`);
  }
} else if (cmd === "uninstall") {
  for (const a of agents) {
    const path = join(dir, `${a.label}.plist`);
    if (!dry) await $`launchctl bootout ${domain}/${a.label}`.quiet().nothrow();
    if (existsSync(path)) unlinkSync(path);
    console.log(`removed ${a.label}`);
  }
} else {
  console.error("Usage: bun scripts/agents.ts install|uninstall [--dry-run DIR]");
  process.exit(1);
}
