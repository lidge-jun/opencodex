---
title: Server and Runtime Configuration
description: Listener, remote access, admission keys, timeouts, storage, sidecars, shadow calls, and startup behavior.
---

Server settings control how the local proxy listens, protects remote traffic, manages resources, and
runs helper features around provider requests.

## Server fields

`completeOnMaxOutputTokens` is an optional boolean, default `false`. Set it to `true` to
report a token-limited translated Responses text answer as `completed` rather than `incomplete`.
The answer remains truncated: OpenCodex preserves its exact text, including unfinished Markdown.
Only nonempty plain-text output qualifies. Tool calls and hosted operations (even if completed),
reasoning, `text.format` with `json_schema` or `json_object`, compaction, explicitly unfinished
turns, errors and missing terminal events remain excluded. Context-window exhaustion and
`pause_turn` remain incomplete. Chat Completions, Anthropic Messages and native Responses
passthrough, including native WebSocket output, retain their existing stop behavior.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `completeOnMaxOutputTokens?` | `boolean` | `false` | Opt in to completing eligible token-limited translated Responses text output. Text stays truncated; see the eligibility and exclusions above. |
| `replayRefusalRetryable?` | `boolean` | `false` | Opt in to answering an ambiguous reset this proxy refuses to replay with HTTP 502 and `x-should-retry: true` instead of 429 and `false`. The request may already have run upstream, so enabling this can duplicate inference and billing. Use it for clients such as Codex that retry 5xx but never 429. Dashboard changes apply immediately; direct config-file edits require a proxy restart. |
| `port` | `number` | `10100` | Proxy listen port. |
| `hostname?` | `string` | `"127.0.0.1"` | Bind address. A non-loopback bind requires a configured client key in `config.apiKeys` or a shared data token, resolved from `OPENCODEX_API_AUTH_TOKEN`, then `OCX_API_TOKEN_FILE`, then the installed owner-only `service-api-token`. See [Remote access](#remote-access). |
| `proxy?` | `string` | — | Outbound HTTP(S) or SOCKS5 proxy URL (`socks5://host:port`), `${ENV_VAR}`, or `"auto"`. HTTP URLs apply to `HTTP_PROXY` / `HTTPS_PROXY` when those are unset. SOCKS5 URLs use OpenCodex's real SOCKS5 transport and are also exposed through `ALL_PROXY` (`ocx start --socks5`); inherited `HTTP(S)_PROXY` is cleared in this process. Loopback stays in `NO_PROXY`. `"auto"` reads Windows WinINET or macOS static HTTP/HTTPS settings once at startup. Inherited HTTP(S) proxy variables skip discovery; on macOS, inherited `ALL_PROXY`/`all_proxy` also skips it. Windows keeps separate `http=` and `https=` entries; a bare `ProxyServer` applies to both. macOS translates IP literals, `*`, and a valid `*.<domain>` glob to Bun's `.<domain>` bypass. That glob also bypasses the bare apex `<domain>`. The exact link-local ranges `169.254/16`, `169.254.0.0/16`, and `fe80::/10` are omitted with a diagnostic: link-local IP literals use the proxy. Other CIDRs, globs, and simple-host exceptions refuse discovery without changing the proxy environment. Disabled, malformed, PAC/WPAD, SOCKS-only, and live changes are not followed. Restart after changing system settings. |
| `noProxy?` | `string \| string[]` | — | Hosts that bypass `proxy`, merged with inherited `NO_PROXY` and loopback entries. A string may use comma-separated `NO_PROXY` syntax or `${ENV_VAR}`. |
| `emptyCompletionRetry?` | `boolean` | `false` | Opt in to one identical Responses retry when a turn has no text or tool call, including a stream that ends before a terminal event and a Vertex AI `MALFORMED_FUNCTION_CALL` failure that arrives before any output. The same opt-in covers clean empty Chat completions with hosted search before its search limit and before any output has streamed, preserving gathered search results and failing with `empty_completion_retry_failed` after one unsuccessful retry. After the search limit, empty Chat completions use the existing forced-answer recovery instead, independently of this setting. The retry may be billable. `OCX_EMPTY_COMPLETION_RETRY=0` disables it without changing config; combo and routed-compaction turns remain excluded. |
| `dropCodexSafetyBuffering?` | `boolean` | `false` | Remove optional client-facing hints from canonical Codex Responses passthrough: the two `x-codex-safety-buffering-enabled` / `x-codex-safety-buffering-faster-model` response headers, `response.metadata` events whose metadata type is `safety_buffering`, and top-level `safety_buffering` fields. Other headers, response data, policy refusals and failures are preserved. This does not disable provider safety enforcement or upstream buffering. Native `codex.response.metadata.headers` WebSocket metadata and `/responses/compact` are outside this filter. |
| `stallTimeoutSec?` | `number` | `300` (public) / disabled (local) | Seconds without meaningful upstream progress (Responses and native Chat) before the stream is cut. Unset, a **local** upstream (loopback, private, or a `.local`/`.lan` name) defaults to disabled and a public upstream to 300 s; a provider that runs a local agent CLI (ACP, Codex App Server, StepCode, Claude Code, CodeBuddy, Qoder) waits 30 s longer than its own turn limit, at least 630 s; a positive value applies to all of them (minimum 1 s); `0` disables the silence watchdog everywhere. Native Responses passthrough streams (an `openai-responses` provider, or the native ChatGPT route relayed to a streaming client) are cut only when you set a positive value explicitly; when the field is unset, they behave as they did before this budget covered them, except that a public body chosen by `retryOnReset` reset selection is still guarded by the 300 s default, and a stall there ends with `upstream_reset`, or with `web_search_bridge_failed` when the provider has the web-search bridge enabled and that body is the bridge's first leg. On those streams the budget measures byte silence: any bytes from the provider, including SSE comments, count as activity. Web-search continuation legs are bounded only by an explicit positive value; when the field is unset they have no stall guard, even after a guarded first leg. Native steering and injection WebSocket chains are not, because between responses they wait for the client. A stall there ends the stream with `response.failed` and code `upstream_stall_timeout`. Disabled leaves a silent-but-healthy local model connected (keep-alives still flow). Canonical ChatGPT Responses folded from SSE into non-streaming JSON retain a separate 15-minute whole-turn ceiling even when the silence watchdog is disabled. Pending `/v1/responses/compact` body reads share this budget but default to 300 s even for a local upstream — the route buffers the complete body while holding an active-turn lease — and an explicit value, including `0`, still wins. |
| `oauthOpenBrowser?` | `boolean` | `true` | Whether a login may open a browser on the machine running the proxy. Absent and `true` both open, so an existing install is unchanged; only an explicit `false` declines. Decline when you need the authorization link in a different browser profile, or when the dashboard is not on the proxy's machine — the login still starts and the URL is still returned and displayed. `POST /api/oauth/login` and `POST /api/codex-auth/login` accept a per-request `openBrowser` boolean that overrides this, and the dashboard exposes the same choice beside the login button. Both routes report the outcome as `browserLaunch`: `started`, `failed` (nothing could be opened; the dashboard says so), or `skipped`. Device-code flows never open a browser either way. |
| `codexAuthMethod?` | `"auto" \| "device-only"` | `"auto"` | How ChatGPT/Codex pool account logins (`POST /api/codex-auth/login`: the dashboard's add and Re-authenticate actions and `ocx account login openai`) authorize. Absent and `"auto"` keep the existing behavior: a browser login with a localhost callback unless the caller asks for the device flow. `"device-only"` makes every such login use the device-code flow even when the caller did not ask for it, so a headless hub never starts a localhost callback login; the response then carries `authMethod: "device-only"`, and the dashboard and CLI say that the proxy requires it. Reauthentication keeps its same-account identity checks. Other providers' logins and the native main-account login are not affected. Restart the proxy to apply a change. If the file contains an invalid value, startup and `ocx config validate` warn that the proxy will use `"auto"`. |
| `connectTimeoutMs?` | `number` | `200000` (public) / disabled (local) | Per-attempt deadline from dispatch until the upstream returns its first response header (DNS/TCP/TLS and the header wait); it ends before body generation and is unrelated to `stallTimeoutSec`, which governs the body stream. Unset, a **local** upstream (loopback, private, or a `.local`/`.lan` name) defaults to disabled and a public upstream to 200 s; a positive value applies to both; `0` (or any non-positive value) disables the header deadline everywhere. Disabled is what lets a local model spend minutes in prompt prefill on a large prompt without the first-header clock cutting a healthy turn. |
| `search.timeoutMs?` | `number` | `200000` | Whole-request deadline in milliseconds for hosted `/v1/alpha/search`. A longer budget also allows the upstream to stay silent beyond 200 seconds, including over SOCKS5. |
| `offlineResendWaitSec?` | `number` | off | Opt-in wait after the provider's name fails to resolve (DNS `ENOTFOUND` or `EAI_AGAIN`), for example while a laptop wakes or changes Wi-Fi. OpenCodex checks DNS once a second for the name the request resolves (the provider's, or the outbound proxy's when one carries the request) for up to this many seconds (maximum 300) and then resends the request once. Nothing reached the provider, so the resend cannot repeat its work, and it counts against the request's existing send budget. Only the first send of a `/v1/responses` request waits: a combo moves on to its next member instead, and a refused or unreachable connection, an IP-literal provider or proxy address, a failure on a later retry, a second DNS failure, an exhausted wait or a cancelled request returns the original error at once. Each DNS check is itself bounded by the wait and by client cancellation. Vertex AI and Antigravity (Google Cloud Code Assist), Kiro, Cursor, Zed, Command Code and MiMo Free own their transport and keep their own retry behavior; direct Google AI Studio uses the wait. Unset or `0` keeps today's immediate 502. |
| `shutdownTimeoutMs?` | `number` | `5000` | Graceful drain deadline before active turns are aborted. |
| `websockets?` | `boolean` | `false` | Advertise and admit the client-facing Responses WebSocket path. False keeps clients on HTTP/SSE; it does not disable an eligible canonical ChatGPT upstream WS optimization. Complete-input requests may reuse an upstream connection within the same selected credential, account, thread and turn; changed handshake policy or missing identity keeps requests on separate connections. This does not trim HTTP input or create previous-response IDs. |
| `codexNativeSteering?` | `boolean` | `false` | Experimental, native-only mid-turn steering on the Responses WebSocket endpoint. Requires `websockets: true`, a compatible upstream/client, and a pinned account/model/tool surface. Validated generation settings can change in explicit saved-result continuations. Does not enable translated models or HTTP fallback. See [native steering](/guides/codex-integration/#experimental-native-mid-turn-steering). |
| `codexNativeInjection?` | `boolean` | `false` | Experimental saved function-result injection on compatible native multi-agent WebSocket turns. Requires `websockets: true`, explicit `multi_agent.enabled`, and an eligible provider. Separate from steering; no automatic tool rerun or recovery create. See [native injection](/guides/codex-integration/#experimental-native-function-result-injection). |
| `nativeReasoningRetention?` | `{ modelSwitch?: boolean; accountSwitch?: boolean }` | both `false` | Permit reasoning ciphertext forwarding across a known model or account change on the same canonical ChatGPT backend. Account retention is experimental. See [Native reasoning retention](#native-reasoning-retention). |
| `workflowBudget?` | `{ maxConcurrentChildren?: number; maxPhysicalSends?: number; maxDistinctChildren?: number }` | `8` / `256` / `64` | Per-task fan-out ceilings: turns running at once, upstream sends per 10-minute window, and distinct subagent threads per window. Omitted fields keep the built-in value. See [Workflow limits](#workflow-limits). |
| `corsAllowOrigins?` | `string[]` | `[]` | Additional exact origins allowed by CORS. Loopback origins are always allowed. Authority-based browser extension origins such as `chrome-extension://<extension-id>` are supported; `*` is not a wildcard. Firefox and Safari regenerate the extension UUID (per install / per browser launch), so update the entry when the origin changes. |
| `dashboardTrustedProxy?` | `{ origin: string; proxyAddresses: string[]; trustHeaders?: ("x-forwarded-host" \| "x-forwarded-proto")[] }` | unset | Standalone only, opt-in: lets **Remember this device** work through one TLS-terminating reverse proxy. `origin` is one exact `https://` origin, `proxyAddresses` are the proxy's exact IP addresses (no ranges or wildcards), and `trustHeaders` reads the browser host from `X-Forwarded-Host` and/or requires `X-Forwarded-Proto: https` (default: `Host` only). Ignored on a loopback bind or a Hub. See [Remember behind a reverse proxy](/guides/web-dashboard/#remember-behind-a-reverse-proxy). |
| `apiKeys?` | `OcxApiKey[]` | `[]` | Generated `ocx_…` data-plane admission credentials on non-loopback binds. They do not authorize management APIs; management access uses the separate credential documented in the [management reference](/reference/management-api/). Dashboard-managed. |
| `storageCleanupPolicy?` | `StorageCleanupPolicy` | disabled | Opt-in archived-session cleanup policy. Never enabled implicitly. |
| `usageLedgerMaxBytes?` | `number` | unset | Opt-in ceiling in bytes for `usage.jsonl`. Absent means the request history grows without limit, which stays the default. See [usage history size](#usage-history-size). |
| `usageLedgerCompression?` | `boolean` | `false` | Compress the older part of the request history in the background. Restart required. See [compress the usage history](#compress-the-usage-history). |
| `appOwnedMemoryBudgetMb?` | `number` | `256` | Cap in MiB for evictable app-owned logs, caches, blobs, and continuation payloads. Range 64–4096; not an RSS cap. |
| `metricsExport.enabled?` | `boolean` | `false` | Enable process-local aggregate request metrics at authenticated `GET /api/metrics`. Restart required; disabled mode returns 404 and starts no exporter activity. |
| `serviceHealthRecovery.enabled?` | `boolean` | `false` | Opt-in recovery for the background service: a small sentinel process probes `/healthz` and, when the proxy stays alive but answers nothing for about a minute of back-to-back probes, terminates it so the service manager (Task Scheduler, launchd, systemd, WinSW) restarts it. Only the managed service child starts one; requests the stuck process held are not replayed. At most three recoveries per hour. Restart required. Automatic recovery requires a numeric bind address (or the default localhost/wildcard mapping); DNS bind names are not monitored. A changed recorded address or port stops monitoring. |
| `spend?` | `{ root?: { maxTokens?: number }; identity?: { maxTokens?: number }; pool?: { maxTokens?: number }; retentionDays?: number }` | unset | Durable token ceilings, off unless you write one. Each scope bounds settled spend plus in-flight reservations plus unresolved spend: `root` is one task including its whole fan-out, `identity` is one account across every task it serves, and `pool` is one provider pool. They intersect, so a request is admitted only when all three have room — which is what holds a ceiling against a client that mints a new task id per request. A reservation is the request's whole input plus its enforceable output ceiling, counted as if every cached prefix misses. Observe-only mode still journals, so every server owns the state directory's single-writer lease; an explicit sibling must use a separate `OPENCODEX_HOME`. Spend survives an ordinary process restart when its writes reached the filesystem, but the journal does not promise survival across host power loss because each append is not fsynced. Raising or removing a ceiling changes the allowance for requests started afterward; requests already running keep their starting policy. `maxTokens` must be a positive integer (0 would refuse everything), `retentionDays` is 1–365 and defaults to 7, and an unknown key in this section is rejected rather than ignored. A refusal is a local HTTP 429 carrying `x-opencodex-local-refusal: workflow_spend_exhausted`, and its message names the scope and the ceiling; no provider is contacted. With an applicable ceiling, dispatch is also refused if its token reservation cannot be booked, including full tracking capacity. Requests without an applicable ceiling remain observe-only. |
| `codexAutoStart?` | `boolean` | `true` | Let the Codex shim run `ocx ensure` before launching Codex. False makes ensure a no-op. |
| `codexShimAutoRestore?` | `boolean` | `true` | Restore an installed shim after a completed external Codex update replaces it. Environment opt-out: `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0`. |
| `codexDesktopAuthless?` | `boolean` | `false` | Opt-in authless Codex Desktop routing on a loopback bind: inject the dedicated `opencodex` provider with `requires_openai_auth = false` so Desktop opens without a ChatGPT login. Ignored on non-loopback binds. `ocx system settings --desktop-authless on`. See [Codex integration](/guides/codex-integration/#authless-codex-desktop-opt-in). |
| `codexReserveEnabled?` | `boolean` | `false` (seeded once from `codexDesktopAuthless`) | Luna Reserve compatibility, independent of the authless switch. On a loopback, non-client proxy it lets loopback-admitted Reserve requests through, and adds the `gpt-reserve` row when a `codexAccountNamespaces` selector targets the main Codex account (an empty selector map means no row, and the account picker can hide it); upstream Reserve permission is still checked on every request. Existing installs keep their previous Reserve state: until a one-time seed copies `codexDesktopAuthless` here and records `codexReserveMigration` (at the first start of this version), Reserve follows authless; afterwards an absent value means off. `ocx system settings --reserve on`. See [Luna Reserve alongside routed models](/reference/cli/providers-accounts/#luna-reserve-alongside-routed-models). |
| `codexAccountPickerEnabled?` | `boolean` | unset | Whether generated account-qualified catalog rows (`<selector>/<model>`) are advertised. Enabling it once fills an absent or empty `codexAccountNamespaces` with default selectors; `false` hides the generated rows without deleting exact routing bindings. An omitted flag keeps a non-empty hand-written selector map enabled. The Luna Reserve row is account-qualified, so it is written only when a selector targets the main Codex account; when it is suppressed, catalog sync logs the reason and the action that restores it. |
| `codexAccountNamespaces?` | `Record<string, string>` | unset | Public selector to Codex account mapping. The main login maps to the config-only sentinel `@main`; added accounts map to their account id. Normally generated by enabling `codexAccountPickerEnabled` rather than hand-authored. An empty map means no account-qualified rows exist, including the Luna Reserve row. |
| `codexClientCompaction?` | `boolean` | `false` | Opt into Codex client-side compaction on an authenticated loopback bind. Uses the dedicated `opencodex` provider identity with `requires_openai_auth = true`, preventing new routed compactions from storing OpenCodeX-owned `ocx1:` state. `codexDesktopAuthless` takes precedence when both are enabled and keeps `requires_openai_auth = false`. V2 sub-agent routing is unchanged. `ocx system settings --client-compaction on`. See [Codex integration](/guides/codex-integration/#client-side-compaction-opt-in). |
| `codexProviderDisplayName?` | `string` | `"OpenCodex Proxy"` | Label Codex shows for the injected `opencodex` provider, written as its `name` field in `config.toml` and the reference profile. Presentation only: routing resolves through the provider id `opencodex`, so a rename never moves `model_provider = "opencodex"` or the `[model_providers.opencodex]` header and cannot orphan threads already tagged with that id. Codex refuses to load a provider with no name, so there is no way to omit the field — choose a neutral label instead. A blank, over-128-character, or control-character value is ignored and the default label is written. |
| `codexMainAccountHardLock?` | `boolean` | `true` | Block new identity-matched main-account requests at their per-window threshold. Only explicit `false` opts out. See [main-account protection](/reference/cli/providers-accounts/#main-account-quota-protection). |
| `codexMainAccountHardLockThresholds?` | `{ short?: number; long?: number }` | `{ short: 98, long: 98 }` | Independent 5h and weekly/monthly thresholds; either window at its threshold blocks on its own, and a window whose own reset has passed stops blocking and requests a fresh usage reading; without a reset, a blocking observation remains until fresh evidence. Integers 80–100, with `short <= long`. Invalid persisted fields fall back to defaults and are reported in startup diagnostics and `GET /api/settings` (`mainAccountHardLock.configIssues`); the settings API rejects invalid writes before mutation. |
| `codexMainAccountHardLockFallback?` | `{ enabled?: boolean; model?: string; reasoningEffort?: string }` | off | Extended hard-lock settings: while the lock blocks and no Codex account can serve the request, qualifying native-Codex-model requests reroute to `model` with `reasoningEffort` instead of failing. `enabled: false` pauses the reroute and keeps the model. An absent section or model keeps the refusal behavior; a usable Pool account still serves first. `reasoningEffort` must be a declared effort; invalid persisted sections degrade to off and the settings API rejects invalid writes before mutation. See [main-account protection](/reference/cli/providers-accounts/#main-account-quota-protection). |
| `nativeMainRefresh?` | `"codex" \| "opencodex"` | auto | Who refreshes the native main ChatGPT login in `CODEX_HOME`. `"codex"` asks the Codex binary (app-server `getAuthStatus`, Codex 0.130.0 or newer, found through the same runtime resolution as `ocx sync`, including the ChatGPT app bundle) and never writes `auth.json`; this also works when Codex stores its login in the OS keyring. When the file is absent, native Pool and stored Direct requests consult the current Codex login, including after restart; logout and account changes take effect at the next credential lookup. Each keyring answer is authoritative for that lookup: a missing or withheld token makes that materialization unavailable, and a later answer may use even the same bearer. No permanent keyring refusal is retained; requests already holding a bearer may finish without a send-time recheck. File-backed credential behavior is unchanged. A verified account change clears the previous account's quota restrictions before selection. On the first lookup after restart, a valid saved quota record must identify a different account before old restrictions are removed. The same account keeps its restrictions, and manual pause settings remain unchanged. Account-card quota reads, startup Pool priming and idle main-quota recovery also use the owned keyring login; passive recovery preserves the traffic reauthentication quarantine. `"opencodex"` keeps OpenCodex's guarded `auth.json` writer. Unset picks `"codex"` when a supported binary is found; without one, both unset and `"codex"` fall back to the guarded writer. `ocx doctor` shows the active mode under Native main refresh. While Codex rewrites `auth.json` in place, a lookup that finds it empty or partially written uses the last complete login read for the same home and file. A missing file, a file without a ChatGPT login, an account switch, pausing or reauthenticating the main account, or a change of refresh owner ends that immediately, and an expired token still goes to the selected refresh owner. |
| `resetCreditAutoRedeem?` | `{ enabled?: boolean; leadTimeMinutes?: number }` | off | Opt-in: redeem the main Codex account's soonest-expiring reset credit `leadTimeMinutes` (1–60, default 10) before it expires. The id is taken from the pre-dispatch read: when that read still has the same valid upstream id, the consume call names it with `credit_id`, so an older unnamed credit does not block it. An id that is no longer listed is not sent. Without an id, auto-redeem still skips when an older credit could be consumed first. Every attempt re-reads the upstream credit list first and skips when the credit is gone (for example, redeemed by hand); the `redeem_request_id` and any `credit_id` are journaled separately per credit id in `$OPENCODEX_HOME/reset-credit-auto-redeem.json` before the call. An entry written before ids were stored replays unnamed and still skips when an older credit could be consumed first, so a crash replays the same idempotent request instead of spending a second credit; if a previously named credit loses its id on a later read, auto-redeem skips instead of minting a new unnamed request. Servers sharing this configuration directory coordinate reservations and settlements so one process does not replace another's request record. Logs carry a hashed account key only. |
| `syncResumeHistory?` | `boolean` | `true` | Reversible Codex App history compatibility. Original metadata is backed up and restored by `ocx stop` / `ocx restore`. |
| `spendPoolAliases?` | `Record<string, string>` | unset | Explicit historical salted pool-alias to canonical provider mappings. Keep this key at the top level, outside `spend`. See [Historical pool continuity](#historical-pool-continuity). |
| `shadowCallIntercept?` | `{ enabled?: boolean; model?: string; sourceModels?: string[]; followConversation?: Record<string, string> }` | off | Redirect recognized Codex helper/shadow calls to a chosen model while preserving the request's configured reasoning effort. The default source prefixes are `gpt-6-luna` and `gpt-5.6-luna`. The dashboard exposes one toggle per source and keeps both Terra generations (`gpt-6.1-terra` and `gpt-5.6-terra`) and the retired `gpt-5.4-mini` helper off until selected. At least one source must stay enabled; disable the main switch to stop all shadow calls. |
| `memoryModels?` | `{ extract?: { model: string; reasoningEffort?: string }; consolidation?: { model: string; reasoningEffort?: string } }` | off | Route Codex's two memory phases to a chosen model, with an optional reasoning effort per phase. See [Memory routing](#memory-routing). |
| `webSearchSidecar?` | `OcxWebSearchSidecarConfig` | on when usable | Web-search sidecar options. |
| `visionSidecar?` | `OcxVisionSidecarConfig` | on when usable | Image-description sidecar options. |
| `images?` | `OcxImagesConfig` | automatic OpenAI selection | Standalone Images relay options for Codex `image_gen`. |
| `telemetry?` | `OcxTelemetryConfig` | default-on after human disclosure | Anonymous daily usage telemetry consent state (`decision`, `decidedAt`, `noticeShownAt`). Nothing is sent until a person has seen the notice or opted in. Overridden by `OCX_TELEMETRY=0` or `DO_NOT_TRACK=1`. See [Telemetry (`telemetry`)](#telemetry-telemetry) and [Telemetry and Privacy](/guides/telemetry/). |

On Linux x64/arm64 with pidfd support, service health recovery binds termination to the proxy's
kernel process identity, so PID reuse cannot redirect it. The sentinel's watching log ends in
`(pidfd)`. Unsupported kernels or architectures retain the existing live-parent PID check and log
that fallback; other binding failures disable recovery for that proxy. macOS retains the live-parent
check, and Windows retains its process handle binding.
## Native reasoning retention

The dashboard overview exposes two independent opt-ins: retain reasoning when switching models, and retain it when switching accounts. Both default off. The same policy can be saved in `config.json`:

```jsonc
{
  "nativeReasoningRetention": {
    "modelSwitch": true,
    "accountSwitch": false
  }
}
```

This example retains reasoning `encrypted_content` on a known model switch within the same native ChatGPT destination and credential. Set `accountSwitch` to `true` only to opt into experimental cross-account forwarding. When both model and account change, both switches must be enabled. The policy applies to each actual native Combo target and pool retry; it does not grant retention to third-party or API-key destinations.

Retention means that OpenCodex may forward the carried reasoning ciphertext. Upstream acceptance and reuse depend on the destination. A detected decrypt rejection still enters the existing bounded cleanup recovery, and the rejection memo takes precedence over either switch. Response and conversation references, foreign reasoning item IDs, uploaded-file account restrictions and cache isolation follow their own ownership rules.

Native compaction items follow a separate rule on ordinary Responses turns. If OpenCodex detects a change in the serving model, provider, destination, adapter, or credential for the same replay conversation, it replaces the opaque compaction item with a note that the earlier summary is unavailable. This includes a model-only change on the same ChatGPT destination and credential, even with `modelSwitch` enabled. When the identity matches or the prior serving identity cannot be resolved, OpenCodex forwards opaque compaction items only to destinations whose capabilities permit native compaction replay, and only while no other request-wide cleanup applies. A remembered decrypt rejection and its recovery retry, an account-change cleanup that removes continuation state, and a compaction or hard-lock fallback to a destination outside the credential domain trigger the same replacement. If the item is forwarded, the destination determines what it can read from it.

Use `GET /api/native-reasoning-retention` to read the resolved booleans and `PUT` with a partial boolean object to update them. `PUT` with JSON `null` restores both defaults. Invalid fields or unknown keys are rejected; a malformed file block disables retention with a warning. Dashboard/API changes apply to subsequent requests. Local `ocx config set/unset` edits require a restart to converge the running proxy.

## Workflow limits

OpenCodex bounds how much one task may fan out. A task is the root conversation, identified by the client's `x-codex-parent-thread-id` header, together with every subagent it starts. Three count ceilings apply to each task, and requests over any of them are refused locally with HTTP 429 and an `x-opencodex-local-refusal` header naming the ceiling (`workflow_concurrency_exhausted`, `workflow_sends_exhausted` or `workflow_children_exhausted`); no provider is contacted.

If physical admission refuses a request after token reservation, its unstarted reservation is returned immediately. Started sends and other pending bookings remain accounted for. Native continuation refusals retain HTTP 429 in the request log as well as in the client error.

| Field | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `maxConcurrentChildren` | `8` | 2–64 | Turns one task may run at the same time. One slot is always reserved for the task's own conversation, so subagents may use one fewer. |
| `maxPhysicalSends` | `256` | 1–10000 | Upstream send admissions, retries included, per 10-minute window. Every physical admission checks and claims a slot atomically, so concurrent requests and retries share the same ceiling. An unused dispatch permit consumes no slot; a claimed physical start remains counted even if it later fails. |
| `maxDistinctChildren` | `64` | 1–1024 | Distinct subagent threads one task may start inside the same window. A request refused with HTTP 503 before it starts does not count. |

The defaults suit most installs. Raise them when a workflow that legitimately runs many subagents in parallel keeps hitting a ceiling; lower them to stop a runaway fan-out sooner:

```jsonc
{
  "workflowBudget": {
    "maxConcurrentChildren": 16,
    "maxPhysicalSends": 1024
  }
}
```

The **Subagents** page of the dashboard shows the effective ceilings and edits them. `GET /api/workflow-budget/settings` returns the effective values with their defaults and allowed ranges; `PUT` with a partial object updates them, and JSON `null` restores the defaults. Dashboard/API changes apply to the next request without a restart and never reset what a task has already used; `ocx budget clear --root <id>` (`POST /api/workflow-budget/clear`) forgives one task, and `ocx budget status` lists the tasks and their use. A malformed file block is ignored with a warning and the built-in ceilings stay in force. Local `ocx config set/unset` edits require a restart to converge the running proxy. The 10-minute window, the reserved interactive slot and the 512 tracked tasks are not configurable.

An idle task keeps its tracking slot while it has unexpired sends or child history, even if it has only partly used a limit. The proxy reuses only slots with no active turn, no remaining count history and no exhausted token budget. If all 512 slots must be retained, a new task receives local HTTP 429 with `workflow_tracking_exhausted` instead of resetting another task's allowance. Slots become reusable as their count windows expire; durable token ceilings remain independent. Count history is process-local and is not made persistent by this retention rule.

## Upstream transport recovery

While the canonical ChatGPT upstream WebSocket waits for the first Responses event after
sending the create frame, it watches for liveness rather than a fixed deadline. When the socket
supports protocol pings, the proxy pings it every 15 seconds. Any inbound frame — quota,
response metadata, or a pong — resets a 90-second silence clock, so a socket without ping
support still stays alive on its own frames, and only 90 seconds with nothing at all settles the request as an
HTTP 504 with an `upstream_no_response` error. A slow but alive origin therefore waits for the
client's own deadline or for `connectTimeoutMs` (default 200s for a public upstream, disabled for
a local one unless set), whichever comes first; a connect timeout that fires after the create frame
was sent settles as the same 504. A socket
that closes or errors before the first Responses event settles as an HTTP 502 with
`upstream_closed_before_response`. The proxy does not retry either status on its own: the frame
may already be executing upstream, so the client applies its own retry policy exactly as it would
when connected to the backend directly. The one exception is that 502 on a provider that opted
into `retryOnReset`, described below. Once the response has started, a later drop
surfaces inside the stream as before. `stallTimeoutSec` is unrelated to this window.

An ordinary HTTP send has a third case. When the connection dies before any response header
arrives, the proxy cannot tell whether the model already processed the request, so it refuses
to send it again and by default answers HTTP 429 with `upstream_reset_replay_refused`. Direct
`/v1/responses` answers and both Chat Completions surfaces (native and translated) type the
refusal error body `upstream_error` rather than a rate-limit class: the provider never throttled
the turn, so a rate-limit type would point client backoff at a window this proxy never observed.
The status is
deliberate: a 5xx here is an instruction to most clients, including Codex, to send the whole
turn again, which is the duplicate the refusal exists to prevent. No `Retry-After` is
attached, and the response carries `x-should-retry: false`, which the official OpenAI and
Anthropic SDKs read before their own status rules — without it those clients retry a 429 on
their own schedule and resend the turn anyway. The same replay-refusal behavior applies on
`/v1/responses` and `/v1/chat/completions`, whether the request is forwarded natively or translated.
Routed `/v1/messages` requests translate through Responses and project the same status, code, and
retry headers into an Anthropic-shaped error envelope. The proxy
performs no key rotation, account failover or same-target replay on it, nor does it record the
refusal as rate-limit or quota evidence against the credential it was holding. Tool-call side
requests such as vision and web search are replayed normally, because repeating them cannot
duplicate a turn.

The dashboard setting under Codex app → Retry ambiguous connection failures changes the live policy without restarting.

That terminal policy is the default. Set the top-level `replayRefusalRetryable` to `true`
to answer the same refusal with HTTP 502 and `x-should-retry: true` instead. This is for
clients such as Codex that retry 5xx but never 429; the upstream turn may already have run,
so the option accepts a possible duplicate inference and billing. An explicit retry veto on
that response or a completed `upstream_response_refused` always returns 429/false. Deterministic
contract errors keep their non-retryable headers. Direct config-file edits require a proxy restart; dashboard changes apply immediately.

Native ChatGPT Responses and compact HTTP requests whose serialized JSON strings are at least
1 MiB in UTF-8 use byte-buffer uploads to avoid Bun resetting a large string upload before response
headers arrive. The built-in Bun HTTP executor also encodes any other destination's string body as
UTF-8 bytes immediately before calling fetch, covering custom providers such as `openai-chat` at
any body size. This preserves the request contents and does not enable automatic retries. A
genuine connection reset still follows the replay-refusal policy above.

A native Responses provider can opt into replacing that send with
[`retryOnReset`](/reference/configuration/providers/#provider-entries-ocxproviderconfig). The same grant covers the
case where the connection survives the header and the SSE body then dies carrying only control
events, because the caller has observed nothing in either one. It also covers the canonical
ChatGPT WebSocket above: a socket that closes or errors before the first Responses event is
replaced by one HTTP send, never by a second socket. A silent socket keeps its 504, and a native
steering or injection turn is never replaced. A replacement happens only when
the request is self-contained (`store: false`, complete input, client-executed tools only, no
server-side continuation state), and one logical request gets the configured number of
replacements in total — across every recovery leg and every combo child, not one each. The
refusal returns as soon as that grant is spent, the leg has no send left, or a replacement fails
for any other reason. A request that already emitted output or a tool call keeps the refusal
regardless. A caller that cancels mid-replacement gets the cancellation, not the refusal.

For WebSocket recovery, “before the first Responses event” is stricter than “before the
first text”: even `response.created`, a tool event or a usage-bearing response closes the
replacement window. Ping/pong and quota metadata alone do not. A later socket close cannot
turn an already settled cancellation or connect/silence timeout into an HTTP retry.

`noProxy` accepts either a comma-separated string or an array. Both forms add entries without
replacing an inherited `NO_PROXY`:

```jsonc
{ "proxy": "http://proxy.corp:8080", "noProxy": "internal.example,10.0.0.0/8" }
```

```jsonc
{ "proxy": "http://proxy.corp:8080", "noProxy": ["internal.example", "10.0.0.0/8"] }
```

SOCKS5 (Clash mixed-port listeners included) belongs on `ALL_PROXY`, not `HTTP_PROXY`:

```jsonc
{ "proxy": "socks5://127.0.0.1:10808" }
```

`ocx start --socks5` writes that value; `ocx start --socks5-off` clears it.

HTTPS requests through SOCKS5 have a separate 30-second TLS handshake deadline.
A stalled handshake fails without disabling certificate verification; caller
cancellation can stop it sooner.

If an older development build changed resume-history metadata before backup support existed, run
`ocx recover-history --legacy-openai --yes` to force native-provider recovery.
It force-relabels every user-message `opencodex` row, including legitimate dedicated-provider
history; review the full-scope warning in the lifecycle reference before running it.

### Native Chat timeouts and completion

Native Chat also uses `stallTimeoutSec` while waiting for upstream output, with the same local-vs-public default: an unset budget is disabled for a local upstream and 300 s for a public one, and `0` disables it everywhere. Nonempty text, reasoning, refusal, tool updates, and finish frames renew the allowance; keepalive comments, role-only frames, and usage alone do not. Waiting for a slow client to read pauses the allowance. A stall produces `upstream_stall_timeout`: an error frame for streaming clients, or HTTP 502 for non-streaming clients. Cancellation before a terminal result returns a cancellation error instead of a successful partial answer. Buffered Chat results accept both LF and CRLF SSE framing, including multiline data.

When the OpenAI Chat adapter translates a stream to Responses, each upstream SSE comment resets the stall watchdog. This lets a provider send keepalives during long prompt processing. If the stream ends with only comments, the request still fails.

### Combo selection keepalive

A streaming `POST /v1/responses` request to a combo can wait while the combo chooses a target:
it inspects each child stream before any output, hops past zero-output failures, and can wait out a
short cooldown. If that selection takes longer than 15 seconds, OpenCodex commits an HTTP 200
`text/event-stream` head and sends a `: keepalive` comment, then another every 15 seconds until a
target is chosen, so a proxy or load balancer with an idle limit does not drop the connection. The
threshold and interval are fixed; there is no setting for them.

Committing the head commits the status. After it, the chosen target's stream follows in the same
response, and a failure of every target arrives as one `response.failed` event whose `error.code`
(and `type` and message) is the one the HTTP error would have carried, for example
`combo_unavailable`. Response headers of the chosen target, such as `Retry-After` or
`openai-model`, are not sent once the head is committed; the request log still records the
failure's original HTTP status. A selection that finishes within 15 seconds is unchanged: the
client receives the chosen target's own status and headers, and an all-targets failure keeps its
real HTTP status. Non-streaming requests, WebSocket requests, and the Chat Completions and
Anthropic Messages endpoints keep the HTTP status in every case.

## Codex quota network diagnostics

The main Codex account row may include `quotaRefresh` when a quota fetch was
attempted. This describes that fetch, not remaining quota, model access or
permission to retry. Cached reads and rows without a fetch may omit it; absence
does not mean success. A `null` quota value means unavailable, not zero quota.

To request fresh data and display only the diagnostic in PowerShell:

```powershell
$quotaReport = ocx account list openai --quota --refresh --json | ConvertFrom-Json
$quotaReport.accounts |
    ForEach-Object { if ($_.quotaRefresh) { $_.quotaRefresh } } |
    ConvertTo-Json -Depth 3
```

If no diagnostic is present, this projection produces no diagnostic object. Share
only these fields when comparing network modes, rather than the full account list.

| `quotaRefresh.status` | Meaning |
| --- | --- |
| `ok` | The fetch completed and a quota object was parsed. |
| `not_reported` | The response contained no usable quota object. |
| `http_error` | The upstream returned an HTTP failure; `httpStatus` contains its status code. |
| `timeout` | The quota fetch timed out. |
| `network_error` | The request failed before a classified HTTP response. |
| `invalid_response` | The response was not a usable quota document. |
| `internal_error` | An internal refresh step failed. |

Only `http_error` includes `httpStatus`. Other statuses do not imply HTTP 0 or an
account entitlement problem. An `http_error` may also include `code` when the provider
named a reason that only a new sign-in fixes (`token_invalidated`, `invalid_refresh_token`,
`invalid_workspace_selected`). A `token_invalidated` response indicates a revoked session;
the row then shows `needsReauth: true` with the last-known plan.

If the token endpoint rejects the stored main refresh grant, automatic requests stop retrying
that same grant even if a usage refresh succeeds. Sign in again with `codex login` to replace
the credential. The process keeps up to 64 profile-and-grant refusal records; restarting the
proxy or evicting an old record permits a fresh check. Rate-limit and server failures remain
retryable and do not retire the grant. Credentials supplied by the caller remain caller-owned.


### Which proxy path is used?

The running proxy service fetches quota. It uses its own environment, not the
interactive shell that later runs `ocx account list`. Configure the service's
proxy setting or environment, then restart it; changing variables in another
terminal does not update an already running service.

No proxy receives the requests that `ocx` commands send to OpenCodex on this machine, link tunnels
included; `NO_PROXY` does not have to list it. The exception is `ocx catalog pull` with a loopback HTTP
URL, which is refused while `HTTP_PROXY` applies to it. Requests to a remote Hub still use the proxy
that applies to its address.

An unset `proxy` leaves inherited proxy variables unchanged. An explicit HTTP(S)
proxy URL fills `HTTP_PROXY` and `HTTPS_PROXY` only where they are unset.
`"proxy": "auto"` reads Windows static WinINET or macOS static HTTP/HTTPS
settings once at startup. Existing proxy environment variables take precedence;
macOS discovery also skips inherited `ALL_PROXY`/`all_proxy`. A macOS `*.<domain>`
exception becomes `.<domain>`: `foo.local` bypasses for `*.local`, `xlocal`
does not, and the bare `local` apex also bypasses. Exact link-local CIDRs
are dropped with a warning, so link-local IP literals use the proxy. Other
unrepresentable exceptions refuse discovery without changing proxy variables.
Auto discovery does not resolve
PAC/WPAD, SOCKS-only settings or live proxy changes. Use a supported static HTTP
proxy setting or an explicit HTTP(S) proxy URL when needed.

Compare the diagnostic on the same machine and account under the two network
modes. A successful TUN test alone does not identify why the service's HTTP proxy
path failed, and does not establish a general fix.

## Connection reuse for specific upstream hosts

Some upstreams keep a connection open after they have stopped serving it. The next request reuses
that pooled socket and fails without reaching the provider. `OCX_FRESH_CONNECTION_HOSTS` names the
hosts that should never reuse a pooled connection, as an environment variable rather than a config
field, so it can be applied to one machine without editing shared configuration:

```bash
OCX_FRESH_CONNECTION_HOSTS="api.example.com, relay.example.net" ocx start
```

The value is a comma-separated list of hostnames. Matching is case-insensitive, covers each named
host and its subdomains, and ignores leading dots, so `.example.com` and `example.com` both match
`api.example.com`. Do not include a scheme, port or path. An unset or empty variable leaves the
default connection behavior unchanged.

A matching send carries `Connection: close` and is dispatched with keep-alive disabled. The
decision is made against the address actually used on the wire, so it still applies when a provider
transport rewrites the destination after credential selection. Per-request latency rises slightly
for those hosts, since each request pays a fresh TCP and TLS handshake; name only the hosts that
need it.

## TLS compatibility for specific upstream hosts

Some upstream network paths reset connections when the TLS handshake offers a hybrid
post-quantum key exchange. To try a classical-only key exchange for named hosts on the
Responses and native Chat HTTP paths, set this environment variable before starting OpenCodex:

```bash
OCX_TLS_CLASSICAL_GROUPS_HOSTS="api.example.com" ocx start
```

The value is a comma-separated list of hostnames. Matching is case-insensitive and includes
subdomains, ignoring a trailing DNS root dot; omit schemes, ports and paths. The option affects HTTPS requests to matching hosts
only and preserves certificate verification. It removes the hybrid post-quantum group for
those connections, so use it only for endpoints that need this compatibility workaround.
Unset or empty means the runtime's default TLS behavior.

A matching request using a `FetchSession` must supply its TLS settings on the request itself.
Matching requests using custom provider transports or TLS profiles are refused because their
connection security settings cannot be safely inspected. Other requests are unaffected.

## Remote access

The default `127.0.0.1` bind is loopback-only. A non-loopback address such as `0.0.0.0` or a tailnet IP requires a data-admission credential for model requests: a configured client key in `config.apiKeys` or a shared data token. Management routes `/api/*` use the independent `OPENCODEX_ADMIN_AUTH_TOKEN` or generated admin token, including on loopback. A data credential does not grant management access; never give the admin token to a model client.

You do not have to produce that token. `ocx service install` provisions one on a non-loopback bind,
in this order: `OPENCODEX_API_AUTH_TOKEN` from the installing shell, then an existing owner-only
`service-api-token` file, then 32 fresh random bytes. The result is written `0600` and the launch
wrapper (launchd plist, systemd unit, Windows wrapper) reads the file at start, so the value never
enters a service definition or argv. A foreground `ocx start` applies the same precedence —
environment, then `OCX_API_TOKEN_FILE`, then the installed `service-api-token` — so it binds a
non-loopback hostname without an exported token too.

A **management admin token** is refused in either place it can appear — the environment variable or
a reused `service-api-token` file — and the message names the remedy for that place: unset the
variable, or delete the file and run `ocx service repair`. Both checks run before the loopback
short-circuit, because the launch wrapper reads the file into `OPENCODEX_API_AUTH_TOKEN` whatever
the hostname, so an admin-token file fences the management API closed even on a loopback bind.
`ocx status` reports that state as `admin-collision (file)` on a hub.

Setting the variable yourself is still supported for an operator who wants to own the value:

```bash
export OPENCODEX_API_AUTH_TOKEN="your-secret-token"
ocx start
```

Clients should send:

```text
x-opencodex-api-key: your-secret-token
```

| Endpoint | `Authorization: Bearer` | `x-opencodex-api-key` | `x-api-key` |
| --- | --- | --- | --- |
| `/v1/responses` | accepted | accepted | not accepted |
| `/v1/chat/completions` | accepted | accepted | not accepted |
| `/v1/messages` | accepted | accepted | accepted |
| `/v1/messages/count_tokens` | accepted | accepted | accepted |
| `/v1/models` | accepted | accepted | accepted |
| `/v1/usage/windows` | accepted | accepted | not accepted |
| `/v1/key/info` | accepted | accepted | not accepted |
| `/v1/upstream-account` | not accepted | accepted | not accepted |

Usage windows require a configured key scoped to one provider and all of its models. See [Usage from a connected client](/guides/remote-hub/#usage-from-a-connected-client).

`/v1/key/info` returns the presenting key's own policy and answers only a key from `config.apiKeys`; the shared data token or a request without a key gets 401 `key_info_unauthorized`. See [Limit what a shared key may reach and spend](/reference/cli/agents/#limit-what-a-shared-key-may-reach-and-spend).

On a hub, `GET /v1/upstream-account` returns `upstreamAccountKey`, `observedAt` and `resetAt` for the Codex pool account behind the quota headers last relayed to the calling configured key, while those reset times are still ahead; otherwise it answers 404. It takes no parameters, and a linked child relays it with its link key.

Responses and Chat Completions accept a recognized data-plane credential in `x-opencodex-api-key` or, when that dedicated header is absent, empty or whitespace-only, in `Authorization: Bearer`. A nonempty dedicated header, after trimming whitespace, takes precedence even if invalid; a valid bearer does not rescue it. An unrelated bearer is not a proxy admission credential, and `x-api-key` is not accepted on these routes. Dashboard-generated `apiKeys` and the shared data token are compared in constant time; management credentials do not grant model admission.

Messages and `count_tokens` keep accepting all three admission forms for routed-client compatibility. Native
Anthropic passthrough is stricter on a non-loopback bind: proxy admission must use
`x-opencodex-api-key`, while `Authorization` and `x-api-key` are reserved for Anthropic credentials.
Any proxy admission secret placed in those provider headers is removed before forwarding.

:::caution[LAN exposure]
A `0.0.0.0` bind exposes the proxy and configured provider access to the LAN. Use it only on trusted
networks with a strong token.
:::

If `hostname` is a specific IP address, startup can fail with `address-unavailable` while a VPN is
connecting. The background service normally checks every 5 seconds during its retry wait. It retries
early once both the configured and last recorded addresses are available. A scoped IPv6 address must
return on the specified interface. If the service cannot save its retry count, it waits 15 minutes.
If the address will not return, change `hostname`. For a stale runtime record, first confirm that no
OpenCodex proxy is running for this home, then delete the two files named in the message.
The service reads both addresses once before waiting. Changing `hostname` or deleting a stale record
takes effect on the next start, after the current wait ends. To retry immediately after either change,
run `ocx service restart`.

### Local clients that cannot receive the token

A remote bind requires a credential from every caller, including local ones. That breaks a specific
case: a `codex app-server` launched by a host process that resolves the Codex entrypoint directly
(`require.resolve('@openai/codex/bin/codex.js')`) never passes through the generated `codex` shim,
so it never inherits `OPENCODEX_API_AUTH_TOKEN` and every model call fails with `401` before a
stream opens.

`unauthenticatedLoopbackListener` opens a second listener bound to `127.0.0.1` that admits without a
credential. The main listener is untouched — remote callers still need the token.

```json
{
  "hostname": "0.0.0.0",
  "port": 10100,
  "unauthenticatedLoopbackListener": { "enabled": true, "port": 10200 }
}
```

`ocx sync` then writes `base_url = "http://127.0.0.1:10200/v1"` into the managed Codex provider block
and omits the auth header, so a directly spawned app-server works without any credential plumbing.

When you set `port`, it must differ from the proxy port. It is never OS-assigned: an ephemeral port
would change across restarts while already-running app-servers kept the previous `base_url`.

Omitting `port` selects the **companion** form — the listener binds the proxy port on `127.0.0.1`:

```json
{
  "hostname": "100.76.170.81",
  "port": 10100,
  "unauthenticatedLoopbackListener": { "enabled": true }
}
```

Remote clients dial `100.76.170.81:10100` with a credential; local processes dial
`127.0.0.1:10100` without one. That is the address every local integration already writes, so
`ocx claude`, Claude Desktop, Cursor and the system-env injection keep working on a host whose
public bind they cannot reach. The companion form is accepted only when `hostname` is a specific
non-loopback, non-wildcard address: on `127.0.0.1`, `localhost` or `0.0.0.0` the public listener
already holds that loopback address, so OpenCodex refuses the pair at write time and at startup
rather than failing the second bind. On those binds you do not need the listener at all — a
loopback bind already admits local callers.

With a `port` set, the local integrations follow the listener: `ocx claude`, the `system-env`
injection, the Claude Desktop profile, the Cursor gateway value and the routed vision helper all
write `http://127.0.0.1:<listener port>`, the same port `ocx sync` writes into Codex. In the
companion form those same integrations keep writing the proxy port, which is where the companion
socket is.

**Restart the proxy after changing this field, in either form.** The sockets are bound once at
startup and the exported client values are written from the resolved port, so a running proxy keeps
its previous answer — on a ported listener that is the difference between a served request and a
`404` from the listener.

On a `runtimeRole: "hub"`, this field is also the gate on whether the hub rewrites **its own** local
client configuration. With the listener off, `ocx sync`, `ocx ensure` and `ocx restore back` skip the
hub's own Codex/Grok/Claude writes and say so, naming
`unauthenticatedLoopbackListener` rather than the `clientIntegrations` toggle.

The listener serves only `POST /v1/responses`, its WebSocket upgrade, `POST /v1/responses/compact`,
`POST /v1/messages` (the Anthropic wire Claude Code and Claude Desktop speak),
`POST /v1/chat/completions` (the OpenAI chat wire Cursor and the vision helper speak),
`POST /v1/alpha/search` (the native Codex web-search relay), `GET /v1/models`, and the realtime
voice surface: the standalone WebSocket upgrades, WebRTC call creation (`POST /v1/live`,
`POST /v1/realtime/calls`), and the keyed sideband join upgrades (`/v1/live/{callId}`,
`/v1/realtime/calls/{callId}`, `/v1/realtime?call_id=`). Everything else, including `/api/*`,
`/healthz`, `/readyz` and the dashboard, returns `404` — local management reads such as
`ocx claude`'s discovery call go to the authenticated management surface with a management
credential, never here.

:::danger[This is an unauthenticated surface]
Every process on the machine can use this listener. It spends account quota and paid provider
credentials, and it can exhaust the shared turn capacity that authenticated remote clients depend
on. Do not enable it on a shared or multi-tenant host.

Binding to `127.0.0.1` means the kernel refuses remote connections, but it does not stop a browser:
a page you visit can make your browser connect to `127.0.0.1`. The listener therefore applies the
same `Host` and `Origin` checks as an ordinary loopback bind. Off by default.
:::

### SSH port forwarding

Remote use does not require a remote bind. Keep loopback and forward it:

```bash
ssh -L 20100:localhost:10100 you@remote
```

Any local port works. Requests whose Host resolves to `localhost`, `127.0.0.1`, or `::1` remain
loopback regardless of port, so `http://localhost:20100/v1` works. Set that base URL in the client;
`ocx` writes only the default local `127.0.0.1` address into managed client config.

Provider OAuth callbacks listen on a fixed remote port. Log in on the remote machine or forward that
port too:

```bash
ssh -L 20100:localhost:10100 -L 1455:localhost:1455 you@remote
```

If a registered callback port is already in use and the login surface offers manual input, OpenCodex
keeps the registered redirect URI and still returns the provider authorization URL. Complete the
provider login, then paste the final redirect URL from the browser address bar or the authorization
code into OpenCodex. The pending flow preserves state and PKCE validation. Callers without manual
input still fail closed.

:::caution[Forwarded loopback is unauthenticated]
Plain `ssh -L` listens on your local loopback and is safe for the default unauthenticated bind. Do not
use `ssh -g -L`, broad container publishing, or forwarding modes that expose the client side on
`0.0.0.0`. Bind explicitly with `ssh -L 127.0.0.1:20100:localhost:10100` when unsure.
:::

## Account email masking (`privacy`)

Stored account emails are masked by default wherever they leave the proxy — the dashboard account lists,
`GET /api/codex-auth/accounts`, `GET /api/oauth/status`, and the `ocx status` logins section all
show `p***n@example.com` rather than the address on file.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `privacy.maskEmails?` | `boolean` | `true` | Set to `false` to reveal stored account emails in projected email fields. Absent, `true`, and any malformed value keep masking, so only a deliberate `false` reveals an address. |

Dashboard labels for OAuth accounts (Claude, Grok, Kiro, and the other OAuth providers) follow this
flag: masked by default, the stored email when it is `false`. An account alias takes precedence over
the email label. The active account uses the same label in Overview, the reset and coupon dialogs,
and the remove confirmation. The desktop tray surfaces keep showing the masked form either way.

Turn it off when you run many accounts on a machine you control and cannot tell them apart from
masked forms. Read the flag as a disclosure decision rather than a display preference: management
is not always loopback, so on a hub configured with `remoteGui` an unmasked address reaches every
management principal that can reach the hub, not only someone sitting at the machine. The flag
moves only the email field — tokens, refresh tokens, and account identifiers stay redacted either
way.

```json
{ "privacy": { "maskEmails": false } }
```

`ocx config set privacy.maskEmails false` fails with `config parent path not found` until the
block exists, because `config set` walks into existing objects and never creates them. Write the
whole object instead — `ocx config set privacy '{"maskEmails":false}'` — or add the block to
`config.json` by hand.

## Telemetry (`telemetry`)

Anonymous daily usage telemetry defaults to on only after a person has seen the disclosure notice
(in the GUI popup or an interactive terminal prompt). The `telemetry` block in `config.json` records
that consent state:

```json
{
  "telemetry": {
    "decision": "accepted",
    "decidedAt": "2026-11-07T09:00:00.000Z",
    "noticeShownAt": "2026-11-07T09:00:00.000Z"
  }
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `telemetry.decision?` | `"accepted" \| "declined"` | unset (undecided) | Explicit user choice. `"declined"` disables telemetry and deletes `<OPENCODEX_HOME>/telemetry-id.json`; `"accepted"` enables daily reports. |
| `telemetry.decidedAt?` | `string` (ISO 8601) | unset | UTC timestamp when `decision` was recorded. Only completed UTC calendar days strictly after the UTC day of `decidedAt ?? noticeShownAt` (`day > formatUtcDay(decidedAt ?? noticeShownAt)`) are ever sent; the consent/disclosure day itself and earlier days are never backfilled. |
| `telemetry.noticeShownAt?` | `string` (ISO 8601) | unset | UTC timestamp when a human saw the disclosure in the web dashboard or an interactive terminal. When `decision` is unset, telemetry sends only if `noticeShownAt` is set (`default-on`); without it the proxy remains in `awaiting-notice`. |

The collector endpoint (`https://telemetry.opencodex.me/v1/events`) is a code constant and cannot
be configured in `config.json`.

Two environment variables override `config.json` and disable telemetry immediately without modifying
saved `config.json` (observing either opt-out at proxy startup or on a scheduler tick also persists
`ineligibleThroughDay` set to today's UTC day in `<OPENCODEX_HOME>/telemetry-state.json` and deletes
`<OPENCODEX_HOME>/telemetry-id.json`, so opt-out days are never backfilled and a fresh ID is minted
if the variable is later removed):

- `OCX_TELEMETRY=0` (also accepts `false`, `off`, or `no`, case-insensitive)
- `DO_NOT_TRACK=1` (also accepts `true` or `yes`, case-insensitive)

`ocx config set telemetry` and `ocx config unset telemetry` are refused for all callers, and `ocx config import` ignores any imported `telemetry` block for every caller and preserves persisted `telemetry` state unchanged. Use `ocx telemetry enable` (requires an interactive human TTY; prints the disclosure block and confirmation prompt, or exits non-zero with `agent_consent_required` / `tty_required`), `ocx telemetry disable`, `ocx telemetry status [--json]`, or the dashboard **Proxy details** toggle instead. See [Telemetry and Privacy](/guides/telemetry/) for the full payload schema and retention policy.

## Child process recovery

When the proxy restarts after a crash, it checks for SSH tunnels and CLI or ACP processes
left by an earlier server in the same OpenCodex home. It stops a process only after verifying
its identity. If it cannot confirm that all of them have exited, it suspends new managed launches.
Each later launch attempt checks again. Launches resume without a restart once every process recorded in
`owned-processes.json` is confirmed to have exited. The proxy can confirm this only for processes that
an earlier server recorded in the same home and PID namespace.

If launches stay suspended, check `owned-processes.json` and the processes it lists:

- If the proxy could not read that file, the cleanup itself failed, or it could not record a new
  process, fix the cause and restart it.
- If the file has a record that did not come from an earlier server in this home and PID namespace,
  waiting does not clear it and a restart may not either. Verify every entry and move the file as
  described [below](#after-replacing-a-container-or-rolling-back).

If your filesystem cannot lock the home, the proxy still launches managed children and
tracks them in a separate `owned-processes-<digest>.json` file for each server. It skips
automatic recovery of those processes. After a crash, check for leftover processes manually.

To skip automatic cleanup, set `OPENCODEX_DISABLE_ORPHAN_CLEANUP=1` in the server environment
before starting the proxy. Child tracking and normal shutdown stay active. Unset the variable
and restart to resume cleanup.

### After replacing a container or rolling back

If you reuse a home in a new PID namespace, the new server cannot tell whether the old
processes have exited. Restarting alone will not clear the launch block.

1. Stop every server using that home and pause automatic restarts.
2. On the original host or through its container manager, verify that every recorded owner
   and child has exited. Confirm the remote SSH forwards have closed. Never stop a process
   based only on a matching PID in the new container.
3. Only after verifying every entry, move `owned-processes.json` to a private backup location
   outside the home. Start one server and check the links. If you cannot verify an entry,
   leave the file in place.

Before rolling back to a version that uses per-link PID files, verify child exit and closed
forwards **before starting the older version**. It cannot see tunnels in the new registry.

## Storage cleanup

`storageCleanupPolicy` is disabled by default. When enabled, it runs on `startup`, `daily`, `weekly`,
or `manual` after archived bytes exceed `trigger.archivedBytesOver`. It selects oldest archives toward
either `target.reduceToBytes` or `target.removeOldestPercent`. `mode` defaults to `quarantine`; use
`permanent` only as an explicit destructive choice. The policy persists `lastRun` and `nextRun`.
Configure it on the Storage page or with `GET`/`PUT /api/storage/cleanup-policy`; trigger a manual run
with `POST /api/storage/cleanup-policy/run`.

## Usage history size

`usageLedgerMaxBytes` is unset by default, and unset means the request history in `usage.jsonl`
grows without limit. Nothing deletes history you did not ask to have deleted.

Set it to a byte ceiling and the proxy trims the file after an append crosses it, keeping the
newest whole rows and dropping the oldest. It trims a little below the ceiling rather than exactly
to it, so the next append does not immediately re-cross the line. The minimum accepted value is
1 MiB; a smaller number, or one that is not a safe integer, leaves the limit off rather than
failing the configuration.

Rows are copied byte for byte and never rewritten, so every field survives a trim — including
fields a newer build wrote that an older one does not understand. The replacement is refused
outright if anything appended to the ledger while it ran, so a request logged during a trim is
never lost; the next append tries again. Trimming also refreshes what the dashboard shows, so
`/api/logs` stops serving rows the ledger no longer has.

There is no dashboard control for this yet; set it in `config.json` or with
`ocx config set usageLedgerMaxBytes <bytes>`.

## Compress the usage history

```bash
ocx config set usageLedgerCompression true
ocx restart
```

This is off by default. When it is on, OpenCodex moves the older part of `usage.jsonl` into
compressed files in `usage-segments/`, next to `usage.jsonl` (`~/.opencodex/`, or the folder that
`OPENCODEX_HOME` names). The newest rows, up to about 256 MB, stay in `usage.jsonl`. Logs, usage
totals and request history show the same rows as before. After a crash, a few rows can be missing
there until the next background run has put them back. The status command shows how many bytes wait.

The work runs in the background at low speed. A plain file is deleted only after its compressed
copy was written to the disk, read back and compared, and not before an hour has passed. Until
then both copies need space. If a check fails, the plain file stays.

```bash
ocx storage ledger status    # size, saved space, and why nothing is saved if a check fails
ocx storage ledger print     # every row as plain JSON lines, for scripts
ocx storage ledger restore   # shows what a restore would do and changes nothing
```

To put everything back into one plain `usage.jsonl`, run `ocx stop` and then
`ocx storage ledger restore --yes`.

- **Before you go back to an older version**, turn the setting off, run `ocx stop` and then
  `ocx storage ledger restore --yes`. An older version reads only `usage.jsonl`, so it would
  show only the newest rows. Nothing is deleted, and a newer version shows everything again.
  The restore command also stops while an `ocx batch` is running, because it may still write to the
  history. Add `--ignore-running` if that command uses another folder.
- **Two installs on one home**: compression waits while an install that cannot read the compressed
  files has served this home in the last 30 days. The status command names it.
- **Other programs that write to `usage.jsonl`** can lose rows. OpenCodex itself opens the file for
  each row and closes it again. A program that keeps `usage.jsonl` open for writing may still write
  to the old file when OpenCodex deletes it, both when compressing and during the restore command.
  Do not turn compression on while you use such a program. If it is already on, stop the program,
  turn compression off with `ocx config set usageLedgerCompression false`, run `ocx stop` and then
  `ocx storage ledger restore --yes`. Without the restore, OpenCodex still finishes a file that is
  already waiting to be compressed.
- **A program that is stopped in the middle of writing a row** can lose that one row. If OpenCodex
  moves late rows from an old file to `usage.jsonl` at that moment, the row can no longer be read,
  and there is no message. OpenCodex writes each row in one step, so this needs a full disk, a
  program that is stopped at exactly that point, or another tool that writes a row in pieces.
- **On a full disk**, two rare cases can cost another program a row while OpenCodex moves late rows,
  without a message. A line feed from OpenCodex can land inside a row that the other program is still
  writing, and that row can no longer be read. And if a write stores a part and then reports an error,
  OpenCodex can remove the first few characters of the other program's row. We have seen the second
  case only in a simulation, and do not know whether a real disk does this.
- **Disks without hard links**, for example exFAT, cannot be restored safely, so compression does not
  start there. The status command says so.
- **On Windows**, a program that opens `usage.jsonl` and does not let others rename it keeps
  compression from starting. OpenCodex tries again every minute for ten minutes, and then once a day
  or after a restart. Nothing is lost, but `usage.jsonl` keeps growing. The status command says why.
  Close that program and run `ocx restart`.
- **Backups** need both `usage.jsonl` and `usage-segments/` from the same moment. A run between two
  copies moves rows from one to the other, and the backup can then lack them. Run `ocx stop` and end
  every `ocx batch` first, or use a snapshot of the whole disk.
- **Scripts** that read `usage.jsonl` directly see only the newest rows. Use
  `ocx storage ledger print`, or `zstd -dc` for a single file. If a crash left rows in an old file,
  `print` stops with an error until OpenCodex has put them back.
- **With `usageLedgerMaxBytes`**, the limit still counts the size before compression. Whole old
  files are removed, so slightly more history than the limit asks for can stay. This goes on if
  you turn compression off, until you run the restore command. While compression fails, for example
  on a full disk, the newest part of the history cannot be removed and grows far beyond the limit.
  The status command says why. Fix that, or restore the history.

## Catalog auto-refresh (`catalogAutoRefresh`)

Provider model discovery is enabled by default when OpenCodex manages your local Codex client,
runs as a hub, or is a standalone instance whose Codex integration is turned off. The section or
`enabled` may be absent. Refresh runs every 60 minutes, with one initial refresh about three minutes
after startup. A standalone instance in that last group refreshes its OpenCodex provider roster
through the same path as `/api/models`. It never starts Codex or refreshes a Codex sign-in, and it
never writes to or creates `CODEX_HOME`. When a combo needs native models, it can read existing model
metadata from `CODEX_HOME` and check which stored Codex account a cached model list belongs to.
Explicit `"enabled": true` updates the local Codex catalog as well.
A hub without a managed local client discovers native models using
its stored ChatGPT Pool accounts, without reading the host's native Codex login, probing its runtime,
or writing its local client catalog/config by default. Hub catalog downloads include discovered models
without writing the host catalog, so connected clients receive them on their next sync. When their
Codex integration is off, instances beside another live proxy and connected clients do nothing unless
you set `"enabled": true`.

Catalog downloads still require an existing persisted catalog; without one, the endpoint returns 404. Automatic discovery does not bootstrap a complete client catalog.

```json
{
  "catalogAutoRefresh": { "enabled": true, "intervalMinutes": 60 }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` to disable automatic refresh. |
| `intervalMinutes` | `60` | Refresh cadence; positive values below 15 are clamped to 15. `0` disables refresh. |

For a managed local client, each refresh observes the selected Codex runtime's bundled catalog, then warms authenticated
Codex model rosters before converging the served list. Source failures use existing evidence
and retry on a later tick. Cadence and enablement edits take effect on a subsequent tick.

A native OpenAI model that your ChatGPT account's Codex roster lists, but that this OpenCodex
release does not know yet, is added with the metadata upstream publishes for it (name,
reasoning levels, context window). OpenCodex remembers such models in
`discovered-native-models.json` in its home directory and forgets one that has not been seen
for 14 days. A later release that ships the model takes over its row.

Running Codex sessions retain an in-memory model list. When the served set changes while
Codex app-servers are running, the proxy logs a restart hint and records `reloadRequired`
in its auto-refresh status. Run `ocx sync --restart-codex` when ready to restart those sessions.
Automatic refresh never restarts them.

When you save model or provider changes that refresh the catalog through the dashboard or management API,
OpenCodex schedules a client update about half a second after the last save. This works even if the Codex
catalog stays the same or `catalogAutoRefresh` is off.

Scheduled refreshes update client integrations only when they change the local Codex catalog. With
the Codex integration turned off, the default refresh of a standalone instance or a hub leaves client
settings as they are. To update them, run `ocx system sync` while the proxy is running. It updates
every client whose integration is turned on and leaves Codex files unchanged. You can also set
`"enabled": true`.

Both kinds of automatic updates refresh only integrations OpenCodex has already written: an existing Grok Build block, the Claude Desktop gateway profile it
applied (only while that profile is still selected and unedited, keeping its static, hybrid or
discovery mode), and the owned blocks of file integrations such as OpenCode, Kilo, Pi, omo and
Aside. It never connects a client for the first time, skips Gentle Shell and Cline (stop Cline and
run `ocx sync` instead), and skips local clients on a hub without the loopback listener. A
client it could not refresh is counted in the proxy log; `ocx sync` retries it.

## Quota-reset notifications (`quotaResetNotify`)

Off by default. When the section is absent, no detection runs, no timer starts, and no state
file is written.

Enable it to be told when a usage window resets — both the scheduled rollover you can predict
and an out-of-band reset you cannot:

```json
{
  "quotaResetNotify": {
    "enabled": true,
    "webhookUrl": "https://hooks.slack.com/services/...",
    "kinds": ["scheduled", "surprise"],
    "pollSeconds": 900
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Master switch. Also requires at least one sink, below. |
| `kinds` | both | `scheduled` (the deadline passed) or `surprise` (quota returned early). |
| `pollSeconds` | `900` | Idle poll interval; floor 600. `0` observes live traffic only. |
| `webhookUrl` | — | `https` POST target for the event JSON. Treated as a secret. |
| `allowPrivateNetwork` | `false` | Permit a loopback or private-network webhook target. |
| `timeoutMs` | `5000` | Webhook timeout. |
| `command` | — | Argv array run with the event JSON on stdin. |

`enabled: true` with neither `webhookUrl` nor `command` resolves to off: an enabled subsystem
with nowhere to deliver is a misconfiguration, not a half-on state.

The floor is 600 seconds because a faster poll cannot see anything new: observation is bounded
by the 10-minute per-account cache, so a shorter interval only adds load to a quota endpoint
that rate-limits. A configured value is adopted on the next tick without a restart.

Set `pollSeconds` to `0` only if you accept that a reset happening while the proxy is idle is
noticed on the next request rather than when it happens. The poll exists because the overnight
case is the one worth knowing about.

### The delivered event

```json
{
  "type": "quota_reset",
  "kind": "surprise",
  "scope": "codex",
  "accountTag": "k3f9x2ab",
  "window": "weekly",
  "percentBefore": 96,
  "percentAfter": 4,
  "previousResetAt": 1772000000000,
  "resetAt": 1772400000000,
  "detectedAt": 1771900000000
}
```

`accountTag` is a per-install salted hash, not an account identifier: it distinguishes your
accounts from each other without telling the receiver who they are. No email, token, path, or
URL is ever included.

`detectedAt` is when the proxy NOTICED, not when the reset happened. Observation is bounded by
the 5-minute provider cache and the 10-minute per-account cache, so the reset instant can only
be bracketed between two observations.

### Security notes

`webhookUrl` is a credential — for Slack and Discord, holding the URL is sufficient to post —
so it is redacted by `ocx config show` and excluded from `ocx config export`.

A webhook target that resolves to a private or loopback address is refused unless you set
`allowPrivateNetwork: true`. The proxy can reach hosts your browser cannot, including cloud
metadata endpoints, so the default assumes an external receiver.

`webhookUrl` must use `https`. The payload and the URL itself are both sensitive, and an
`http` target would put them in cleartext; an `http` value is rejected when the config is
written rather than downgraded silently.

A redirect is refused rather than followed. The destination check above validates the URL you
configured, so following a `3xx` would deliver the payload somewhere unvalidated — a public
endpoint could bounce the POST to loopback or a metadata address. Configure the final URL
directly; a redirected delivery reports `blocked-destination`.

`command` is an argv array and is never passed through a shell, so its values cannot become a
shell-injection surface. Delivery is attempted once; there is no retry.

Read recent detections with `ocx provider resets` or `GET /api/quota-resets`.

## API surfaces (`apiSurfaces`)

Responses (`/v1/responses`) and Chat Completions (`/v1/chat/completions`) are always served.
The Messages API (`/v1/messages` and `/v1/messages/count_tokens`) and the Gemini API each have their own switch.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `apiSurfaces.messages.enabled?` | `boolean` | inherit | `true` serves the Messages API, `false` refuses both routes with 403. Unset inherits `claudeCode.enabled`, so a Claude integration that is off also closes Messages. |
| `apiSurfaces.gemini.enabled?` | `boolean` | `true` | `false` refuses Gemini discovery, model actions and Interactions with 403. This includes Gemini-compatible routes under both `/v1beta` and `/v1`. |

A malformed `apiSurfaces` object closes both switchable APIs. A malformed surface entry or
non-boolean `enabled` closes that API.

The dashboard lists each API and its setting source under **Gateway endpoints**. The Gemini
switch saves only `apiSurfaces.gemini.enabled`. Eligible requests use the independently
configured [Antigravity passthrough](/reference/proxy-formats/#native-gemini-with-antigravity).
Turning Messages off writes `apiSurfaces.messages.enabled: false` **and** `claudeCode.enabled: false` in the
same save, so a proxy version older than this setting, which only reads `claudeCode.enabled`,
keeps the endpoint closed after a downgrade. Turning it on writes only
`apiSurfaces.messages.enabled: true`; an older version then still follows
`claudeCode.enabled` and may keep Messages closed, which is the safe direction.

## Protocol paths (`protocols`)

How a Chat Completions or Messages request may reach a provider. Every value defaults to the
behavior before these keys existed; see [Protocol paths](/guides/protocol-paths/) for the delivery
modes, the preview, and the per-request trace.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `protocols.unrepresentable?` | `"legacy" \| "reject"` | `"legacy"` | `legacy` sends a request whose path drops a feature and records the loss in the trace. `reject` refuses it with HTTP 400 before any send, naming only the feature keys. |
| `protocols.forcedToolChoice?` | `"refuse" \| "auto"` | not set | For Claude models that reject a forced `tool_choice`, when the choice forces a tool the client runs. `refuse` answers HTTP 400 before any send; `auto` sends `auto` instead and records it in the trace. Not set refuses, except for OpenCode 1.x. See [Forced tool choice on Claude models](/guides/protocol-paths/#forced-tool-choice-on-claude-models). |
| `protocols.rollout.nativeChatCombos?` | `boolean` | `false` | Send an eligible Chat candidate inside a combo natively from its own copy of the client body. |
| `protocols.rollout.managedMessagesNative?` | `boolean` | `false` | Send Messages natively to an eligible direct Anthropic provider or a key-auth Anthropic-compatible or first-party Anthropic child in a strict failover combo without a default effort. Other combo strategies, policy routes and bridge-only rewrites retain the bridge. |
| `protocols.rollout.managedMessagesNativeOAuth?` | `boolean` | `false` | Native Messages for the `anthropic` OAuth provider on `api.anthropic.com`, including stored account pools. Requires `managedMessagesNative`. For the settled `anthropic` provider, an enabled pool supplies true for absent native flags when `anthropicAccountPool.nativeMessages` is absent or true. Explicit false/malformed flags and a false/malformed pool preference remain off. Other providers and pool-off keep explicit rollout behavior. Eligible pooled requests retain shared selection, affinity and bounded pre-output recovery. Recognized JSON-string `metadata.user_id` account UUIDs are aligned with the serving OAuth credential; device and session fields are preserved. |
| `protocols.rollout.directEncoders?` | `boolean` | `false` | Encode Chat and Messages answers from a non-Responses upstream directly from adapter events. |
| `protocols.rollout.antigravityDirect?` | `boolean` | `true` | Send a Chat or Messages request to a single Google Antigravity route without the internal Responses body in either direction. Request settings still pass through the usual policies, and a request the lane cannot carry uses the bridge. Set `false` to turn it off. |
| `protocols.rollout.shadowPlan?` | `boolean` | `false` | Compare each Chat or Messages request's path with the plan a preview predicts and mark a disagreement as `planMismatch` on its log row. Sends nothing extra. |

Malformed protocol blocks retain a conservative disabled native policy when loaded from disk.
Valid absent native flags may inherit eligible Anthropic pool defaults; explicit false or malformed
flags stay off. Validated writes reject malformed input.

```json
{
  "protocols": {
    "unrepresentable": "legacy",
    "rollout": { "shadowPlan": true }
  }
}
```

`ocx api policy` shows the resolved values and changes them through the running proxy
(`--unrepresentable <legacy|reject>`, `--forced-tool-choice <default|refuse|auto>`, `--rollout <switch>=<on|off>`, `--messages <on|off>` and `--gemini <on|off>` for
[`apiSurfaces`](#api-surfaces-apisurfaces)). It writes only when a setting flag is given. The
dashboard's API page and `PATCH /api/protocols/settings` use the same validation.

## Claude Code (`claudeCode`)

These settings govern `/v1/messages`, `/v1/messages/count_tokens`, the `ocx claude` launcher, and the Claude dashboard page. Whether the Messages API is served at all is decided by [`apiSurfaces`](#api-surfaces-apisurfaces), which inherits `claudeCode.enabled` while unset.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `claudeCode.bodyStallSec?` | `number` | `90` | Native-passthrough body inactivity budget in seconds while a read is pending. Incoming bytes refresh the streaming deadline even when the next SSE event is incomplete. Minimum 1. Exactly `0` disables. |
| `claudeCode.bodyMaxBytes?` | `number` | `67108864` | Cumulative native-passthrough body cap for streamed and buffered responses. Exactly `0` disables. |
| `claudeCode.compatibility?` | `"shadow" \| "enforce"` | unset | Optional compatibility admission for translated `/v1/messages` requests. `shadow` records unsupported features and continues; `enforce` returns an Anthropic-shaped 400 before inference. Native Anthropic passthrough remains unchanged. |
| `claudeCode.authMode?` | `"proxy" \| "subscription"` | auto | How launch handles `ANTHROPIC_AUTH_TOKEN`. Auto detects auth each launch; an explicit value is never overridden. |
| `claudeCode.authModeMigratedAt?` | `string` | unset | Internal one-time upgrade marker. Do not set manually. |
| `claudeCode.classifierModel?` | `string` | unset | Explicit target for Claude Code Auto Mode classifier turns (Stage 2 full verdicts, and Stage 1 when `classifierStage1` is unset), as a qualified `provider/model` (for example `RelayA/claude-opus-5`). Auto Mode sends bare safety checks with no provider, so without this they fall through to `defaultProvider` — which may not speak Anthropic at all. Nothing is inferred automatically: only a target you declare here is used. |
| `claudeCode.classifierFallbacks?` | `string[]` | unset | Ordered classifier targets used when `classifierModel` is not set. Same qualified `provider/model` form; the first usable entry wins. |
| `claudeCode.classifierStage1?` | `string` | unset | Optional Stage-1 fast-screen target for Auto Mode security checks (tool-free security-monitor requests with `stop_sequences: ["</block>"]` and `max_tokens < 8192`). Accepts a qualified `provider/model` or `"native"` to pass Stage 1 straight through to Anthropic even when `modelMap` or `classifierModel` reroutes other models. |
| `claudeCode.classifierEffort?` | `"none" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | unset | Optional thinking/reasoning effort override for Stage-2 / default classifier turns. `"none"` disables thinking; other levels set `output_config.effort`. Never inherited by Stage 1. |
| `claudeCode.classifierStage1Effort?` | `"none" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | unset | Optional thinking/reasoning effort override for Stage-1 fast-screen classifier turns only. |
| `claudeCode.desktopModelVisibility?` | `{ mode: "include" \| "exclude"; routes: string[] }` | unset | Which `provider/model` routes the Claude Desktop gateway list carries. `include` lists only `routes` (new models stay hidden); `exclude` lists all but `routes` (new models appear). Unset lists every available model. If the selection leaves no available models, the writer falls back to every available model, including normally hidden routes; update the selection to narrow it again. Affects only Claude Desktop's static and hybrid lists; set it from **Route → Claude Desktop**. |
| `claudeCode.subagentEffort?` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "persistent"` | inherit | Effort written to generated `~/.claude/agents/ocx-*.md`; separate from Codex guidance and proxy caps. `persistent` selects Codex Persistent on routes that support it and the top standard effort elsewhere; it is written only to the proxy directive because Claude Code has no such level. Native Claude subagents using Anthropic passthrough retain the client’s thinking settings instead of this fallback. Restart through `ocx claude` to regenerate. |

The compatibility policy applies to Claude Code, Desktop and other clients using translated
Messages, including `?beta=true` and non-streaming requests. Every translated target uses the
same conservative policy, including Anthropic and native Responses adapters. It rejects
document content, thinking/redacted-thinking replay, hosted search and execution tools,
tool-search references, active deferred loading, strict tools, non-default caller modes,
structured-output formats, explicit service-tier intent, MCP connector features, context
management, containers, inference placement and unsupported protocol fields or blocks.

Unset preserves legacy translation. Cache hints, tool input examples and ordinary
thinking/effort settings are deliberately admitted with possible degradation: this setting
does not guarantee cache breakpoints or TTL, retained examples, exact thinking budgets or
lossless translation. Beta headers alone are not validated for feature support. Shadow
evidence contains only fixed protocol codes and derived reasons, retained in request logs
and `usage.jsonl` and restored on restart. An invalid non-unset mode returns a fixed 503
configuration error on translated Messages. Configure the value in `config.json` and
restart the proxy to load it; there is no dedicated GUI setter. Count-tokens and direct
Responses/Chat APIs are outside this policy; successful token counting does not imply
Messages admission. This setting does not add a global authorization boundary.

Auto auth selects subscription when stored Claude auth is found, proxy when none is found, and
subscription with a warning when detection is inconclusive. See
[Claude Code auth mode](/guides/claude-code/#auth-mode).

## Retained requests after compaction

For translated providers and routed Responses gateways, OpenCodex automatically frames
plain-text user requests before the latest readable Codex checkpoint as historical context.
The same framing applies to external tasks the client replays as standalone inputs before that checkpoint.
Requests the checkpoint reports as completed should not be repeated. Retained details remain
available for unfinished work within its existing authorization. Later user input takes priority,
including pauses, cancellations and changes of scope. A checkpoint grants no new permission.

This is enabled by default and needs no setting. Original request text, content blocks and canonical
thread/replay history are preserved. Native OpenAI Responses passthrough, context wrappers,
images/files, assistant messages and paired tool results keep their usual handling. Framing applies
to readable portable checkpoints and to plaintext checkpoints beginning with Codex's summary prefix.
Decoded OpenCodex checkpoints retain their existing continuation guidance.
A routed summary request (Codex `compaction_trigger`) gets the same historical framing as the
ordinary request before it. After a decoded OpenCodex checkpoint, the Anthropic Messages
and OpenAI Chat Completions routes repeat the ordinary request's continuation guidance to
preserve the prompt prefix. The appended prompt still asks the model to summarize the
conversation without continuing the task. Client-side
summarizer turns using Codex's standard compaction prompt bypass framing. Framing is a prompt
instruction, so model behavior can vary.

## Compaction routing

In **Dashboard → Overview → Compaction routing**, choose a model, which triggers it applies to,
an optional reasoning effort, and whether the override covers all source models or only selected
sources. For selected sources, check individual models or provider-wide `provider/*` entries,
then click **Save**. Select **Use conversation model** and save to remove the override. Changes
apply to the next compaction request without restarting the proxy.

To customize only the summaries OpenCodex generates, fill in **Additional summary instructions** or
set the top-level `compactionAdditionalInstructions` string in `config.json` (up to 8,192 characters).
**Show built-in compaction prompts** displays the actual standard prompt and the separate
cache-preserving Anthropic variant. These prompts apply only when OpenCodex generates the summary,
whether compaction is automatic or manual and whether or not a model override is set. Native
compaction and client-authored local checkpoint prompts are not changed. Leaving this field blank or whitespace-only
keeps the original prompt exactly. Additional instructions are sent to the summarizing provider, so
do not include secrets.

Set `compactionRouting` in OpenCodex `config.json` to override the model Codex's compaction
requests use. The setting is disabled when omitted.

```json
{
  "compactionRouting": {
    "model": "provider/model-id",
    "reasoningEffort": "low",
    "triggers": ["manual"]
  }
}
```

`model` accepts native model IDs, provider-qualified model IDs, and configured combos.
Optional `sourceModels` limits the override to exact incoming model IDs or `provider/*` patterns,
for example `["kimi/*", "google-antigravity/*"]`. Matching is case-sensitive. Omit it for the
existing all-model behavior; empty, duplicate, or malformed lists are invalid. The Dashboard
source-scope picker can edit the allowlist and preserves saved selectors absent from the current
catalog. The model checklist shows at most 300 matching entries; use its search field to narrow
large catalogs without removing saved selections. You can also edit it through `config.json` or `PUT /api/settings`.
This checks the incoming compaction model, not an inferred conversation model. If Codex sends a
bare native compaction model for a routed thread, it does not match those provider patterns and
keeps its existing route. This conservative behavior protects GPT but can leave some automatic
compactions on the native path. Ordinary non-compaction turns are never changed.

`reasoningEffort` is optional; omit it to preserve the incoming effort. Supported declarations
are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`.
Existing provider effort rules still apply. The native `/responses/compact` endpoint keeps
its existing behavior and does not forward reasoning settings.

`triggers` names which compaction requests the override covers, using Codex's own
`compaction.trigger` values: `"manual"` for a `/compact` you typed, `"auto"` for the automatic
compaction Codex runs when a thread approaches its context limit. Omit `triggers` and the
override applies to manual `/compact` only, leaving automatic compaction exactly where it
routes today. Use `["auto"]` or `["manual", "auto"]` to route automatic compaction as well.

Routing automatic compaction is what lets a long thread on a routed provider keep going when
the canonical OpenAI quota is exhausted. Codex picks a bare native model for the compaction
turn, and OpenCodex reserves that for an enabled canonical `openai` provider whenever one
exists, so the compaction fails with a quota error before the routed turn begins even though
the thread itself runs elsewhere. Naming `"auto"` here points the compaction at a
provider-qualified model with its own credentials and quota only when `sourceModels` is omitted
or matches the incoming model. A list containing only `provider/*` entries does not cover a bare
native compaction model.

When `model` names a combo, a compaction whose targets are all cooling fails fast with
`combo_unavailable`, and the message names the earliest recovery, for example `(retry in ~2m)`.
A refusal from a cooling local Codex Pool account cools its combo target only for the short combo
backoff, so the target returns once that account recovers. To let a dedicated compaction combo try
its cooled targets again without waiting out a long upstream `Retry-After`, enable that combo's
opt-in [all-cooled recovery](/guides/combos/#retry-all-cooled-targets-opt-in), for example
`{"cooldownReprobe": {"enabled": true, "intervalMs": 300000}}`. Recovery stays demand-driven and
keeps account quota and admission checks; it cannot make an exhausted account serve.

OpenCodex changes only requests with explicit `request_kind: "compaction"` metadata whose
`compaction.trigger` is one of the values you listed, sent to `/v1/responses/compact` or to
`/v1/responses` with a `compaction_trigger` input item. With `codexClientCompaction` enabled,
the local checkpoint prompt also matches when metadata specifies `compaction.implementation` as
`"responses"`; it remains a normal text summary request. Later conversation turns keep their
original routing and settings. Missing, malformed, or conflicting metadata does not activate the
override, including on older clients without trigger metadata; when several copies of the
metadata are supplied they must name the same trigger. WebSocket requests use each frame's
metadata rather than the connection's earlier handshake metadata.

The selected model's provider receives the entire conversation for summarization, including
conversations that normally run on another provider. A combo selects a target by its routing strategy and may retry the same conversation on another
target after a retryable failure, so one or more targets can receive it. The dashboard panel states this next to the model picker
and names the destination provider, or the combo's target providers, once a model is chosen.
When the override covers automatic compaction, that transfer happens without you asking for it,
at whatever point Codex decides to compact; the dashboard panel says so as well.
The override reuses the existing compaction handlers and summary formats. When the selected
model shares the conversation model's provider and account-routing identity (provider name,
Codex account mode, and account namespace), the request keeps the caller's credential and may
use that backend's native compact endpoint. Otherwise, including when either side is a combo or
the conversation model is remembered as a combo target, OpenCodex runs the portable summarizer
instead, so the summary stays readable when the conversation resumes on its own model, and the
caller's credential does not cross to the other provider. The selected model must support the
input size and content. For portable Responses summaries, hosted `web_search_call` history items
become labeled reference notes from the assistant, because the summary request has no tools. Known
status, search queries, visited URLs, find patterns and source metadata are preserved, with long
values and lists cut short and at most 64 KiB of notes per summary request; opaque state and
unknown or malformed fields are omitted. These notes describe past search actions, not fetched
page content or new instructions. Existing answer text, citations and ordinary tool results remain
available. Lite requests retain `parallel_tool_calls=false`, which the upstream requires even
without tool declarations. This changes only the summary request, not stored history or native
compaction; a failed summary does not replace the history. Restart the proxy after editing
`config.json` by hand. Dashboard saves apply immediately.

### Reasoning retention during compaction

Readable reasoning retention is an advanced, explicit opt-in and is **off by default**.
Only `reasoningRetention.enabled: true` enables it; an omitted block, `enabled: false`,
or legacy limits without `enabled: true` leave ordinary compaction behavior unchanged.
When enabled for routed v1 `POST /v1/responses/compact` and routed v2 `compaction_trigger` requests, readable reasoning stays local while the selected
model summarizes other context. After a readable summary succeeds, exact retained text returns
alongside it in framed historical context messages, not as new assistant reasoning or instructions.
Repeated compaction withholds those messages again. Ordinary subsequent turns replay them as history.

```json
{
  "reasoningRetention": {
    "enabled": true,
    "maxContextPercent": 20,
    "maxTokens": 100000
  }
}
```

Both limit fields are optional and, **when enabled**, default at runtime to `20` percent and `100000` estimated tokens.
The effective limit is the smaller of the percentage of the compacting model's context window
and the absolute token cap; when the context window is unknown, only the absolute cap applies.
The estimate includes each retained message's historical-context frame, not just its reasoning text.
Above the limit, readable text is written verbatim under the resolved OpenCodex home's
`reasoning-archive/` (normally `~/.opencodex/reasoning-archive/`). The summarizer receives a
path note instead of the text, and the finished readable summary includes a notice naming that file.
New archives are private to the user on POSIX. An archive is provisional until successful replacement history
returns its path, either in a readable summary or in a separate notice alongside a native result
after routed v1 Combo failover. Failures, cancellation, and invalid summaries remove
the current attempt's file. Internal retries reuse it; previously successful archives are preserved.
Failed compaction returns no replacement history.

The percentage/token limits bound reasoning returned in context, **not cumulative archive storage**.
Each archive contains only readable reasoning admitted in that request; request admission is bounded
by `maxInboundBodyBytes` (256 MiB by default, configurable up to 512 MiB), plus small block separators.
The archive directory has a separate compiled-in ceiling of **512 MiB and 256 files**, counting
committed archives, provisional remnants, and other regular files in that directory. A bounded
streaming scan stops once refusal is certain; nonregular or uninspectable entries refuse closed.
A sibling SQLite transaction serializes the scan, exclusive creation, write, and close across
cooperating writers. The capacity check runs **before a new archive payload is written**;
acquiring the lock and recording local ownership can still write lock or metadata files.
This ceiling is not a physical free-space guarantee and does not enforce writes by older builds
or external tools. There is **no automatic expiry or background archive cleanup**.

If the archive is full, routed compaction refuses the new payload with HTTP 503
`reasoning_archive_quota_exceeded`: review and manually remove older archives before retrying
the unchanged request. HTTP 503 `reasoning_archive_busy` means another writer holds the lock;
wait for it to finish and retry. HTTP 503 `reasoning_archive_unavailable` requires checking
directory permissions and storage health. These responses do not expose filesystem paths or
raw causes and do not invent a Retry-After delay. A refused archive does not truncate reasoning
or delete earlier files, and failed compaction returns no replacement history.

Successful archives remain until you manually delete their files, including after disabling retention
or resetting the setting. They are plaintext, contain potentially sensitive conversation reasoning,
and share the resolved OpenCodex home of that proxy instance. Deleting an archive makes any existing
path notice unable to recover its contents; save anything you need first. A process crash or failed
filesystem write/cleanup can also leave a provisional file requiring manual cleanup.

**Dashboard → Overview → Advanced settings → Reasoning retention** provides the explicit switch
and both limits; **Reset and turn off** removes the override and switches retention off. GET/PUT `/api/settings` exposes `reasoningRetention`: null clears the block,
and omission preserves it. `enabled` must be a boolean when present. Percentages must be greater than 0 and at most 100; token caps must
be positive integers, and unknown fields are rejected. Invalid hand edits disable only this
block with a warning, keeping unrelated providers and settings.

Private provider ciphertext and signatures are not decrypted or copied into portable retained
messages. An upstream native opaque compaction response retains its exact output item and
ciphertext. If routed v1 Combo failover reaches a native result after withholding readable reasoning,
replacement history also includes the retained historical messages or a notice naming their archive.
Native compact endpoints keep their existing behavior.

Routed v2 still returns exactly one compaction item. Its proxy-owned `ocx2:` envelope stores
the summary and retained historical reasoning separately as JSON/Base64; this is encoding,
not provider encryption. Subsequent requests restore separate historical messages, and
repeated compaction withholds the reasoning again. Old `ocx1:` summaries remain supported.
Opt-in emergency compaction recovery also preserves this separation for JSON and SSE.
Explicit native-history recovery restores separate summary and historical reasoning messages too.

## Memory routing

In **Dashboard → Overview → Memory routing**, choose a model and an optional reasoning effort for
each of Codex's two memory phases, then click **Save**. Select **Off** and save to
remove the override. Changes apply to the next memory request without restarting the proxy.

Set `memoryModels` in OpenCodex `config.json` to route those requests. With the block omitted,
both phases keep their existing route. The phases are independent: configuring one leaves the
other alone.

```json
{
  "memoryModels": {
    "extract": { "model": "provider/model-id", "reasoningEffort": "low" },
    "consolidation": { "model": "provider/model-id", "reasoningEffort": "medium" }
  }
}
```

`extract` is the pass that summarizes one finished session into a raw memory; `consolidation` is the
single agent run that merges those raw memories into the files under `$CODEX_HOME/memories`.
`model` accepts native model IDs, provider-qualified model IDs, and configured combos.
`reasoningEffort` is optional; omit it to keep the effort Codex asked for. Supported declarations are
`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. Codex hard-codes `low` for
extract and `medium` for consolidation, so a configured effort replaces that value.

OpenCodex recognizes these requests from Codex's own turn metadata: `request_kind: "memory"` in
the `x-codex-turn-metadata` header marks an extract pass, and `thread_source:
"memory_consolidation"` marks the consolidation thread. On HTTP, a request whose
`x-openai-subagent` header names `memory_consolidation` counts as a consolidation pass only when
turn metadata is absent. Explicit non-memory metadata wins over that fallback. The model id is
deliberately not a signal: the extract pass runs on the same helper model
Codex uses for titles and commit messages, so a model-based rule would also capture ordinary
helper calls. Missing, malformed, or conflicting metadata does not activate the override; when
several copies of the metadata are supplied they must name the same phase. WebSocket requests use
each frame's metadata rather than the connection's earlier handshake metadata — the bridge
re-attaches the handshake's `x-openai-subagent` header to every frame, so that header names the
connection, not the current pass, and is not a websocket signal.

A configured phase wins when `shadowCallIntercept` would match the same request. A phase left off
keeps its current routing, including any existing shadow-call rule that matches its model. The
selected model's provider receives the session text Codex summarizes for memory, including
sessions that normally run on another provider; the dashboard panel states this next to the model
pickers. A phase whose target stopped resolving — the provider is
disabled or deleted, or its combo no longer exists — fails that memory call with `409` and error code
`memory_model_target_unavailable` instead of falling back to the default provider. The request log
names the phase (`memory-extract` or `memory-consolidation`) as the routing reason. Restart the
proxy after editing `config.json` by hand. Dashboard saves apply immediately.

## Shadow calls

Codex uses small helper models for tasks such as titles and commit messages. Enable
`shadowCallIntercept` to redirect recognized source-model prefixes to another configured model. The
replacement keeps the request's configured reasoning effort. The dashboard lists the sources the
runtime supports and persists one switch per source through
`PUT /api/shadow-call-settings`; `GET` returns both the active `sourceModels` and that
`sourceModelOptions` inventory. A non-empty `sourceModels` replaces the default prefixes instead of
extending them, so include `gpt-6-luna` (and `gpt-5.6-luna` for 0.145.0-0.153.x clients) when
current clients should still be intercepted. The API rejects an empty, duplicate, whitespace-bearing,
or provider-qualified source prefix, caps the list at 32 prefixes of 128 characters each, and it
refuses a target that would intersect a selected source.
A rejected source list returns `code: "shadow_call_source_invalid"` and a conflicting target
returns `code: "shadow_call_target_invalid"`, so the dashboard can show the matching message
instead of treating every `400` or HTTP error as a network failure.
At least one source stays active; use the main switch to stop every shadow call.
Memory consolidation is separate: Codex asks for Terra there, and
`memoryModels.consolidation` controls that phase. Terra is also a normal foreground and subagent
model, so its source toggles stay off by default. Selecting the active Terra generation routes
consolidation through the shadow target only while no consolidation model is configured; a
configured Memory-Routing phase still wins. The dashboard keeps both `gpt-6.1-terra` and
`gpt-5.6-terra` in the source inventory and labels them as `Memory` rather than silently omitting
them.
Matching bare model ids are eligible for interception, but explicit user turns keep their selected
model: `x-codex-turn-metadata` must contain both `request_kind: "turn"` and `thread_source: "user"`.
Spawned children also keep their model, identified by the `x-openai-subagent: collab_spawn` connection header (HTTP request or WebSocket
upgrade) or metadata `subagent_kind: "thread_spawn"`. On WebSocket, turn metadata comes only from each
frame's `client_metadata["x-codex-turn-metadata"]`; the upgrade's turn metadata never classifies later frames.
Missing or malformed metadata keeps the existing interception behavior. Helpers can also carry
`request_kind: "turn"`, so that field alone does not exempt them. Maintenance provenance such as
`x-openai-subagent: compact`/`review` or `thread_source: "memory_consolidation"` remains eligible,
subject to configured memory routing. These rules apply to concrete and combo targets.

```json
{
  "shadowCallIntercept": {
    "enabled": true,
    "model": "gpt-5.5",
    "sourceModels": ["gpt-6-luna", "gpt-5.6-luna"]
  }
}
```

### Use a failover combo as the shadow target

To give intercepted helper calls a backup, create a failover combo with your preferred route first.
For example, if you have OpenAI and Anthropic subscription routes configured, create the combo and
select it as the shadow target using the `combo/` prefix. Substitute model IDs from your configuration.

```sh
ocx combo set title-helpers --strategy failover --targets "openai/gpt-5.6-sol,anthropic/claude-haiku-5-5" --quota-only-fallback on
ocx models shadow set combo/title-helpers --enabled on
```

In this example, the combo tries the next eligible target only after confirmed quota or billing
exhaustion before output begins. If the provider temporarily throttles a request, the caller receives
the rate-limit error. If the first target is already cooling down from a temporary throttle, the combo
returns `503 Service Unavailable` without contacting any target. Set `--quota-only-fallback off` on
the combo to allow fallback for other retryable failures before output begins.

See [Combos](/guides/combos/) for target eligibility and [metered fallback consent](/guides/combos/#metered-fallback-consent).

### Following the conversation's provider

`followConversation` maps a provider id to a helper model. With it set, an intercepted helper call
uses the provider selected on the last ordinary turn of that caller's Codex conversation. Each
authenticated caller has its own thread and session records. Trusted local calls can follow a
local record. A request without an eligible caller scope uses the fixed helper model. A turn sets
the provider once it is routed, so a turn that later fails or is cancelled still moves it. Each
sub-agent thread keeps its own record, so a sub-agent turn on another provider does not change the
provider its parent's helper calls follow. A
helper call in a conversation the proxy has not seen, in a conversation whose provider has no
mapping, or whose mapped model does not resolve uses `model` exactly as before, including the
`intercept_target_unavailable` refusal below. Mapping a provider to a source model such as
`openai` → `gpt-6-luna` leaves that conversation's helper calls native. The record of each
conversation's provider lives in memory only, holds at most 2048 conversations and starts empty
after a restart. Set it with `PUT /api/shadow-call-settings` (`followConversation` object, or
`null` to clear), `ocx models shadow set --follow-conversation <provider=model,...|off>`, or the
**Follow the chat's provider** pickers under Shadow Call Intercept on the Models page. A helper call
that went to a followed model shows the route reason `shadow-follow-conversation` in the request
log. Renaming a provider moves its entry and the routes that name it; deleting a provider removes
both.

```json
{
  "shadowCallIntercept": {
    "enabled": true,
    "model": "gpt-5.5",
    "followConversation": {
      "anthropic": "anthropic/claude-haiku-5-5",
      "openai": "gpt-6-luna"
    }
  }
}
```

### When the target is unavailable

The replacement is the one destination the operator chose, so a target that stops resolving fails
the helper call instead of sending it elsewhere. When the target's provider is disabled or deleted,
or its combo no longer exists, an intercepted request returns `409` with error code
`intercept_target_unavailable` before anything is sent upstream. The request log records the same
code. The request is not passed through to the native helper model and does not fall back to the
default provider, because either would change the destination, credentials and cost without your
choice. A combo or routing-profile target still fails over among its own members. A qualified
target such as `provider/model` whose provider segment names nothing configured is treated the same
way, and the settings API refuses to save one. A bare model id that resolves through the default
provider stays valid.

Disabling (`PATCH /api/providers?name=<provider>` with `disabled: true`) or deleting a provider that the
target resolves to still succeeds; the response adds `dependentShadowIntercept: { model, enabled }`
and the dashboard shows a warning. Re-enabling the provider, or choosing another target, restores
interception.

## Sidecars

### `images` (`OcxImagesConfig`)

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `provider?` | `string` | automatic OpenAI selection | Explicit custom API-key `openai-responses` provider for `/v1/images/generations` and `/v1/images/edits`. Registry-managed ids are rejected. |
| `timeoutMs?` | `number` | `300000` | Whole-request timeout for one standalone Images request. |
| `videoProvider?` | `string` | xAI | API-key provider that serves the in-turn `video_gen` bridge with its own `baseUrl` and key, on the wire its `videoApi` names. `xai` stays pinned to `https://api.x.ai/v1`; other registry ids are rejected. It is also the destination of a public `/v1/videos` request whose `model` names no provider. See [Video Bridge](/guides/video-bridge/#choosing-the-video-provider). |

Explicit selection fails closed when the provider is missing, disabled, incompatible, or lacks a
usable key; it never falls back to another paid upstream. The endpoint must implement the OpenAI
Images API paths and response shape expected by Codex. `videoProvider` follows the same rule: an
unusable value answers each `video_gen` call with its error and sends nothing.

Both search loops keep `web_search` declared after the search budget is exhausted. Further calls receive a paired limit-reached result without another physical search; at most `maxSearchesPerTurn + 3` model iterations run before a terminal error. Ordinary caller tools and cancellation still end the loop. Empty-answer recovery alone removes all tools.

### `webSearchSidecar` (`OcxWebSearchSidecarConfig`)

RunTurn adapters also use the configured search sidecar. Search turns preserve progress heartbeats. A first-event OAuth 429 rotates the account on the initial request and on each post-search answer request. The replay keeps the search tool and the gathered results. With `emptyCompletionRetry: true`, an empty answer before the search limit receives one retry using the current conversation and gathered results. The existing tool-free recovery after the search limit remains available independently of that setting. Upstream failures stop the turn instead of triggering another search.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | on when usable | Master switch. When false, OpenCodex stops intercepting `web_search` AND the Codex integration writes `web_search = "disabled"` into `~/.codex/config.toml`. |
| `backend?` | `"openai" \| "anthropic" \| "xai" \| "gemini" \| "exa"` | `openai` | Explicit wins; unset always resolves to `openai`. `anthropic` and `xai` run only when explicitly configured; `gemini` and `exa` remain reserved until their executors ship. |
| `model?` | `string` | backend-dependent | `gpt-6-luna` for OpenAI, `claude-sonnet-5` for Anthropic, or `grok-4.6` for xAI. Legacy explicit `gpt-5.4-mini` migrates on start. |
| `exaApiKey?` | `string` | none | Operator key for the `exa` backend. Write-only: management reads never return the stored value. |
| `xSearch?` | `object` | omitted | xAI-only opt-in for hosted `x_search`: `enabled`, mutually exclusive `allowedXHandles` / `excludedXHandles` arrays (maximum 20), and ISO `fromDate` / `toDate` (`YYYY-MM-DD`). |
| `reasoning?` | `string` | `low` | Sidecar effort. `minimal` is rejected with web search. |
| `maxSearchesPerTurn?` | `number` | `3` | Real searches allowed per main-model turn. |
| `routedModelStallTimeoutMs?` | `number` | `200000` | Config-file-only routed-model raw-body inactivity deadline. Integer 1–2147483647; every non-empty chunk resets it. |
| `timeoutMs?` | `number` | `60000` | Deadline for one hosted search. |

The OpenAI backend requires a ChatGPT login and enabled ChatGPT `forward` provider. Claude-inbound
routed replays inject main ChatGPT auth into the internal request. The Anthropic backend uses the
active stored credential from an enabled Anthropic OAuth provider. An explicitly selected Anthropic
backend with no usable account fails closed instead of falling back. The Anthropic executor uses its
native `web_search_20250305` tool. The xAI backend requires a usable stored Grok OAuth account, uses
hosted `web_search`, and adds hosted `x_search` when `xSearch.enabled` is true. Malformed `xSearch`
management input returns `400`; a malformed persisted block fails closed during planning. The
`gemini` and `exa` lanes never activate from credential discovery or fallback; the operator must
select them explicitly. `exaApiKey` is accepted on writes but omitted from management responses.

Four clocks govern search: base `stallTimeoutSec`, `connectTimeoutMs`, routed-model inactivity, and
hosted-search timeout. The effective bridge watchdog is the maximum plus 30 seconds. Routed stall is
an inactivity guard, not a total generation deadline.

### `visionSidecar` (`OcxVisionSidecarConfig`)

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | on when usable | Master image-description switch. |
| `backend?` | `"openai" \| "anthropic"` | auto | Explicit wins; unset prefers a usable stored Anthropic OAuth credential, else `openai`. |
| `model?` | `string` | backend-dependent | `gpt-6-luna` for OpenAI or `claude-sonnet-5` for Anthropic. |
| `maxDescriptionsPerTurn?` | `number` | `8` | New description cache misses admitted per main turn. `0` disables calls; invalid values use default. |
| `timeoutMs?` | `number` | `45000` | Sidecar fetch timeout. Integer 1–2147483647. |

Vision activates only for images sent to a model in its provider's `noVisionModels`. OpenAI has the
same login/forward requirements as search; explicitly selected Anthropic fails closed without a usable
credential. Successful `data:` descriptions use a bounded cache keyed by backend, model, detail,
image bytes, and normalized message context. Hits and same-turn duplicates do not consume the limit.
Remote `https:` images and failed or empty descriptions are not cached.

Anthropic OAuth sidecars reuse opencodex's existing Claude Code OAuth fingerprint. Soak-test the
intended account and workload.

## Shared provider spend limits

Set `providerSpendLimits` in `config.json` to share a USD threshold across local clients and configured keys.
Use the routed provider ID. Each key's own restrictions still apply.

```json
{
  "providerSpendLimits": [
    { "provider": "openai", "period": "month", "limitUsd": 50 },
    { "provider": "anthropic", "period": "week", "limitUsd": 10 }
  ]
}
```

Choose `day`, `week` (Monday start), `month` or `total` (no reset). Periods use UTC.
Collection starts on the first admission with a rule enabled. Earlier logs are not imported.
Omitting the setting or using an empty list pauses collection and keeps the recorded totals.

By default, existing streams stay open. To close matching Live and Realtime sidebands
when the limit is reached or usage becomes unavailable, set `stopLiveStreams` on a rule:

```json
{ "provider": "openai", "period": "month", "limitUsd": 50, "stopLiveStreams": true }
```

The proxy checks at attachment, after usage settles and every 30 seconds. It closes
affected WebSockets with code `4403`. HTTP and SSE streams continue. Usage reported
only at session end cannot trigger an early cutoff for that same session.

These are soft limits based on local price estimates. Concurrent requests can overshoot because
the proxy records finalized usage without reserving funds. An exhausted limit returns HTTP 403
with `key_budget_exceeded`. Missing prices or unknown spend can block that provider for the period
with `key_budget_usage_unavailable`. If a hand edit makes the policy invalid, the proxy keeps the
rest of the configuration and blocks budget-controlled destinations until you correct the rules.

## Remote Hub keys and defaults

`runtimeRole` defaults to `standalone`. A hub uses `hub.managementPublicOrigin`, loopback-only `hub.managementIngress` (`enabled:false` when absent), and exact `remoteGui.allowedTailscaleUsers` (empty when absent). A client data key lives in `service-api-token`, never `config.json`; rotation may temporarily create `service-api-token.prev`. Usage stores are not mirrored.

| Key | Type | Default when absent | What it does |
| --- | --- | --- | --- |
| `hub.managementPublicOrigin` | string | unset | The canonical browser-reachable management origin a hub advertises, for example the HTTPS origin Tailscale Serve prints. It is what `/readyz` reports as `managementUrl` while `runtimeRole` is `hub`; with it unset the hub falls back to whatever origin each request arrived on, so a client behind a different frontend can be handed an address it cannot reach. |
| `hub.dataPublicOrigin` | string | unset | The canonical origin a remote client should dial for the **data** plane, for example the HTTPS origin a TLS frontend publishes in front of the tailnet bind. Advisory only: it is never a bind address and changing it moves no socket. `ocx hub invite` prints it as the positional URL of the `ocx connect` line, falling back to `http://<hostname>:<port>` — which is a LAN/tailnet address a remote machine may not be able to reach over TLS, so set this on any hub with a frontend. Unlike most optional keys it is **not** silently dropped when malformed: a typo is rejected at write time, because falling back to the bind address is exactly what the field exists to avoid. |
| `hub.managementIngress` | `{enabled:false}` or `{enabled:true, port}` | `{enabled:false}` | An extra management-only listener for a local HTTPS frontend. The hostname is not configurable: when enabled the socket always binds `127.0.0.1`, and only GUI, session-bootstrap, and management API routes are admitted. Data-plane routes are rejected before dispatch. |
| `remoteGui.allowedTailscaleUsers` | string[] | `[]` (empty — nobody) | Exact Tailscale login identities allowed to be issued an automatic remote GUI session. The `Tailscale-User-Login` header is trusted **only** on the separate management ingress; an empty list means no remote identity can mint a session, which is the safe default rather than an oversight. Identities are compared exactly, so a typo silently denies access. |
| `remoteGui.allowInsecureHttp` | boolean | unset | **Retired — has no effect.** It once permitted a one-time pairing exchange over non-loopback plaintext HTTP. A pairing grant now crosses loopback or authenticated HTTPS only. The key is still parsed so an existing `config.json` keeps loading (the schema is strict, and dropping the key outright would make an older config fail to load entirely); a persisted `true` is reported once and then ignored. Remove it from your config. |

A hub that is reachable from a browser needs `hub.managementPublicOrigin` and at least one entry
in `remoteGui.allowedTailscaleUsers`. Setting the origin without the user list produces a hub that
advertises itself correctly and then refuses every session; setting the user list without the
origin produces sessions pointed at whichever origin the request happened to use.

`dataPublicOrigin` and `managementPublicOrigin` are two independent advertisements, and on a real
deployment they are two different sockets: management is the loopback-only ingress published on 443,
data is the tailnet bind published on its own HTTPS port. They are the two halves of what
`ocx hub invite` prints, and `managementPublicOrigin` is the stricter of the two — a pairing grant
records it as the grant's own server origin and the exchange compares against it, which is why
`ocx hub invite --management-url` can only *confirm* the configured value and refuses one that
differs. `--data-url` really is an override, because nothing is bound to it. With neither
`dataPublicOrigin` nor `--data-url` set, `invite` falls back to the bind address — and on a
loopback or wildcard bind, where that would resolve to this machine's own loopback, it refuses
rather than advertising an address the other machine cannot use.

A hub that serves its own local clients also sets
[`unauthenticatedLoopbackListener`](#local-clients-that-cannot-receive-the-token). Its port-less
companion form is what makes a hub a single-port deployment, and it is refused on a loopback or
wildcard `hostname`, where the public listener already holds `127.0.0.1:<port>`.


## Experimental native response controls

`codexNativeSteering` and `codexNativeInjection` enable separate, default-off native
WebSocket control paths. See the canonical guide for
[supported steering routes and settings](/guides/codex-integration/#steering-continuation-settings),
[typed result and approval continuations](/guides/codex-integration/#rich-tool-results-and-explicit-approvals-after-response-completion),
and [confirmation deadlines and retained context](/guides/codex-integration/#steering-confirmation-deadlines-and-retained-context).

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` only for an authoritative million-token window; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

## Historical pool continuity

Provider-pool ceilings use the canonical routed provider. For every currently configured provider
`P`, OpenCodex automatically binds its salted pool alias, `h(pool, P)`, to `P` when reading
balances. No manual self-mapping or salt calculation is needed for independent
provider ceilings. This rule also applies to retained historical balances with that exact alias.

Request logs still use account-specific display labels. A different historical label, including an
account ordinal, does not establish provider ownership. With `spend.pool.maxTokens`, each original
balance contributes once to its bound provider group or, when still unbound and positive, to every
candidate pool. Settled, reserved and unresolved usage all count; unknown usage is not a refund.
Unbound history may therefore restrict an otherwise unused pool. Current account order and display
names do not resolve that history. Root and identity ceilings remain independent.

For distinct historical labels whose ownership you have verified, add mappings to the top-level
`spendPoolAliases` object in `config.json`. Each key is an exact 32-character lowercase hexadecimal
pool alias from this installation's journal; each value is the exact ID of a verified, currently
configured canonical provider, with no surrounding whitespace.
Keep evidence for the mapping and keep the journal and salt private.

Automatic self-bindings and explicit mappings apply only when balances are read. They do not move
original balances or persist identity links in the journal. Removing an explicit historical mapping
makes that history unbound again unless its alias is a currently configured provider's own alias.
Keep `spendPoolAliases` outside `spend`, because older versions reject unknown fields inside that
strict section. Invalid mappings are rejected on writes; invalid hand edits retain ceilings and
refuse pool admission. A configured provider's own salted pool alias cannot map to another provider.
This is checked again when the provider set changes. Validation reads an existing salt without
creating one.

Dormant unbound history expires only after its last activity is strictly older than
`spend.retentionDays`. Capacity pressure cannot shorten that interval for positive unknown history.
Live reservations and seed targets remain protected, even at zero tokens. Cleanup persists a normal
journal deletion record before admission uses the reduced total. Known groups keep the ordinary
active/exhausted protections. No automatic tool reconstructs unverifiable mappings.

### Token reservations and reporting

When a root, identity or pool ceiling applies, the first physical send for each selected target/key
requires a normal-capacity reservation. If that cannot be recorded, the send is refused before it
reaches upstream. Stable retries reuse that reservation's scopes; a different target/key needs a
new one. `L` is the request-wide physical-send limit, frozen when the request starts
(default four; the existing bounded OAuth request profile allows up to eighteen).
Every additional physical send shares this finite limit.

The enforcement state, applicable root/identity/pool token ceilings, and `L` are captured when each
request starts. Configuration changes apply only to requests started after the change. Requests
already running keep their starting policy for all retries and continuations: enabling or lowering
a ceiling does not tighten them, and raising or removing a ceiling does not relax them. A request
that started in observe-only mode remains observe-only until it finishes.

Delayed reports retain already-started usage. Terminal settlement waits for reporters, and send IDs
are forgotten only after their accounting is durable; forgetting an ID does not remove its balance.
The limit bounds retries, not the final bill: actual usage or already-started retries can exceed a
token estimate, and their full liability remains counted. With no applicable ceiling, behavior stays
observe-only, including omitted bookings when tracking capacity is full. No identity checkpoints are
added for unconfigured traffic.

Claude CLI, CodeBuddy and Qoder count each CLI invocation as one send. Their first invocation
still needs a normal reservation and is refused if that reservation cannot be obtained. Internal
CLI retries and tool turns do not separately consume this request-wide send limit; their cost
settles from actual reported usage, including amounts above the initial estimate. This exception preserves CLI use with configured
spend ceilings while limiting the number of child invocations.

### Rollback to 2.80.0: contract C

New records use the existing v1 format and `pool` alias domain. **Unmodified 2.80.0 reads them using
its own per-label rules**, including ordinary compaction and retention. There is no required
backport, launcher fence or reconciliation command. Keep the current journal and salt: restoring
an older copy loses the spend recorded since that copy.

This does not preserve canonical aggregation after downgrade, nor promise the same remaining
allowance that 2.80.0 would have calculated for identical traffic without the upgrade. It may book
new traffic under account labels. On re-upgrade, current configured-provider self-bindings and explicit
alias mappings apply to the original balances still retained by 2.80.0. New checkpoints contain no identity-link metadata that
an older reader must preserve.

Journals written by unpublished experimental builds with `pool-current` aliases or `poolContinuity`
metadata are excluded from this compatibility contract, including later checkpoints carrying those
aliases. Their original balances and send targets remain conservative unbound history until normal
retention expires them; they are not converted or immediately deleted.

A complete invalid journal record (including a final `null`) causes configured admission to refuse.
Compaction can still preserve valid accounting in a clean checkpoint; the live refusal remains until
a clean restart replays it. A torn, unparseable final line keeps the existing recovery behavior.
Storage/corruption denials use `workflow_spend_undurable`; unsafe files and ownership failures remain
storage errors. Alias validation failures use `workflow_pool_history_unresolved`.

## Local upstream timeout classification

Locality is a timeout policy, not network-access authorization. Classification uses the configured HTTP(S) destination without DNS lookups: exact `localhost` (case-insensitive, optional trailing dot), `0.0.0.0`, IPv4 loopback (127/8), RFC 1918 private and link-local (169.254/16) addresses, IPv6 loopback, link-local (fe80::/10), unique-local (fc00::/7), IPv4-mapped equivalents, and names ending in `.local` or `.lan`. Other DNS names keep public deadlines even if they resolve to loopback; malformed destinations and unsupported schemes also keep public deadlines. Names such as `localhost.example` are public.

Disabling the header clock preserves client cancellation and any enclosing overall deadline. An explicitly positive `stallTimeoutSec` still bounds local body silence; unset local stall/header clocks provide no automatic bound before headers. Native Chat/Messages local JSON reads use the local stall budget; public JSON reads retain their previous `max(connectTimeoutMs ?? 200000, 5000)` budget. Compact body reads retain their 300-second default even locally. Image/search sidecar budgets are unchanged.

Optional `opencodeClientExport` controls the generated OpenCode provider's `headerTimeoutMs`, `chunkTimeoutMs`, and `timeoutMs` (positive milliseconds or `false` to disable). Unset values preserve OpenCode defaults; malformed fields are omitted. These provider-wide settings are emitted into V1 options and V2 settings. See [slow local models](/guides/opencode/#slow-local-models-prefill-timeouts).

Optional, config-file-only `omoClientExport.api` selects the dialect of the managed Pi-based omo provider block: `openai-completions` (default) or `openai-responses`. Other values are ignored. Only omo reads it. After adding, changing or removing this key, restart the proxy (`ocx service restart` for a service install, or `ocx stop`, then `ocx start`), then refresh **Route → omo** in the dashboard. Refresh uses the running proxy's config; it does not reload the file. See [integrations](/guides/integrations/).
