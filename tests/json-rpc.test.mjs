#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonRpcProcess } from "../config/extensions/lib/json-rpc.mjs";

const root = await mkdtemp(join(tmpdir(), "json-rpc-test-"));
const serverPath = join(root, "server.mjs");
const server = String.raw`
const framing = process.argv[2];
let buffer = Buffer.alloc(0);
function reply(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { method: message.method, params: message.params } });
  if (framing === "content-length") process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  else process.stdout.write(body + "\n");
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (framing === "newline") {
    const index = buffer.indexOf(10);
    if (index < 0) return;
    const line = buffer.subarray(0, index).toString("utf8");
    buffer = buffer.subarray(index + 1);
    const message = JSON.parse(line);
    if (message.id !== undefined) reply(message);
  }
  while (framing === "content-length") {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const header = buffer.subarray(0, end).toString("ascii");
    const length = Number(header.match(/Content-Length:\s*(\d+)/i)[1]);
    const start = end + 4;
    if (buffer.length < start + length) return;
    const message = JSON.parse(buffer.subarray(start, start + length).toString("utf8"));
    buffer = buffer.subarray(start + length);
    if (message.id !== undefined) reply(message);
  }
});
`;

try {
  await writeFile(serverPath, server, "utf8");
  for (const framing of ["newline", "content-length"]) {
    const client = new JsonRpcProcess({ command: process.execPath, args: [serverPath, framing], framing });
    await client.start();
    const result = await client.request("fixture/echo", { framing }, { timeoutMs: 5000 });
    assert.deepEqual(result, { method: "fixture/echo", params: { framing } });
    await client.stop();
  }
  console.log("JSON-RPC framing fixtures passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
