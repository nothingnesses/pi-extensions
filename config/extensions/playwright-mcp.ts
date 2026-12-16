import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { settings } from "./lib/settings.mjs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { JsonRpcProcess } from "./lib/json-rpc.mjs";

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface McpResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

function browserPath(name: string) {
  if (isAbsolute(name)) return name;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch { continue; }
  }
  throw new Error(`Set browser.executable in the extension settings. Cannot find ${name} on PATH.`);
}

export default function playwrightMcp(pi: ExtensionAPI) {
  const { browser } = settings();
  let client: JsonRpcProcess | undefined;
  let starting: Promise<McpTool[]> | undefined;
  let tools: McpTool[] = [];
  let browserOpen = false;

  pi.events.on("session-reload:check", check => {
    if (browserOpen) (check as { reason: string }).reason = "Playwright";
  });

  const ensureStarted = async (signal?: AbortSignal): Promise<McpTool[]> => {
    if (client && tools.length > 0) return tools;
    if (starting) return starting;
    starting = (async () => {
      const next = new JsonRpcProcess({
        command: browser.server,
        args: ["--browser", "chrome", "--executable-path", browserPath(browser.executable), ...(browser.headless ? ["--headless"] : [])],
        framing: "newline",
      });
      await next.start();
      await next.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "pi-playwright-bridge", version: "1.0.0" },
      }, { signal, timeoutMs: 180000 });
      next.notify("notifications/initialized", {});
      const result = await next.request("tools/list", {}, { signal, timeoutMs: 60000 }) as { tools?: McpTool[] };
      client = next;
      tools = result.tools ?? [];
      return tools;
    })();
    try {
      return await starting;
    } catch (error) {
      await client?.stop();
      client = undefined;
      tools = [];
      throw error;
    } finally {
      starting = undefined;
    }
  };

  pi.registerTool({
    name: "playwright_mcp",
    label: "Playwright MCP",
    description: "List or call tools from the configured Playwright MCP browser server. List tools before the first browser action, then call a returned tool by name with its arguments.",
    promptSnippet: "Control Chromium through the configured Playwright MCP server",
    promptGuidelines: [
      "Use playwright_mcp for browser navigation, page inspection, interaction and browser-based verification.",
      "Call playwright_mcp with action list before its first use when the available Playwright tool names are not known.",
      "By default, close the Playwright browser with browser_close after completed or abandoned work, including errors.",
      "If the user explicitly requests a live handover, leave the Playwright browser and its tabs open.",
      "For a live Playwright handover, report the tabs, completed actions and next user step. Pause automation until the user returns control.",
      "If user access to the Playwright browser is unconfirmed, state that limitation rather than claim a successful handover.",
      "After the user confirms that browser work is finished, call Playwright browser_close.",
      "Do not treat a live Playwright handover request as permission for account actions, consent, uploads or submissions.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "call"] as const),
      tool: Type.Optional(Type.String({ description: "MCP tool name returned by the list action." })),
      arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arguments for the selected MCP tool." })),
    }),
    async execute(toolCallId, params, signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "Starting Playwright MCP..." }] });
      const available = await ensureStarted(signal);
      if (params.action === "list") {
        const text = available.map((tool) => `${tool.name}: ${tool.description ?? ""}`).join("\n") || "No Playwright MCP tools were returned.";
        const output = truncateHead(text);
        return {
          content: [{ type: "text", text: output.content }],
          details: { tools: available },
        };
      }

      if (!params.tool) throw new Error("tool is required for a Playwright MCP call.");
      if (!available.some((tool) => tool.name === params.tool)) {
        throw new Error(`Unknown Playwright MCP tool: ${params.tool}. Call the list action first.`);
      }
      // A lost reply can still leave a live browser. Only a confirmed close releases it.
      if (params.tool !== "browser_close") browserOpen = true;
      const result = await client!.request("tools/call", {
        name: params.tool,
        arguments: params.arguments ?? {},
      }, { signal, timeoutMs: 180000 }) as McpResult;
      const rawText = (result.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("\n");
      if (result.isError) throw new Error(rawText || `Playwright MCP tool failed: ${params.tool}`);
      if (params.tool === "browser_close") {
        browserOpen = false;
        pi.events.emit("session-reload:resume", undefined);
      }

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      if (rawText) {
        const output = truncateHead(rawText);
        let text = output.content;
        if (output.truncated) {
          const fullOutputPath = join(tmpdir(), `pi-playwright-${toolCallId}.txt`);
          await writeFile(fullOutputPath, rawText, "utf8");
          text += `\n\n[Output truncated to ${formatSize(output.outputBytes)} of ${formatSize(output.totalBytes)}. Full output: ${fullOutputPath}]`;
        }
        content.push({ type: "text", text });
      }
      for (const block of result.content ?? []) {
        if (block.type === "image" && typeof block.data === "string") {
          content.push({ type: "image", data: block.data, mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png" });
        } else if (block.type !== "text") {
          content.push({ type: "text", text: `[MCP content: ${JSON.stringify(block)}]` });
        }
      }
      if (content.length === 0) content.push({ type: "text", text: "Playwright MCP tool completed without content." });
      return {
        content,
        details: { tool: params.tool, structuredContent: result.structuredContent },
      };
    },
  });

  pi.on("session_shutdown", async () => {
    await client?.stop();
    client = undefined;
    tools = [];
  });
}
