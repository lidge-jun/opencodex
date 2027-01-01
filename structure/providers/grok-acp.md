# Grok Build (ACP), Shared ACP Core, and Legacy xAI Grok OAuth

This document defines the shared ACP runtime primitives in `src/adapters/acp-core/`, the
first-class multi-profile `Grok Build (ACP)` adapter in `src/adapters/grok-acp/`, and the
standalone `xAI Grok (Legacy OAuth)` provider module in `src/providers/grok-legacy-oauth.ts`.

## Grok 4-Way Provider Separation

OpenCodex keeps all four Grok and xAI provider surfaces strictly separate with distinct
account types and zero shared credential slots (`src/adapters/grok-acp/metadata.ts`):

1. `grok-acp` — **Grok Build (ACP)** (`accountType: "grok-acp-profile"`), multi-profile local
   ACP transport over the `grok` binary.
2. `cursor` — **Grok Build (Cursor OAuth)** (`accountType: "cursor-oauth"`), existing
   Connect/protobuf Cursor transport (untouched by this surface).
3. `grok-legacy-oauth` — **xAI Grok (Legacy OAuth)** (`accountType: "xai-legacy-oauth"`),
   `https://auth.x.ai` RFC 8628 Device Flow + `cli-chat-proxy.grok.com/v1/billing?format=credits`
   0-turn quota probe.
4. `xai` — **xAI Grok (API Key)** (`accountType: "xai-api-key"`), existing public xAI API-key
   transport (untouched by this surface).

`src/adapters/cursor-acp/` is retained for compatibility during the foundation phase;
`CURSOR_ACP_MIGRATION_METADATA` in `src/adapters/grok-acp/metadata.ts` exposes the canonical
mapping for downstream migrators (`grok-acp` for unified Grok Build binaries, `cursor` for
Cursor OAuth) without cross-provider credential reuse.

## Shared ACP Core (`src/adapters/acp-core/`)

`src/adapters/acp-core/` provides reusable ACP v1 building blocks shared across `grok-acp`,
`vibe-acp`, `cursor-acp`, and `agy-acp`:

- `src/adapters/acp-core/framing.ts` (with `config-options.ts` and `prompt.ts` re-exported through
  it): JSON-RPC 2.0 frame builders (`initialize`, `session/new`, `session/resume`, `session/load`,
  `session/set_mode`, `session/set_config_option`, `session/prompt`, `session/cancel`, permission
  cancellation, method-not-found), shape-based frame classification, bounded `NdjsonLineDecoder`
  (8 MiB line cap, 64 MiB turn cap, UTF-8 BOM stripping, leading-banner tolerance, unread-tail
  handoff), config-option selection and patching, prompt projection with inline-image validation,
  usage normalization, and stop-reason mapping.
- `src/adapters/acp-core/budget.ts` derives a UTF-8 replay budget from the routed model window. It starts at
  256 KiB for unknown windows and windows up to 200,000 tokens, then grows to 1 MiB at 500,000 tokens.
  `OPENCODEX_ACP_MAX_PROMPT_BYTES` overrides this within 64 KiB and 2 MiB. `replay.ts` retains the system
  instructions, recent requests and early skill or playbook reads, keeps calls with their results, and names
  omitted tool history when space permits. `blocks.ts` reserves frame space for media and JSON escaping.
- `src/adapters/acp-core/images.ts` fits inline images before projection. Each session negotiates image,
  audio and embedded resource support at initialization. The projection uses document text when the agent
  lacks embedded context. Unsupported audio and video fail before dispatch. Encoded attachments share a
  6 MiB budget with a 4 MiB per-item limit and a maximum of 100 items.
- `src/adapters/acp-core/binary.ts`: canonical executable identity reading (`realpath`, `dev`,
  `ino`, `size`, `mtimeNs`, `ctimeNs`), numeric version parsing, and identity-keyed `--version`
  probe caching with optional pre-cache conflict checks.
- `src/adapters/acp-core/process.ts`: private `0o700` (POSIX) / private NTFS ACL (Windows)
  turn workspace creation strictly outside the OpenCodex config home, POSIX PGID (`-pid`) and
  Windows `taskkill /T /F` process-tree reaping, synchronous exit-time process registry with
  leader-exit release to avoid signalling recycled PGIDs, and `runBoundedCliCommand`.
  `defaultAcpSpawn` is `spawnOwnedAcp` and so also starts a `grok.cmd` or `vibe-acp.cmd`
  ([Windows batch launchers](../home-lease.md#windows-batch-launchers)).
- `src/adapters/acp-core/profiles.ts`: reusable multi-profile store (`validAcpProfileName`,
  symlink-refusing `ensurePrivateProfileDir`, atomic `0o600` file writes via
  `writePrivateFileAtomic`, atomic selected-profile persistence under
  `withConfigMutationLockSync`, safe detach-before-delete removal, and catalog authority keys).
- `src/adapters/acp-core/env.ts`: `buildScopedAcpEnv` (cross-provider credential scrubbing,
  `NO_COLOR=1`, workspace temp dirs, last-write pinned profile variables) and
  `applyAcpNetworkEgress` (CA trust-store inheritance and validated `proxy`/`noProxy` egress
  with loopback bypass).
- `src/adapters/acp-core/session.ts`: composable `AcpCaptureHooks` and `createAcpSessionPool`
  (parked/live child reuse enforcing canonical history prefix hash, model ID, system prompt
  hash, tool catalog digest, profile key, and executable identity, registered with
  `src/lib/optional-shutdown-hooks.ts`).
- `src/adapters/acp-core/turn-io.ts`, `src/adapters/acp-core/live-child.ts`,
  `src/adapters/acp-core/capture-turn.ts`, and `src/adapters/acp-core/client-tools.ts`: shared
  JSON-RPC frame writing, stop-on-settle raw stdout pumps and stream wiring, idle live-child
  parking with Windows EOF-after-kill ordering, capture-only client-tool batching and post-cancel
  settlement, and code-mode tool catalog reduction/MCP server staging.

Digest helpers live in `src/adapters/acp-core/session-keys.ts` and are exported through `session.ts`. Waiting client
tool calls, their endpoint and the account switch rules are described in [parked client tool calls](acp-parked-tools.md).

## Grok Build (ACP) Adapter (`src/adapters/grok-acp/`)

- `src/adapters/grok-acp/binary.ts` resolves an explicit absolute `OPENCODEX_GROK_ACP_BIN`
  override (refusing relative paths without fallback) or `grok` on `PATH` and standard install
  directories, caches version verdicts per executable identity `(realpath, dev, ino, size,
  mtimeNs, ctimeNs)`, and rejects standalone non-Grok Cursor binaries in both `--version` and
  ACP `initialize` `agentInfo`.
- `src/adapters/grok-acp/profiles.ts` isolates each named profile in a private `0o700`
  `GROK_HOME` directory under `~/.grok/opencodex-acp-profiles/<name>` with its own
  `auth.json` and `leader.sock`. `src/adapters/grok-acp/env.ts` strips `XAI_API_KEY` and
  unrelated credentials and pins `GROK_HOME` last so extra environment entries cannot escape
  profile isolation.
- `src/adapters/grok-acp/quota.ts` parses `grok usage --json` (weekly credits with proto3
  default `0%`, monthly dollar pools, and unified bucket groups while rejecting model-turn
  responses with `num_turns > 0`) and classifies failures cleanly into `not_eligible` (checked
  first), `needs_login` (stripping HTTP 407 `"proxy authentication"`), `quota_exhausted`,
  `unavailable`, and `error` using fixed proxy-owned messages.
- `src/adapters/grok-acp/adapter.ts` (delegating turn stdio lifecycle to `turn-driver.ts`,
  JSON-RPC protocol handling to `turn-protocol.ts`, and error formatting to `errors.ts`) implements
  the `runTurn`-only `grok-acp` `ProviderAdapter`
  with live session reuse, a staged capture-only MCP server for client tools, tool choice enforcement, `session/cancel`
  on abort, and isolated `--leader-socket` launches for named profiles. Launches pass
  `--permission-mode default` before `agent --no-leader stdio` so capture-only permission
  interception stays active even on profiles with custom approval defaults. On POSIX the
  CLI's process group is ended when its exit is reported and gets no signal after that. A turn waits
  one more second for `close`, which a helper outside of the group can hold up, and then ends
  (tests/adapters/cli-exit-descendants.test.ts).

## xAI Grok (Legacy OAuth) (`src/providers/grok-legacy-oauth.ts`)

`src/providers/grok-legacy-oauth.ts` serves legacy xAI Grok subscribers independently of
`grok-acp`, `cursor`, and `xai`:

- Discovers `https://auth.x.ai/.well-known/openid-configuration` and pins all endpoints to
  HTTPS on `auth.x.ai` or `accounts.x.ai` with no userinfo or custom ports.
- Runs RFC 8628 Device Authorization Grant (`startGrokLegacyDeviceAuth`,
  `pollGrokLegacyDeviceToken`, `acquireGrokLegacyOAuthToken`) and refresh
  (`refreshGrokLegacyOAuthToken`) with `redirect: "error"` (deterministic
  `GrokLegacyOAuthRedirectError` with fixed wording and no `cause`), clamped poll intervals
  (`[1s, ttlMs]`) and grant TTLs (`(0, 30m]`), `slow_down` (+5s), and `Retry-After` handling. A
  refresh retries only HTTP 429, as the
  [refresh token safety contract](generic-account-pool.md#refresh-token-safety) requires.
- Runs a 0-turn billing/credits probe (`probeGrokLegacyCreditsQuota`) against
  `https://cli-chat-proxy.grok.com/v1/billing?format=credits` with `redirect: "error"`, 8s
  timeout, and 512 KiB response cap. HTTP 403 `[WKE=privacy-mode:legacy]` returns terminal
  `not_eligible` and stops before any monthly `/v1/billing` fallback; HTTP 401 returns
  `needs_login`.

## Production Wiring, Management Routes, and `cursor-acp` Deprecation

- `grok-acp` is registered in `data/providers/registry.v1.json`, and `src/adapters/registry.ts`, excluded from
  API-key pools (`src/providers/account-pool/unified-pool-contract.ts`), and supports D18 optional
  profile labels via `src/adapters/acp-core/profile-metadata.ts` (including `"default"`).
- `grok-legacy-oauth` is registered in `data/providers/registry.v1.json`, `src/oauth/provider-table.ts`,
  `src/providers/xai-transport.ts`, and `src/providers/xai-privacy-mode.ts` with its own isolated
  credential slot (never sharing credentials with `xai`, `grok-acp`, or `cursor`).
- `data/providers/registry.v1.json` marks `cursor-acp` deprecated while preserving `src/adapters/cursor-acp/` for existing saved
  configs.
- Lazy management routes (`src/server/management/grok-acp-routes.ts`,
  `src/server/management/grok-legacy-oauth-routes.ts`, mounted in `src/server/management-api.ts`
  and declared in `src/server/management/route-registry.ts`) expose
  `GET /api/grok-acp/accounts`, `POST /api/grok-acp/accounts`, `GET /api/grok-acp/quota`,
  `GET /api/grok-legacy-oauth/login`, `POST /api/grok-legacy-oauth/login`, and
  `GET /api/grok-legacy-oauth/quota`. The quota route answers `needs_login` only when a login is
  required. A paused account or a failed refresh is `error`, because the saved login may be good.
  `POST /api/grok-acp/accounts` with `add` also answers `created` with the `GROK_HOME=... grok login` command.
- `ocx account grok-acp` (`src/cli/account-acp-profiles.ts`) and `ocx account grok-legacy-oauth`
  (`src/cli/account-grok-legacy.ts`) drive these routes. The waiting device sign-in reads its own flow id with a
  limit on each request, ends after 31 minutes even when the proxy stops answering, and then tries to cancel that flow.
  When the proxy had nothing to cancel, it reads the flow once more and reports that result. When the
  cancellation or that read fails, it says that the outcome is unknown. It names no account, because `email` in the
  answer belongs to the active account and not to the flow.

Tests: tests/adapters/grok-acp-core.test.ts, tests/adapters/grok-acp-adapter.test.ts,
tests/providers/grok-legacy-oauth.test.ts, and tests/adapters/grok-acp-wiring.test.ts.
