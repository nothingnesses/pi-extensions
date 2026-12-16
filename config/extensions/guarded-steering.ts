import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

type Draft = Pick<InputEvent, "text" | "images">;

const commands = {
  correct: "Interrupt the response if safe, otherwise steer the next response.",
  steer: "Guide the next response without an interruption.",
  queue: "Send a follow-up after the current task.",
};

export default function guardedSteering(pi: ExtensionAPI) {
  let userRun = false;
  let promptOpen = false;
  let request: AbortSignal | undefined;
  let correction: Draft | undefined;

  function endRequest() {
    request = undefined;
  }

  pi.on("before_agent_start", event => { userRun = event.messageType === "user"; });
  pi.on("ui_prompt_start", () => { promptOpen = true; });
  pi.on("ui_prompt_end", () => { promptOpen = false; });

  // Some providers omit the request hook. The assistant message still marks the start of the stream.
  function beginRequest(ctx: ExtensionContext) {
    if (userRun && ctx.mode === "tui") request = ctx.signal;
  }
  pi.on("before_provider_request", (_event, ctx) => { beginRequest(ctx); });
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role === "assistant") beginRequest(ctx);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") endRequest();
  });
  pi.on("tool_execution_start", endRequest);
  pi.on("session_before_compact", endRequest);
  pi.on("agent_end", endRequest);
  pi.on("session_shutdown", () => {
    endRequest();
    correction = undefined;
    userRun = promptOpen = false;
  });

  function interrupt(draft: Draft, ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || !request || request !== ctx.signal || request.aborted) return false;
    if (correction || promptOpen || ctx.isIdle() || ctx.hasPendingMessages()) return false;

    // Pi clears both queues on abort. Ask the worker extension for a synchronous veto first.
    const check = { blocked: false };
    pi.events.emit("guarded-steering:check", check);
    if (check.blocked) return false;

    const signal = request;
    ctx.abort();
    if (!signal.aborted) return false;
    correction = draft;
    pi.events.emit("guarded-steering:interrupt", undefined);
    return true;
  }

  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || event.streamingBehavior !== "steer") return;
    if (!event.text.trim() || /^[!/]/.test(event.text.trimStart())) return;
    if (interrupt(event, ctx)) return { action: "handled" };
  });

  // Extension commands bypass the editor queue. Pi rejects new prompts during manual compaction.
  function canSend(ctx: ExtensionContext) {
    if (ctx.isIdle() || ctx.signal) return true;
    ctx.ui.notify("Pi is busy between turns. Submit the draft again when ready.", "warning");
    return false;
  }

  for (const [name, description] of Object.entries(commands)) {
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        const text = args.trim();
        if (!text) return ctx.ui.notify(`Usage: /${name} <message>`, "warning");
        if (!canSend(ctx)) {
          if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(`/${name} ${args}`);
          return;
        }
        if (name === "correct" && interrupt({ text }, ctx)) return;
        pi.sendUserMessage(text, { deliverAs: name === "queue" ? "followUp" : "steer" });
      },
    });
  }

  for (const key of ["ctrl+alt+s", "ctrl+alt+enter"] as const) {
    pi.registerShortcut(key, {
      description: commands.steer,
      handler: ctx => {
        const text = ctx.ui.getEditorText().trim();
        if (!text || promptOpen || !canSend(ctx)) return;
        if (/^[!/]/.test(text)) return ctx.ui.notify("Use Ctrl+S to submit a command.", "warning");
        pi.sendUserMessage(text, { deliverAs: "steer" });
        ctx.ui.setEditorText("");
      },
    });
  }

  pi.on("agent_settled", () => {
    endRequest();
    userRun = false;
    if (!correction) return;
    const { text, images } = correction;
    correction = undefined;
    // Pi defers this prompt until all handlers for the interrupted run finish.
    pi.sendUserMessage(images?.length ? [{ type: "text", text }, ...images] : text, { deliverAs: "steer" });
  });
}
