#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
} from "node:fs";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

import { agentDir as defaultAgent, dataRoot, migration } from "./paths.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const home = homedir();

function expandHome(path) {
  if (path === "~") return home;
  if (path.startsWith(`~${sep}`)) return join(home, path.slice(2));
  return path;
}

function displayPath(path) {
  const absolute = resolve(path);
  if (absolute === home) return "~";
  if (absolute.startsWith(`${home}${sep}`)) return `~/${relative(home, absolute)}`;
  return absolute;
}

function parseInventory(path) {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  const columns = lines.shift().split("\t");
  return lines.map((line) => {
    const values = line.split("\t");
    return Object.fromEntries(columns.map((column, index) => [column, values[index] ?? ""]));
  });
}

function parseArguments(argv) {
  const options = { dryRun: false, force: false, verify: false };
  for (const argument of argv) {
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--force") options.force = true;
    else if (argument === "--verify") options.verify = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function safeIso(value, fallback) {
  const date = value ? new Date(value) : new Date(fallback);
  if (Number.isNaN(date.getTime())) return new Date(fallback).toISOString();
  return date.toISOString();
}

function timestampMs(value, fallbackIso) {
  const time = value ? new Date(value).getTime() : new Date(fallbackIso).getTime();
  return Number.isNaN(time) ? Date.now() : time;
}

function sessionDirectory(agentDir, cwd) {
  const safePath = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(agentDir, "sessions", safePath);
}

function fileTimestamp(iso) {
  return iso.replace(/[:.]/g, "-");
}

function emptyUsage(source = {}) {
  const input = Number(source.input_tokens ?? 0);
  const output = Number(source.output_tokens ?? 0);
  const cacheRead = Number(source.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(source.cache_creation_input_tokens ?? 0);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function mapStopReason(record) {
  if (record.isApiErrorMessage) return "error";
  switch (record.message?.stop_reason) {
    case "max_tokens": return "length";
    case "tool_use": return "toolUse";
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
    case null:
    case undefined:
      return "stop";
    default:
      return "stop";
  }
}

function normalizeTitle(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}

function toolResultContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "text", text: JSON.stringify(content) }];
  const result = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      result.push({ type: "text", text: block.text });
    } else if (block?.type === "image" && block.source?.type === "base64") {
      result.push({ type: "image", data: block.source.data, mimeType: block.source.media_type ?? "image/png" });
    } else if (block?.type === "tool_reference") {
      result.push({ type: "text", text: `[Legacy deferred tool reference: ${block.tool_name ?? "unknown"}]` });
    } else {
      result.push({ type: "text", text: `[Unsupported legacy tool-result block: ${JSON.stringify(block)}]` });
    }
  }
  return result.length > 0 ? result : [{ type: "text", text: "" }];
}

function assistantContent(content, toolNames) {
  if (!Array.isArray(content)) return [];
  const result = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      result.push({ type: "text", text: block.text });
    } else if (block?.type === "thinking" && typeof block.thinking === "string") {
      result.push({ type: "thinking", thinking: block.thinking });
    } else if (block?.type === "tool_use") {
      const id = String(block.id ?? "");
      const name = String(block.name ?? "legacy_tool");
      if (id) toolNames.set(id, name);
      result.push({ type: "toolCall", id, name, arguments: block.input ?? {} });
    } else {
      result.push({ type: "text", text: `[Unsupported legacy assistant block: ${JSON.stringify(block)}]` });
    }
  }
  return result;
}

async function initialMetadata(path, fallbackCwd, fallbackSessionId) {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let inspected = 0;
  let timestamp;
  let cwd;
  let sessionId;
  let slug;
  for await (const line of lines) {
    inspected += 1;
    try {
      const record = JSON.parse(line);
      timestamp ||= record.timestamp;
      cwd ||= record.cwd;
      sessionId ||= record.sessionId;
      slug ||= record.slug;
    } catch {
      // Conversion records malformed lines separately.
    }
    if ((timestamp && cwd && sessionId) || inspected >= 500) break;
  }
  lines.close();
  input.destroy();
  const id = sessionId || fallbackSessionId;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid source session ID.");
  const sourceStat = await stat(path);
  return {
    timestamp: safeIso(timestamp, sourceStat.mtimeMs),
    cwd: cwd || fallbackCwd,
    sessionId: id,
    slug: slug || "",
  };
}

async function writeLine(output, value) {
  if (!output.write(`${JSON.stringify(value)}\n`)) await once(output, "drain");
}

function increment(object, key) {
  object[key] = (object[key] ?? 0) + 1;
}

export async function convertSession({ sourcePath, destinationPath, cwd, sourceSessionId, archiveRelativePath, historyTitle = "", force = false }) {
  const metadata = await initialMetadata(sourcePath, cwd, sourceSessionId);
  const temporaryPath = `${destinationPath}.tmp`;
  if (existsSync(destinationPath) && !force) throw new Error(`Destination exists: ${destinationPath}`);
  await mkdir(dirname(destinationPath), { recursive: true });
  await rm(temporaryPath, { force: true });

  const output = createWriteStream(temporaryPath, { encoding: "utf8", flags: "wx" });
  const sourceToPi = new Map();
  const sourceParents = new Map();
  const compactBoundaries = new Map();
  const toolNames = new Map();
  const usedIds = new Set();
  const stats = {
    sourceRecords: 0,
    malformedRecords: 0,
    entries: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolResults: 0,
    compactions: 0,
    recordTypes: {},
    omitted: {},
  };
  let leafId = null;
  let lineNumber = 0;
  let firstUserTitle = "";
  let customTitle = "";
  let aiTitle = "";
  let agentName = "";
  let slug = metadata.slug;

  const makeId = (seed) => {
    let attempt = 0;
    while (true) {
      const id = createHash("sha256").update(`${metadata.sessionId}:${seed}:${attempt}`).digest("hex").slice(0, 8);
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
      attempt += 1;
    }
  };

  const resolveParent = (sourceUuid) => {
    let current = sourceUuid;
    const seen = new Set();
    while (current && !seen.has(current)) {
      seen.add(current);
      if (sourceToPi.has(current)) return sourceToPi.get(current);
      current = sourceParents.get(current);
    }
    return null;
  };

  const appendEntry = async ({ type, fields, timestamp, parentId, seed }) => {
    const entry = {
      type,
      id: makeId(seed),
      parentId: parentId === undefined ? leafId : parentId,
      timestamp: safeIso(timestamp, metadata.timestamp),
      ...fields,
    };
    await writeLine(output, entry);
    leafId = entry.id;
    stats.entries += 1;
    return entry.id;
  };

  await writeLine(output, {
    type: "session",
    version: 3,
    id: metadata.sessionId,
    timestamp: metadata.timestamp,
    cwd: resolve(cwd),
  });

  const input = createReadStream(sourcePath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });

  try {
    for await (const line of lines) {
      lineNumber += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        stats.malformedRecords += 1;
        continue;
      }
      stats.sourceRecords += 1;
      increment(stats.recordTypes, record.type ?? "unknown");
      if (typeof record.slug === "string") slug = record.slug;

      const sourceUuid = typeof record.uuid === "string" ? record.uuid : undefined;
      let sourceParent = typeof record.parentUuid === "string" ? record.parentUuid : null;
      if (record.type === "system" && record.subtype === "compact_boundary" && typeof record.logicalParentUuid === "string") {
        sourceParent = record.logicalParentUuid;
      }
      if (sourceUuid) sourceParents.set(sourceUuid, sourceParent);

      if (record.type === "custom-title") {
        customTitle = normalizeTitle(record.customTitle) || customTitle;
        continue;
      }
      if (record.type === "ai-title") {
        aiTitle = normalizeTitle(record.aiTitle) || aiTitle;
        continue;
      }
      if (record.type === "agent-name") {
        agentName = normalizeTitle(record.agentName) || agentName;
        continue;
      }

      if (record.type === "system" && record.subtype === "compact_boundary") {
        if (sourceUuid) compactBoundaries.set(sourceUuid, record);
        continue;
      }

      if (record.type === "user" && record.isCompactSummary === true) {
        const boundary = compactBoundaries.get(record.parentUuid) ?? {};
        const logicalParent = boundary.logicalParentUuid ?? boundary.parentUuid ?? sourceParent;
        const summary = contentText(record.message?.content);
        const firstKeptSource = boundary.compactMetadata?.preservedSegment?.headUuid;
        const firstKeptEntryId = firstKeptSource ? resolveParent(firstKeptSource) : undefined;
        const fields = {
          summary,
          tokensBefore: Number(boundary.compactMetadata?.preTokens ?? 0),
          details: {
            importedFrom: "claude-code",
            trigger: boundary.compactMetadata?.trigger,
            postTokens: boundary.compactMetadata?.postTokens,
            durationMs: boundary.compactMetadata?.durationMs,
          },
        };
        if (firstKeptEntryId) fields.firstKeptEntryId = firstKeptEntryId;
        const id = await appendEntry({
          type: "compaction",
          fields,
          timestamp: record.timestamp ?? boundary.timestamp,
          parentId: resolveParent(logicalParent),
          seed: `${sourceUuid ?? lineNumber}:compaction`,
        });
        if (record.parentUuid) sourceToPi.set(record.parentUuid, id);
        if (sourceUuid) sourceToPi.set(sourceUuid, id);
        stats.compactions += 1;
        continue;
      }

      if (record.type === "user") {
        if (record.isMeta === true) {
          increment(stats.omitted, "omitted:user-meta");
          continue;
        }
        const content = record.message?.content;
        let parentId = resolveParent(sourceParent);
        let part = 0;
        let lastId;
        let pendingUserBlocks = [];

        const flushUser = async () => {
          if (pendingUserBlocks.length === 0) return;
          const titleText = pendingUserBlocks.filter((block) => block.type === "text").map((block) => block.text).join(" ");
          if (!firstUserTitle) firstUserTitle = normalizeTitle(titleText);
          lastId = await appendEntry({
            type: "message",
            fields: {
              message: {
                role: "user",
                content: pendingUserBlocks.length === 1 && pendingUserBlocks[0].type === "text" ? pendingUserBlocks[0].text : pendingUserBlocks,
                timestamp: timestampMs(record.timestamp, metadata.timestamp),
              },
            },
            timestamp: record.timestamp,
            parentId,
            seed: `${sourceUuid ?? lineNumber}:user:${part}`,
          });
          parentId = lastId;
          part += 1;
          pendingUserBlocks = [];
          stats.userMessages += 1;
        };

        const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
        for (const block of blocks) {
          if (block?.type === "tool_result") {
            await flushUser();
            const toolCallId = String(block.tool_use_id ?? "");
            const toolName = toolNames.get(toolCallId) ?? "legacy_tool";
            lastId = await appendEntry({
              type: "message",
              fields: {
                message: {
                  role: "toolResult",
                  toolCallId,
                  toolName,
                  content: toolResultContent(block.content),
                  details: {
                    importedFrom: "claude-code",
                    legacyToolUseResultType: record.toolUseResult == null ? undefined : typeof record.toolUseResult,
                  },
                  isError: block.is_error === true,
                  timestamp: timestampMs(record.timestamp, metadata.timestamp),
                },
              },
              timestamp: record.timestamp,
              parentId,
              seed: `${sourceUuid ?? lineNumber}:tool-result:${part}`,
            });
            parentId = lastId;
            part += 1;
            stats.toolResults += 1;
          } else if (block?.type === "text" && typeof block.text === "string") {
            pendingUserBlocks.push({ type: "text", text: block.text });
          } else if (block?.type === "document" && block.source?.type === "base64") {
            const bytes = typeof block.source.data === "string" ? Buffer.byteLength(block.source.data, "base64") : 0;
            pendingUserBlocks.push({ type: "text", text: `[Legacy document archived separately: ${block.source.media_type ?? "application/octet-stream"}, ${bytes} bytes]` });
          } else {
            pendingUserBlocks.push({ type: "text", text: `[Unsupported legacy user block archived separately: ${block?.type ?? "unknown"}]` });
          }
        }
        await flushUser();
        if (sourceUuid && lastId) sourceToPi.set(sourceUuid, lastId);
        if (!lastId) increment(stats.omitted, "omitted:empty-user");
        continue;
      }

      if (record.type === "assistant") {
        let content = assistantContent(record.message?.content, toolNames);
        if (content.length === 0 && record.error) content = [{ type: "text", text: String(record.error) }];
        const id = await appendEntry({
          type: "message",
          fields: {
            message: {
              role: "assistant",
              content,
              api: "anthropic-messages",
              provider: "anthropic",
              model: String(record.message?.model ?? "legacy-claude"),
              usage: emptyUsage(record.message?.usage),
              stopReason: mapStopReason(record),
              ...(record.error ? { errorMessage: String(record.error) } : {}),
              timestamp: timestampMs(record.timestamp, metadata.timestamp),
            },
          },
          timestamp: record.timestamp,
          parentId: resolveParent(sourceParent),
          seed: `${sourceUuid ?? lineNumber}:assistant`,
        });
        if (sourceUuid) sourceToPi.set(sourceUuid, id);
        stats.assistantMessages += 1;
        continue;
      }

      if (record.type === "system" && record.subtype === "away_summary" && typeof record.content === "string") {
        const id = await appendEntry({
          type: "custom_message",
          fields: {
            customType: "claude-away-summary",
            content: record.content,
            display: false,
            details: { importedFrom: "claude-code" },
          },
          timestamp: record.timestamp,
          parentId: resolveParent(sourceParent),
          seed: `${sourceUuid ?? lineNumber}:away-summary`,
        });
        if (sourceUuid) sourceToPi.set(sourceUuid, id);
        continue;
      }

      increment(stats.omitted, `omitted:${record.type ?? "unknown"}${record.subtype ? `:${record.subtype}` : ""}`);
    }

    const name = customTitle || aiTitle || normalizeTitle(historyTitle) || firstUserTitle || normalizeTitle(slug) || agentName || `Imported ${metadata.sessionId.slice(0, 8)}`;
    const nameId = await appendEntry({
      type: "session_info",
      fields: { name },
      timestamp: metadata.timestamp,
      parentId: leafId,
      seed: "session-info",
    });
    await appendEntry({
      type: "custom",
      fields: {
        customType: "claude-import",
        data: {
          sourceSessionId: metadata.sessionId,
          sourceArchive: archiveRelativePath,
          sourceRecords: stats.sourceRecords,
          malformedRecords: stats.malformedRecords,
        },
      },
      timestamp: metadata.timestamp,
      parentId: nameId,
      seed: "import-metadata",
    });
  } catch (error) {
    lines.close();
    input.destroy();
    output.destroy();
    await rm(temporaryPath, { force: true });
    throw error;
  }

  output.end();
  await once(output, "finish");
  if (force) await rm(destinationPath, { force: true });
  await rename(temporaryPath, destinationPath);
  return { metadata, stats, nameSource: customTitle ? "custom-title" : aiTitle ? "ai-title" : historyTitle ? "history" : firstUserTitle ? "first-user" : slug ? "slug" : agentName ? "agent-name" : "id" };
}

async function hashFile(path) {
  const hash = createHash("sha256");
  const input = createReadStream(path);
  input.on("data", (chunk) => hash.update(chunk));
  await once(input, "end");
  return hash.digest("hex");
}

async function archiveFile(source, destination, force) {
  await mkdir(dirname(destination), { recursive: true });
  if (existsSync(destination) && !force) {
    const [sourceStat, destinationStat] = await Promise.all([stat(source), stat(destination)]);
    if (sourceStat.size === destinationStat.size) return "existing";
    throw new Error(`Archive destination differs in size: ${destination}`);
  }
  if (force) await rm(destination, { force: true });
  await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
  return "copied";
}

function loadHistoryTitles(path, allowlist) {
  const titles = new Map();
  const selectedLines = [];
  if (!existsSync(path)) return { titles, selectedLines };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (!record.project?.startsWith(sep) || !allowlist.has(resolve(record.project))) continue;
      selectedLines.push(line);
      if (!titles.has(record.sessionId) && typeof record.display === "string") titles.set(record.sessionId, record.display);
    } catch {
      // Ignore malformed history records.
    }
  }
  return { titles, selectedLines };
}

export async function migrate(options = {}) {
  const inventoryPath = options.inventoryPath ?? join(dataRoot, "inventory", "sessions.tsv");
  const allowlistPath = options.allowlistPath ?? join(dataRoot, "sessions", "allowlist.json");
  const reportPath = options.reportPath ?? join(dataRoot, "sessions", "migration-report.json");
  const claudeDir = options.claudeDir ?? migration.source;
  const agentDir = options.agentDir ?? defaultAgent;
  const archiveRoot = options.archiveRoot ?? join(agentDir, "legacy-claude");
  const force = options.force ?? false;
  const verify = options.verify ?? false;
  const dryRun = options.dryRun ?? false;

  const allowlistConfig = JSON.parse(readFileSync(allowlistPath, "utf8"));
  const allowlist = new Set(allowlistConfig.projects.map(path => {
    const project = expandHome(path);
    if (!project.startsWith(sep)) throw new Error("Use an absolute project path or a path under ~/.");
    return resolve(project);
  }));
  const rows = parseInventory(inventoryPath)
    .filter(row => row.inferred_project_path.startsWith(sep) && allowlist.has(resolve(row.inferred_project_path)))
    .sort((left, right) => `${left.inferred_project_path}/${left.relative_path}`.localeCompare(`${right.inferred_project_path}/${right.relative_path}`));
  const mainRows = rows.filter((row) => row.kind === "main");
  const sidecarRows = rows.filter((row) => row.kind === "sidecar");
  const totalBytes = rows.reduce((sum, row) => sum + Number(row.bytes), 0);

  if (dryRun) {
    return { projects: allowlist.size, files: rows.length, mainSessions: mainRows.length, sidecars: sidecarRows.length, bytes: totalBytes };
  }

  const history = loadHistoryTitles(join(claudeDir, "history.jsonl"), allowlist);
  await mkdir(archiveRoot, { recursive: true });
  if (history.selectedLines.length > 0) {
    await writeFile(join(archiveRoot, "history.jsonl"), `${history.selectedLines.join("\n")}\n`, "utf8");
  }

  let archivedCopied = 0;
  let archivedExisting = 0;
  const archiveManifest = [];
  for (const row of rows) {
    const source = join(claudeDir, "projects", row.encoded_project, row.relative_path);
    const archiveRelative = join("projects", row.encoded_project, row.relative_path);
    const destination = join(archiveRoot, archiveRelative);
    const action = await archiveFile(source, destination, force);
    if (action === "copied") archivedCopied += 1;
    else archivedExisting += 1;
    if (verify) {
      const digest = await hashFile(destination);
      if (digest !== row.sha256) throw new Error(`Archive checksum mismatch: ${destination}`);
    }
    archiveManifest.push({
      cwd: row.inferred_project_path,
      kind: row.kind,
      path: archiveRelative,
      bytes: Number(row.bytes),
      sha256: row.sha256,
    });
  }
  await writeFile(join(archiveRoot, "manifest.json"), `${JSON.stringify({ version: 1, files: archiveManifest }, null, 2)}\n`, "utf8");

  const converted = [];
  for (const [index, row] of mainRows.entries()) {
    const source = join(claudeDir, "projects", row.encoded_project, row.relative_path);
    const sourceSessionId = basename(row.relative_path, ".jsonl");
    const initial = await initialMetadata(source, row.inferred_project_path, sourceSessionId);
    const directory = sessionDirectory(agentDir, row.inferred_project_path);
    const destination = join(directory, `${fileTimestamp(initial.timestamp)}_${initial.sessionId}.jsonl`);
    const archiveRelativePath = join("projects", row.encoded_project, row.relative_path);
    process.stdout.write(`[${index + 1}/${mainRows.length}] ${displayPath(row.inferred_project_path)} ${sourceSessionId.slice(0, 8)}... `);
    const result = await convertSession({
      sourcePath: source,
      destinationPath: destination,
      cwd: row.inferred_project_path,
      sourceSessionId,
      archiveRelativePath,
      historyTitle: history.titles.get(sourceSessionId) ?? "",
      force,
    });
    const outputStat = await stat(destination);
    const outputSha256 = await hashFile(destination);
    process.stdout.write(`${result.stats.entries} entries\n`);
    converted.push({
      sourceSessionId,
      cwd: row.inferred_project_path,
      sourceBytes: Number(row.bytes),
      sourceSha256: row.sha256,
      archivePath: archiveRelativePath,
      destination: relative(agentDir, destination),
      outputBytes: outputStat.size,
      outputSha256,
      nameSource: result.nameSource,
      ...result.stats,
    });
  }

  const report = {
    formatVersion: 1,
    completedAt: new Date().toISOString(),
    allowlist: [...allowlist].sort().map(displayPath),
    source: displayPath(claudeDir),
    archive: displayPath(archiveRoot),
    totals: {
      projects: allowlist.size,
      mainSessions: mainRows.length,
      sidecarTranscripts: sidecarRows.length,
      archivedFiles: rows.length,
      archivedBytes: totalBytes,
      archivedCopied,
      archivedExisting,
      convertedOutputBytes: converted.reduce((sum, session) => sum + session.outputBytes, 0),
    },
    sessions: converted,
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath);
if (isMain) {
  try {
    process.umask(0o077);
    const cli = parseArguments(process.argv.slice(2));
    const result = await migrate(cli);
    if (cli.dryRun) console.log(JSON.stringify(result, null, 2));
    else console.log(`Migrated ${result.totals.mainSessions} sessions and archived ${result.totals.archivedFiles} raw transcripts.`);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  }
}
