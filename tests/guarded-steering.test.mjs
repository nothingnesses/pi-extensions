import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import guardedSteering from "../config/extensions/guarded-steering.ts";
import { piScope, sdk } from "../scripts/pi-package.mjs";

const { fauxAssistantMessage: answer, fauxProvider, fauxToolCall } = await import(`${piScope}/pi-ai/dist/index.js`);
const steer = { source: "interactive", streamingBehavior: "steer", text: "Use blue instead" };

function fixture() {
  const handlers = new Map(), events = new EventEmitter(), sent = [];
  const commands = new Map(), shortcuts = new Map(), notices = [];
  const controller = new AbortController();
  let draft = "";
  const ctx = {
    mode: "tui", signal: controller.signal, abort: () => controller.abort(),
    isIdle: () => false, hasPendingMessages: () => false,
    ui: {
      getEditorText: () => draft, setEditorText: text => { draft = text; },
      notify: message => notices.push(message),
    },
  };
  guardedSteering({
    on: (name, fn) => handlers.set(name, fn), events,
    registerCommand: (name, { handler }) => commands.set(name, handler),
    registerShortcut: (key, { handler }) => shortcuts.set(key, handler),
    sendUserMessage: (content, { deliverAs }) => sent.push({ content, deliverAs }),
  });
  const emit = (name, event = {}) => handlers.get(name)(event, ctx);
  emit("before_agent_start", { messageType: "user" });
  emit("before_provider_request");
  return { ctx, emit, sent, commands, shortcuts, notices };
}

test("only an interactive correction can interrupt the current request", () => {
  const { ctx, emit } = fixture();
  for (const override of [{ source: "rpc" }, { source: "extension" }, { streamingBehavior: "followUp" },
    { streamingBehavior: undefined }, { text: "/skill:example" }, { text: "!pwd" }, { text: "  " }]) {
    assert.equal(emit("input", { ...steer, ...override }), undefined);
  }
  ctx.mode = "rpc";
  assert.equal(emit("input", steer), undefined);
  ctx.mode = "tui";
  ctx.hasPendingMessages = () => true;
  assert.equal(emit("input", steer), undefined);
  ctx.hasPendingMessages = () => false;
  emit("ui_prompt_start");
  assert.equal(emit("input", steer), undefined);
  emit("ui_prompt_end");
  assert.equal(ctx.signal.aborted, false);
});

test("tools, compaction and stale requests retain normal Pi behaviour", () => {
  for (const name of ["message_end", "tool_execution_start", "session_before_compact", "agent_end", "session_shutdown"]) {
    const { ctx, emit } = fixture();
    emit(name, { message: { role: "assistant" } });
    assert.equal(emit("input", steer), undefined, name);
    assert.equal(ctx.signal.aborted, false, name);
  }
  const { ctx, emit } = fixture();
  ctx.signal = new AbortController().signal;
  assert.equal(emit("input", steer), undefined);
});

test("a correction keeps its images, runs once on settlement and never crosses a session switch", () => {
  const image = { type: "image", mimeType: "image/png", data: "fixture" };
  for (const shutdown of [false, true]) {
    const { ctx, emit, sent } = fixture();
    assert.deepEqual(emit("input", { ...steer, images: [image] }), { action: "handled" });
    assert.equal(ctx.signal.aborted, true);
    assert.equal(emit("input", { ...steer, text: "second" }), undefined);
    assert.deepEqual(sent, []);
    if (shutdown) emit("session_shutdown");
    emit("agent_settled", { aborted: true });
    emit("agent_settled", { aborted: true });
    assert.deepEqual(sent, shutdown ? [] : [{ content: [{ type: "text", text: steer.text }, image], deliverAs: "steer" }]);
  }
});

test("both steering shortcuts send the whole draft once without an interrupt", () => {
  for (const key of ["ctrl+alt+s", "ctrl+alt+enter"]) {
    const { ctx, shortcuts, sent } = fixture();
    ctx.ui.setEditorText("Use blue\nKeep the border");
    shortcuts.get(key)(ctx);
    assert.equal(ctx.ui.getEditorText(), "");
    shortcuts.get(key)(ctx);
    assert.deepEqual(sent, [{ content: "Use blue\nKeep the border", deliverAs: "steer" }]);
    assert.equal(ctx.signal.aborted, false);
  }
});

test("empty commands, command drafts and manual compaction do not lose or send text", async () => {
  const { ctx, commands, shortcuts, sent, notices } = fixture();
  for (const name of ["correct", "steer", "queue"]) {
    await commands.get(name)("  ", ctx);
    assert.equal(notices.at(-1), `Usage: /${name} <message>`);
  }
  for (const draft of ["!pwd", "/quit"]) {
    ctx.ui.setEditorText(draft);
    shortcuts.get("ctrl+alt+s")(ctx);
    assert.equal(ctx.ui.getEditorText(), draft);
  }
  ctx.signal = undefined;
  ctx.ui.setEditorText("");
  await commands.get("correct")(steer.text, ctx);
  assert.equal(ctx.ui.getEditorText(), `/correct ${steer.text}`);
  ctx.ui.setEditorText(steer.text);
  shortcuts.get("ctrl+alt+enter")(ctx);
  assert.equal(ctx.ui.getEditorText(), steer.text);
  assert.deepEqual(sent, []);
});

test("/correct steers instead of an abort during a tool or with a pending message", async () => {
  for (const tool of [false, true]) {
    const { ctx, commands, emit, sent } = fixture();
    if (tool) emit("tool_execution_start");
    else ctx.hasPendingMessages = () => true;
    await commands.get("correct")(steer.text, ctx);
    assert.equal(ctx.signal.aborted, false);
    assert.deepEqual(sent, [{ content: steer.text, deliverAs: "steer" }]);
  }
});

async function sessionFixture(t, watch) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-correction-"));
  let active;
  t.after(async () => {
    try {
      await active?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      active?.dispose();
      rmSync(cwd, { force: true, recursive: true });
    }
  });
  const agentDir = join(cwd, "agent"), worker = join(cwd, "worker");
  mkdirSync(worker, { mode: 0o700 });
  const model = fauxProvider({ tokensPerSecond: 100 });
  const responses = [answer("Original response in progress."), answer("Blue.")];
  if (watch) responses.unshift(answer(fauxToolCall("watch_worker_reports", { workers: [{ worker: "sample", directory: worker }] }), { stopReason: "toolUse" }));
  model.setResponses(responses);
  const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: ["guarded-steering.ts", "worker-reports/index.ts"].map(path => join(import.meta.dirname, "../config/extensions", path)),
    extensionFactories: [pi => { pi.registerProvider(model.provider); }],
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await sdk.createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, model: model.getModel(), tools: ["watch_worker_reports"],
    sessionManager: sdk.SessionManager.create(cwd, join(cwd, "sessions")),
  });
  active = session;
  assert.deepEqual(extensionsResult.errors, []);
  await session.bindExtensions({
    mode: "tui",
    abortHandler() {
      session.clearQueue();
      void session.abort();
    },
  });
  return session;
}

for (const [label, prefix, watch, queue] of [
  ["ordinary submit interrupts once", "", false, null],
  ["/correct interrupts once", "/correct ", false, null],
  ["a worker watch prevents automatic abort", "", true, "steering"],
  ["a worker watch also protects against /correct", "/correct ", true, "steering"],
  ["/steer uses the native steering queue", "/steer ", false, "steering"],
  ["/queue uses the native follow-up queue", "/queue ", false, "followUp"],
]) {
  test(label, { timeout: 10000 }, async t => {
    const session = await sessionFixture(t, watch);
    const settled = [], queued = [], started = Promise.withResolvers();
    session.subscribe(event => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") started.resolve();
      if (event.type === "agent_settled") settled.push(event.aborted);
      if (event.type === "queue_update") {
        for (const key of ["steering", "followUp"]) if (event[key].includes(steer.text)) queued.push(key);
      }
    });
    const original = session.prompt("Use red");
    await Promise.race([started.promise, original]);
    assert.equal(session.isStreaming, true);
    await session.prompt(prefix + steer.text, { streamingBehavior: "steer" });
    await original;
    assert.deepEqual(queued, queue ? [queue] : []);
    assert.deepEqual(settled, queue ? [false] : [true, false]);
    const messages = session.messages;
    if (watch) assert.equal(messages.find(m => m.role === "toolResult").isError, false);
    assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.content[0].text), ["Use red", steer.text]);
    assert.equal(session.getLastAssistantText(), "Blue.");
    assert.equal(session.pendingMessageCount, 0);
  });
}
