---
title: Turn Off a Broken Feature
description: Use the opencodex kill switches to turn one feature off until a fix is released, without changing config.json.
---

If one part of opencodex misbehaves after an update, you can turn off that part and keep the rest running.

```bash
ocx safety status
ocx safety disable parked-mcp
ocx safety enable parked-mcp
```

The switches are saved in `feature-safety.json` in the opencodex home (`~/.opencodex` by default). They work
while the proxy is stopped, without a network connection and with a damaged `config.json`.

## Features you can turn off

| Feature | What happens while it is off | When a change counts |
| --- | --- | --- |
| `parked-mcp` | ACP agents use the earlier way of passing tool calls | Next turn |
| `acp-pool` | Antigravity CLI turns use the selected account and never switch to another one | Next turn |
| `wasm-core` | opencodex uses its TypeScript code in place of the WebAssembly core | After a restart |
| `codex-app-server` | The Codex (App Server) provider is unavailable | Next turn |
| `claude-cli-sdk` | The Claude Code CLI provider is unavailable | Next turn |
| `grok-acp` | The Grok Build (ACP) provider is unavailable | Next turn |
| `link-ws` | Codex uses HTTP over a Remote Link | Next connection |
| `client-writers` | opencodex stops writing its settings into other apps | At once |

A turn that is already running finishes the way it started.

When a provider is off, its requests fail with `feature_disabled`. opencodex does not send them to another
provider, even in a combo or a routing profile, so turning one off cannot create charges somewhere else.

With `client-writers` off you can still disconnect, restore and uninstall. Stopping the proxy gives Codex back
its own settings as usual, and Codex stays on them until you turn `client-writers` on again and run `ocx sync`.

## Use an environment variable

Set `OCX_DISABLE_FEATURES` where the proxy starts, then restart it:

```bash
OCX_DISABLE_FEATURES=parked-mcp,acp-pool ocx start
```

The variable adds to the file. A feature it names stays off until you remove it from the variable and restart,
and `ocx safety status` shows which of the two turned a feature off. A name opencodex does not know is
reported in the log and ignored. No switch can turn off a security check.
