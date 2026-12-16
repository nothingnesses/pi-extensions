import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { SourceTextModule } from "node:vm";

// Parse the changed sources without imports or a second execution of extension code.
for (const path of process.argv.slice(2)) {
  try {
    let source = readFileSync(path, "utf8");
    if (path.endsWith("ts")) source = stripTypeScriptTypes(source, { mode: "transform" });
    new SourceTextModule(source, { identifier: path });
  } catch {
    process.stderr.write(`Cannot parse ${path}`);
    process.exitCode = 1;
    break;
  }
}
