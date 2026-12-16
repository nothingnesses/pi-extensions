import { readFileSync } from "node:fs";
import { settings } from "../lib/settings.mjs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createNotifications,
  normalizeConfig,
  sendDesktop,
  sendNtfy,
} from "./notifications.mjs";
import { watchNotifications } from "./events.ts";

interface DeliveryResult {
  channel: "desktop" | "ntfy";
  sent: boolean;
  skipped?: boolean;
  error?: string;
}

const configPath = process.env.PI_NOTIFICATION_CONFIG;
const config = normalizeConfig(configPath ? JSON.parse(readFileSync(configPath, "utf8")) : settings());

function resultText(result: DeliveryResult) {
  if (result.skipped) return `${result.channel}: disabled`;
  if (result.sent) return `${result.channel}: sent`;
  return `${result.channel}: failed, ${result.error ?? "unknown error"}`;
}

export default function notifications(pi: ExtensionAPI) {
  let lastResults: DeliveryResult[] = [];

  const deliver = async (ctx: ExtensionContext, status: string, phoneText?: string) => {
    const { desktop, phone } = createNotifications(ctx, pi.getSessionName(), status, phoneText);
    const results = await Promise.all([
      sendDesktop(config.desktop, desktop, (command: string, args: string[], options: { timeout: number }) => pi.exec(command, args, options)),
      sendNtfy(config.ntfy, phone),
    ]);
    lastResults = results;
    return results;
  };

  watchNotifications(pi, (ctx, status, phoneText) => {
    void deliver(ctx, status, phoneText).catch((error) => {
      lastResults = [{
        channel: "desktop",
        sent: false,
        error: error instanceof Error ? error.message : String(error),
      }];
    });
  });

  pi.registerCommand("notifications-test", {
    description: "Send a test notification to each configured channel.",
    handler: async (_args, ctx) => {
      const results = await deliver(ctx, "Test notification. This Pi session can contact you.");
      ctx.ui.notify(results.map(resultText).join(" | "), results.some((result) => !result.sent && !result.skipped) ? "warning" : "info");
    },
  });

  pi.registerCommand("notifications-status", {
    description: "Show notification channel status without credentials.",
    handler: async (_args, ctx) => {
      const configured = [
        `desktop: ${config.desktop.enabled ? "enabled" : "disabled"}`,
        `ntfy: ${config.ntfy.enabled ? `enabled at ${config.ntfy.serverUrl}/${config.ntfy.topic}` : "disabled"}`,
      ];
      const previous = lastResults.length > 0 ? `last delivery: ${lastResults.map(resultText).join(" | ")}` : "last delivery: none";
      ctx.ui.notify(`${configured.join(" | ")} | ${previous}`, "info");
    },
  });
}
