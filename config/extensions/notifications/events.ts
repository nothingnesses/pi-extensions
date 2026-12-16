import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TextContent } from "@earendil-works/pi-ai";

function isReplyText(block: TextContent) {
  if (!block.textSignature?.startsWith("{")) return true;
  try {
    return JSON.parse(block.textSignature)?.phase !== "commentary";
  } catch {
    return true;
  }
}

function questionText(args: unknown) {
  if (!args || typeof args !== "object" || !("questions" in args) || !Array.isArray(args.questions)) return;
  const sections: string[] = [];
  for (const q of args.questions) {
    if (typeof q?.prompt !== "string" || !q.prompt.trim()) continue;
    const lines = [q.prompt];
    if (typeof q.description === "string" && q.description) lines.push(q.description);
    if (Array.isArray(q.options)) {
      for (const option of q.options) {
        if (typeof option?.label !== "string") continue;
        const label = option.label + (option.recommended === true ? " (recommended)" : "");
        lines.push(`- ${label}${typeof option.description === "string" && option.description ? `: ${option.description}` : ""}`);
      }
    }
    if (typeof q.recommendation === "string" && q.recommendation) lines.push(`Recommendation: ${q.recommendation}`);
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n") || undefined;
}

export function watchNotifications(pi: ExtensionAPI, deliver: (ctx: ExtensionContext, status: string, phoneText?: string) => void) {
  let reply: string | undefined;
  let correcting = false;
  pi.events.on("guarded-steering:interrupt", () => { correcting = true; });
  pi.on("agent_start", () => { reply = undefined; correcting = false; });
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.mode !== "tui" || message.role !== "assistant") return;
    reply = message.stopReason === "stop" || message.stopReason === "length"
      ? message.content.flatMap(block => block.type === "text" && isReplyText(block) ? [block.text] : []).join("\n\n")
      : "";
  });
  pi.on("tool_execution_start", ({ toolName, args }, ctx) => {
    if (ctx.mode === "tui" && toolName === "ask_user_questions") {
      deliver(ctx, "The agent needs an answer to continue.", questionText(args));
    }
  });
  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (ctx.mode === "tui" && reply !== undefined && !correcting) {
      if (aborted) deliver(ctx, "The agent was interrupted.");
      else if (!reply.trim()) deliver(ctx, "The agent stopped without a text reply.");
      else deliver(ctx, "The agent sent a response and is waiting for input.", reply);
    }
    reply = undefined;
  });
}
