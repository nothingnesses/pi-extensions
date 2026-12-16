import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getAgentDir, hasTrustRequiringProjectResources, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameFiles, watchConfiguration } from "./files.mjs";
import { settings, settingsPath } from "../lib/settings.mjs";

const run = promisify(execFile);
const command = "reload-if-changed";
const checker = fileURLToPath(new URL("./check.mjs", import.meta.url));

type Version = Map<string, string>;

export default function sessionReload(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let options: { agentDir: string; cwd: string; project: boolean; settingsPath: string };
  let monitor: ReturnType<typeof watchConfiguration> | undefined;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loaded: Version | undefined;
  let pending: Version | undefined;
  let promptOpen = false;
  let validating = false;

  function status(text?: string) {
    ctx?.ui.setStatus("session-reload", text);
  }

  function showName(name?: string) {
    // Pi sorts footer keys and truncates the right edge. Keep the name after the ID and reload status.
    const title = name?.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
    ctx?.ui.setStatus("session-title", title ? `| ${title}` : undefined);
  }

  function fail(message: string) {
    pending = undefined;
    status("Reload failed");
    ctx?.ui.notify(`Reload failed. ${message}`, "error");
  }

  function ready() {
    if (!ctx || !pending) return false;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      status("Reload pending");
      return false;
    }
    const check = { reason: "" };
    pi.events.emit("session-reload:check", check);
    if (promptOpen) check.reason = "prompt";
    else if (ctx.ui.getEditorText()) check.reason = "draft";
    // Pi can save implicit trust on reload if a project adds its first local resources.
    if (!options.project && ctx.isProjectTrusted() && hasTrustRequiringProjectResources(ctx.cwd)) {
      check.reason = "review project trust";
    }
    if (check.reason) {
      status(`Reload deferred: ${check.reason}`);
      return false;
    }
    return true;
  }

  function schedule() {
    if (!pending || validating) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!ready()) return;
      // Only command contexts support reload. Never send the command as a model prompt.
      if (!pi.getCommands().some(c => c.source === "extension" && c.name === command)) {
        fail("The reload command is unavailable.");
        return;
      }
      pi.sendUserMessage(`/${command}`, { expandPromptTemplates: true });
    }, 250);
    timer.unref();
  }

  function changed({ files, problem }: { files: Version; problem?: string }) {
    clearTimeout(timer);
    pending = undefined;
    loaded ??= files;
    if (problem) return fail(problem);
    try { settings(); } catch { return fail("Invalid extension settings. Check the TOML file."); }
    if (sameFiles(loaded, files)) return status();
    pending = files;
    status("Reload pending");
    schedule();
  }

  async function validate(files: Version) {
    const sources = [...files.keys()].filter(path => /\.[cm]?[jt]s$/.test(path) && files.get(path) !== loaded?.get(path));
    if (!sources.length) return;
    validating = true;
    try {
      await run(process.execPath, ["--no-warnings", "--experimental-vm-modules", checker, ...sources], { timeout: 10000 });
    } catch (error) {
      if (pending !== files) return;
      const message = (error as { stderr?: string }).stderr;
      fail(message?.startsWith("Cannot parse ") ? message : "The extension syntax check failed.");
    } finally {
      validating = false;
    }
  }

  pi.registerCommand(command, {
    description: "Apply pending configuration changes when the session is idle.",
    handler: async (_args, commandCtx) => {
      if (!pending || validating || !ready()) return;
      const files = pending;
      await validate(files);
      if (pending !== files) return schedule();
      // Another save can precede the next file notification.
      monitor?.scan();
      if (pending !== files || !ready()) return;
      pending = undefined;
      try {
        await commandCtx.reload();
      } catch (error) {
        if (ctx) fail(String(error));
        else throw error;
      }
    },
  });

  pi.on("session_start", (_event, next) => {
    if (next.mode !== "tui") return;
    ctx = next;
    next.ui.setStatus("session-id", `Session: ${next.sessionManager.getSessionId()}`);
    showName(next.sessionManager.getSessionName());
    const { reload } = settings();
    if (!reload.enabled) return;
    options = { agentDir: getAgentDir(), cwd: next.cwd, project: next.isProjectTrusted() && hasTrustRequiringProjectResources(next.cwd), settingsPath };
    monitor = watchConfiguration(options, changed, (error: Error) => fail(error.message), reload.debounceMs);
    unsubscribe = next.ui.onTerminalInput(() => { schedule(); });
  });
  pi.on("session_info_changed", ({ name }) => showName(name));
  pi.on("ui_prompt_start", () => { promptOpen = true; });
  pi.on("ui_prompt_end", () => { promptOpen = false; schedule(); });
  pi.on("session_compact", schedule);
  pi.on("session_compact_failed", schedule);
  pi.on("agent_settled", schedule);
  pi.events.on("session-reload:resume", schedule);
  pi.on("session_shutdown", () => {
    ctx = undefined;
    clearTimeout(timer);
    monitor?.close();
    unsubscribe?.();
    loaded = pending = undefined;
    promptOpen = false;
  });
}
