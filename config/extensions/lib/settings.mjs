import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse } from "smol-toml";

function absolute(value) {
  if (value === "~") return homedir();
  if (typeof value !== "string" || !value || value.includes("\0")) throw new Error("Expected a file path.");
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  if (!isAbsolute(value)) throw new Error("Use an absolute path or a path under ~/.");
  return value;
}

const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
export const settingsPath = absolute(process.env.PI_EXTENSIONS_CONFIG || join(base, "pi-extensions/config.toml"));

const defaults = {
  storage: { directory: join(state, "pi-extensions") },
  migration: { source: "~/.claude", scanRoots: [] },
  naming: { enabled: true, onResume: true, timeoutMs: 30000 },
  reload: { enabled: true, debounceMs: 500 },
  browser: { server: "playwright-mcp", executable: "chromium", headless: false },
  rust: { executable: "rust-analyzer", direnv: false },
  desktop: { enabled: true, timeoutMs: 10000 },
  ntfy: { enabled: false, serverUrl: "", topic: "", tokenFile: "", timeoutMs: 5000 },
};

export function parseSettings(source) {
  const config = structuredClone(defaults);
  for (const [section, values] of Object.entries(parse(source))) {
    if (!Object.hasOwn(config, section) || !values || typeof values !== "object" || Array.isArray(values) || values instanceof Date) {
      throw new Error(`Unknown or invalid settings table: ${section}`);
    }
    const target = config[section];
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(target, key) || typeof target[key] !== typeof value ||
          (typeof value === "number" && (!Number.isSafeInteger(value) || value < 1 || value > 600000)) ||
          (key === "scanRoots" && !Array.isArray(value))) {
        throw new Error(`Invalid setting: ${section}.${key}`);
      }
      target[key] = value;
    }
  }
  config.storage.directory = absolute(config.storage.directory);
  config.migration.source = absolute(config.migration.source);
  config.migration.scanRoots = config.migration.scanRoots.map(absolute);
  for (const [section, key] of [["browser", "server"], ["browser", "executable"], ["rust", "executable"]]) {
    const value = config[section][key];
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) config[section][key] = absolute(value);
  }
  if (config.ntfy.tokenFile) config.ntfy.tokenFile = absolute(config.ntfy.tokenFile);
  if (config.ntfy.enabled) {
    if (!config.ntfy.tokenFile || !config.ntfy.topic || !config.ntfy.serverUrl.startsWith("https://")) {
      throw new Error("Phone alerts require an HTTPS server, a topic and a token file.");
    }
    const url = new URL(config.ntfy.serverUrl);
    if (url.username || url.password || url.search || url.hash) throw new Error("Use an ntfy URL without credentials, query or fragment.");
  }
  return config;
}

export function settings() {
  let source = "";
  try {
    source = readFileSync(settingsPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT" || process.env.PI_EXTENSIONS_CONFIG) throw error;
  }
  return parseSettings(source);
}
