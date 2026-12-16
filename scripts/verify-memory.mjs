#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { dataRoot as repo } from "./paths.mjs";

const inventoryPath = join(repo, "inventory", "memory.tsv");
const registryPath = join(repo, "memory", "registry.json");
const registry = JSON.parse(readFileSync(registryPath, "utf8"));
const bySource = new Map(registry.projects.map((project) => [project.sourceEncodedProject, project]));

function walk(root, current = root) {
  if (!existsSync(current)) return [];
  const files = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) files.push(...walk(root, path));
    if (entry.isFile()) files.push(relative(root, path));
  }
  return files.sort();
}

function hash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const rows = readFileSync(inventoryPath, "utf8").trimEnd().split("\n").slice(1).map((line) => {
  const [encodedProject, inferredProjectPath, relativePath, bytes, sha256] = line.split("\t");
  return { encodedProject, inferredProjectPath, relativePath, bytes: Number(bytes), sha256 };
});
const expected = new Set();
const errors = [];
for (const row of rows) {
  const project = bySource.get(row.encodedProject);
  if (!project) continue;
  const path = join(repo, "memory", "projects", project.directory, row.relativePath);
  expected.add(path);
  if (!existsSync(path)) {
    errors.push(`Missing ${path}`);
    continue;
  }
  if (statSync(path).size !== row.bytes) errors.push(`Size mismatch: ${path}`);
  if (hash(path) !== row.sha256) errors.push(`Hash mismatch: ${path}`);
}

let currentFiles = 0;
for (const project of registry.projects) {
  const root = join(repo, "memory", "projects", project.directory);
  for (const file of walk(root)) {
    currentFiles++;
    if (!file.endsWith(".md")) errors.push(`Unsupported memory file: ${join(root, file)}`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log(`Verified ${expected.size} migrated durable-memory files and ${currentFiles} current Markdown files.`);
