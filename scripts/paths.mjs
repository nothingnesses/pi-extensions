import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { settings } from "../config/extensions/lib/settings.mjs";

const config = settings();
export const migration = config.migration;
export const dataRoot = process.env.PI_SETUP_DIR || config.storage.directory;
export const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
if (!isAbsolute(dataRoot) || !isAbsolute(agentDir)) throw new Error("Use absolute paths for data and agent directories.");
