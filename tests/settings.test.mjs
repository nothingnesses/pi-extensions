import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parseSettings } from "../config/extensions/lib/settings.mjs";

const root = join(import.meta.dirname, "..");

test("the documented TOML defaults name old sessions but disable phone messages", () => {
  const example = parseSettings(readFileSync(join(root, "examples/config.example.toml"), "utf8"));
  assert.deepEqual(example, parseSettings(""));
  assert.equal(example.naming.onResume, true);
  assert.equal(example.ntfy.enabled, false);
  const config = parseSettings('[naming]\nonResume=false\n[browser]\nheadless=true\nserver="/bin/example"');
  assert.equal(config.naming.enabled, true);
  assert.equal(config.naming.onResume, false);
  assert.equal(config.browser.server, "/bin/example");
  assert.equal(config.browser.headless, true);
});

test("reject unsafe paths, unknown keys, invalid timeouts and incomplete phone settings", () => {
  for (const source of ['[storage]\ndirectory="./private"', '[migration]\nscanRoots=["."]', '[naming]\nunknown=true', '[naming]\ntimeoutMs=-1', '[ntfy]\nenabled=true', '[ntfy]\ntoken="value"', '[browser]\nserver="npx -y"', '[reload]\nenabled="false"']) {
    assert.throws(() => parseSettings(source));
  }
});

test("only sessions from known, approved projects reach the private Pi directory", t => {
  const box = mkdtempSync(join(tmpdir(), "pi-inventory-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const data = join(box, "data"), config = join(box, "settings.toml");
  mkdirSync(join(data, "sessions"), { recursive: true });
  writeFileSync(join(data, "sessions/allowlist.json"), '{"version":1,"projects":[]}');
  writeFileSync(config, `[storage]\ndirectory=${JSON.stringify(data)}\n[migration]\nsource="~/fixture"`);
  mkdirSync(join(box, "fixture/projects/example"), { recursive: true });
  const agent = join(box, "custom-agent");
  const project = join(box, "fixture/projects/example");
  const record = { type: "user", cwd: box, uuid: "user-1", sessionId: "test", message: { role: "user", content: "private contents" } };
  writeFileSync(join(project, "test.jsonl"), JSON.stringify(record) + "\n");
  writeFileSync(join(project, "notes.txt"), "support file");
  mkdirSync(join(box, "fixture/projects/unknown"));
  writeFileSync(join(box, "fixture/projects/unknown/unknown.jsonl"), "{}\n");
  writeFileSync(join(box, "fixture/history.jsonl"), '{"display":"unidentified history"}\n');
  const run = (file, ...args) => execFileSync(process.execPath, [join(root, "scripts", file), ...args], {
    cwd: box, env: { HOME: box, PI_CODING_AGENT_DIR: agent, PI_EXTENSIONS_CONFIG: config, PATH: process.env.PATH }, encoding: "utf8",
  });
  run("inventory.mjs");
  const inventory = readFileSync(join(data, "inventory/sessions.tsv"), "utf8");
  assert.match(inventory, /test\.jsonl/);
  assert.doesNotMatch(inventory, /private contents/);
  assert.equal(JSON.parse(run("migrate-sessions.mjs", "--dry-run")).files, 0);
  const report = join(data, "sessions/migration-report.json");
  assert.equal(existsSync(report), false);
  writeFileSync(join(data, "sessions/allowlist.json"), '{"version":1,"projects":["~"]}');
  assert.equal(JSON.parse(run("migrate-sessions.mjs", "--dry-run")).files, 1);
  assert.equal(existsSync(agent), false);
  run("migrate-sessions.mjs", "--verify");
  const { sessions } = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(sessions.length, 1);
  assert.match(readFileSync(join(agent, sessions[0].destination), "utf8"), /private contents/);
  const archive = join(agent, "legacy-claude");
  for (const path of ["history.jsonl", "projects/unknown", "projects/example/notes.txt"]) assert.equal(existsSync(join(archive, path)), false);
  assert.equal(JSON.parse(run("archive-session-artifacts.mjs", "--dry-run")).files, 1);
  run("archive-session-artifacts.mjs", "--verify");
  const artifacts = JSON.parse(readFileSync(join(data, "sessions/artifact-report.json"), "utf8"));
  assert.equal(artifacts.archive, archive);
  assert.equal(readFileSync(join(archive, "projects/example/notes.txt"), "utf8"), "support file");
});
