# Claude First-Party Remote & Linked Child Intercept

This document states the contract for SSH remote Claude first-party routing, Linked Child local interception, host-less reverse SSH tunnels, and unified first-party diagnostics.

## Headless Linux SSH desktop-entrypoint routing

On headless Linux hosts (`cliFirstParty: true`, `desktopMode: "gateway"`), SSH-spawned Claude Code sessions initiated by Claude Desktop carry `CLAUDE_CODE_ENTRYPOINT=claude-desktop` and send `User-Agent: claude-cli/<v> (external, claude-desktop)`.

- `src/claude/intercept/client-class.ts` keeps `classifyInterceptClient` unchanged (`"desktop" | "cli" | "unknown"`), and adds `isHeadlessLinuxHost`, `shouldRouteRemoteDesktopAsCli`, `isExplicitRoutedAliasModel`, and optional `routeRemoteDesktopAsCli` on `interceptRouteFor`.
- `claudeCode.intercept.routeRemoteDesktopAsCli` overrides host detection when explicitly set; when unset, headless Linux hosts (Linux without `DISPLAY` or `WAYLAND_DISPLAY`) default to `true`, routing desktop-entrypoint requests through CLI first-party intent while keeping desktop-vs-CLI isolation intact on macOS, Windows, and graphical Linux desktops.
- `src/claude/intercept/listener.ts` supports async `routeRequest(req, peekModel)` with lazy body buffering. When `desired.cli` is enabled and `desired.desktop` is false on a non-headless host, `src/claude/intercept/runtime.ts` peeks only desktop-entrypoint Messages requests and rescues explicit OpenCodex aliases (`ocx-claude-*`, `ocx-claude2-*`, `claude-ocx-*`, `claude-ocx2-*`, Desktop 3P aliases, and `provider/model`) to the router instead of leaking them to `api.anthropic.com`, while native Claude model IDs remain on `relay-native`.
- Coverage: `tests/claude-integration/claude-intercept-headless-remote.test.ts`.

## Linked Child local 1P intercept

- `src/claude/intercept/port-policy.ts` exports `isLinkedChildConfig` and permits `claudeInterceptEnabled` on linked Child hosts (`runtimeRole === "client"` with `client.transport === "link"`), while non-link and direct Hub clients remain refused (`client_role`).
- `src/client/claude-intercept-child.ts` runs the local CONNECT+TLS intercept pair on a linked Child without starting a Desktop picker proxy. `resolveChildInterceptRoute` dispatches explicit OpenCodex aliases and `claudeCode.intercept.modelMap` / `claudeCode.modelMap` bindings through `handleLinkIngress` (`src/client/link-ingress.ts`) to the Home Hub, rewriting mapped model IDs before relay. A port edit affects the next bind. The current listener keeps routing until its client intent or enablement changes.
- Native Claude models remain on `relay-native` directly to `https://api.anthropic.com` so the caller's own Anthropic credential never crosses the Link tunnel (`src/client/link-relay.ts` strips all caller credential headers).
- `src/client/runtime.ts` starts the Child intercept lifecycle on Link activation (degrading bind failures to warnings) and awaits teardown in both `stopServing` and signal `shutdown`.
- Coverage: `tests/claude-integration/claude-intercept-linked-child.test.ts`.

## Host-less SSH reverse tunnels (`ocx claude remote`)

- `claudeCode.remoteHosts` (`src/types/config.ts`, validated in `src/config/schema/config-schema.ts`) stores validated remote SSH host targets (`host`, `remotePort`, `enabled`, `provisionedAt`).
- `src/claude/remote-tunnel.ts` builds pure OpenSSH argv vectors (`BatchMode=yes`, `ExitOnForwardFailure=yes`, `-N -T -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort> -- <host>`) with no shell interpolation. The server registers each SSH child with the shared process registry before the supervisor receives its handle. The registry keys a tunnel by `claude:` followed by the hex SHA-256 digest of the host and handles crash recovery. It stores no raw SSH target. The supervisor reconnects with bounded exponential backoff and sends `SIGTERM` with a grace period on shutdown in `src/server/index/optional-listeners.ts`.
- The local tunnel target is a separate authenticated CONNECT listener created lazily by `src/claude/intercept/runtime.ts`; its exact allowlist contains only `api.anthropic.com:443`, so remote credentials cannot dial loopback, private, link-local, metadata, or unrelated public targets. The ordinary local Claude proxy remains unrestricted for native telemetry and OAuth tunnels.
- `src/claude/remote-provision.ts` transmits only the public intercept CA certificate (`assertPublicCaPemOnly` refuses any private key material) to `~/.opencodex-remote/ca.pem` (`0600`) and updates remote `~/.claude/settings.json` (`0600`) via POSIX `sh` over SSH stdin (preferring `python3` with `node` fallback). Provisioning enforces a strict foreign-proxy guard and invalid-JSON guard, merges loopback `NO_PROXY` with a receipt for clean restoration, and supports read-only drift/port-forward inspection (`inspectRemoteHost`) and removal (`deprovisionRemoteHost`).
- `src/server/management/claude-remote-routes.ts` exposes `GET /api/claude-remote`, `GET /api/claude-remote/status`, `POST /api/claude-remote`, and `DELETE /api/claude-remote/{host}` (mutations require local management authority on trusted loopback ingress). `src/cli/claude-remote.ts` exposes `ocx claude remote add|remove|list|status` through `src/cli/dispatch.ts`.
- Coverage: `tests/claude-integration/claude-remote-tunnel.test.ts`.
- Remote add defaults to the live CONNECT port or the configured or derived port. If none is available, the API reports `interceptPort: null` and rejects an omitted `remotePort` before provisioning or saving a host.

## Unified 1P doctor diagnostics

- `src/cli/claude-first-party-doctor.ts` provides the observe-only "Claude Desktop / CLI 1P & SSH Remote" section wired into `src/cli/doctor-command.ts`. Doctor reports a live tunnel PID only when the shared registry verifies the process identity for the configured host’s key.
- When the [default CONNECT port](../runtime.md#claude-intercept-pair) exceeds 65535, doctor skips the local probe and suggests an explicit port. Other checks still run.
- It probes local CONNECT proxy and TLS listener liveness (authenticated CONNECT + TLS handshake when a local proxy token exists), inspects `~/.claude/settings.json` ownership/token/port/loopback `NO_PROXY`, checks Desktop `configLibrary/_meta.json` mode consistency and read-only picker CA trust, and audits configured SSH remote hosts for tunnel liveness, remote port forward reachability, and CA/`settings.json` drift with actionable remediation hints.
- Coverage: `tests/cli/cli-doctor-claude-first-party.test.ts`.
