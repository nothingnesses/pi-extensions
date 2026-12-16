import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";

export function normalizeConfig(value) {
  const desktop = value?.desktop ?? {};
  const ntfy = value?.ntfy ?? {};
  return {
    desktop: {
      enabled: desktop.enabled !== false,
      timeoutMs: Number.isInteger(desktop.timeoutMs) ? desktop.timeoutMs : 10000,
    },
    ntfy: {
      enabled: ntfy.enabled === true,
      serverUrl: typeof ntfy.serverUrl === "string" ? ntfy.serverUrl.replace(/\/+$/, "") : "",
      topic: typeof ntfy.topic === "string" ? ntfy.topic : "",
      tokenFile: typeof ntfy.tokenFile === "string" ? ntfy.tokenFile : "",
      timeoutMs: Number.isInteger(ntfy.timeoutMs) ? ntfy.timeoutMs : 5000,
    },
  };
}

export function createNotifications(ctx, sessionName, status, phoneText = status) {
  const project = basename(ctx.cwd) || ctx.cwd;
  const sessionId = ctx.sessionManager.getSessionId();
  const session = sessionName || sessionId.slice(0, 8);
  return {
    desktop: { title: `Pi input: ${project}`, body: `${session}: ${status}` },
    phone: { title: `Pi: ${project} (${session})`, body: phoneText },
  };
}

export async function sendDesktop(config, notification, exec) {
  if (!config.enabled) return { channel: "desktop", sent: false, skipped: true };
  const args = [
    "--app-name=Pi",
    "--icon=dialog-information",
    `--expire-time=${config.timeoutMs}`,
    notification.title,
    notification.body,
  ];
  try {
    const direct = await exec("notify-send", args, { timeout: 15000 });
    if (direct.code === 0) return { channel: "desktop", sent: true };
  } catch {
    // Try the Nix package fallback.
  }
  try {
    const fallback = await exec("nix", ["shell", "nixpkgs#libnotify", "--command", "notify-send", ...args], { timeout: 60000 });
    if (fallback.code === 0) return { channel: "desktop", sent: true };
    return { channel: "desktop", sent: false, error: fallback.stderr || `notify-send exited with code ${fallback.code}.` };
  } catch (error) {
    return { channel: "desktop", sent: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function splitMessage(text) {
  const bytes = Buffer.from(text);
  // At 4096 bytes ntfy can treat the body as an attachment.
  if (bytes.length < 4096) return [text];
  // Each continuation mark takes four bytes and protects whitespace that ntfy otherwise trims.
  const limit = 4095 - 8;
  const half = Math.floor(limit / 2);
  const parts = [];
  let start = 0;
  while (start + limit < bytes.length) {
    let end = start + limit;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    const tail = bytes.subarray(start + half, end);
    const newline = tail.lastIndexOf(10);
    const boundary = newline < 0 ? tail.lastIndexOf(32) : newline;
    if (boundary >= 0) end = start + half + boundary + 1;
    parts.push(bytes.toString("utf8", start, end));
    start = end;
  }
  parts.push(bytes.toString("utf8", start));
  return parts;
}

export async function sendNtfy(config, notification, dependencies = {}) {
  if (!config.enabled) return { channel: "ntfy", sent: false, skipped: true };
  if (!config.serverUrl || !config.topic || !config.tokenFile) {
    return { channel: "ntfy", sent: false, error: "The ntfy configuration is incomplete." };
  }
  const loadFile = dependencies.readFile ?? readFile;
  const request = dependencies.fetch ?? fetch;
  const tokenPath = config.tokenFile.startsWith("~/") ? `${homedir()}/${config.tokenFile.slice(2)}` : config.tokenFile;
  let token;
  try {
    token = (await loadFile(tokenPath, "utf8")).trim();
  } catch {
    return { channel: "ntfy", sent: false, error: `Cannot read the ntfy token file: ${tokenPath}` };
  }
  if (!token) return { channel: "ntfy", sent: false, error: `The ntfy token file is empty: ${tokenPath}` };

  const parts = splitMessage(notification.body);
  for (const [i, message] of parts.entries()) {
    const part = parts.length === 1 ? "" : ` [${i + 1}/${parts.length}]`;
    try {
      const response = await request(`${config.serverUrl}/${encodeURIComponent(config.topic)}`, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "text/plain; charset=utf-8",
          Title: `=?UTF-8?B?${Buffer.from(notification.title + part).toString("base64")}?=`,
          Priority: i === 0 ? "4" : "3",
        },
        body: (i > 0 ? "...\n" : "") + message + (i + 1 < parts.length ? "\n..." : ""),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (!response.ok) throw new Error(`ntfy returned HTTP ${response.status}.`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { channel: "ntfy", sent: false, error: `${part.trim()} ${reason}`.trim() };
    }
  }
  return { channel: "ntfy", sent: true };
}
