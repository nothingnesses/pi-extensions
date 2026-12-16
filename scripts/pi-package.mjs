import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

export function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
  throw new Error(`${name} is not available on PATH.`);
}

export const piScope = join(dirname(findExecutable("pi")), "../lib/pi/node_modules/@earendil-works");
const agent = join(piScope, "pi-coding-agent");
const manifest = JSON.parse(readFileSync(join(agent, "package.json"), "utf8"));
export const cliPath = join(agent, manifest.bin.pi);
export const sdk = await import(join(agent, manifest.main));
