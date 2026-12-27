# Codex (App Server) Provider

`src/adapters/codex-app-server/` drives the official `codex app-server` JSON-RPC stdio transport as a
completely separate provider (`codex-app-server`) from `OpenAI (Codex OAuth)` (`openai-codex`). It
never reads, mutates, or falls back into `~/.codex` or OpenCodex's `openai-codex` OAuth pool store.

## Multi-`CODEX_HOME` Profile Isolation

- `src/adapters/codex-app-server/profiles.ts` stores isolated named profiles under
  `<configDir>/codex-app-server-profiles/<name>` using strict lowercase slugs (`^[a-z][a-z0-9-]{0,31}$`)
  with `"default"` reserved so a named profile never aliases `~/.codex`.
- Every profile directory and root rejects symbolic links, enforces private ownership and `0o700`
  permissions on POSIX (or private NTFS ACL hardening via `hardenSecretDirAsync` on Windows), and
  refuses any path that overlaps default `~/.codex` or a configured host `CODEX_HOME`.
- Explicit manual profile selection is stored atomically (`0o600` under `withConfigMutationLockSync`)
  in `<configDir>/codex-app-server-selected-profile`. Removing an active profile clears its selection
  before detaching and deleting the directory.
- Codex owns `<profile>/auth.json`. `readProfileAuthKind` inspects it read-only to classify
  `"siwc"` (Sign in with ChatGPT), `"api_key"`, `"none"`, or `"unknown"` and never writes it.
- `buildCodexAppServerEnv` builds an allowlisted child environment, validates optional `proxy` /
  `noProxy` via `resolveProviderEgress`, strips host credentials and proxy-loop variables
  (`OPENAI_*`, `CODEX_*`, `ANTHROPIC_*`, `GEMINI_*`, `XAI_*`, `MISTRAL_*`, `OPENCODEX_*`, `OCX_*`,
  and `*API_KEY` / `*TOKEN` / `*SECRET` / `*PASSWORD` / `*CREDENTIALS?`), sets `OCX_SHIM_BYPASS=1` so
  an installed OpenCodex `codex` shim never injects proxy tokens, and pins `CODEX_HOME` and
  `CODEX_SQLITE_HOME` last to the isolated profile directory.

## D8 SIWC No-Account-Rotation Guard

- `src/adapters/codex-app-server/policy.ts` enforces the D8 no-account-rotation rule on SIWC
  accounts (and fails closed on `"unknown"` or `"none"` auth kinds): only `selectionMode: "manual"`
  with a single explicit named profile is permitted.
- Automatic cycling (`auto_rotate`, `pool_failover`, `round_robin`, `least_used`), multi-candidate
  profile lists, quota/rate-limit/error failover triggers, and fallback into the separate
  `openai-codex` OAuth pool are refused before process spawn with a non-retryable `403`
  (`codex_app_server_siwc_rotation_blocked`).

## Official 0-Turn Quota Probe

- `src/adapters/codex-app-server/usage.ts` executes a 0-turn probe (`initialize` -> `initialized` ->
  `account/read` -> `account/rateLimits/read`, never `thread/start` or `turn/start`) against the
  isolated profile `CODEX_HOME`, folds `limitId`-matched `account/rateLimits/updated` notifications
  via `mergeRateLimitsUpdate` (secondary limits upsert only `customWindows` and never overwrite the
  primary limit; absent windows are never zero-filled), and normalizes into the unified 5-hour /
  weekly / monthly / status shape (`status: "ok" | "needs_login" | "unavailable"` plus a display-only
  `ProviderQuota` via `markDisplayOnlyQuota`).
- Measured `0%` windows are preserved; null, NaN, or out-of-range percentages fail closed; short
  windows (`<= 24h`) are never misfiled as weekly, and windows `> 14d` map to monthly. Signed-in
  `apiKey` profiles return `status: "unavailable"` with `failureCode: "unsupported_auth_mode"` rather
  than `needs_login`.

## Process Bridge, Tool Lockdown, and Teardown

- `src/adapters/codex-app-server/binary.ts` resolves an absolute `OPENCODEX_CODEX_APP_SERVER_BIN`
  override (refusing relative paths fail-closed), then `codex` on `PATH`, then standard POSIX
  install locations. It verifies the resolved target is an executable regular file while preserving
  the original absolute path so multi-command launchers (`codex -> vp`) retain their command name.
- `src/adapters/codex-app-server/protocol.ts` handles `codex app-server` JSONL framing (accepting
  both omitted `jsonrpc` and `"2.0"`, correlating request IDs by type + value), bounds prompt and
  line/total output sizes, passes `approvalPolicy: "untrusted"`, `sandbox: "read-only"`,
  `CODEX_APP_SERVER_LOCKDOWN_CONFIG`, explicit per-server `mcp_servers.<name>.enabled=false` entries,
  and explicit per-skill `skills.config` disables to `thread/start`, and immediately declines any
  server-initiated approval or tool request. Client tools (`parsed.context.tools`) are not bridged in
  this headless text/reasoning adapter.
- `src/adapters/codex-app-server/workspace.ts` and `src/adapters/codex-app-server/client.ts` spawn
  `codex` with `CODEX_APP_SERVER_ARGS` (forcing `model_provider="openai"` and disabling shell,
  unified_exec, view_image, multi_agent, apps, plugins, browser_use, computer_use, image_generation,
  sleep_tool, and web_search) in a private workspace outside the OpenCodex home. Before `thread/start`,
  `src/adapters/codex-app-server/adapter.ts` enumerates configured MCP servers (`config/read`) and
  discovered host/profile skills (`method: "skills/list"`) and refuses the turn fail-closed if either
  read fails. Active clients and PIDs stay tracked until process-tree reap finishes so concurrent
  `runOptionalShutdownHooks` awaits full teardown, and spawns during/after shutdown are refused.
- `src/adapters/codex-app-server/adapter.ts` exposes the `runTurn`-only `codex-app-server`
  `ProviderAdapter`, reserves physical sends against `IncomingMeta.sendBudget`, propagates
  `beforePhysicalSend` exceptions directly, maps `TurnError` failures to fixed non-retryable proxy
  messages, and guarantees cleanup.

## Production Wiring, D18 Optional Labels, and Management Routes

- Registered as a first-class separate preset (`src/providers/registry/codex-app-server-models.ts`,
  `src/providers/registry/entries-gateways.ts`) and live adapter (`src/adapters/registry.ts`),
  excluded from API-key pools (`src/providers/account-pool/unified-pool-contract.ts`) and HTTP
  `/models` probing (`src/codex/catalog/provider-models.ts`, `src/server/management/provider-routes.ts`).
- `src/config/schema/codex-app-server-references.ts` and `src/server/responses/vibe-acp-preflight.ts`
  enforce D8 at config validation and turn preflight: `codex-app-server` rows accept no API key,
  key pool, or `codexAccountMode`, cannot appear in failover combos or unattended selectors, and
  emit a non-replayable `403` (`codex_app_server_siwc_rotation_blocked`) if invoked from a combo,
  routing profile, or subagent fallback.
- `src/adapters/acp-core/profile-metadata.ts` persists optional D18 display labels and observed
  `account/read` email/plan metadata in an atomic `0o600` JSON file under `configDir` without
  touching `<codexHome>/auth.json`, purging metadata automatically when a profile is removed.
- `src/server/management/codex-app-server-routes.ts` (mounted lazily in `src/server/management-api.ts`
  and declared in `src/server/management/route-registry.ts`) serves loopback-only
  `GET /api/codex-app-server/accounts`, `POST /api/codex-app-server/accounts` (add/use/label/remove
  with D8 SIWC no-rotation `403` enforcement), and `GET /api/codex-app-server/quota` (0-turn
  `account/read` + `account/rateLimits/read` probe that persists observed email/plan metadata and
  projects email through `projectEmail`).

Tests: `tests/adapters/codex-app-server-profiles.test.ts`,
`tests/adapters/codex-app-server-usage.test.ts`,
`tests/adapters/codex-app-server-adapter.test.ts`, and
`tests/adapters/codex-app-server-wiring.test.ts`.
