import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, watch } from "node:fs";
import { isAbsolute, join } from "node:path";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
const maxBytes = 2048;
const namePattern = /^[a-z0-9][a-z0-9-]{0,47}$/;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function withDirectory(directory, action) {
  if (!isAbsolute(directory) || realpathSync(directory) !== directory) throw new Error("Use a canonical absolute directory.");
  const fd = openSync(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (st.uid !== BigInt(process.getuid()) || (st.mode & 0o077n) !== 0n) {
      throw new Error("Use a private directory owned by the current user.");
    }
    return action(fd, `${st.dev}:${st.ino}`);
  } finally { closeSync(fd); }
}

export function ticket(worker, directory) {
  if (!namePattern.test(worker)) throw new Error("Use a short lowercase worker name with digits or hyphens.");
  return withDirectory(directory, (_fd, identity) => ({ worker, directory, identity, id: randomUUID() }));
}

function filename(job) {
  if (!idPattern.test(job.id)) throw new Error("Invalid receipt ID.");
  return `.pi-handoff-${job.id}.json`;
}

export function receiptPath(job) { return join(job.directory, filename(job)); }

function atWorkspace(job, fn) {
  return withDirectory(job.directory, (fd, identity) => {
    if (identity !== job.identity) throw new Error("The worker directory changed.");
    return fn(`/proc/self/fd/${fd}`, filename(job));
  });
}

export function listen(job, changed, failed) {
  return atWorkspace(job, (dir, name) => {
    const handle = watch(dir, { persistent: false }, (_event, entry) => {
      if (!entry || entry === name) changed();
    });
    handle.on("error", failed);
    return handle;
  });
}

export function receive(job) {
  return atWorkspace(job, (dir, name) => {
    let fd;
    try { fd = openSync(join(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || (st.mode & 0o022) || st.size > maxBytes) {
        throw new Error("Invalid receipt file or size.");
      }
      const bytes = Buffer.alloc(maxBytes + 1);
      const n = readSync(fd, bytes, 0, bytes.length, 0);
      if (n !== st.size || n > maxBytes) throw new Error("Incomplete receipt.");
      let data;
      try { data = JSON.parse(bytes.toString("utf8", 0, n)); } catch { throw new Error("Incomplete receipt JSON."); }
      if (!data || Object.keys(data).sort().join(",") !== "status,summary" || !["done", "blocked"].includes(data.status) ||
          typeof data.summary !== "string" || !/^[\x20-\x7e]{1,360}$/.test(data.summary) || data.summary.trim() !== data.summary) {
        throw new Error("Expected done or blocked and one short ASCII summary.");
      }
      return { worker: job.worker, status: data.status, summary: data.summary };
    } finally { closeSync(fd); }
  });
}
