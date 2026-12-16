import assert from "node:assert/strict";
import test from "node:test";
import { watchNotifications } from "../config/extensions/notifications/events.ts";

function harness(mode = "tui") {
  const hooks = new Map();
  const deliveries = [];
  const on = (name, callback) => hooks.set(name, callback);
  watchNotifications({ on, events: { on } }, (_ctx, status, text) => deliveries.push({ status, text }));
  const emit = (name, event = {}) => hooks.get(name)(event, { mode });
  const end = (role, content, stopReason = "stop") => emit("message_end", { message: { role, content, stopReason } });
  return { deliveries, emit, end };
}

const text = value => ({ type: "text", text: value });

test("only the settled reply reaches the phone", () => {
  const { deliveries, emit, end } = harness();
  emit("agent_start");
  end("user", [text("request")]);
  end("assistant", [text("progress"), { type: "toolCall", arguments: { path: "local" } }], "toolUse");
  end("toolResult", [text("tool output")]);
  end("assistant", [{ type: "thinking", thinking: "private" }, { ...text("progress"), textSignature: '{"v":1,"phase":"commentary"}' }, text("First paragraph."), text("Second paragraph.")]);
  assert.deepEqual(deliveries, []);
  emit("agent_settled");
  emit("agent_settled");
  assert.deepEqual(deliveries, [{ status: "The agent sent a response and is waiting for input.", text: "First paragraph.\n\nSecond paragraph." }]);
});

test("a new run, an interrupt or a failed final message cannot reuse earlier text", () => {
  const { deliveries, emit, end } = harness();
  end("assistant", [text("earlier reply")]);
  emit("agent_start");
  emit("agent_settled");
  assert.deepEqual(deliveries, []);
  end("assistant", [text("partial reply")]);
  emit("agent_settled", { aborted: true });
  end("assistant", [text("earlier reply")]);
  end("assistant", [text("provider error")], "error");
  emit("agent_settled");
  assert.deepEqual(deliveries.map(d => d.text), [undefined, undefined]);
});

test("a correction suppresses the interruption alert but not the corrected reply", () => {
  const { deliveries, emit, end } = harness();
  emit("agent_start");
  emit("guarded-steering:interrupt");
  end("assistant", [text("partial")], "aborted");
  emit("agent_settled", { aborted: true });
  emit("agent_start");
  end("assistant", [text("corrected")]);
  emit("agent_settled");
  assert.deepEqual(deliveries.map(d => d.text), ["corrected"]);
});

test("a question alert includes readable choices but no unrelated tool arguments", () => {
  const { deliveries, emit } = harness();
  emit("tool_execution_start", { toolName: "other", args: { command: "command" } });
  emit("tool_execution_start", { toolName: "ask_user_questions", args: { extra: "ignore", questions: [
    { prompt: "Which format?", description: "Choose a format.", options: [{ label: "Text", description: "Readable offline.", recommended: true }], recommendation: "Use text." },
    { prompt: "When?", options: [{ label: "Now" }] },
  ] } });
  assert.deepEqual(deliveries, [{ status: "The agent needs an answer to continue.", text: "Which format?\nChoose a format.\n- Text (recommended): Readable offline.\nRecommendation: Use text.\n\nWhen?\n- Now" }]);
  emit("tool_execution_start", { toolName: "ask_user_questions", args: {} });
  assert.equal(deliveries.at(-1).text, undefined);
});

test("noninteractive runs do not notify", () => {
  const { deliveries, emit, end } = harness("rpc");
  end("assistant", [text("response")]);
  emit("tool_execution_start", { toolName: "ask_user_questions", args: {} });
  emit("agent_settled");
  assert.deepEqual(deliveries, []);
});
