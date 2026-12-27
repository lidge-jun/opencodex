# Feature kill switches

A kill switch turns one feature off without a new release. `src/features/kill-switches.ts` owns the list of
feature ids, what happens while each one is off, and when a change counts. A feature is off when
`feature-safety.json` in the OpenCodex home or `OCX_DISABLE_FEATURES` names it.

## Contract

- A switch only turns a listed feature off. The variable adds to the file and neither can turn a feature on.
- No authentication, admission, peer or ownership check has an id. An id this version does not know is
  reported once and ignored.
- `src/features/kill-switches.ts` never imports the config loader and makes no network request, so the
  switches hold with a damaged `config.json` and on an offline start.
- The reader accepts a regular `feature-safety.json` of at most 64 KiB. If another process replaces the
  file during a read, the reader retries up to twice. Symlinks, special files, oversized files and
  files that keep changing count as unreadable.
- Each process caches its own last readable file policy. An unreadable file leaves that policy in effect.
  A fresh proxy starting with an oversized or otherwise unreadable file has no cache, so only
  `OCX_DISABLE_FEATURES` applies at startup. If the file becomes readable later, the timing rules
  below still apply. In particular, `wasm-core` keeps its first decision until restart.
- A damaged file keeps every known feature it names off, including escaped ids in complete JSON strings.
  Repair retains unknown strings only when the JSONC reader can recover the `disabled` array.
- `src/features/feature-safety-store.ts` is the only writer. It takes the config mutation lock, keeps ids it
  does not know, and replaces a damaged file with a valid one.

| Feature | While it is off | A change counts from |
| --- | --- | --- |
| `parked-mcp` | `acpAgentSupportsHttpMcp` in `src/adapters/acp-core/parked-mcp.ts` answers no, so ACP adapters use the capture MCP server | the next turn |
| `acp-pool` | The Antigravity pool runs as `pinned` (`src/adapters/agy-acp/pool.ts`) and `src/adapters/acp-core/account-switch.ts` allows no switch | the next turn |
| `wasm-core` | `src/lib/ocx-core-brain.ts` uses the TypeScript implementation, also with `OCX_WASM_BRAIN_REQUIRE=1` | the next start |
| `codex-app-server`, `claude-cli-sdk`, `grok-acp` | The provider answers 403 `feature_disabled` | the next turn |
| `link-ws` | The Child answers an upgrade with 426 and the Home offers no link WebSocket, so Codex uses HTTP | the next connection |
| `client-writers` | New writes into another app's config are refused | the next write |

## Turns that already run

`runWithFeatureSnapshot` wraps each HTTP request (`src/server/index/serve-options.ts`) and each WebSocket
frame (`src/server/index/websocket-handler.ts`). Next-turn features read that snapshot, so a turn ends on the
path it started with, including its retries. A parked turn keeps its child until the tool result arrives. An idle
session whose child uses the parked server is retired before the next turn. Quota readings can outlive the
request that started them, so they read the switches as they are.

## No other provider takes over

`src/features/provider-kill-switch.ts` refuses twice: in the preflight that every Responses route shares
(`src/server/responses/vibe-acp-preflight.ts`) and again in the adapter. The preflight marks the refusal as
non-replayable, which stops combos and routing profiles from trying their next candidate. This does not depend
on the [fallback policy](fallback-policy.md): a hop that the policy allows is still not made. Request preparation
(`src/server/responses/request-prepare.ts`) asks as well, before it chooses a subagent fallback and before it
recovers an encrypted task, because both can move the turn to another provider or send to one. Shadow call,
memory and compaction settings are different: they name the destination of a request themselves, whatever the
switch says, so the disabled provider was never going to answer it and the request goes where it always goes. The models
stay in the catalog, so a client that saved one gets the refusal and not a different model.

A JEV combo whose decision model belongs to a disabled provider refuses the turn, because its usual fallback to the
first target would spend on a target nobody chose. A session that is already pinned keeps its target and effort. A
refusal from a pinned target keeps the pin, so turning the provider on again continues the session where it was. A refusal
that sent nothing also gives back the combo's cooldown recovery pass (`src/combos/resolve.ts`).

`OCX_AGY_ACP_DELEGATION` is a separate user setting for the [Antigravity bridge](providers/antigravity-acp.md)
and no switch reads or replaces it.

## What client-writers covers

The guard sits in each writer that adds or refreshes OpenCodex settings in another app: Codex config, catalog,
prompts, agent roles and launcher shim, Grok, Claude Code, Claude Desktop, the integration and gateway clients,
Advisor registrations, the shell and system environment, and connecting this machine to a hub. Writers
that wait for a lock check it again under the lock, right before the first write. A write that has started is
completed or rolled back as a whole. Applying a Claude Desktop profile, from the CLI or the dashboard, is
refused before the integration is marked as enabled when the switch is already on. If the switch turns on while
an apply runs, the config is still not written, but the enabled setting that was saved first stays saved and the
answer says so. It is not taken back, because that could undo an enable another process made in the meantime.
A switch to gateway mode asks the guard once more before it turns picker mode off, so a refusal there leaves
first-party mode complete. Only a switch that turns on while the picker is being removed stops in between, and the
answer then says that the picker is off and how to turn it on again, or which part of its cleanup is unfinished.

Disconnect, restore, uninstall, removing a single setting, taking a custom prompt layer out and restoring a
recorded agent role do not ask the guard. The shell hook is removed when the user's own system environment
setting is off, and kept when only this switch is. Replacing the credential in an existing hub profile does not either, because a switch must not keep a
revoked key in use. Settings that only live in `config.json` can still be saved. An ordinary stop still restores Codex, and the next start does
not attach it again while the switch is on. Desktop status still checks the saved routing against
`config.toml`. Both that check and the native-main ownership fence read `codexSyncConfigured` in
`src/codex/desired-state.ts`, which leaves the switch out.

## Surfaces

`GET` and `PUT /api/feature-safety` (`src/server/management/feature-safety-routes.ts`) report and edit the
switches. `ocx safety` (`src/cli/safety.ts`) asks the running proxy for the status, because the proxy's
`OCX_DISABLE_FEATURES` can differ from the shell's, and edits the file directly so it works without a proxy.
If the proxy does not answer, edit confirmations describe only the local file and shell environment.

Tests: `tests/features/`, `tests/adapters/acp-parked-mcp.test.ts`, `tests/adapters/agy-acp-account-pool.test.ts`,
`tests/clients/link-ws-child-status.test.ts`, `tests/server/link-websocket-upgrade.test.ts` and
`tests/lib/ocx-wasm-core-brain.test.ts`.
