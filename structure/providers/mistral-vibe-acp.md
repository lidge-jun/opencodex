# Mistral Vibe (ACP, local) Provider

`src/adapters/vibe-acp/` drives Mistral Vibe's local ACP agent (`vibe-acp`) over the Agent Client Protocol (ACP v1)
as the `mistral-vibe-acp` preset in `data/providers/registry.v1.json`. It is a separate provider from the
`mistral` API row: Vibe owns its sign-in, OpenCodex stores no credential for it, and a Vibe turn never moves to
the Mistral API or any other route. The row is keyless (`authKind: "key"`, `keyOptional`), lists one model, `vibe`
(the agent model configured in Vibe itself), and has no live model discovery: catalog discovery
(`src/codex/catalog/provider-models.ts`) and the dashboard provider test never request a model listing for a
`vibe-acp` row, even with `liveModels` on, and a custom row defaults to `liveModels: false`.

## Launch, Environment and Multi-Profile Isolation

- `binary.ts` resolves an absolute `OPENCODEX_VIBE_ACP_BIN` (a relative override is refused, never replaced by
  discovery), then ACP-speaking Mistral Vibe executables only (`vibe-acp`, `mistral-vibe-acp`, validated by
  `isRecognizedVibeAcpBinaryName` — never plain `vibe` TUI) on PATH, then `~/.local/bin`, `/usr/local/bin` and
  `/opt/homebrew/bin` on POSIX for launches with a minimal PATH. The adapter launches the real path of an
  executable regular file only.
- `process.ts` delegates workspace creation, process-tree reaping, and synchronous exit-time orphan tracking
  (`vibeProcessRegistry`) to `src/adapters/acp-core/process.ts`. Each turn runs in an empty private workspace
  outside the OpenCodex home (`0o700` on POSIX, a private ACL on Windows), used as both spawn cwd and ACP
  session cwd, with empty argv and no shell. (Vibe 3.2.9 treats temp workspaces as untrusted and ignores
  workspace `.vibe/config.toml`, so lockdown is enforced entirely through `VIBE_ACP_LOCKDOWN_ENV`.)
- `profiles.ts` wraps `src/adapters/acp-core/profiles.ts` (`createAcpProfileStore`) to isolate named profiles under
  `~/.vibe/opencodex-acp-profiles/<name>` (`0o700` / Windows ACL, symlink-refusing, selected account persisted in
  `vibe-acp-selected-account`). Signed-in detection checks real per-profile credential files (`oidc_tokens.json`,
  `oidc_tokens.sealed.json`, `auth.json`, `credentials.json`, `.env`), never `config.toml` or `auth_mechanism.json`
  (which Vibe also writes when reading the shared OS keyring). Signing in a named profile requires
  `vibeProfileSignInCommand(profileDir)` (`VIBE_HOME="<profileDir>" VIBE_TOKEN_STORE=file VIBE_TEST_DISABLE_KEYRING=1 vibe`),
  which `POST /api/vibe-acp/accounts` (`action: "add"`) returns. Profile removal recursively restores owner-write
  permissions without following symlinks (recovering read-only plugin/log subtrees and stale `.removing-<name>`
  directories left by prior failures). A failed detach preserves metadata, runtime state and
  pinning. Retrying removal after detachment reconciles those fields even if the directory is already gone.
  Creation reserves a new leaf exclusively and clears any leftover metadata or pin before reusing its name. The adapter checks directory identity before spawning,
  dispatching a prompt and updating health or account labels. The PowerShell sign-in command restores the caller’s environment.
  D18 optional labels: blank labels auto-assign `account-2`, `account-3`, ... (`default` is slot 1), and optional
  display labels plus safe email/short-handle CLI-reported identities (rejecting opaque key-shaped strings) are
  stored in `vibe-acp-profiles-meta.json` (`identity -> displayLabel -> slug`). Management and unified quota
  labels mask email addresses unless `privacy.maskEmails` is explicitly false. A label containing an
  at sign gets a numbered profile ID so the address cannot become a path or quota identifier.
- `env.ts` builds an allowlisted environment (paths, locale, CA trust, proxy settings, a private temp directory)
  and always pins `VIBE_ACP_LOCKDOWN_ENV` (verified against `mistral-vibe` 3.2.9: `VIBE_ENABLE_AUTO_APPROVE=false`,
  `VIBE_DEFAULT_APPROVAL_POLICY=ask`, `VIBE_DISABLED_TOOLS=["*"]`, `VIBE_MCP_SERVERS=[]`, `VIBE_ENABLE_MCP=false`,
  `VIBE_ENABLE_CONNECTORS=false`, `VIBE_INCLUDE_PROJECT_CONTEXT=false`) on every profile including `default`. Any
  `MISTRAL_*`, `OPENCODEX_*`, `OCX_*`, host `VIBE_*` lockdown/keyring override, or credential-shaped key is denied
  even if the allowlist grows: Vibe prefers `MISTRAL_API_KEY` from its environment, and a leaked key would bill
  the Mistral API instead of the Vibe sign-in. For named profiles, `VIBE_HOME`, `VIBE_TOKEN_STORE=file`,
  `VIBE_TEST_DISABLE_KEYRING=1` (so named profiles never read or write the shared OS keyring API-key slot), and
  all `XDG_*` directories are pinned last inside the isolated profile directory. The row's `proxy` / `noProxy` go
  through `resolveProviderEgress` before spawn: a malformed value ends the turn with `vibe_acp_invalid_proxy`
  (400), `proxy: null` drops inherited proxies, and a proxy URL replaces them with loopback always bypassed.

## Protocol and Built-In Tool/Shell Lockdown

- `acp.ts` delegates JSON-RPC 2.0 frame builders, classification, and bounded `NdjsonLineDecoder` streaming (8 MiB
  per line, 64 MiB per turn) to `src/adapters/acp-core/framing.ts`. Each attempt runs `initialize`
  with empty client capabilities, then starts a session and confirms any explicit model selection before
  dispatch. Both `vibe` and `mistral-vibe-cli` select the agent's configured default model. The shared ACP replay
  builder preserves system instructions, document text and supported inline attachments. The adapter
  accepts leading banners, drains stdout after exit, emits periodic heartbeats and maps reported usage.
  A tool-enabled request requires an HTTP MCP bridge and confirmed catalog discovery. The client receives
  captured calls for execution. The adapter refuses unsupported choices and keeps local tool lockdown in effect.
  The process drains stderr privately and stdin attaches an
  error listener so writes to a closed pipe never raise an uncaught `EPIPE`.
- Every `session/request_permission` is answered `cancelled` and other agent requests get `-32601 Method not found`
  in all delegation modes. **This is not an OS sandbox:** while OpenCodex locks down Vibe's configuration via
  `VIBE_ACP_LOCKDOWN_ENV` (verified against `mistral-vibe` 3.2.9 to block `bash`, `read_file`, `write_file`,
  `skill`, `run_typescript`, and configured MCP servers even when the user's config sets auto-approve), `vibe-acp`
  still executes unsandboxed as the local OS user. Operators who want to block remote/delegated callers entirely
  can opt out via `restrictToLocalInteractive: true` or `OCX_VIBE_ACP_DELEGATION=0`.
- Stop sends `session/cancel`, emits no error, and reaps the agent.

## Use policy and no fallback

- `settings.ts` persists `{ restrictToLocalInteractive, poolStrategy, pinnedProfile }` atomically in
  `<configDir>/vibe-acp-settings.json` (defaults: `restrictToLocalInteractive: false`, `poolStrategy: "sticky-cache"`).
- `policy.ts` implements 3-state D7 resolution: `OCX_VIBE_ACP_DELEGATION=0` forces local-interactive-only restriction,
  `OCX_VIBE_ACP_DELEGATION=1` forces delegation open, and unset honors restrictions saved on either the provider row or in Vibe settings (default `false`
  = open across local, subagents, combos, Hub, Child, and routed turns).
- When restricted, `policy.ts` reuses `localInteractiveAcpRefusal` with Vibe's codes `vibe_acp_interactive_only` and
  `vibe_acp_local_only`, and also refuses `policyRoute: true`. `src/server/responses/vibe-acp-preflight.ts` answers
  restricted turns with a non-replayable 403 before sidecars run so neither a combo nor a routing profile hops from
  Vibe to the Mistral API. The classifier is shared with [Antigravity](antigravity-acp.md#use-policy), but the
  settings are independent. A project environment file cannot lift a restriction. The Responses pipeline
  marks failed Vibe responses non-replayable after the adapter finishes its own profile recovery.

## Unified Pool, D12 Zero-Output 429 Failover and Unified Quota

- `pool.ts` supplies live account observations to the shared selector in `src/providers/account-pool/selector.ts`.
  Automatic selection across multiple accounts skips cooled, exhausted and signed-out candidates.
  Singleton and pinned selections let the provider answer even during cooldown, exhaustion or a
  `needs_login` hold. An open circuit can exclude a routing candidate without blocking a direct turn.
  The selector never retries an already attempted account. The shared eligibility helper
  (`listEligibleVibePoolProfiles` + `isVibeProfileNeedsLogin`, expiring `needs_login` after 5 minutes) is
  used by `adapter.ts`, `quota.ts`, `unified-pool-contract.ts` and `vibe-acp-routes.ts`. Signed-out
  named profiles never enter automatic rotation (`round-robin`, `least-used`, or 429 failover) and never mask an
  all-cooled pool. Only the pinned account contributes to routing health and the aggregate circuit in
  pinned mode. Missing pinned profiles fail closed with `vibe_acp_unavailable`. Manual selection takes
  precedence over in-flight turns. A `use` request that conflicts with an explicit pin returns HTTP 409
  (`profile_pinned`) without changing the selection. Dispatch advances the automatic cursors and completion leaves them alone.
- D12 strict zero-output same-turn 429 failover in `adapter.ts`: when a profile returns `vibe_acp_allowance_exhausted`
  (including JSON-RPC `-31001` or `_session/retrying` with `category: "rate_limited"` ONLY after confirming both a
  usable sibling and reserving an `account-failover` dispatch permit from `sendBudget` before cancelling) before
  any `text_delta`, `thinking_delta`, `tool_call_*`, or `session/update` `tool_call`/`tool_call_update` is
  observed, outside a pending `toolResult` wait and with no prior `session/request_permission`, `adapter.ts` reaps
  the failed child and workspace, records the 429 cooldown, ensures an `account-failover` permit is reserved BEFORE
  spawning the backup profile, refreshes eligibility and health, and retries on the next usable
  profile. Once any output or tool activity is observed, during tool-result wait, or when no usable profile or
  budget remains, the turn stops with non-retryable `vibe_acp_allowance_exhausted` (never falling back to the
  Mistral API). Cleanup always attempts workspace removal and preserves the original turn result.
  Cancellation during workspace setup releases any reservation and skips launch. Unconfirmed cleanup
  blocks any backup launch. On Windows an exited leader cannot be used to identify
  the process tree, so the adapter skips `taskkill` and does not retry that attempt.
- `quota.ts` projects Vibe profiles, D18 display labels/identities, live 429 cooldown windows, and `needs_login`
  state into `src/providers/quota-unified/unified-projection.ts` (`GET /api/unified-quotas`), and
  `src/providers/account-pool/unified-pool-contract.ts` reports live Vibe circuit-breaker states (`closed` /
  `half-open` / `open`) and routing health without classifying `vibe-acp` as an API-key pool.
- Lazy management routes (`src/server/management/vibe-acp-routes.ts`, local loopback only):
  `GET /api/vibe-acp/accounts`, `POST /api/vibe-acp/accounts` (updating the sticky cursor on `use`, resetting
  `poolStrategy` to `sticky-cache` when removing a pinned profile), `GET /api/vibe-acp/settings`, and
  `PUT /api/vibe-acp/settings`. `ocx account vibe-acp` (`src/cli/account-vibe-acp.ts`) drives all four.

## Failures and Config Schema

The adapter is runTurn-only and every failure is `retryable: false` with fixed proxy wording; child error text
never reaches the client. Codes: `vibe_acp_unavailable` (503), `vibe_acp_auth_required` (401),
`vibe_acp_allowance_exhausted` (429, including JSON-RPC `-31001`), `vibe_acp_protocol`, `vibe_acp_refused`,
`vibe_acp_turn_limit`, `vibe_acp_timeout` (10 minutes) and `vibe_acp_invalid_proxy`.

- `src/config/schema/vibe-acp-references.ts` still enforces static config schema rules (refusing an API key, key
  pool, account setting or non-key `authMode` on the row). Only a restricted provider row rejects combo and
  unattended selectors on write and repairs unattended selectors on load. Installation settings and temporary
  process overrides apply at admission without rewriting config. `ocx login mistral-vibe-acp` prints the Vibe sign-in instruction and `ocx init` asks
  no key question.

Tests: tests/adapters/vibe-acp-lifecycle.test.ts, tests/adapters/vibe-acp-adapter.test.ts, tests/adapters/vibe-acp-pool-and-profiles.test.ts,
tests/server/server-vibe-acp.test.ts, the Vibe block of tests/config/agy-acp-config.test.ts, and
gui/tests/vibe-acp-provider-workspace.test.ts.
