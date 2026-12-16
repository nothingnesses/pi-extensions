import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piScope, sdk } from "../scripts/pi-package.mjs";

const { fauxAssistantMessage: answer, fauxProvider, contentText, InMemoryCredentialStore } = await import(`${piScope}/pi-ai/dist/index.js`);

async function setup(t, { mode = "tui", name, history, reason = "startup" } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-name-"));
  let session;
  t.after(async () => {
    try {
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session?.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  const agentDir = join(cwd, "agent");
  const sessionManager = sdk.SessionManager.create(cwd, join(cwd, "sessions"));
  if (name !== undefined) sessionManager.appendSessionInfo(name);
  history?.(sessionManager);
  const provider = fauxProvider({ models: [{ id: "default" }, { id: "chosen" }] });
  const titles = [], result = Promise.withResolvers(), named = Promise.withResolvers(), warning = Promise.withResolvers();
  provider.setResponses(Array(10).fill(({ messages }, options, _state, model) => {
    if (messages[0]?.role === "system" && contentText(messages[0].content).includes("session title")) {
      titles.push({ messages, options, model });
      return result.promise;
    }
    return answer("Main reply.");
  }));
  const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: [join(import.meta.dirname, "../config/extensions/session-name.ts")],
    extensionFactories: [pi => { pi.registerProvider(provider.provider); }],
  });
  await resourceLoader.reload();
  const modelRuntime = await sdk.ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const created = await sdk.createAgentSession({
    cwd, agentDir, sessionManager, resourceLoader, settingsManager, modelRuntime, tools: [], model: provider.getModel("chosen"),
    sessionStartEvent: { type: "session_start", reason },
  });
  session = created.session;
  assert.deepEqual(created.extensionsResult.errors, []);
  session.subscribe(event => { if (event.type === "session_info_changed") named.resolve(event.name); });
  await session.bindExtensions({ mode, uiContext: { notify: message => warning.resolve(message) } });
  return { session, titles, result, named: named.promise, warning: warning.promise };
}

test("the selected model names the first prompt once without a chat turn or a delay", { timeout: 5000 }, async t => {
  const { session, titles, result, named } = await setup(t);
  await session.prompt("Fix the project build");
  assert.equal(session.getLastAssistantText(), "Main reply.");
  assert.equal(session.sessionName, undefined);
  await session.prompt("Use Nix");
  assert.equal(titles.length, 1);
  const [{ messages, model, options }] = titles;
  assert.equal(model.id, "chosen");
  assert.deepEqual(messages.map(m => m.role), ["system", "user"]);
  assert.equal(messages[0].toolsAdded?.length ?? 0, 0);
  assert.equal(contentText(messages[1].content), "Fix the project build");
  assert.equal(options.cacheRetention, "none");
  assert.equal(options.maxRetries, 0);
  result.resolve(answer('"Project build repair"'));
  assert.equal(await named, "Project build repair");
  assert.equal(sdk.SessionManager.open(session.sessionFile).getSessionName(), "Project build repair");
  assert.equal(session.sessionManager.getEntries().filter(e => e.type === "usage" && e.kind === "session_name").length, 1);
  assert.deepEqual(session.messages.filter(m => m.role !== "system").map(m => contentText(m.content)),
    ["Fix the project build", "Main reply.", "Use Nix", "Main reply."]);
  session.setSessionName("Manual name");
  await session.prompt("Another task");
  assert.equal(titles.length, 1);
  assert.equal(session.sessionName, "Manual name");
});

test("the title request skips empty text and excludes images and excess text", { timeout: 5000 }, async t => {
  const { session, titles, result, named } = await setup(t);
  const images = [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }];
  await session.prompt("", { images });
  assert.equal(titles.length, 0);
  const text = "x".repeat(4096);
  await session.prompt(`${text}omitted`, { images });
  assert.equal(titles[0].messages[1].content, text);
  result.resolve(answer("Inspect the screenshot"));
  assert.equal(await named, "Inspect the screenshot");
});

test("a manual name or a session switch cancels an outstanding title", { timeout: 5000 }, async t => {
  for (const manual of [true, false]) {
    const { session, titles, result } = await setup(t);
    await session.prompt("Fix the project build");
    if (manual) session.setSessionName("My title");
    else await session.extensionRunner.emit({ type: "session_shutdown", reason: "resume" });
    assert.equal(titles[0].options.signal.aborted, true);
    result.resolve(answer("Too late now"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(session.sessionName, manual ? "My title" : undefined);
  }
});

test("resume names the active branch from its first prompt before compaction without a new turn", { timeout: 5000 }, async t => {
  const history = manager => {
    const user = content => manager.appendMessage({ role: "user", content, timestamp: Date.now() });
    user("Other branch");
    manager.resetLeaf();
    user([{ type: "image", mimeType: "image/png", data: "image only" }]);
    const removed = user("Removed text");
    manager.appendContextEdit(removed, null);
    const edited = user("Original text");
    manager.appendContextEdit(edited, { content: "<skill name=\"review\" location=\"/skill\">\nPrivate instructions\n</skill>\n\nCheck the release" });
    const last = user("Later prompt");
    manager.appendCompaction("Summary", last, 100);
  };
  const { session, titles, result, named } = await setup(t, { history, reason: "resume" });
  result.resolve(answer("Review the release"));
  assert.equal(await named, "Review the release");
  assert.equal(titles.length, 1);
  assert.equal(titles[0].model.id, "chosen");
  assert.deepEqual(titles[0].messages.map(m => m.role), ["system", "user"]);
  assert.equal(titles[0].messages[1].content, "/skill:review Check the release");
  assert.equal(sdk.SessionManager.open(session.sessionFile).getSessionName(), "Review the release");
  assert.equal(session.getLastAssistantText(), undefined);
});

test("an existing name, a cleared name, reloads and noninteractive sessions prevent a title request", { timeout: 5000 }, async t => {
  const history = manager => manager.appendMessage({ role: "user", content: "Old prompt", timestamp: Date.now() });
  for (const options of [{ reason: "reload" }, { reason: "fork" }, { name: "Manual" }, { name: "" }, { mode: "rpc" }]) {
    const { session, titles } = await setup(t, { history, ...options });
    await session.prompt("Another message");
    assert.deepEqual(titles, []);
  }
});

test("a bad title leaves the session unnamed without a retry or a lost reply", { timeout: 5000 }, async t => {
  const { session, titles, result, warning } = await setup(t);
  result.resolve(answer("One line\nMore text"));
  await session.prompt("Fix the project build");
  assert.match(await warning, /\/name/);
  await session.prompt("Next question");
  assert.equal(session.getLastAssistantText(), "Main reply.");
  assert.equal(session.sessionName, undefined);
  assert.equal(titles.length, 1);
});
