import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { receive, receiptPath, ticket } from "../config/extensions/worker-reports/receipt.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "work");
  mkdirSync(dir, { mode: 0o700 });
  return { root, dir };
}
const valid = '{"status":"blocked","summary":"Fixture unavailable."}';

test("only the fresh ticket accepts a short terminal receipt", t => {
  const { dir } = setup(t), job = ticket("research", dir), path = receiptPath(job);
  writeFileSync(join(dir, "result.md"), valid);
  assert.equal(receive(job), undefined);
  for (const invalid of ["{", "null", "{}", valid.replace("blocked", "working"), valid.replace("Fixture", "\\nFixture"), valid.replace("Fixture", "x".repeat(361)), valid.replace("{", '{"url":"link",'), "x".repeat(2100)]) {
    writeFileSync(path, invalid); assert.throws(() => receive(job));
  }
  writeFileSync(path, valid);
  assert.deepEqual(receive(job), { worker: "research", status: "blocked", summary: "Fixture unavailable." });
  assert.equal(receive(ticket("research", dir)), undefined);
});

test("a failed desktop notification leaves the job output and receipt intact", t => {
  const dir = mkdtempSync("/tmp/pi-job-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const job = ticket("foreground", dir);
  writeFileSync(join(dir, "notify-send"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > notification
echo 'Unexpected output'
echo 'No desktop service' >&2
exit 1
`, { mode: 0o700 });
  const launcher = join(import.meta.dirname, "../config/extensions/worker-reports/pi-job");
  const result = spawnSync(launcher, ["finish", receiptPath(job)], {
    cwd: dir, encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, SERVICE_RESULT: "success", EXIT_CODE: "exited", EXIT_STATUS: "0" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(receive(job), { worker: "foreground", status: "done", summary: "Process exited zero." });
  assert.equal(readFileSync(join(dir, "notification"), "utf8"), "Pi background job\nProcess exited zero.\n");
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("reject shared, linked or replaced workspaces and linked receipts", t => {
  const { root, dir } = setup(t), job = ticket("w", dir), path = receiptPath(job);
  assert.throws(() => ticket("../w", dir));
  const alias = join(root, "alias"); symlinkSync(dir, alias);
  assert.throws(() => ticket("w", alias));
  chmodSync(dir, 0o755); assert.throws(() => receive(job)); chmodSync(dir, 0o700);
  const other = join(root, "other"); writeFileSync(other, valid);
  symlinkSync(other, path); assert.throws(() => receive(job)); unlinkSync(path);
  linkSync(other, path); assert.throws(() => receive(job)); unlinkSync(path);
  writeFileSync(path, valid, { mode: 0o600 }); chmodSync(path, 0o666); assert.throws(() => receive(job));
  renameSync(dir, join(root, "old")); mkdirSync(dir, { mode: 0o700 }); writeFileSync(path, valid);
  assert.throws(() => receive(job), /changed/);
});
