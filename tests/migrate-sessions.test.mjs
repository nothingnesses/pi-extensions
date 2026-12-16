#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertSession } from "../scripts/migrate-sessions.mjs";

const root = await mkdtemp(join(tmpdir(), "pi-session-migration-"));
const sourcePath = join(root, "source.jsonl");
const destinationPath = join(root, "destination.jsonl");
const timestamp = "2026-01-01T12:00:00.000Z";

const records = [
  { type: "user", uuid: "user-1", parentUuid: null, sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, message: { role: "user", content: "Please inspect it." } },
  { type: "assistant", uuid: "assistant-1", parentUuid: "user-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, message: { role: "assistant", model: "claude-test", content: [{ type: "thinking", thinking: "Inspect first.", signature: "ignored" }, { type: "tool_use", id: "tool-1", name: "Read", input: { path: "a.txt" } }], stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } } },
  { type: "attachment", uuid: "attachment-1", parentUuid: "assistant-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, attachment: { type: "file", filename: "a.txt", content: "archived" } },
  { type: "user", uuid: "result-1", parentUuid: "attachment-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "contents" }] } },
  { type: "assistant", uuid: "assistant-2", parentUuid: "result-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 3 } } },
  { type: "system", subtype: "compact_boundary", uuid: "boundary-1", parentUuid: null, logicalParentUuid: "assistant-2", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, content: "Conversation compacted", compactMetadata: { preTokens: 1000, postTokens: 100, trigger: "auto", preservedSegment: { headUuid: "user-1" } } },
  { type: "user", uuid: "summary-1", parentUuid: "boundary-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "Summary of earlier work." } },
  { type: "user", uuid: "user-2", parentUuid: "summary-1", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/tmp/example", timestamp, message: { role: "user", content: "Continue." } },
  { type: "custom-title", sessionId: "11111111-1111-4111-8111-111111111111", customTitle: "Migration fixture" },
];

try {
  await writeFile(sourcePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  const result = await convertSession({
    sourcePath,
    destinationPath,
    cwd: "/tmp/example",
    sourceSessionId: "11111111-1111-4111-8111-111111111111",
    archiveRelativePath: "fixture/source.jsonl",
  });
  const entries = (await readFile(destinationPath, "utf8")).trimEnd().split("\n").map(JSON.parse);
  assert.equal(entries[0].type, "session");
  assert.equal(entries[0].version, 3);
  assert.equal(result.stats.userMessages, 2);
  assert.equal(result.stats.assistantMessages, 2);
  assert.equal(result.stats.toolResults, 1);
  assert.equal(result.stats.compactions, 1);

  const messages = entries.filter((entry) => entry.type === "message");
  const assistantToolCall = messages.find((entry) => entry.message.role === "assistant" && entry.message.stopReason === "toolUse");
  const toolResult = messages.find((entry) => entry.message.role === "toolResult");
  assert.equal(toolResult.message.toolName, "Read");
  assert.equal(toolResult.parentId, assistantToolCall.id, "an omitted attachment must not break the message branch");

  const compaction = entries.find((entry) => entry.type === "compaction");
  const finalUser = messages.find((entry) => entry.message.role === "user" && entry.message.content === "Continue.");
  assert.equal(compaction.summary, "Summary of earlier work.");
  assert.equal(compaction.tokensBefore, 1000);
  assert.equal(finalUser.parentId, compaction.id);
  assert.equal(entries.find((entry) => entry.type === "session_info").name, "Migration fixture");
  assert.equal(entries.at(-1).customType, "claude-import");

  console.log("Session conversion fixture passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
