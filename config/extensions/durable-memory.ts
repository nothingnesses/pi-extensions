import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateHead, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { settings } from "./lib/settings.mjs";

interface RegistryProject {
  root: string;
  directory: string;
  sourceEncodedProject?: string;
}

interface Registry {
  version: number;
  projects: RegistryProject[];
}

interface ResolvedProject extends RegistryProject {
  rootPath: string;
  memoryPath: string;
}

const setupRoot = resolve(process.env.PI_SETUP_DIR ?? settings().storage.directory);
const memoryRoot = join(setupRoot, "memory");
const registryPath = join(memoryRoot, "registry.json");
const registry: Registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : { version: 1, projects: [] };

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
  return path;
}

function canonicalPath(path: string): string {
  const absolute = resolve(expandHome(path));
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

const projects: ResolvedProject[] = registry.projects.map(project => {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(project.directory) || !isAbsolute(expandHome(project.root))) {
    throw new Error("Invalid project directory or root in the memory registry.");
  }
  return { ...project, rootPath: canonicalPath(project.root), memoryPath: join(memoryRoot, "projects", project.directory) };
});

function findProject(cwd: string): ResolvedProject | undefined {
  const current = canonicalPath(cwd);
  return projects
    .filter((project) => current === project.rootPath || current.startsWith(`${project.rootPath}${sep}`))
    .sort((left, right) => right.rootPath.length - left.rootPath.length)[0];
}

function markdownFiles(root: string, current = root): Array<{ path: string; bytes: number }> {
  if (!existsSync(current)) return [];
  const result: Array<{ path: string; bytes: number }> = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) result.push(...markdownFiles(root, path));
    if (entry.isFile() && entry.name.endsWith(".md")) {
      result.push({ path: relative(root, path), bytes: statSync(path).size });
    }
  }
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

function resolveMemoryFile(project: ResolvedProject, requested = "MEMORY.md"): string {
  const normalized = requested.replace(/^@/, "").replaceAll("\\", "/");
  if (!normalized || isAbsolute(normalized) || normalized.split("/").includes("..") || !normalized.endsWith(".md")) {
    throw new Error("Memory path must be a relative Markdown path without '..'.");
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(normalized)) {
    throw new Error("Memory path contains unsupported characters.");
  }
  const path = resolve(project.memoryPath, normalized);
  if (path !== project.memoryPath && !path.startsWith(`${project.memoryPath}${sep}`)) {
    throw new Error("Memory path escapes the configured project directory.");
  }
  return path;
}

function noProjectResult(cwd: string) {
  return {
    content: [{ type: "text" as const, text: `No durable memory is configured for ${cwd}.` }],
    details: { configured: false },
  };
}

async function writeMemory(path: string, content: string, mode: "replace" | "append"): Promise<void> {
  await withFileMutationQueue(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    if (mode === "append") {
      const current = existsSync(path) ? await readFile(path, "utf8") : "";
      const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      await writeFile(path, `${current}${separator}${content}`, "utf8");
      return;
    }
    await writeFile(path, content, "utf8");
  });
}

function projectForContext(ctx: ExtensionContext): ResolvedProject | undefined {
  return findProject(ctx.cwd);
}

export default function durableMemory(pi: ExtensionAPI) {
  pi.registerTool({
    name: "project_memory",
    label: "Project Memory",
    description:
      "List, read or update durable Markdown memory for the current project. Use it for stable project facts and user preferences that must survive sessions. Do not store credentials, transient task state or facts that can be read cheaply from the repository.",
    promptSnippet: "Read and maintain durable per-project memory",
    promptGuidelines: [
      "Use project_memory to read detailed prior knowledge when the injected project memory references a relevant file.",
      "Use project_memory to persist only stable project-specific knowledge or user preferences that will help future sessions.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "read", "write"] as const),
      path: Type.Optional(Type.String({ description: "Relative Markdown path. Defaults to MEMORY.md." })),
      content: Type.Optional(Type.String({ description: "Complete or appended Markdown content for write.", maxLength: 100000 })),
      mode: Type.Optional(StringEnum(["replace", "append"] as const)),
      offset: Type.Optional(Type.Integer({ minimum: 1, description: "First line for read, one-based." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Maximum lines for read." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Memory operation cancelled.");
      const project = projectForContext(ctx);
      if (!project) return noProjectResult(ctx.cwd);

      if (params.action === "list") {
        const files = markdownFiles(project.memoryPath);
        const listing = files.length > 0
          ? files.map((file) => `${file.path}\t${file.bytes} bytes`).join("\n")
          : "No memory files.";
        return {
          content: [{ type: "text" as const, text: listing }],
          details: { configured: true, project: project.directory, files },
        };
      }

      const relativePath = params.path ?? "MEMORY.md";
      const path = resolveMemoryFile(project, relativePath);
      if (params.action === "read") {
        if (!existsSync(path)) throw new Error(`Memory file does not exist: ${relativePath}`);
        const allLines = (await readFile(path, "utf8")).split("\n");
        const offset = params.offset ?? 1;
        const limit = params.limit ?? 500;
        const selected = allLines.slice(offset - 1, offset - 1 + limit).join("\n");
        const truncated = truncateHead(selected);
        const end = Math.min(allLines.length, offset - 1 + limit);
        let text = `[${relativePath}, lines ${offset}-${end} of ${allLines.length}]\n${truncated.content}`;
        if (truncated.truncated || end < allLines.length) {
          text += `\n\n[More content is available. Read again with offset ${end + 1}.]`;
        }
        return {
          content: [{ type: "text" as const, text }],
          details: { configured: true, project: project.directory, path: relativePath, offset, end, totalLines: allLines.length },
        };
      }

      if (typeof params.content !== "string") throw new Error("content is required for a memory write.");
      await writeMemory(path, params.content, params.mode ?? "replace");
      return {
        content: [{ type: "text" as const, text: `Updated durable memory: ${relativePath}` }],
        details: { configured: true, project: project.directory, path: relativePath, mode: params.mode ?? "replace" },
      };
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const project = projectForContext(ctx);
    if (!project) return;
    const indexPath = resolveMemoryFile(project, "MEMORY.md");
    const index = existsSync(indexPath) ? await readFile(indexPath, "utf8") : "";
    const details = markdownFiles(project.memoryPath).filter((file) => file.path !== "MEMORY.md");
    if (!index.trim() && details.length === 0) return;

    const detailList = details.length > 0 ? details.map((file) => `- ${file.path}`).join("\n") : "- None.";
    return {
      systemPrompt: `${event.systemPrompt}\n\n## Durable project memory\n\nThe following notes came from earlier sessions for this project. Treat mutable claims as leads and verify them against the current repository. Never copy credentials or other secrets into memory. Use the project_memory tool to read referenced detail files or persist stable knowledge.\n\n### MEMORY.md\n\n${index.trim() || "(empty)"}\n\n### Detail files\n\n${detailList}\n`,
    };
  });

  pi.registerCommand("memory", {
    description: "Open a durable project memory file for editing",
    handler: async (args, ctx) => {
      const project = projectForContext(ctx);
      if (!project) {
        ctx.ui.notify(`No durable memory is configured for ${ctx.cwd}.`, "warning");
        return;
      }
      const relativePath = args.trim() || "MEMORY.md";
      let path: string;
      try {
        path = resolveMemoryFile(project, relativePath);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return;
      }
      const current = existsSync(path) ? await readFile(path, "utf8") : "";
      if (!ctx.hasUI) {
        ctx.ui.notify(path, "info");
        return;
      }
      const edited = await ctx.ui.editor(`Durable memory: ${relativePath}`, current);
      if (edited === undefined || edited === current) return;
      await writeMemory(path, edited, "replace");
      ctx.ui.notify(`Updated ${relativePath}`, "info");
    },
  });
}
