#!/usr/bin/env bun
// Compile notifier/main.swift and assemble an ad-hoc signed ~/Applications/Todos Notifier.app.
import { $ } from "bun";
import { copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const APP = join(homedir(), "Applications", "Todos Notifier.app");
const macos = join(APP, "Contents", "MacOS");

mkdirSync(macos, { recursive: true });
await $`swiftc -O -swift-version 5 -o ${join(macos, "Todos Notifier")} ${join(root, "notifier", "main.swift")} -framework Cocoa -framework UserNotifications`;
copyFileSync(join(root, "notifier", "Info.plist"), join(APP, "Contents", "Info.plist"));
await $`codesign -s - --force --deep ${APP}`;
await $`codesign --verify --verbose ${APP}`;
console.log(`Built ${APP}`);
