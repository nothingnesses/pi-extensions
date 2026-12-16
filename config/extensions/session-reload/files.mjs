import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const instructions = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const resources = {
  extensions: /\.(?:[cm]?[jt]s|json)$/,
  prompts: /\.md$/,
  skills: /^SKILL\.md$/,
  themes: /\.json$/,
};
const ignore = /^\.|^(?:node_modules|tests?|__tests__|docs)$|\.(?:test|spec|d)\.[cm]?[jt]s$/;

export function snapshot({ agentDir, cwd, project, settingsPath }) {
  const directories = new Map(), files = new Map();
  const visited = new Set();
  let problem;

  function observe(dir, name) {
    if (!directories.has(dir)) directories.set(dir, new Set());
    directories.get(dir).add(name);
  }

  // Watch the parent of each link and target. Editors can replace either inode on save.
  function locate(path) {
    for (let i = 0; i < 40; i++) {
      observe(dirname(path), basename(path));
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isSymbolicLink()) return { path, stat };
      path = resolve(dirname(path), readlinkSync(path));
    }
    throw new Error(`Too many symbolic links: ${path}`);
  }

  function file(path, object = false) {
    const target = locate(path);
    if (!target?.stat.isFile()) return false;
    const bytes = readFileSync(target.path);
    files.set(path, createHash("sha256").update(target.path).update("\0").update(bytes).digest("hex"));
    if (path.endsWith(".json")) {
      try {
        const value = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
        if (object && (!value || typeof value !== "object" || Array.isArray(value))) problem = `Expected a JSON object in ${path}`;
      } catch {
        problem = `Invalid JSON in ${path}`;
      }
    }
    return true;
  }

  function tree(path, kind, root = true) {
    const target = locate(path);
    if (!target?.stat.isDirectory()) return;
    const { dev, ino } = target.stat;
    const key = `${kind}:${dev}:${ino}`;
    if (visited.has(key)) return;
    visited.add(key);
    observe(target.path, "*");
    for (const entry of readdirSync(target.path, { withFileTypes: true })) {
      const name = entry.name;
      if (ignore.test(name)) continue;
      const child = join(target.path, name);
      if (entry.isDirectory() || entry.isSymbolicLink()) tree(child, kind, false);
      if (resources[kind].test(name) || (root && kind === "skills" && name.endsWith(".md"))) file(child);
    }
  }

  function config(dir) {
    for (const name of ["settings.json", "mcp.json", "SYSTEM.md", "APPEND_SYSTEM.md"]) file(join(dir, name), true);
    for (const kind of Object.keys(resources)) tree(join(dir, kind), kind);
  }

  config(agentDir);
  if (settingsPath) file(settingsPath);
  file(join(agentDir, "keybindings.json"), true);
  file(join(agentDir, "models.json"), true);
  if (project) {
    const local = locate(join(cwd, ".pi"));
    if (local?.stat.isDirectory()) config(local.path);
  }
  const parents = [...ancestors(cwd)];
  for (const dir of [agentDir, ...parents]) instructions.some(name => file(join(dir, name)));
  for (const dir of new Set([homedir(), ...(project ? parents : [])])) {
    const agents = locate(join(dir, ".agents"));
    if (agents?.stat.isDirectory()) tree(join(agents.path, "skills"), "skills");
  }
  return { directories, files, problem };
}

function* ancestors(dir) {
  for (;;) {
    yield dir;
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

export function watchConfiguration(options, changed, failed, delay = 500) {
  let watchers = [], timer, previous, closed = false;
  function report(error) {
    if (closed) return;
    previous = undefined;
    failed(error);
  }
  function schedule() {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(scan, delay);
    timer.unref();
  }
  function scan() {
    if (closed) return;
    const fresh = [];
    try {
      const next = snapshot(options);
      for (const [dir, names] of next.directories) {
        if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
        const handle = watch(dir, { persistent: false }, (_event, name) => {
          if (!name || names.has(name) || names.has("*")) schedule();
        });
        handle.on("error", report);
        fresh.push(handle);
      }
      for (const handle of watchers) handle.close();
      watchers = fresh;
      if (!previous || !sameFiles(previous, next.files)) {
        previous = next.files;
        changed(next);
      }
    } catch (error) {
      if (fresh !== watchers) for (const handle of fresh) handle.close();
      report(error);
    }
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    for (const handle of watchers) handle.close();
  }
  scan();
  return { scan, close };
}

export function sameFiles(left, right) {
  if (left.size !== right.size) return false;
  for (const [path, hash] of left) if (right.get(path) !== hash) return false;
  return true;
}
