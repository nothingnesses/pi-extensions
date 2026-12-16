# Offline interactive workers

The [launcher](../scripts/pi-worker) runs synthetic test conversations in separate SmolVM guests on x86_64 Linux. The host needs Nix with flakes and KVM access. Each worker has a Zellij tab. The fixture supplies local replies without a provider account. This is a test environment. Do not give it real credentials or private briefs.

## Acceptance tests

Run the two-worker test from the repository root:

```nu
nix run path:./workers#rehearse
```

The test checks receipt delivery and recovery after the parent exits. It reports the location of the retained results.

Run the [dummy form](../workers/handover/form.html) test on a graphical host:

```nu
nix run path:./workers#rehearse-handover
```

The test uses a separate guest with no external network or shared host directories. The guest runs Chromium and Playwright MCP. The viewer uses a private Unix socket without clipboard transfer. This guest fixture has its own Nix lock, separate from the host Playwright package.

## Interactive test

Create a private run:

```nu
let run = (scripts/pi-worker new | str trim)
```

Start a synthetic worker:

```nu
scripts/pi-worker start $run alpha --fixture --brief 'Synthetic alpha brief.'
```

List the tabs:

```nu
scripts/pi-worker list $run
```

From a separate terminal outside Zellij, attach to the worker:

```nu
scripts/pi-worker attach $run alpha
```

To return to the parent, detach from Zellij. During a handover, pause automated observation and input until the user returns control.

Send a correction to the same conversation:

```nu
scripts/pi-worker send $run alpha 'Correction: use amber.'
```

Stop the test guest:

```nu
scripts/pi-worker stop $run alpha
```

Collect the result:

```nu
let result = (scripts/pi-worker collect $run alpha | from json)
```

Review the result before removal. If no other task needs the guest, remove it with the reviewed digest:

```nu
scripts/pi-worker remove $run alpha --reviewed $result.sha256
```

The default state directory is `$XDG_STATE_HOME/pi-workers` or `~/.local/state/pi-workers`. It requires mode `0700`. The `--state PATH` option precedes the command. The worker count and isolation limits are fixed.

## Manual browser handover

Start the dummy form:

```nu
scripts/pi-worker handover start
```

Use the printed viewer command. Enter a test word in the second field. Close only the viewer. After the user returns control, run the printed finish command with `--returned`.

For recovery, list outstanding runs:

```nu
scripts/pi-worker handover list
```

The guest stops after two hours. The disk remains until `finish` or `discard` removes the run. Do not discard an active handover.
