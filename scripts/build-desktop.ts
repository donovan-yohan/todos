#!/usr/bin/env bun
// Build desktop/ into Todos.app with the Tauri CLI (`cargo install tauri-cli --version "^2" --locked`).
// tauri.conf.json's beforeBuildCommand bundles src/quickadd.ts into desktop/src/quickadd.js for the panel.
import { $ } from "bun";
import { join } from "node:path";

const desktop = join(import.meta.dir, "..", "desktop");
await $`cargo tauri build --bundles app`.cwd(desktop);
console.log(`Built ${join(desktop, "src-tauri/target/release/bundle/macos/Todos.app")}`);
