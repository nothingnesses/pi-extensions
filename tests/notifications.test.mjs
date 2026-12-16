#!/usr/bin/env node

import assert from "node:assert/strict";
import {
  createNotifications,
  normalizeConfig,
  sendDesktop,
  sendNtfy,
} from "../config/extensions/notifications/notifications.mjs";

const config = normalizeConfig({
  desktop: { enabled: true, timeoutMs: 7500 },
  ntfy: {
    enabled: true,
    serverUrl: "https://ntfy.example/",
    topic: "example",
    tokenFile: "~/token",
    timeoutMs: 1000,
  },
});
assert.equal(config.desktop.timeoutMs, 7500);
assert.equal(config.ntfy.serverUrl, "https://ntfy.example");

const { desktop: notification, phone } = createNotifications({
  cwd: "/home/test/projects/sample-lints",
  sessionManager: { getSessionId: () => "1234567890abcdef" },
}, "Review crawl", "The agent needs an answer.", "Which scope?");
assert.deepEqual(notification, {
  title: "Pi input: sample-lints",
  body: "Review crawl: The agent needs an answer.",
});

const directCalls = [];
const direct = await sendDesktop(config.desktop, notification, async (command, args) => {
  directCalls.push({ command, args });
  return { code: 0, stderr: "" };
});
assert.equal(direct.sent, true);
assert.equal(directCalls.length, 1);
assert.equal(directCalls[0].command, "notify-send");

const fallbackCalls = [];
const fallback = await sendDesktop(config.desktop, notification, async (command, args) => {
  fallbackCalls.push({ command, args });
  if (command === "notify-send") throw new Error("not found");
  return { code: 0, stderr: "" };
});
assert.equal(fallback.sent, true);
assert.equal(fallbackCalls[1].command, "nix");
assert.deepEqual(fallbackCalls[1].args.slice(0, 4), ["shell", "nixpkgs#libnotify", "--command", "notify-send"]);

let published;
const ntfy = await sendNtfy(config.ntfy, phone, {
  readFile: async () => "secret-token\n",
  fetch: async (url, options) => {
    published = { url, options };
    return { ok: true, status: 200 };
  },
});
assert.equal(ntfy.sent, true);
assert.equal(published.url, "https://ntfy.example/example");
assert.equal(published.options.headers.Authorization, "Bearer secret-token");
const decodedTitle = headers => Buffer.from(headers.Title.slice(10, -2), "base64").toString("utf8");
assert.equal(decodedTitle(published.options.headers), "Pi: sample-lints (Review crawl)");
assert.equal(published.options.headers.Priority, "4");
assert.equal(published.options.body, "Which scope?");

const missingToken = await sendNtfy(config.ntfy, notification, {
  readFile: async () => { throw new Error("missing"); },
});
assert.equal(missingToken.sent, false);
assert.match(missingToken.error, /Cannot read the ntfy token file/);

async function publishParts(body, failAt = -1) {
  const parts = [];
  const result = await sendNtfy(config.ntfy, { ...phone, body }, {
    readFile: async () => "test-token",
    fetch: async (_url, options) => {
      parts.push({ title: decodedTitle(options.headers), priority: Number(options.headers.Priority), message: options.body });
      return parts.length === failAt ? { ok: false, status: 429 } : { ok: true };
    },
  });
  return { parts, result };
}

const fullText = "x".repeat(4095) + "\u{1F680}" + "a\nb ".repeat(2100);
const { parts, result } = await publishParts(fullText);
assert.ok(result.sent);
assert.equal(parts.map((p, i) => p.message.slice(i > 0 ? 4 : 0, i + 1 < parts.length ? -4 : undefined)).join(""), fullText);
assert.ok(parts.length > 2);
for (const [i, part] of parts.entries()) {
  assert.ok(Buffer.byteLength(part.message) < 4096);
  assert.equal(part.priority, i === 0 ? 4 : 3);
  assert.equal(part.title, `${phone.title} [${i + 1}/${parts.length}]`);
}
assert.equal((await publishParts("x".repeat(4095))).parts.length, 1);
assert.equal((await publishParts("x".repeat(4096))).parts.length, 2);
const failed = await publishParts(fullText, 2);
assert.equal(failed.parts.length, 2);
assert.equal(failed.result.sent, false);
assert.match(failed.result.error, /\[2\/\d+\].*HTTP 429/);

console.log("Notification delivery fixtures passed.");
