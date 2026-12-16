import { existsSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { JsonRpcProcess } from "./lib/json-rpc.mjs";
import { settings } from "./lib/settings.mjs";

interface OpenDocument {
  text: string;
  version: number;
}

interface AnalyzerClient {
  rpc: JsonRpcProcess;
  root: string;
  openDocuments: Map<string, OpenDocument>;
}

function findCargoRoot(start: string): string {
  let current = resolve(start);
  if (existsSync(current) && !statSync(current).isDirectory()) current = dirname(current);
  while (true) {
    if (existsSync(join(current, "Cargo.toml"))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error(`No Cargo.toml found above ${start}.`);
    current = parent;
  }
}

function launchCommand(root: string): { command: string; args: string[] } {
  const { rust } = settings();
  if (rust.direnv && existsSync(join(root, ".envrc"))) {
    return { command: "direnv", args: ["exec", root, rust.executable] };
  }
  return { command: rust.executable, args: [] };
}

function requirePosition(params: { line?: number; character?: number }) {
  if (params.line === undefined || params.character === undefined) {
    throw new Error("line and character are required and use zero-based LSP coordinates.");
  }
  return { line: params.line, character: params.character };
}

export default function rustAnalyzer(pi: ExtensionAPI) {
  const clients = new Map<string, Promise<AnalyzerClient>>();

  const startClient = async (root: string, signal?: AbortSignal): Promise<AnalyzerClient> => {
    if (clients.has(root)) return clients.get(root)!;
    const promise = (async () => {
      const launch = launchCommand(root);
      const workspaceFolder = { uri: pathToFileURL(root).href, name: basename(root) };
      const rpc = new JsonRpcProcess({
        command: launch.command,
        args: launch.args,
        cwd: root,
        framing: "content-length",
        onRequest(method: string, params: { items?: unknown[] } = {}) {
          if (method === "workspace/configuration") return (params.items ?? []).map(() => null);
          if (method === "workspace/workspaceFolders") return [workspaceFolder];
          if (method === "workspace/applyEdit") return { applied: false, failureReason: "Automated workspace edits are disabled." };
          return null;
        },
      });
      await rpc.start();
      await rpc.request("initialize", {
        processId: process.pid,
        rootUri: workspaceFolder.uri,
        workspaceFolders: [workspaceFolder],
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true, symbol: { dynamicRegistration: false } },
          textDocument: {
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            references: {},
            implementation: { linkSupport: true },
            callHierarchy: { dynamicRegistration: false },
          },
          window: { workDoneProgress: false },
        },
        clientInfo: { name: "pi-rust-analyzer", version: "1.0.0" },
      }, { signal, timeoutMs: 180000 });
      rpc.notify("initialized", {});
      return { rpc, root, openDocuments: new Map() };
    })();
    clients.set(root, promise);
    try {
      return await promise;
    } catch (error) {
      clients.delete(root);
      throw error;
    }
  };

  const syncDocument = async (client: AnalyzerClient, filePath: string) => {
    const absolute = resolve(filePath);
    const text = await readFile(absolute, "utf8");
    const uri = pathToFileURL(absolute).href;
    const open = client.openDocuments.get(absolute);
    if (!open) {
      client.rpc.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "rust", version: 1, text },
      });
      client.openDocuments.set(absolute, { text, version: 1 });
    } else if (open.text !== text) {
      const version = open.version + 1;
      client.rpc.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      client.openDocuments.set(absolute, { text, version });
    }
    return { absolute, uri };
  };

  const rootForContext = (ctx: ExtensionContext, filePath?: string) => {
    const candidate = filePath ? resolve(ctx.cwd, filePath.replace(/^@/, "")) : ctx.cwd;
    return { root: findCargoRoot(candidate), filePath: filePath ? candidate : undefined };
  };

  pi.registerTool({
    name: "rust_analyzer",
    label: "Rust Analyzer",
    description: "Query rust-analyzer for hover information, definitions, references, implementations, document symbols, workspace symbols or call hierarchy. File positions use zero-based line and character coordinates.",
    promptSnippet: "Query rust-analyzer for semantic Rust code intelligence",
    promptGuidelines: [
      "Use rust_analyzer for semantic Rust type information, definitions, references, implementations, symbols and call hierarchy when textual search is insufficient.",
      "Pass zero-based line and character coordinates to rust_analyzer, and verify returned locations against current source before editing.",
    ],
    parameters: Type.Object({
      action: StringEnum(["hover", "definition", "references", "implementations", "documentSymbols", "workspaceSymbols", "incomingCalls", "outgoingCalls"] as const),
      filePath: Type.Optional(Type.String({ description: "Rust source file, relative to the current working directory or absolute." })),
      line: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based line." })),
      character: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based UTF-16 character offset." })),
      query: Type.Optional(Type.String({ description: "Workspace-symbol query." })),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({ content: [{ type: "text", text: "Starting rust-analyzer..." }] });
      const needsFile = params.action !== "workspaceSymbols";
      if (needsFile && !params.filePath) throw new Error(`filePath is required for ${params.action}.`);
      const located = rootForContext(ctx, params.filePath);
      const client = await startClient(located.root, signal);
      let document: { absolute: string; uri: string } | undefined;
      if (located.filePath) document = await syncDocument(client, located.filePath);
      const textDocument = document ? { uri: document.uri } : undefined;
      let result: unknown;

      switch (params.action) {
        case "hover":
          result = await client.rpc.request("textDocument/hover", { textDocument, position: requirePosition(params) }, { signal, timeoutMs: 180000 });
          break;
        case "definition":
          result = await client.rpc.request("textDocument/definition", { textDocument, position: requirePosition(params) }, { signal, timeoutMs: 180000 });
          break;
        case "references":
          result = await client.rpc.request("textDocument/references", { textDocument, position: requirePosition(params), context: { includeDeclaration: true } }, { signal, timeoutMs: 180000 });
          break;
        case "implementations":
          result = await client.rpc.request("textDocument/implementation", { textDocument, position: requirePosition(params) }, { signal, timeoutMs: 180000 });
          break;
        case "documentSymbols":
          result = await client.rpc.request("textDocument/documentSymbol", { textDocument }, { signal, timeoutMs: 180000 });
          break;
        case "workspaceSymbols":
          result = await client.rpc.request("workspace/symbol", { query: params.query ?? "" }, { signal, timeoutMs: 180000 });
          break;
        case "incomingCalls":
        case "outgoingCalls": {
          const prepared = await client.rpc.request("textDocument/prepareCallHierarchy", { textDocument, position: requirePosition(params) }, { signal, timeoutMs: 180000 }) as unknown[] | null;
          const method = params.action === "incomingCalls" ? "callHierarchy/incomingCalls" : "callHierarchy/outgoingCalls";
          result = [];
          for (const item of prepared ?? []) {
            const calls = await client.rpc.request(method, { item }, { signal, timeoutMs: 180000 }) as unknown[] | null;
            (result as unknown[]).push(...(calls ?? []));
          }
          break;
        }
      }

      const raw = JSON.stringify(result, null, 2) ?? "null";
      const truncated = truncateHead(raw);
      let text = truncated.content;
      if (truncated.truncated) {
        const fullOutputPath = join(tmpdir(), `pi-rust-analyzer-${toolCallId}.json`);
        await writeFile(fullOutputPath, raw, "utf8");
        text += `\n\n[Output truncated to ${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)}. Full output: ${fullOutputPath}]`;
      }
      return {
        content: [{ type: "text", text }],
        details: { action: params.action, root: located.root, filePath: document?.absolute },
      };
    },
  });

  pi.on("session_shutdown", async () => {
    const active = await Promise.allSettled(clients.values());
    for (const result of active) {
      if (result.status === "fulfilled") await result.value.rpc.stop();
    }
    clients.clear();
  });
}
