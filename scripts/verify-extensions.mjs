#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sdk } from "./pi-package.mjs";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const paths = manifest.pi.extensions.map(path => join(root, path));
const result = await sdk.discoverAndLoadExtensions(paths, root, join(root, "tests/fixtures/agent"));

if (result.errors.length > 0) {
  throw new Error(result.errors.map(({ path, error }) => `${path}: ${error}`).join("\n"));
}

if (result.extensions.length !== paths.length) throw new Error("The extension count differs from the manifest.");
const naming = result.extensions.find(extension => extension.path.endsWith("/session-name.ts"));
for (const event of ["session_start", "input", "message_start", "session_info_changed", "session_shutdown"]) {
  if (!naming?.handlers.has(event)) throw new Error(`Missing session name handler: ${event}`);
}

const steering = result.extensions.find(extension => extension.path.endsWith("/guarded-steering.ts"));
if (!steering?.handlers.has("before_provider_request") || !steering.handlers.has("agent_settled")) {
  throw new Error("Pi did not register the interrupt handlers.");
}
for (const key of ["ctrl+alt+s", "ctrl+alt+enter"]) {
  if (!steering.shortcuts.has(key)) throw new Error(`Pi did not register the interrupt shortcut ${key}.`);
}

const tools = new Set(result.extensions.flatMap((extension) => [...extension.tools.keys()]));
for (const expected of ["ask_user_questions", "project_memory", "playwright_mcp", "rust_analyzer", "watch_worker_reports", "prepare_background_job"]) {
  if (!tools.has(expected)) throw new Error(`Expected extension tool was not registered: ${expected}`);
}
const commands = new Set(result.extensions.flatMap((extension) => [...extension.commands.keys()]));
for (const expected of ["notifications-status", "notifications-test", "worker-reports", "job-stop", "interrupt", "steer", "queue", "reload-if-changed"]) {
  if (!commands.has(expected)) throw new Error(`Expected extension command was not registered: ${expected}`);
}

console.log(`Loaded ${result.extensions.length} extensions and verified the expected tools and commands.`);
