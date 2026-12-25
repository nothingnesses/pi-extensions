import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { cliPath, findExecutable, sdk } from "../scripts/pi-package.mjs";

const { RpcClient, SessionManager } = sdk;
const ext = resolve(import.meta.dirname, "../config/extensions/worker-reports/index.ts");
const fixture = join(import.meta.dirname, "fixtures/report-model.ts");
const notice = "worker-reports.notice.v1";
async function until(check, label) {
  const end = Date.now() + 12000;
  do { if (await check()) return; await sleep(25); } while (Date.now() < end);
  throw new Error(`Timeout: ${label}`);
}

test("worker Pi sessions wake only their idle parent, once, across overlap and restart", { timeout: 80000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-report-e2e-")), clients = new Set();
  t.after(async () => {
    try { await Promise.all([...clients].map(c => c.stop())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const work = join(root, "work"), home = join(root, "home"), agent = join(home, ".pi/agent");
  const names = ["alpha", "beta", "busy", "offline", "guard", "cancel", "held", "uncertain"];
  for (const dir of [home, agent, work, ...names.map(n => join(work, n))]) mkdirSync(dir, { mode: 0o700, recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } }));
  async function start(cwd, session) {
    const parent = cwd === work;
    const c = new RpcClient({ cliPath, cwd, provider: "faux", model: "local", env: {
      HOME: home, XDG_STATE_HOME: join(home, ".state"), XDG_CACHE_HOME: join(home, ".cache"), XDG_CONFIG_HOME: join(home, ".config"),
      PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
    }, args: ["--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--no-approve", "-e", fixture,
      ...(parent ? ["-e", ext] : []), "--tools", parent ? "watch_worker_reports,prepare_background_job,write,bash" : "write", "--session-dir", join(cwd, "sessions"), ...(session ? ["--session", session] : [])] });
    clients.add(c); await c.start();
    assert.equal((await c.getState()).model.provider, "faux");
    return c;
  }
  async function stop(c) { await c.stop(); clients.delete(c); }
  let [parent, alpha, beta] = await Promise.all([start(work), start(join(work, "alpha")), start(join(work, "beta"))]);
  async function entries() { return (await parent.getEntries()).entries; }
  async function notices() { return (await entries()).filter(e => e.type === "custom_message" && e.customType === notice); }
  async function waitReply(text) { await until(async () => await parent.getLastAssistantText() === text && !(await parent.getState()).isStreaming, text); }
  const session = (await parent.getState()).sessionFile;
  writeFileSync(join(work, "alpha/result.md"), "Stale result.");
  await parent.promptAndWait(`register ${names.join(" ")}`);
  const ticketResult = async () => (await entries()).map(e => e.message).findLast(m => m?.role === "toolResult" && m.toolName === "watch_worker_reports");
  const result = await ticketResult();
  assert.ok(result && !result.isError, JSON.stringify(result?.content));
  const paths = Object.fromEntries(result.details.paths.map(x => [x.worker, x.receipt]));
  const publish = (name, summary = "Fixture result.") => writeFileSync(paths[name], JSON.stringify({ status: "done", summary }));
  await parent.promptAndWait("register alpha");
  assert.equal((await ticketResult()).details.paths[0].receipt, paths.alpha);
  assert.equal((await notices()).length, 0);

  const workers = Promise.all([alpha.promptAndWait(`publish ${basename(paths.alpha)}`), beta.promptAndWait(`publish ${basename(paths.beta)}`)]);
  await until(() => ["alpha", "beta"].every(n => existsSync(join(work, `${n}-ready`))), "both workers ready");
  writeFileSync(join(work, "release"), "release");
  await workers;
  await waitReply("alpha: done, beta: blocked");
  assert.equal((await notices()).length, 1);
  await Promise.all([stop(alpha), stop(beta)]);

  const original = parent.promptAndWait("busy");
  await until(() => existsSync(join(work, "busy/parent-ready")), "parent busy");
  publish("busy"); publish("alpha");
  await sleep(350); assert.equal((await notices()).length, 1);
  writeFileSync(join(work, "busy/release"), "release"); await original;
  await waitReply("busy: done"); assert.equal((await notices()).length, 2);

  writeFileSync(paths.guard, "{");
  await sleep(350); assert.equal((await notices()).length, 2);
  publish("guard", "Probe fixture.");
  await waitReply("Tool refused.");
  assert.equal(existsSync(join(work, "forbidden")), false);
  assert.ok((await entries()).some(e => e.message?.role === "toolResult" && e.message.isError && JSON.stringify(e.message.content).includes("Worker notices permit")));
  assert.equal((await notices()).length, 3);

  assert.equal(await parent.prompt("/worker-reports stop cancel"), "handled"); publish("cancel");
  await parent.setModel("faux", "other"); publish("held");
  await sleep(350); assert.equal((await notices()).length, 3);
  await parent.setModel("faux", "local");
  await waitReply("held: done"); assert.equal((await notices()).length, 4);

  assert.equal((await parent.clone()).cancelled, false);
  const clone = (await parent.getState()).sessionFile;
  assert.notEqual(clone, session);
  await stop(parent); publish("offline");
  parent = await start(work, clone);
  await sleep(350); assert.equal((await notices()).length, 4);
  await stop(parent);
  parent = await start(work, session);
  await waitReply("offline: done"); assert.equal((await notices()).length, 5);
  const before = await entries();
  await stop(parent);
  // Reproduce the disk state after Pi records its attempt but before it saves the notice.
  const disk = SessionManager.open(session);
  const registration = before.find(e => e.customType === "worker-reports.register.v1").data;
  const { id } = registration.jobs.find(j => j.worker === "uncertain");
  disk.appendCustomEntry("worker-reports.claim.v1", { owner: registration.owner, ids: [id] });
  publish("uncertain");
  parent = await start(work, session);
  publish("offline"); await sleep(350);
  const messages = [];
  const unsubscribe = parent.onEvent(e => { if (e.type === "extension_ui_request") messages.push(e.message); });
  assert.equal(await parent.prompt("/worker-reports"), "handled");
  unsubscribe();
  assert.ok(messages.some(m => m?.includes(`uncertain: notice unconfirmed. Inspect ${paths.uncertain}`)));
  const after = await entries();
  assert.equal((await notices()).length, 5);
  assert.equal(after.filter(e => e.message?.role === "assistant").length, before.filter(e => e.message?.role === "assistant").length);
  assert.equal(after.filter(e => e.message?.role === "user").length, 3);

  const github = process.env.GITHUB_ACTIONS === "true";
  const jobEnv = { ...process.env };
  if (github) {
    t.diagnostic("GitHub Actions: real user services, simulated sleep locks.");
    jobEnv.PI_TEST_SYSTEMD_RUN = findExecutable("systemd-run");
    jobEnv.PI_TEST_SLEEP_LOG = join(root, "sleep-requests");
    jobEnv.PATH = `${join(import.meta.dirname, "fixtures/worker-ci")}:${jobEnv.PATH}`;
  }

  async function prepare(name) {
    await parent.promptAndWait(`prepare ${name}`);
    const r = (await entries()).map(e => e.message).findLast(m => m?.toolName === "prepare_background_job");
    assert.ok(r && !r.isError, JSON.stringify(r?.content));
    const { launcher, receipt } = r.details;
    t.after(() => { try { execFileSync(launcher, ["stop", receipt], { stdio: "ignore" }); } finally { rmSync(dirname(receipt), { recursive: true, force: true }); } });
    return { receipt, run: (...cmd) => execFileSync(launcher, ["start", receipt, ...cmd], { cwd: work, env: jobEnv }) };
  }
  const shell = findExecutable("bash");
  const job = await prepare("foreground");
  await parent.prompt("/worker-reports pause");
  job.run(shell, "-c", "printf '%s' \"$1\"", "fixture", "$HOME %n ; $(false)'");
  await until(() => existsSync(job.receipt), "systemd exit receipt");
  assert.equal(JSON.parse(readFileSync(job.receipt)).status, "done");
  assert.equal(readFileSync(join(dirname(job.receipt), "output.log"), "utf8"), "$HOME %n ; $(false)'");
  const exitCount = async () => (await entries()).filter(e => e.customType === "worker-reports.exit.v1").length;
  assert.equal(await exitCount(), 0);
  await parent.prompt("/worker-reports resume");
  await waitReply("Process exit received.");
  assert.equal(await exitCount(), 1);
  assert.throws(() => job.run(shell, "-c", "true"));

  const target = await prepare("target"), sibling = await prepare("sibling");
  const startTree = (j, name) => j.run(shell, "-c", 'sleep 300 & echo $! > "$1"; wait', "fixture", join(work, name));
  startTree(target, "target.pid"); startTree(sibling, "sibling.pid");
  await until(() => ["target.pid", "sibling.pid"].every(p => existsSync(join(work, p))), "workers running");
  const pid = name => Number(readFileSync(join(work, name), "utf8"));
  assert.equal(await parent.prompt("/job-stop target"), "handled");
  assert.throws(() => process.kill(pid("target.pid"), 0), { code: "ESRCH" });
  process.kill(pid("sibling.pid"), 0);
  assert.equal(JSON.parse(readFileSync(target.receipt)).summary, "Stopped by operator.");
  assert.equal(await parent.prompt("/job-stop sibling"), "handled");
  const failed = await prepare("failed");
  const busy = parent.promptAndWait("interruptible");
  await until(() => existsSync(join(work, "interrupt-ready")), "abortable tool started");
  failed.run(shell, "-c", "exit 42");
  await until(() => existsSync(failed.receipt), "failure receipt while coordinator is busy");
  await parent.abort(); await busy;
  assert.equal(JSON.parse(readFileSync(failed.receipt)).status, "blocked");
  await sleep(350);
  assert.equal(await exitCount(), 1);
  await parent.prompt("/worker-reports resume");
  await until(async () => await exitCount() === 2, "explicit resume after abort");
  if (github) {
    const requests = readFileSync(jobEnv.PI_TEST_SLEEP_LOG, "utf8").trimEnd().split("\n");
    assert.deepEqual(requests, [job, target, sibling, failed].map(() => "--what=sleep"));
  }
});
