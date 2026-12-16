import { spawn } from "node:child_process";

export class JsonRpcProcess {
  constructor({ command, args = [], cwd, framing = "newline", env = process.env, onNotification, onRequest }) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.framing = framing;
    this.env = env;
    this.onNotification = onNotification;
    this.onRequest = onRequest;
    this.child = undefined;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.textBuffer = "";
    this.byteBuffer = Buffer.alloc(0);
  }

  async start() {
    if (this.child && this.child.exitCode === null) return;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-20000);
    });
    child.stdout.on("data", (chunk) => {
      try {
        this.consume(chunk);
      } catch (error) {
        this.rejectAll(error);
        child.kill("SIGTERM");
      }
    });
    child.on("error", (error) => this.rejectAll(error));
    child.on("exit", (code, signal) => {
      const detail = this.stderr.trim();
      this.rejectAll(new Error(`JSON-RPC process exited with code ${code ?? "none"} and signal ${signal ?? "none"}.${detail ? `\n${detail}` : ""}`));
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }

  consume(chunk) {
    if (this.framing === "content-length") this.consumeContentLength(chunk);
    else this.consumeNewline(chunk);
  }

  consumeNewline(chunk) {
    this.textBuffer += chunk.toString("utf8");
    while (true) {
      const newline = this.textBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.textBuffer.slice(0, newline).replace(/\r$/, "");
      this.textBuffer = this.textBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      this.dispatch(JSON.parse(line));
    }
  }

  consumeContentLength(chunk) {
    this.byteBuffer = Buffer.concat([this.byteBuffer, chunk]);
    while (true) {
      const headerEnd = this.byteBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.byteBuffer.subarray(0, headerEnd).toString("ascii");
      const match = header.match(/(?:^|\r\n)Content-Length:\s*(\d+)/i);
      if (!match) throw new Error(`Missing Content-Length header: ${header}`);
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (this.byteBuffer.length < bodyStart + length) return;
      const body = this.byteBuffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      this.byteBuffer = this.byteBuffer.subarray(bodyStart + length);
      this.dispatch(JSON.parse(body));
    }
  }

  dispatch(message) {
    if (message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      pending.cleanup();
      if (message.error) pending.reject(new Error(`JSON-RPC ${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      Promise.resolve(this.onRequest ? this.onRequest(message.method, message.params) : null)
        .then((result) => {
          try {
            this.send({ jsonrpc: "2.0", id: message.id, result: result ?? null });
          } catch {
            // The process can exit before an asynchronous response is ready.
          }
        })
        .catch((error) => {
          try {
            this.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            });
          } catch {
            // The process can exit before an asynchronous response is ready.
          }
        });
      return;
    }
    if (message.method && this.onNotification) this.onNotification(message.method, message.params);
  }

  send(message) {
    if (!this.child?.stdin || this.child.exitCode !== null) throw new Error("JSON-RPC process is not running.");
    const json = JSON.stringify(message);
    if (this.framing === "content-length") {
      const bytes = Buffer.byteLength(json, "utf8");
      this.child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      this.child.stdin.write(`${json}\n`);
    }
  }

  notify(method, params = {}) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method, params = {}, { signal, timeoutMs = 120000 } = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timeout;
      const onAbort = () => {
        try {
          this.notify("$/cancelRequest", { id });
        } catch {
          // The process can exit at the same time as cancellation.
        }
        this.pending.delete(id);
        cleanup();
        reject(new Error(`JSON-RPC request cancelled: ${method}`));
      };
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
      };
      timeout = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`JSON-RPC request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }

  async stop() {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
