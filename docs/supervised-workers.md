# Worker reports and background jobs

The [worker reports extension](../config/extensions/worker-reports/index.ts) can resume a saved parent session after an approved worker finishes. This feature does not start secondary coding agents by itself. The [offline fixtures](interactive-workers.md) are optional.

## Managed jobs

The parent needs a saved interactive or RPC session and a selected model. Managed jobs require Linux with a systemd user manager. The launcher uses `systemd-run --user` and places the private output under `/tmp`. A restart of the host can remove it.

1. Call `prepare_background_job` with a unique worker name.
2. Use the returned launcher once for the approved noninteractive foreground program.
3. Give the user the progress command and the named `/job-stop` command.
4. End the turn after launch.

The terminal receipt wakes the parent. The parent checks the exit code and expected output before further work. The report turn cannot use tools. A separate turn can inspect the original output. A receipt does not prove that the expected output exists.

Use `/worker-reports` for the current status. Use `/job-stop NAME` to stop a managed program and its service children. Do not start a second copy after a timeout.

## Interactive workers

1. Create a separate private directory for each worker.
2. Verify the worker's tools and isolate each writable checkout.
3. Register the absolute directories and names with `watch_worker_reports` before launch.
4. Give each worker its own receipt path.
5. Leave the terminal available for manual input.

A worker writes one terminal result to its exact receipt path. Example:

```json
{"status":"done","summary":"Unit tests passed."}
```

For a blocker, the worker uses `blocked` instead of `done`. Detailed output stays in the private directory. Reports can trigger a model request in the parent session. Keep secrets out of summaries.

The extension checks the ticket and directory identity. It waits for the original parent session and model. If the parent exits, resume the saved session instead of starting another worker. A report that arrived during a run waits for the parent to become idle.

During a live handover, pause automation until the user returns control. Stop only the worker that the user selected. Before cleanup, check that no process or mount still needs the directory.
