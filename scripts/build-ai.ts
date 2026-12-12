#!/usr/bin/env bun
// Compile ai/main.swift into ai/build/todos-ai and ad-hoc sign it.
import { $ } from "bun";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "ai", "build", "todos-ai");
mkdirSync(join(root, "ai", "build"), { recursive: true });
await $`swiftc -O -parse-as-library -swift-version 5 -o ${out} ${join(root, "ai", "main.swift")} -framework FoundationModels`;
await $`codesign -s - --force ${out}`;
console.log(`Built ${out}`);
