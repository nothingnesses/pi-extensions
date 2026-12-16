import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { cliPath, findExecutable, piScope, sdk } from "../scripts/pi-package.mjs";
import { sameFiles, snapshot } from "../config/extensions/session-reload/files.mjs";

const { stripTerminalSequences } = await import(`${piScope}/pi-tui/dist/index.js`);
const extensions = join(import.meta.dirname, "../config/extensions");

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-reload-"));
  const agentDir = join(home, ".pi/agent"), cwd = join(home, "work");
  for (const dir of [join(agentDir, "extensions"), cwd]) mkdirSync(dir, { recursive: true });
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(async child => {
      if (child.exitCode !== null || child.signalCode) return;
      const exit = once(child, "exit");
      child.stdin.write("\x03\x03\x04");
      const timer = setTimeout(() => child.kill("SIGTERM"), 1500);
      await exit;
      clearTimeout(timer);
    }));
    rmSync(home, { recursive: true, force: true });
  });
  return { home, agentDir, cwd, children };
}

test("only active resources contribute to the session version", t => {
  const { agentDir, cwd, home } = setup(t);
  const options = { agentDir, cwd, project: false };
  const version = () => snapshot(options).files;
  const start = version();
  const dir = join(home, "extension");
  mkdirSync(dir);
  symlinkSync(dir, join(agentDir, "extensions/example"));
  symlinkSync(dir, join(dir, "loop"));
  writeFileSync(join(dir, "README.md"), "Notes");
  writeFileSync(join(dir, "index.test.ts"), "test");
  writeFileSync(join(agentDir, "models-store.json"), "{}");
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/settings.json"), "{}");
  assert.ok(sameFiles(start, version()));
  assert.ok(!sameFiles(start, snapshot({ ...options, project: true }).files));
  writeFileSync(join(dir, "helper.mjs"), "export const value = 1;");
  assert.ok(!sameFiles(start, version()));
  writeFileSync(join(cwd, "AGENTS.override.md"), "First");
  const override = version();
  writeFileSync(join(cwd, "AGENTS.md"), "Second");
  assert.ok(sameFiles(override, version()));
});

test("Playwright holds a reload until a confirmed browser close", async t => {
  const { agentDir, cwd } = setup(t);
  const ext = join(agentDir, "extensions");
  copyFileSync(join(extensions, "playwright-mcp.ts"), join(ext, "playwright-mcp.ts"));
  mkdirSync(join(ext, "lib"));
  writeFileSync(join(ext, "lib/settings.mjs"), `export const settings = () => ({ browser: { server: "test", executable: "/test" } });`);
  writeFileSync(join(ext, "lib/json-rpc.mjs"), `export class JsonRpcProcess {
    start() {} notify() {} stop() {}
    request(method, params) {
      if (method === "tools/list") return { tools: [{name: "browser_navigate"}, {name: "browser_close"}] };
      return { isError: params.arguments?.fail };
    }
  }`);
  const bus = sdk.createEventBus();
  const result = await sdk.discoverAndLoadExtensions([], cwd, agentDir, bus);
  assert.deepEqual(result.errors, []);
  const tool = result.extensions[0].tools.get("playwright_mcp").definition;
  const call = (toolName, fail = false) => tool.execute("test", { action: "call", tool: toolName, arguments: { fail } });
  const reason = () => {
    const check = { reason: "" };
    bus.emit("session-reload:check", check);
    return check.reason;
  };
  await tool.execute("test", { action: "list" });
  assert.equal(reason(), "");
  await call("browser_navigate");
  assert.equal(reason(), "Playwright");
  await assert.rejects(call("browser_close", true));
  assert.equal(reason(), "Playwright");
  await call("browser_close");
  assert.equal(reason(), "");
});

function terminal({ home, agentDir, children }, name, sessionFile) {
  const cwd = join(home, name);
  mkdirSync(join(cwd, "busy"), { recursive: true });
  const open = sessionFile ? ' --session "$SESSION_FILE"' : "";
  const child = spawn("script", ["-qec", 'stty rows 36 cols 140; exec "$NODE" "$CLI" --no-mcp --provider faux --model local -e "$FIXTURE"' + open, "/dev/null"], {
    cwd, env: {
      PATH: process.env.PATH, SHELL: findExecutable("bash"), TERM: "xterm-256color", HOME: home, LANG: "C.UTF-8",
      NODE: process.execPath, CLI: cliPath, FIXTURE: join(import.meta.dirname, "fixtures/report-model.ts"), SESSION_FILE: sessionFile,
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
    },
  });
  children.add(child);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", data => { output += data; });
  const text = () => stripTerminalSequences(output);
  const log = join(cwd, "starts");
  const starts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  async function until(check, description) {
    const deadline = Date.now() + 6000;
    while (!check()) {
      if (Date.now() >= deadline || child.exitCode !== null) assert.fail(`${name}: ${description}\n${text().slice(-1300)}`);
      await sleep(35);
    }
  }
  return { cwd, text, starts, until, send: data => child.stdin.write(data) };
}

test("the footer keeps the ID and reload status ahead of a long session name", { timeout: 15000 }, async t => {
  const env = setup(t);
  for (const name of ["session-reload", "session-name.ts"]) symlinkSync(join(extensions, name), join(env.agentDir, "extensions", name));
  const term = terminal(env, "names");
  const session = /Session: [0-9a-f-]{36}/;
  await term.until(() => session.test(term.text()), "session ID");
  const [id] = term.text().match(session);
  term.send("Describe the changes in this release\r");
  await term.until(() => term.text().includes(`${id} | Release change summary`) && term.text().includes("Ordinary reply."), "automatic title and normal reply");
  term.send("/name Release notes\r");
  await term.until(() => term.text().includes(`${id} | Release notes`), "name beside ID");
  term.send(`/name Review ${"x".repeat(150)}\r`);
  const clipped = status => new RegExp(`${id}${status} \\| Review x+\\.\\.\\.`);
  await term.until(() => clipped("").test(term.text()), "shortened name after rename");
  writeFileSync(join(env.agentDir, "AGENTS.md"), "New rules.");
  await term.until(() => clipped(" Reload pending").test(term.text()), "visible reload status");
  await term.until(() => clipped("").test(term.text().split("Reloaded keybindings")[1] ?? ""), "name after reload");
});

test("Pi names a saved session at startup without another prompt", { timeout: 15000 }, async t => {
  const env = setup(t);
  for (const name of ["session-reload", "session-name.ts"]) symlinkSync(join(extensions, name), join(env.agentDir, "extensions", name));
  const saved = sdk.SessionManager.create(env.cwd, join(env.home, "sessions"));
  saved.appendMessage({ role: "user", content: "Describe the changes in this release", timestamp: Date.now() });
  const term = terminal(env, "work", saved.getSessionFile());
  await term.until(() => term.text().includes(`Session: ${saved.getSessionId()} | Release change summary`), "saved session title");
  const reopened = sdk.SessionManager.open(saved.getSessionFile());
  assert.equal(reopened.getSessionName(), "Release change summary");
  assert.equal(reopened.getEntries().filter(e => e.type === "message").length, 1);
});

test("two Pi terminals reload independently and keep the full session ID", { timeout: 30000 }, async t => {
  const env = setup(t);
  const { agentDir, home } = env;
  const ext = join(agentDir, "extensions");
  for (const name of ["session-reload", "prompt-selection"]) symlinkSync(join(extensions, name), join(ext, name));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } }));
  const probe = join(ext, "probe.ts");
  const source = `import { appendFileSync } from "node:fs";
    export default function (pi) {
      pi.on("session_start", (event, ctx) => appendFileSync("starts", ctx.sessionManager.getSessionId() + " " + event.reason + " v1\\n"));
    }`;
  writeFileSync(probe, source);
  const rules = join(home, "generated.md");
  writeFileSync(rules, "Original rules.");
  symlinkSync(rules, join(agentDir, "AGENTS.md"));
  const idle = terminal(env, "idle"), busy = terminal(env, "active");
  const id = term => term.starts()[0]?.split(" ")[0];
  await Promise.all([idle, busy].map(term => term.until(() => id(term) && term.text().includes(`Session: ${id(term)}`), "session footer")));
  assert.notEqual(id(idle), id(busy));
  busy.send("busy\r");
  await busy.until(() => existsSync(join(busy.cwd, "busy/parent-ready")), "active model");
  writeFileSync(`${rules}.tmp`, "Revised rules.");
  renameSync(`${rules}.tmp`, rules);
  await idle.until(() => idle.starts().length === 2, "idle reload");
  await busy.until(() => busy.text().includes("Reload pending"), "pending indicator");
  assert.equal(busy.starts().length, 1);
  writeFileSync(probe, source.replace("v1", "v2"));
  await idle.until(() => idle.starts().length === 3, "changed extension");
  assert.equal(busy.starts().length, 1);
  writeFileSync(join(busy.cwd, "busy/release"), "ok");
  await busy.until(() => busy.starts().length === 2, "one reload after settlement");
  assert.deepEqual(busy.starts(), [`${id(busy)} startup v1`, `${id(busy)} reload v2`]);
  assert.equal(idle.starts().at(-1), `${id(idle)} reload v2`);
  assert.ok(busy.text().includes("Finished original task."));
  writeFileSync(join(idle.cwd, "AGENTS.md"), "Local change.");
  await idle.until(() => idle.starts().length === 4, "local changes only");
  writeFileSync(probe, "export default function (");
  await idle.until(() => idle.text().includes("Reload failed"), "invalid source");
  assert.equal(idle.starts().length, 4);
  assert.equal(busy.starts().length, 2);
  writeFileSync(probe, source.replace("v1", "v3"));
  await busy.until(() => busy.starts().at(-1)?.endsWith("v3"), "repaired source");
  await idle.until(() => idle.starts().at(-1)?.endsWith("v3"), "repaired source");
  assert.equal(idle.starts().length, 5);
  assert.equal(busy.starts().length, 3);
});

test("drafts, prompts and a protected activity defer one reload without a model turn", { timeout: 25000 }, async t => {
  const env = setup(t);
  const ext = join(env.agentDir, "extensions");
  symlinkSync(join(extensions, "session-reload"), join(ext, "session-reload"));
  writeFileSync(join(ext, "probe.ts"), `import { appendFileSync } from "node:fs";
    export default function (pi) {
      let held = true;
      pi.on("session_start", event => appendFileSync("starts", event.reason + "\\n"));
      pi.on("before_agent_start", () => appendFileSync("unexpected", "prompt"));
      pi.events.on("session-reload:check", check => { if (held) check.reason = "fixture"; });
      pi.registerCommand("release", { handler: async (_, ctx) => {
        held = false;
        pi.events.emit("session-reload:resume");
        await ctx.ui.confirm("Fixture prompt", "Resume?");
      }});
    }`);
  const term = terminal(env, "protected");
  await term.until(() => term.text().includes("Session: "), "ready");
  term.send("draft");
  const keys = join(env.agentDir, "keybindings.json");
  writeFileSync(keys, "{");
  await term.until(() => term.text().includes("Invalid JSON"), "invalid keybindings");
  writeFileSync(keys, "{}");
  await term.until(() => term.text().includes("Reload deferred: draft"), "draft preserved");
  term.send("\x03");
  await term.until(() => term.text().includes("Reload deferred: fixture"), "activity veto");
  term.send("/release\r");
  await term.until(() => term.text().includes("Reload deferred: prompt"), "open dialog");
  assert.deepEqual(term.starts(), ["startup"]);
  term.send("\x1b");
  await term.until(() => term.starts().length === 2, "released");
  assert.deepEqual(term.starts(), ["startup", "reload"]);
  assert.equal(existsSync(join(term.cwd, "unexpected")), false);
});

test("an automatic reload cannot grant trust to new project resources", { timeout: 15000 }, async t => {
  const env = setup(t);
  symlinkSync(join(extensions, "session-reload"), join(env.agentDir, "extensions/session-reload"));
  const term = terminal(env, "trust");
  await term.until(() => term.text().includes("Session: "), "ready");
  mkdirSync(join(term.cwd, ".pi/extensions"), { recursive: true });
  writeFileSync(join(term.cwd, ".pi/extensions/local.ts"), `import { writeFileSync } from "node:fs";
    export default function () { writeFileSync("unexpected", "loaded"); }`);
  writeFileSync(join(env.agentDir, "AGENTS.md"), "Changed global rules.");
  await term.until(() => term.text().includes("Reload deferred: review project trust"), "no implicit trust");
  assert.equal(existsSync(join(term.cwd, "unexpected")), false);
  assert.equal(existsSync(join(env.agentDir, "trust.json")), false);
});
