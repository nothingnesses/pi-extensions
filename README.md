# Pi extensions

Ten extensions for the Pi terminal, with optional migration tools and offline worker fixtures. The Nix flake targets x86_64 Linux. The tests use the SDK from the upstream Pi package.

## Privacy and defaults

**Automatic titles apply to new and resumed sessions by default.** When you reopen an unnamed session, Pi sends the first non-empty user text to the currently selected model. This request can occur before you type anything. The current provider can differ from the original one. The request uses additional model quota. It contains up to 4096 characters without images, tools or the rest of the conversation.

The extension uses the active branch and respects context edits. Old prompts can include expanded templates. A name from `/name` or `--name` takes precedence. An explicitly cleared name stays blank. A failed request can retry on the next resume. A reload does not trigger a retrospective request.

To disable retrospective titles, set this option before the first launch:

```toml
[naming]
onResume = false
```

Desktop alerts are on by default. They show the project and session title. Phone alerts are off. If enabled, phone alerts also send full final replies and questionnaire choices to your ntfy server. Authorised subscribers and the lock screen can show that text.

Keep the token in a separate private file. Never put credentials in a Nix expression or a public checkout.

## Installation

Choose one installation method. Do not load a second copy of an extension.

### Home Manager

Add the tested branch as an input to the host flake:

```nix
inputs.pi-extensions.url = "github:nothingnesses/pi-extensions/stable";
```

In a Home Manager module with `inputs` in scope, import and enable the extension module:

```nix
{
  imports = [ inputs.pi-extensions.homeManagerModules.default ];
  programs.pi-extensions.enable = true;
}
```

The module installs the extensions as individual links under `~/.pi/agent/extensions`. It does not replace Pi, its settings or your other extensions. It includes the locked MCP server with the browser extension.

Back up any previous links with the same names before activation. If you already install Chromium, set `programs.pi-extensions.chromium = null`.

For a subset, set `programs.pi-extensions.extensions` to the file or directory names under `config/extensions`. The module includes the shared `lib` directory automatically. For live edits, set `programs.pi-extensions.developmentDirectory` to an absolute checkout path after `npm ci --ignore-scripts`. The default uses the locked Nix store copy.

### Local checkout

Install the locked TOML parser from the repository root:

```nu
npm ci --ignore-scripts
```

Try the package for one invocation:

```nu
pi -e .
```

For persistent links, run this installer instead:

```nu
scripts/install-extensions
```

The installer backs up previous destinations under the Pi agent directory. The browser bridge needs Chromium and `playwright-mcp` on `PATH`. The Rust bridge needs `rust-analyzer`. Desktop alerts use `notify-send`.

To try the locked browser tools without Home Manager, run this command from the repository root:

```nu
nix shell .#playwright-mcp .#test-chromium --command pi -e .
```

If you already installed the extension links, omit `-e .`.

## Configuration

The optional per-user file is `$XDG_CONFIG_HOME/pi-extensions/config.toml`, normally `~/.config/pi-extensions/config.toml`. `PI_EXTENSIONS_CONFIG` can select another absolute path. There is no project-level override. See the [annotated TOML example](examples/config.example.toml). Keep shortcuts in Pi's own `keybindings.json`. The [example keybindings](examples/keybindings.json) are optional.

- [Session titles](config/extensions/session-name.ts) use the current model without a separate account or a new chat turn.
- [Session reload](config/extensions/session-reload/index.ts) displays the session ID and title. It defers a reload for a draft, open prompt or active browser. Manual `/reload` bypasses these checks.
- [Guarded steering](config/extensions/guarded-steering.ts) lets normal submissions guide the next response without interruption, like `/steer`. The example uses `Ctrl+Enter` or `Ctrl+S`. `Ctrl+Alt+Enter`, `Ctrl+Alt+S` and `/interrupt <message>` interrupt the response if safe. Otherwise, they steer. `/queue` waits until the task ends. Completed actions stay in effect.
- [Prompt selection](config/extensions/prompt-selection/README.md) adds keyboard selection and clipboard actions.
- [Questionnaires](docs/interactive-questionnaire.md) support answers and explicit confirmation.
- [Notifications](config/extensions/notifications/index.ts) support `/notifications-status` and `/notifications-test`. `PI_NOTIFICATION_CONFIG` selects a legacy JSON file instead of the TOML alert sections.
- [Project memory](docs/storage.md) stores Markdown outside the package. Without a registry, no project memory loads.
- [Playwright MCP](config/extensions/playwright-mcp.ts) uses a separate browser profile with certificate checks. Close the browser after use. For a live handover, wait for explicit return of control before further actions or cleanup.
- [Rust analyser](config/extensions/rust-analyzer.ts) queries the workspace language server. The optional direnv mode requires a trusted project environment.
- [Worker reports](docs/supervised-workers.md) resume the original parent after a worker finishes. Managed jobs require a systemd user session.

## Other tools

- [Private storage, project links and session conversion](docs/storage.md).
- [Offline interactive worker and browser fixtures](docs/interactive-workers.md).
- [Verification, releases and automatic updates](docs/releases.md).

## Licence

[Blue Oak Model License 1.0.0](LICENSE.md), SPDX `BlueOak-1.0.0`. External dependencies retain their own licences.
