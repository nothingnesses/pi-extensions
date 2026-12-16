#!/usr/bin/env node

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { agentDir, dataRoot as repo } from "./paths.mjs";
const registry = JSON.parse(readFileSync(join(repo, "projects", "registry.json"), "utf8"));
let backupRoot;

function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
  return path;
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function installedSource(destination) {
  if (!pathExists(destination) || !lstatSync(destination).isSymbolicLink()) return undefined;
  const target = readlinkSync(destination);
  return resolve(dirname(destination), target);
}

function backupPath(destination) {
  if (!backupRoot) {
    const timestamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    backupRoot = join(agentDir, "backups", `${timestamp}-project-resources`);
  }
  const relativeDestination = isAbsolute(destination) ? relative(sep, destination) : destination;
  return join(backupRoot, relativeDestination);
}

for (const resource of registry.resources) {
  const source = resolve(repo, resource.tracked);
  const destination = resolve(expandHome(resource.destination));
  if (!source.startsWith(`${repo}${sep}`) || !existsSync(source)) {
    throw new Error(`Invalid tracked project resource: ${resource.tracked}`);
  }

  const currentSource = installedSource(destination);
  if (currentSource && existsSync(currentSource) && realpathSync(currentSource) === realpathSync(source)) {
    console.log(`already installed: ${destination} -> ${source}`);
    continue;
  }

  if (pathExists(destination)) {
    const backup = backupPath(destination);
    mkdirSync(dirname(backup), { recursive: true });
    renameSync(destination, backup);
    console.log(`backed up: ${backup}`);
  }

  mkdirSync(dirname(destination), { recursive: true });
  symlinkSync(source, destination);
  console.log(`installed: ${destination} -> ${source}`);
}
