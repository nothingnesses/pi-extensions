import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [executable, root] = process.argv.slice(2);
if (!executable || !root) throw new Error("Pass the Chromium path and the extension package directory.");
const box = mkdtempSync(join(tmpdir(), "pi-mcp-smoke-"));
const server = createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end("<title>Local test</title><h1>Extension smoke test</h1>");
});
let extension;
try {
  const path = resolve(root, "config/extensions/playwright-mcp.ts");
  process.chdir(box);
  Object.assign(process.env, {
    HOME: box, XDG_CACHE_HOME: join(box, "cache"), XDG_CONFIG_HOME: join(box, "config"),
    PI_EXTENSIONS_CONFIG: join(box, "config.toml"), PLAYWRIGHT_MCP_ISOLATED: "true",
  });
  writeFileSync(process.env.PI_EXTENSIONS_CONFIG, `[browser]\nheadless = true\nexecutable = ${JSON.stringify(executable)}\n`);
  const { sdk } = await import("./pi-package.mjs");
  const result = await sdk.discoverAndLoadExtensions([path], box, join(box, "agent"));
  assert.deepEqual(result.errors, []);
  [extension] = result.extensions;
  const tool = extension.tools.get("playwright_mcp").definition;
  const { details: { tools } } = await tool.execute("smoke", { action: "list" });
  for (const name of ["browser_navigate", "browser_snapshot", "browser_close"]) assert.ok(tools.some(item => item.name === name));
  const call = (name, args = {}) => tool.execute("smoke", { action: "call", tool: name, arguments: args }, AbortSignal.timeout(30000));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await call("browser_navigate", { url: `http://127.0.0.1:${server.address().port}/` });
    const snapshot = await call("browser_snapshot");
    assert.match(snapshot.content[0].text, /Extension smoke test/);
  } finally {
    await call("browser_close");
  }
  console.log("The packaged playwright_mcp tool opened, inspected and closed the local page.");
} finally {
  server.close();
  for (const stop of extension?.handlers.get("session_shutdown") ?? []) await stop();
  process.chdir(tmpdir());
  rmSync(box, { recursive: true, force: true });
}
