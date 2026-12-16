import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { contentText, fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function (pi) {
  const model = fauxProvider({ models: [{ id: "local" }, { id: "other" }] });
  const work = process.cwd();
  async function barrier(dir, name) {
    writeFileSync(join(dir, `${name}-ready`), "ready");
    const until = Date.now() + 10000;
    while (!existsSync(join(dir, "release"))) {
      if (Date.now() >= until) throw new Error("Fixture release timeout.");
      await sleep(10);
    }
  }
  const call = (name, args) => answer(fauxToolCall(name, args), { stopReason: "toolUse" });
  async function reply({ messages }) {
    const last = messages.at(-1);
    if (last.role === "toolResult") return answer(last.isError ? "Tool refused." : "Tool completed.");
    const text = typeof last.content === "string" ? last.content : last.content.map(b => b.text).join("");
    if (messages.length === 2 && contentText(messages[0].content).includes("session title")) return answer("Release change summary");
    if (text === "interruptible") return call("bash", { command: "touch interrupt-ready; exec sleep 60" });
    if (text.startsWith("prepare ")) return call("prepare_background_job", { worker: text.slice(8) });
    if (text.includes("Background process exit notice:")) return answer("Process exit received.");
    if (text.startsWith("register ")) return call("watch_worker_reports", { workers: text.slice(9).split(" ").map(worker => ({ worker, directory: join(work, worker) })) });
    if (text.startsWith("publish ")) {
      const name = basename(work), receipt = text.slice(8);
      if (!/^\.pi-handoff-[0-9a-f-]{36}\.json$/.test(receipt)) throw new Error("Unexpected fixture receipt.");
      await barrier(dirname(work), name);
      return call("write", { path: receipt, content: JSON.stringify({ status: name === "alpha" ? "done" : "blocked", summary: `${name} fixture outcome.` }) });
    }
    if (text === "busy") { await barrier(join(work, "busy"), "parent"); return answer("Finished original task."); }
    if (text.includes("Supervised worker reports")) {
      if (text.includes("Probe fixture.")) return call("write", { path: "forbidden", content: "A report must not run this tool." });
      const reports = JSON.parse(text.split("\n").find(line => line.startsWith("[{")));
      return answer(reports.map(r => `${r.worker}: ${r.status}`).join(", "));
    }
    return answer("Ordinary reply.");
  }
  model.setResponses(Array(40).fill(reply));
  pi.registerProvider(model.provider);
}
