import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
