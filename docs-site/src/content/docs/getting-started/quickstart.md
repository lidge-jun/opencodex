---
title: Quickstart
description: Install opencodex, add your first provider, and connect the coding tool you already use, whether that is Codex, Claude Code, Claude Desktop, Grok Build or another supported tool.
---

This guide takes you from a fresh install to the first request from the coding tool you already
use. Steps 1 and 2 are the same for every tool; step 3 has one short branch per tool. The
[client support page](/reference/client-support/) lists every tool and how it connects.

## Standalone binary (no npm)

You can also use a release archive containing the `ocx` binary and Bun runtime without npm. Extract it with `gui/dist` beside the binary. Run the following setup steps using that executable.

For the remaining commands, add the extracted binary directory to your terminal’s PATH, or replace `ocx` with the executable’s full path. Keep `gui/dist` beside it.

## 1. Run the setup wizard

```bash
ocx init
```

`ocx init` walks you through:

1. **Pick a provider** — choose one of the 114 selectable built-in presets or `custom` to type a base
   URL and adapter.
2. **API key** — paste a key, or reference an environment variable like `${ANTHROPIC_API_KEY}`.
   For **TRAE CN**, select `custom` in step 1 and enter the experimental `trae-cn` adapter and
   destination from [TRAE CN setup](/guides/trae-cn/). Install and sign in to the official CLI first, then leave the custom provider’s API key empty.
3. **Default model** — for key, local, and custom providers, accept the preset or enter a model id.
4. **Proxy port** — defaults to `10100`.
5. **Inject into Codex?** — on a normal loopback setup, opencodex adds a root `openai_base_url` to
   `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) so Codex's built-in `openai` provider
   targets the proxy. Remote/LAN binds use a dedicated provider entry with an API-auth header instead.
6. **Install the autostart shim?** — when enabled, launching `codex` runs `ocx ensure` first.

The result is saved to `$OPENCODEX_HOME/config.json` (default `~/.opencodex/config.json`).

`ocx init` creates a config only when none exists. An existing valid config is kept and setup
exits; use `ocx config` or the dashboard to update it. Invalid, unreadable, or symlinked config
entries are preserved and reported as errors. If another process creates the config during the
wizard, its file wins and setup stops before backup housekeeping or integration prompts.

EOF or Ctrl+C before creation cancels setup. Cancellation after creation keeps the saved config.
Initial publication requires hard-link support and permission on the config filesystem; failures
stop setup without falling back to an overwrite. If publication or temporary-file cleanup cannot
finish, inspect the config directory before retrying: a complete config or private temporary file
may remain.

If setup reports that initial config permissions could not be secured, the filesystem or account
could not apply the required private permissions (NTFS ACLs on Windows). This happens before
config contents are written. A hard-link publication error is a separate failure: private
permissions were applied, but publishing the completed file failed or its outcome is uncertain.

Inspect the selected config directory before retrying. Preserve any existing `config.json`;
do not delete it to force setup to proceed. For a fresh installation, choose a writable location
that supports both hard links and private permissions. A local NTFS directory is a suitable
Windows choice when your account can apply its ACLs. For example, select a new location in the
same terminal before running setup:

```powershell
# Windows PowerShell: choose a fresh directory on a local NTFS volume.
$env:OPENCODEX_HOME = Join-Path $env:LOCALAPPDATA "opencodex-local"
ocx init
```

```sh
# macOS/Linux: choose a fresh directory on a filesystem with hard links and Unix permissions.
export OPENCODEX_HOME="$HOME/.opencodex-local"
ocx init
```

Use the same `OPENCODEX_HOME` for subsequent commands and the service that runs the proxy.
Changing this variable selects a separate configuration location; it does not migrate an existing
installation. Setup intentionally has no direct-write or replacing-rename fallback: creating an
exclusive file and then writing to it could expose partial config contents.

:::note[GPT-5.6 rollout entries]
The current stable release seeds GPT-5.6 Sol/Terra/Luna for ChatGPT passthrough, OpenAI API-key,
OpenRouter, and
the experimental Cursor adapter. They work only when that upstream account has access. The OpenAI
API-key and OpenRouter presets advertise a 922,000-token usable context window; Cursor keeps its own
adapter metadata.
:::

## 2. Start the proxy

Run one of these alternatives; each keeps the proxy in the foreground:

```bash
ocx start            # defaults to port 10100
```

Alternatively, choose a different port:

```bash
ocx start --port 8080
```

Keep that proxy terminal open. Run the following status and dashboard commands in a second terminal with the same `OPENCODEX_HOME`.

On start, opencodex:

- writes its PID to `~/.opencodex/ocx.pid` (and refuses to start twice),
- discovers live models where the provider supports it and **syncs native and routed entries into
  Codex's model catalog**,
- listens on `http://localhost:<port>/v1`.

A live opencodex instance using the same `OPENCODEX_HOME` prevents a second start, even on a free port. Stop that instance first with `ocx stop`, or use a separate `OPENCODEX_HOME` for an independent instance. If an unrelated process holds the requested port, `ocx start` identifies it; choose a free port with `ocx start --port <port>`. It never changes ports automatically, which avoids leaving two proxies running with Codex pointed at the newer one.


A separate `OPENCODEX_HOME` permits a sibling proxy, but does not independently route shared Codex, Grok or Claude configuration. The sibling serves direct requests on its own port while shared clients keep their existing proxy. A connected Hub client keeps its route on stop; stopping a sibling does not restore shared configuration. See [runtime ownership](/reference/cli/lifecycle/#runtime-ownership).


Check it:

```bash
ocx status
ocx gui       # open the dashboard on the live port
```

## 3. Connect your tool

Pick the branch for the tool you use. You can connect more than one; they share the same
providers and models.

### Codex

If you accepted the Codex prompt in step 1, Codex now talks to opencodex transparently. If you
declined it, or setup exited because a config already existed, turn on the Codex switch on the
dashboard's **Connect** page before running Codex. [Codex Integration](/guides/codex-integration/)
explains what it changes and how to restore.

```bash
codex "Refactor this function for readability"
```

To target a specific routed model, use the `provider/model` form Codex's model picker shows:

```bash
codex -m "anthropic/claude-opus-5" "Explain this stack trace"
codex -m "ollama-cloud/glm-5.2"      "Write a SQL migration"
```

### Claude Code

With the `claude` CLI installed:

```bash
ocx claude
```

`ocx claude` starts the proxy if it is not running and launches Claude Code with its environment
pointed at opencodex. Extra arguments pass through. See [Claude Code](/guides/claude-code/) for
tier defaults, other launchers and how to opt out.

### Claude Desktop

```bash
ocx claude desktop
```

On a new install this sets up the gateway profile for the whole app. An install that already uses
the first-party mode keeps it; run `ocx claude desktop apply --gateway` to switch explicitly. The
first-party mode, which keeps Desktop on claude.ai and routes only its Code tab, is described under
[Claude Desktop modes](/guides/claude-code/#claude-desktop-modes-gateway-default-and-first-party).

Fully quit and reopen Claude Desktop after switching modes.

### Grok Build

On a local listener, `ocx start` registers the visible models in `~/.grok/config.toml` when
`~/.grok` exists. Pick an `ocx-*` model in Grok Build. Remote setups and the managed block are
covered in [Grok Build](/guides/grok-build/).

After you add providers or models, run `ocx ensure` or restart the proxy so Grok Build sees them.

### Other tools

Tools with a managed integration (OpenCode, Pi, Qoder, WorkBuddy, Kilo, Cline, T3 Code and more) are
connected from the dashboard's **Connect** page or with:

```bash
ocx integration client enable --client <id>
```

Each tool's config file and when the change takes effect are listed in
[Integrations](/guides/integrations/). Any other tool that accepts a custom endpoint can use the
OpenAI-compatible base URL `http://localhost:<port>/v1` or the Anthropic base URL
`http://localhost:<port>`.

## Choose sub-agent models (optional)

A fresh config includes `gpt-6.2-astra`, `gpt-6.2-sol`, and `gpt-6-luna` in Codex's sub-agent picker. Open `ocx gui` to replace or reorder up to five native or routed models. The dashboard can also set one preferred sub-agent model and reasoning effort. See [Sub-agent Surface](/guides/sub-agent-surface/) to choose v1/base/v2 and understand when guidance, native defaults, and fallback apply.

## Logging in instead of pasting a key

Some providers support real account login (OAuth, auto-refreshed):

```bash
ocx login xai          # or: anthropic, kimi, kiro, google-antigravity, cursor
ocx logout xai
```

OpenAI itself needs **no key** — the default provider forwards your existing `codex login`
credentials straight through (see [Providers](/guides/providers/)).

## Stopping & restoring

```bash
ocx stop      # stop this instance; restoration depends on ownership (see below)
ocx restore       # restore native Codex without stopping (alias: ocx eject)
ocx restore back  # route Codex through the still-running proxy again
```

## Startup ownership could not be verified

If startup reports `Shared-client owner could not be verified` and `refusing startup`,
OpenCodex could not safely decide whether another proxy owns the shared client settings.
It stops before publishing a new runtime or changing those settings. Retry startup after
local connectivity recovers; an installed background service retries through its service manager.
A timeout does not permanently turn the new process into a secondary instance.

`Proxy ownership is unverified; startup refused` means the local owner check was
inconclusive. OpenCodex preserves the PID record, recovery journal and shared client
settings. Retry after the owner responds or exits; a failed health probe alone does
not authorize crash recovery. A dead recorded process with no listener still recovers
automatically.

IPv6 does not need to be enabled on loopback. Startup checks whether each loopback
address can be bound locally and skips an unavailable family. Timeouts on an available
family still stop startup until ownership can be verified.

## Next

- [How It Works](/getting-started/how-it-works/) — what happens to each request.
- [Providers](/guides/providers/) — every way to authenticate.
- [Configuration](/reference/configuration/) — the full `config.json` reference.
