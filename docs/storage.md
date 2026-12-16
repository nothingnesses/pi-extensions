# Private storage and migration

The tools use `storage.directory` from [the TOML settings](../examples/config.example.toml). The default is `$XDG_STATE_HOME/pi-extensions` or `~/.local/state/pi-extensions`. `PI_SETUP_DIR` overrides this root for an existing private installation. `PI_CODING_AGENT_DIR` selects the Pi agent directory. Use absolute paths outside the checkout.

## Project memory

The memory registry is `memory/registry.json` under the private root. Example:

```json
{
  "version": 1,
  "projects": [
    { "root": "~/src/example", "directory": "example" }
  ]
}
```

The longest matching root selects a folder under `memory/projects/`. The extension adds `MEMORY.md` and the list of detail files to the model context. The `project_memory` tool can read and change those files. `/memory` opens the editor. Use a private directory without symlinks. Keep secrets out of memory.

## Session migration

The converter reads local Claude Code files. It does not require a provider account. The inventory records paths and checksums. It also reads top-level keys from `~/.claude.json` and the Pi settings. It follows links in global rules and skills. These records can identify personal or work projects even without conversation text. Treat all input files and generated outputs as private. Only use trusted local inventories and registries.

1. Back up the source and destination directories.
2. Set `migration.source` to the source directory. The default is `~/.claude`.
3. To include project instruction metadata, set `migration.scanRoots` to the approved directories.
4. Run the inventory from the repository root:

```nu
scripts/pi-node scripts/inventory.mjs
```

5. Review `inventory/sessions.tsv` under the private root.
6. Create `sessions/allowlist.json` under that root with the exact project paths to migrate:

```json
{ "version": 1, "projects": ["~/src/example"] }
```

7. Check the selected counts:

```nu
scripts/pi-node scripts/migrate-sessions.mjs --dry-run
```

8. If the counts are correct, convert the selected sessions:

```nu
scripts/pi-node scripts/migrate-sessions.mjs --verify
```

9. To archive related files, check the proposed totals first:

```nu
scripts/pi-node scripts/archive-session-artifacts.mjs --dry-run
```

10. If the totals are correct, copy and check the support files:

```nu
scripts/pi-node scripts/archive-session-artifacts.mjs --verify
```

The converter writes Pi sessions under the agent directory. `legacy-claude/` holds the private raw archive there. The artifact step includes all non-transcript files under each selected project, even files unrelated to a single session. It also copies file history and job state. Reports stay under the private root in `sessions/`. Verification checks the copies and is not a dry run. The `--force` option permits replacement of existing files.

## Existing private data

`scripts/verify-memory.mjs` checks migrated Markdown against `inventory/memory.tsv` with the `sourceEncodedProject` field in the memory registry. It does not import memory.

`scripts/install-project-resources` reads `projects/registry.json` under the private root. Each item in `resources` has a `tracked` path relative to that root and an absolute or home-relative `destination`. The installer replaces destinations with links after a backup. Review every destination before use. Project instructions can affect future Pi sessions.
