#!/usr/bin/env node

import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { agentDir as defaultAgent, dataRoot, migration as paths } from "./paths.mjs";

const scriptPath = fileURLToPath(import.meta.url);

function parseArguments(argv) {
  const options = { dryRun: false, force: false, verify: false };
  for (const argument of argv) {
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--force") options.force = true;
    else if (argument === "--verify") options.verify = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function walkFiles(root, predicate = () => true, current = root) {
  if (!existsSync(current)) return [];
  const result = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) result.push(...walkFiles(root, predicate, path));
    else if (entry.isFile() && predicate(path)) result.push(path);
  }
  return result.sort();
}

async function hashFile(path) {
  const hash = createHash("sha256");
  const input = createReadStream(path);
  input.on("data", (chunk) => hash.update(chunk));
  await once(input, "end");
  return hash.digest("hex");
}

async function copyArtifact(source, destination, { force, verify }) {
  await mkdir(dirname(destination), { recursive: true });
  const sourceStat = await stat(source);
  let action = "copied";
  if (existsSync(destination) && !force) {
    const destinationStat = await stat(destination);
    if (sourceStat.size !== destinationStat.size) throw new Error(`Archive destination differs in size: ${destination}`);
    action = "existing";
  } else {
    if (force) await rm(destination, { force: true });
    await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
  }
  const sha256 = await hashFile(source);
  if (verify) {
    const archivedSha256 = await hashFile(destination);
    if (archivedSha256 !== sha256) throw new Error(`Archive checksum mismatch: ${destination}`);
  }
  return { action, bytes: sourceStat.size, sha256 };
}

function summarize(files) {
  const categories = {};
  let bytes = 0;
  for (const file of files) {
    bytes += file.bytes;
    categories[file.category] ??= { files: 0, bytes: 0 };
    categories[file.category].files += 1;
    categories[file.category].bytes += file.bytes;
  }
  return { files: files.length, bytes, categories };
}

export async function archiveArtifacts(options = {}) {
  const reportPath = options.sessionReportPath ?? join(dataRoot, "sessions", "migration-report.json");
  const artifactReportPath = options.artifactReportPath ?? join(dataRoot, "sessions", "artifact-report.json");
  const claudeDir = options.claudeDir ?? paths.source;
  const agentDir = options.agentDir ?? defaultAgent;
  const archiveRoot = options.archiveRoot ?? join(agentDir, "legacy-claude");
  const force = options.force ?? false;
  const verify = options.verify ?? false;
  const dryRun = options.dryRun ?? false;

  const migration = JSON.parse(readFileSync(reportPath, "utf8"));
  const sessionIds = new Set(migration.sessions.map((session) => session.sourceSessionId));
  const encodedProjects = new Set(migration.sessions.map((session) => session.archivePath.split(/[\\/]/)[1]));
  const candidates = [];

  for (const encoded of [...encodedProjects].sort()) {
    const root = join(claudeDir, "projects", encoded);
    for (const source of walkFiles(root, (path) => !path.endsWith(".jsonl"))) {
      candidates.push({ category: "project-support", source, archiveRelative: relative(claudeDir, source) });
    }
  }

  for (const sessionId of [...sessionIds].sort()) {
    const root = join(claudeDir, "file-history", sessionId);
    for (const source of walkFiles(root)) {
      candidates.push({ category: "file-history", source, archiveRelative: relative(claudeDir, source) });
    }
  }

  const selectedPrefixes = new Set([...sessionIds].map((id) => id.slice(0, 8)));
  const jobsRoot = join(claudeDir, "jobs");
  if (existsSync(jobsRoot)) {
    for (const entry of readdirSync(jobsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !selectedPrefixes.has(entry.name)) continue;
      const root = join(jobsRoot, entry.name);
      for (const source of walkFiles(root)) {
        candidates.push({ category: "job-state", source, archiveRelative: relative(claudeDir, source) });
      }
    }
  }

  if (dryRun) {
    const provisional = [];
    for (const candidate of candidates) {
      const sourceStat = await stat(candidate.source);
      provisional.push({ category: candidate.category, bytes: sourceStat.size });
    }
    return summarize(provisional);
  }

  const archived = [];
  let copied = 0;
  let existing = 0;
  for (const [index, candidate] of candidates.entries()) {
    if (index % 250 === 0) process.stdout.write(`Archiving artifact ${index + 1}/${candidates.length}\n`);
    const destination = join(archiveRoot, candidate.archiveRelative);
    const result = await copyArtifact(candidate.source, destination, { force, verify });
    if (result.action === "copied") copied += 1;
    else existing += 1;
    archived.push({
      category: candidate.category,
      path: candidate.archiveRelative.split(sep).join("/"),
      bytes: result.bytes,
      sha256: result.sha256,
    });
  }

  await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
  const artifactManifestPath = join(archiveRoot, "artifact-manifest.json");
  await writeFile(artifactManifestPath, `${JSON.stringify({ version: 1, files: archived }, null, 2)}\n`, "utf8");
  const summary = summarize(archived);
  const report = {
    formatVersion: 1,
    completedAt: new Date().toISOString(),
    source: claudeDir,
    archive: archiveRoot,
    selectedSessionIds: sessionIds.size,
    ...summary,
    copied,
    existing,
    artifactManifestSha256: await hashFile(artifactManifestPath),
  };
  await writeFile(artifactReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath);
if (isMain) {
  process.umask(0o077);
  try {
    const result = await archiveArtifacts(parseArguments(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  }
}
