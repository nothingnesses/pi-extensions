import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const commands = {
  interrupt: "Interrupt the response if safe, otherwise steer the next response.",
  steer: "Guide the next response without an interruption.",
  queue: "Send a follow-up after the current task.",
};

export default function guardedSteering(pi: ExtensionAPI) {
  let userRun = false;
  let promptOpen = false;
  let request: AbortSignal | undefined;
  let correction: string | undefined;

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

  function tryInterrupt(text: string, ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || !request || request !== ctx.signal || request.aborted) return false;
    if (correction || promptOpen || ctx.isIdle() || ctx.hasPendingMessages()) return false;

    // Pi clears both queues on abort. Ask the worker extension for a synchronous veto first.
    const check = { blocked: false };
    pi.events.emit("guarded-steering:check", check);
    if (check.blocked) return false;

    const signal = request;
    ctx.abort();
    if (!signal.aborted) return false;
    correction = text;
    pi.events.emit("guarded-steering:interrupt", undefined);
    return true;
  }

  function send(name: string, text: string, ctx: ExtensionContext) {
    if (name === "interrupt" && tryInterrupt(text, ctx)) return;
    pi.sendUserMessage(text, { deliverAs: name === "queue" ? "followUp" : "steer" });
  }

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
        send(name, text, ctx);
      },
    });
  }

  for (const key of ["ctrl+alt+s", "ctrl+alt+enter"] as const) {
    pi.registerShortcut(key, {
      description: commands.interrupt,
      handler: ctx => {
        const text = ctx.ui.getEditorText().trim();
        if (!text || promptOpen || correction || !canSend(ctx)) return;
        if (/^[!/]/.test(text)) return ctx.ui.notify("Use the normal submit shortcut for commands.", "warning");
        send("interrupt", text, ctx);
        ctx.ui.setEditorText("");
      },
    });
  }

  pi.on("agent_settled", () => {
    endRequest();
    userRun = false;
    if (!correction) return;
    const text = correction;
    correction = undefined;
    // Pi defers this prompt until all handlers for the interrupted run finish.
    pi.sendUserMessage(text, { deliverAs: "steer" });
  });
}
