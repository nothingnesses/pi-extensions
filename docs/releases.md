# Checks and releases

## Local checks

The tests require the upstream Pi package on `PATH` and the locked npm dependencies. The managed job test needs a systemd user manager. Local runs also need permission to prevent sleep. The tests use synthetic conversations and temporary directories.

```nu
scripts/pi-node scripts/verify-extensions.mjs
```

```nu
scripts/pi-node --test tests/*.test.mjs
```

For the release checks, use Nix with flakes on x86_64 Linux:

```nu
scripts/check-release
```

The script builds the packages and checks extension discovery in an isolated home. It runs the tests. The packaged `playwright_mcp` tool opens a temporary loopback page with the locked MCP server and Chromium. It closes the browser after the test. No provider credentials or browser accounts are necessary. The optional KVM tests have [their own instructions](interactive-workers.md).

The GitHub-hosted Ubuntu runner denies sleep locks. With `GITHUB_ACTIONS=true`, the worker test starts real user services but substitutes a [test command](../tests/fixtures/worker-ci/systemd-inhibit) for `systemd-inhibit`. The test checks all four sleep requests. It cannot verify that the host stays awake. If the runner lacks a systemd user manager, the release script omits this integration test.

## Release branches

`main` contains reviewed development work. `stable` contains tested releases. Before first publication, check the exact file list, licence notices and history for private data. Start both branches from the same reviewed commit. For a normal release, merge prior `stable` updates into `main` first. Run the release checks before a fast-forward update of `stable`.

Consumers use their own `flake.lock`. A host flake update resolves the current `stable` revision. It does not install a new system generation immediately. On hosts with a boot-only upgrade policy, the change normally takes effect at the next boot.

## Playwright updates

The host package uses the exact `@playwright/mcp` release in `nix/playwright/package.json`. Nix reads the integrity hashes of the entire dependency tree from `package-lock.json`. Upstream can depend on prerelease versions of Playwright itself. The release check applies to the MCP server version.

The [scheduled workflow](../.github/workflows/playwright.yml) runs daily at 05:17 UTC on the default `main` branch. It requires a `stable` branch and permission for the release job to push there. It does not run on pull requests. Manual dispatch also runs the checks when no update exists.

The check job starts from `stable`, not unreleased `main` changes. It prepares only a newer stable npm release. It rejects packages outside the allowlist and packages with install scripts. It records a digest before the tests.

A separate runner recreates the candidate from the original base and checks that digest before a normal push to `stable`. A failed check or concurrent branch update prevents release. A test suite cannot guarantee the safety of upstream code.

If `scripts/check-release` fails, the workflow checks whether the runner can start a user service with and without a sleep lock. The probes run separate commands and do not change the failed result.

Review failed Actions runs. Keep failure notifications on.

To prepare a local candidate without a push:

```nu
scripts/update-playwright
```

Review both manifests and run the release checks. Update the TOML parser and Nix inputs separately. They are outside the automatic Playwright update policy.
