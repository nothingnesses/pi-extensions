import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import guardedSteering from "../config/extensions/guarded-steering.ts";
import { piScope, sdk } from "../scripts/pi-package.mjs";

const { fauxAssistantMessage: answer, fauxProvider, fauxToolCall } = await import(`${piScope}/pi-ai/dist/index.js`);
const message = "Use blue instead";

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

test("an open prompt protects the draft and the active request", () => {
  const { ctx, emit, shortcuts, sent } = fixture();
  ctx.ui.setEditorText(message);
  emit("ui_prompt_start");
  shortcuts.get("ctrl+alt+s")(ctx);
  assert.equal(ctx.ui.getEditorText(), message);
  assert.deepEqual(sent, []);
  assert.equal(ctx.signal.aborted, false);
  emit("ui_prompt_end");
  shortcuts.get("ctrl+alt+s")(ctx);
  assert.equal(ctx.signal.aborted, true);
});

test("the interrupt shortcut steers when an interruption is unsafe", () => {
  for (const reason of ["message_end", "tool_execution_start", "session_before_compact", "agent_end", "session_shutdown", "stale", "pending", "idle", "rpc"]) {
    const { ctx, emit, shortcuts, sent } = fixture();
    if (reason === "stale") ctx.signal = new AbortController().signal;
    else if (reason === "pending") ctx.hasPendingMessages = () => true;
    else if (reason === "idle") ctx.isIdle = () => true;
    else if (reason === "rpc") ctx.mode = "rpc";
    else emit(reason, { message: { role: "assistant" } });
    ctx.ui.setEditorText(message);
    shortcuts.get("ctrl+alt+enter")(ctx);
    assert.equal(ctx.signal.aborted, false, reason);
    assert.deepEqual(sent, [{ content: message, deliverAs: "steer" }], reason);
    assert.equal(ctx.ui.getEditorText(), "");
  }
});

test("a pending correction never crosses a session switch", () => {
  const { ctx, emit, shortcuts, sent } = fixture();
  ctx.ui.setEditorText(message);
  shortcuts.get("ctrl+alt+s")(ctx);
  emit("session_shutdown");
  emit("agent_settled", { aborted: true });
  assert.deepEqual(sent, []);
});

test("both interrupt shortcuts deliver the whole draft once after settlement", () => {
  for (const key of ["ctrl+alt+s", "ctrl+alt+enter"]) {
    const { ctx, emit, shortcuts, sent } = fixture();
    const draft = "Use blue\nKeep the border";
    ctx.ui.setEditorText(draft);
    shortcuts.get(key)(ctx);
    assert.equal(ctx.signal.aborted, true);
    assert.equal(ctx.ui.getEditorText(), "");
    ctx.ui.setEditorText("Second draft");
    shortcuts.get(key)(ctx);
    assert.deepEqual(sent, []);
    emit("agent_settled", { aborted: true });
    emit("agent_settled", { aborted: true });
    assert.deepEqual(sent, [{ content: draft, deliverAs: "steer" }]);
    assert.equal(ctx.ui.getEditorText(), "Second draft");
  }
});

test("empty commands, command drafts and manual compaction do not lose or send text", async () => {
  const { ctx, commands, shortcuts, sent, notices } = fixture();
  assert.deepEqual([...commands.keys()].sort(), ["interrupt", "queue", "steer"]);
  for (const name of commands.keys()) {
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
  await commands.get("interrupt")(message, ctx);
  assert.equal(ctx.ui.getEditorText(), `/interrupt ${message}`);
  ctx.ui.setEditorText(message);
  shortcuts.get("ctrl+alt+enter")(ctx);
  assert.equal(ctx.ui.getEditorText(), message);
  assert.deepEqual(sent, []);
});

test("/interrupt steers if a tool is active or a message is pending", async () => {
  for (const tool of [false, true]) {
    const { ctx, commands, emit, sent } = fixture();
    if (tool) emit("tool_execution_start");
    else ctx.hasPendingMessages = () => true;
    await commands.get("interrupt")(message, ctx);
    assert.equal(ctx.signal.aborted, false);
    assert.deepEqual(sent, [{ content: message, deliverAs: "steer" }]);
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

for (const [label, action, watch, queue] of [
  ["ordinary submit steers without an interrupt", "", false, "steering"],
  ["/interrupt stops the response once", "/interrupt ", false, null],
  ["Ctrl+Alt+S interrupts once", "ctrl+alt+s", false, null],
  ["Ctrl+Alt+Enter interrupts once", "ctrl+alt+enter", false, null],
  ["a worker watch prevents a shortcut abort", "ctrl+alt+s", true, "steering"],
  ["a worker watch also protects against /interrupt", "/interrupt ", true, "steering"],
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
        for (const key of ["steering", "followUp"]) if (event[key].includes(message)) queued.push(key);
      }
    });
    const original = session.prompt("Use red");
    await Promise.race([started.promise, original]);
    assert.equal(session.isStreaming, true);
    const image = {
      type: "image", mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    if (action.startsWith("ctrl+")) {
      const runner = session.extensionRunner;
      let draft = message;
      const ui = { getEditorText: () => draft, setEditorText: text => { draft = text; } };
      await runner.getShortcuts({}).get(action).handler({ ...runner.createContext(), ui });
      assert.equal(draft, "");
    } else {
      await session.prompt(action + message, { streamingBehavior: "steer", images: action ? undefined : [image] });
    }
    await original;
    assert.deepEqual(queued, queue ? [queue] : []);
    assert.deepEqual(settled, queue ? [false] : [true, false]);
    const messages = session.messages;
    if (watch) assert.equal(messages.find(m => m.role === "toolResult").isError, false);
    const prompts = messages.filter(m => m.role === "user");
    assert.deepEqual(prompts.map(m => m.content[0].text), ["Use red", message]);
    if (!action) assert.deepEqual(prompts[1].content[1], image);
    assert.equal(session.getLastAssistantText(), "Blue.");
    assert.equal(session.pendingMessageCount, 0);
  });
}
