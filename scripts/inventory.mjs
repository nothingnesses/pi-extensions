#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

import { dataRoot, agentDir, migration } from "./paths.mjs";

process.umask(0o077);
const home = homedir();
const outputDir = join(dataRoot, "inventory");
const claudeDir = migration.source;
const projectsDir = join(claudeDir, "projects");

function walk(root, options = {}) {
  if (!existsSync(root)) return [];
  const result = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    const rel = relative(root, current);
    const entry = lstatSync(current);
    if (options.include?.(current, rel, entry)) result.push(current);
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (rel && options.prune?.(current, rel, entry)) continue;
    const children = readdirSync(current).sort().reverse();
    for (const child of children) pending.push(join(current, child));
  }
  return result;
}

function hashFile(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function displayPath(path) {
  if (path === home) return "~";
  if (path.startsWith(home + sep)) return "~/" + relative(home, path);
  return path;
}

function tsvCell(value) {
  return String(value ?? "").replaceAll("\t", "\\t").replaceAll("\n", "\\n");
}

function writeTsv(name, columns, rows) {
  const lines = [columns.join("\t")];
  for (const row of rows) lines.push(columns.map((column) => tsvCell(row[column])).join("\t"));
  writeFileSync(join(outputDir, name), lines.join("\n") + "\n");
}

function topLevelKeys(path) {
  if (!existsSync(path)) return [];
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
  } catch {
    return ["<invalid-json>"];
  }
}

function knownProjectPaths() {
  const path = join(home, ".claude.json");
  if (!existsSync(path)) return [];
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return Object.keys(value.projects ?? {}).sort();
  } catch {
    return [];
  }
}

function encodedProjectPath(path) {
  return path.replaceAll(sep, "-");
}

function inferProjectPath(encoded, knownPaths) {
  const matches = knownPaths.filter((path) => encodedProjectPath(path) === encoded);
  return matches.length === 1 ? matches[0] : "";
}

async function inferProjectPathFromTranscript(projectDir) {
  const files = readdirSync(projectDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(projectDir, name))
    .sort();
  for (const path of files) {
    const input = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let inspected = 0;
    for await (const line of lines) {
      inspected += 1;
      try {
        const value = JSON.parse(line);
        if (typeof value.cwd === "string" && value.cwd.startsWith(sep)) {
          lines.close();
          input.destroy();
          return value.cwd;
        }
      } catch {
        // The schema inventory records malformed JSON later. Path inference can skip it.
      }
      if (inspected >= 200) break;
    }
    lines.close();
    input.destroy();
  }
  return "";
}

function existingPathCandidates() {
  const roots = migration.scanRoots;
  const paths = [home, ...roots];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      const path = join(root, name);
      try {
        if (statSync(path).isDirectory()) paths.push(path);
      } catch {
        // Ignore stale or inaccessible directory entries.
      }
    }
  }
  return paths;
}

mkdirSync(outputDir, { recursive: true, mode: 0o700 });

const configFiles = [
  join(home, ".claude.json"),
  join(claudeDir, "settings.json"),
  join(claudeDir, "keybindings.json"),
  join(agentDir, "settings.json"),
];
const configRows = configFiles.flatMap((path) => topLevelKeys(path).map((key) => ({ path: displayPath(path), key })));
writeTsv("config-schema.tsv", ["path", "key"], configRows);

const globalResourceRoots = [
  join(claudeDir, "CLAUDE.md"),
  join(claudeDir, "rules"),
  join(claudeDir, "skills"),
];
const resourcePaths = globalResourceRoots.flatMap((root) => walk(root, {
  include: (_path, _rel, entry) => entry.isFile() || entry.isSymbolicLink(),
}));
const resourceRows = [];
for (const path of resourcePaths.sort()) {
  const link = lstatSync(path).isSymbolicLink();
  const target = link ? realpathSync(path) : path;
  const targetStat = statSync(target);
  const linkTarget = link
    ? displayPath(readlinkSync(path).startsWith(sep) ? readlinkSync(path) : resolve(dirname(path), readlinkSync(path)))
    : "";
  if (targetStat.isDirectory()) {
    const files = walk(target, { include: (_path, _rel, entry) => entry.isFile() });
    for (const file of files) {
      resourceRows.push({
        path: displayPath(join(path, relative(target, file))),
        kind: "symlink-tree-file",
        target: displayPath(file),
        bytes: statSync(file).size,
        sha256: await hashFile(file),
      });
    }
  } else {
    resourceRows.push({
      path: displayPath(path),
      kind: link ? "symlink" : "file",
      target: linkTarget,
      bytes: targetStat.size,
      sha256: await hashFile(target),
    });
  }
}
writeTsv("global-resources.tsv", ["path", "kind", "target", "bytes", "sha256"], resourceRows);

const scanRoots = migration.scanRoots.filter(existsSync);
const prunedNames = new Set([".git", "node_modules", "target", ".direnv", ".cache", "cargo-home", "vendor"]);
const contextRows = [];
for (const root of scanRoots) {
  const paths = walk(root, {
    prune: (path) => prunedNames.has(basename(path)) || path.includes(`${sep}.claude${sep}worktrees`),
    include: (path, _rel, entry) => entry.isFile() && (
      basename(path) === "CLAUDE.md" ||
      basename(path) === "AGENTS.md" ||
      path.endsWith(`${sep}.claude${sep}settings.json`) ||
      path.endsWith(`${sep}.claude${sep}settings.local.json`) ||
      path.includes(`${sep}.claude${sep}commands${sep}`) ||
      path.includes(`${sep}.claude${sep}agents${sep}`) ||
      path.includes(`${sep}.claude${sep}skills${sep}`) ||
      path.includes(`${sep}.claude${sep}rules${sep}`)
    ),
  });
  for (const path of paths) {
    contextRows.push({ path: displayPath(path), bytes: statSync(path).size, sha256: await hashFile(path) });
  }
}
contextRows.sort((a, b) => a.path.localeCompare(b.path));
writeTsv("project-resources.tsv", ["path", "bytes", "sha256"], contextRows);

const knownPaths = [...new Set([...knownProjectPaths(), ...existingPathCandidates()])];
const encodedDirs = existsSync(projectsDir)
  ? readdirSync(projectsDir).map((name) => join(projectsDir, name)).filter((path) => lstatSync(path).isDirectory()).sort()
  : [];
const inferredPaths = new Map();
for (const projectDir of encodedDirs) {
  const encoded = basename(projectDir);
  const inferred = inferProjectPath(encoded, knownPaths) || await inferProjectPathFromTranscript(projectDir);
  inferredPaths.set(encoded, inferred);
}
const memoryRows = [];
for (const projectDir of encodedDirs) {
  const memoryDir = join(projectDir, "memory");
  const inferredPath = inferredPaths.get(basename(projectDir));
  const files = walk(memoryDir, { include: (_path, _rel, entry) => entry.isFile() });
  for (const path of files) {
    memoryRows.push({
      encoded_project: basename(projectDir),
      inferred_project_path: inferredPath,
      relative_path: relative(memoryDir, path),
      bytes: statSync(path).size,
      sha256: await hashFile(path),
    });
  }
}
writeTsv("memory.tsv", ["encoded_project", "inferred_project_path", "relative_path", "bytes", "sha256"], memoryRows);

const sessionRows = [];
for (const projectDir of encodedDirs) {
  const inferredPath = inferredPaths.get(basename(projectDir));
  const files = walk(projectDir, { include: (path, _rel, entry) => entry.isFile() && path.endsWith(".jsonl") });
  for (const path of files) {
    const rel = relative(projectDir, path);
    sessionRows.push({
      encoded_project: basename(projectDir),
      inferred_project_path: inferredPath,
      relative_path: rel,
      kind: dirname(rel) === "." ? "main" : "sidecar",
      bytes: statSync(path).size,
      sha256: await hashFile(path),
    });
  }
}
writeTsv("sessions.tsv", ["encoded_project", "inferred_project_path", "relative_path", "kind", "bytes", "sha256"], sessionRows);

const total = (rows, field) => rows.reduce((sum, row) => sum + Number(row[field] ?? 0), 0);
const summary = {
  formatVersion: 1,
  sources: {
    claude: displayPath(claudeDir),
    pi: displayPath(agentDir),
  },
  globalResources: { files: resourceRows.length, bytes: total(resourceRows, "bytes") },
  projectResources: { files: contextRows.length, bytes: total(contextRows, "bytes") },
  durableMemory: {
    projects: new Set(memoryRows.map((row) => row.encoded_project)).size,
    files: memoryRows.length,
    bytes: total(memoryRows, "bytes"),
  },
  sessions: {
    mainFiles: sessionRows.filter((row) => row.kind === "main").length,
    sidecarFiles: sessionRows.filter((row) => row.kind === "sidecar").length,
    bytes: total(sessionRows, "bytes"),
  },
  exclusions: [
    "Credentials and configuration values are never emitted.",
    "Transcript and memory contents are never emitted.",
    "Caches, file history, logs, pasted content, and plugin installation payloads are outside the migration inventory.",
  ],
};
writeFileSync(join(outputDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
