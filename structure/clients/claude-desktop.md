# Claude Desktop Integration

The separate [CLI tier-default apply](../gui-and-management-api.md) writes the shared Claude Code user settings through `src/claude/model-default-settings.ts`. It pairs selected aliases with labels derived by `claudeTierDisplayName` in `src/claude/context-windows.ts`; preview includes the label edits, with an empty replacement indicating removal. Existing labels are managed only when they exactly match the generated name for their current alias; all other labels remain user-owned, including empty or non-string values. A matching generated label is removed only when its explicitly selected tier is replaced by a non-alias. An unset tier retains both its settings model ID and display label. Identical manually entered labels cannot be distinguished from generated ones. Code processes started by other applications can inherit those explicitly applied defaults; Desktop family profile assignments are not edited by this operation. tests/claude-integration/claude-model-default-labels.test.ts covers this ownership and preview/apply contract.
Native result continuations and function-result injection follow [the mode-specific result and control contract](../transports/streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.
Explicit Codex CLI installation observation does not launch or reconfigure a desktop client. See the [read-only observation contract](../runtime.md#explicit-codex-cli-installation-observation).

Native steering follows [the shared WebSocket contract](../transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

Desktop callers retain their existing ingress through the Responses
[core module ownership](../transports/responses.md#core-module-ownership). This surface retains its existing behavior.

The configuration-only [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged.

Codex-native model discovery follows the [shared retirement policy](../catalog.md#shared-catalog).
That projection does not migrate existing user-selected Desktop configuration or usage history.

Shared parsing and streaming follow the [request-copy](../transports/byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](../transports/byte-accounting.md#stream-buffer-accounting) contracts. Response-attached WebSocket telemetry follows the [stage record identity contract](../transports/responses-wire-shapes.md#passthrough-sse-stream-shapes-314).
Translated Anthropic first-frame usage follows the [runtime snapshot contract](../runtime.md#anthropic-streaming-usage-snapshots); Desktop profile state and usage-ledger ownership are unchanged.

Claude-only connections keep their existing non-failing readiness policy; displayed catalog reasons follow the [terminal rendering contract](../runtime.md#cli-readiness-diagnostics) whether they surface at connect time or on a later refresh.

The hub-side CLI dashboard uses the [management ingress address](../runtime.md#hub-management-dashboard-address); this does not change connected Desktop profile endpoints.

Native main reauthentication follows the [CLI JSON output contract](../runtime.md#native-main-reauth-json-output).

The Codex restart command follows the [CLI restart scope contract](../runtime.md#cli-codex-restart-scope).

Native OpenAI pool routing also accepts
[Orca-linked accounts](../codex-home.md#orca-source-owned-account-import), whose source resolution
belongs to the shared account store. The import CLI adds pool rows independently of Desktop profiles.

## Devin Messages output ordering

`src/claude/devin-output-order.ts` orders each physical Devin turn after raw-event preflight in
`src/server/responses/run-turn-execution.ts` when the original inbound wire is Anthropic
Messages. Provider names may be customized; the selected adapter determines applicability.
Text and tool events wait for that turn's terminal so Cognition's late reasoning signature
precedes them. Claude Code therefore receives a final text or tool block rather than an empty
signature-only thinking block. Reasoning and transport progress remain live; answer text and
tool dispatch incur turn-completion latency. Responses and Chat retain their original ordering,
and routed compaction is excluded.

Retained events own deep snapshots, including nested usage, so producer/consumer mutations cannot alter their measured
payload. They share the request translator budget and drain on demand without a synchronous burst into the adapter
queue. They are released on terminal, cancellation, overflow, or adapter EOF. Overflow emits one typed
`translation_buffer_limit` error and aborts only active Devin producers, preserving error classification through
hosted search. Cancellation drops held semantic output; this consumer preserves error terminals and maps cancelled
success/incomplete terminals to a 499 with their original usage, so partial output cannot commit completed replay
state. Hosted search retains its existing independent cancellation mapping. Adapter error and incomplete terminals
retain partial output and their original usage. Ordering occurs before hosted-search interception, independently for
each physical iteration, so one iteration's signature cannot be attached to another iteration's answer.

## Desktop modes: gateway and first-party

`src/claude/desktop-first-party.ts` owns the Desktop mode contract. Two modes exist and are
mutually exclusive on one machine:

- **first-party** (opt-in, with account risk): Claude Desktop itself is left on claude.ai — login, Chat tab,
  connectors and remote control are untouched and no config-library profile is written. The apply
  writes only an authenticated `HTTPS_PROXY=http://opencodex:<token>@127.0.0.1:<intercept-port>` and `NODE_EXTRA_CA_CERTS=<config>/claude-intercept/ca.pem`
  into the `env` block of Claude Code's `settings.json` (via `src/claude/intercept/settings.ts`), plus a
  loopback `NO_PROXY` bypass (`127.0.0.1,localhost,::1,0.0.0.0`) merged into any user value so local HTTP MCP servers
  never reach the CONNECT-only proxy (#6936; removal restores the prior value from `opencodex-no-proxy.json`),
  creating the local authority first. Only the Claude Code process Desktop spawns for the Code tab
  (and its subagents, and any standalone `claude` CLI) reads that env, so only their
  `api.anthropic.com` traffic reaches the [Claude intercept pair](../runtime.md#claude-intercept-pair).
  The Desktop and standalone CLI first-party switches are independent intents. They share only the owned
  settings env; it remains while either intent is desired. A client whose intent is off may still traverse
  that proxy, but every path relays to real Anthropic when its intent is off. The account-risk warning applies
  to either routed first-party client.
- **gateway** (default for new installs): the existing third-party profile written by
  `src/claude/desktop-3p.ts`; the whole app switches to the local gateway. The dashboard,
  `--gateway`, and legacy `--static|--hybrid|--discovery-only` shape flags also select it.

`resolveClaudeDesktopMode` uses observations from `observeClaudeDesktopMode` in this order:
explicit `claudeCode.desktopMode` → selected owned gateway row → persisted
`desktopProfile.appliedFingerprint` → legacy Desktop-owned first-party env →
gateway. This env observation preserves Desktop installs that predate mode persistence
only while CLI first-party intent is off. An owned env observed with
`claudeCode.cliFirstParty === true` is not Desktop-mode evidence, even when the
intercept is disabled; foreign proxy settings do not count.
`resolveClaudeDesktopApplyMode` preserves the resolved mode.
First-party apply refuses `port_mismatch` before writing settings when the configured proxy port differs from the bound pair. Picker listener failures show their reason instead of offering a main-pair start that cannot repair them.

An apply for a first-party install with `claudeCode.intercept.enabled: false` is refused with
`intercept_disabled` rather than switched to gateway. New installs apply gateway.
`src/claude/desktop-risk.ts` owns the account-suspension warning: first-party sends subscription
traffic through a local interception proxy, which Anthropic may treat as a terms violation.
`GET /api/claude-desktop/status` exposes it as `riskWarning` when first-party is resolved or its
owned settings are still observed; otherwise the field is `null`.
`/api/sync` and roster-update auto-apply never write a gateway profile while the resolved mode is
first-party; both re-resolve after model discovery before writing.
Background refresh preserves the selected owned gateway profile's mode, refuses symlinked library, metadata, profile or backup paths and non-regular profiles, and rechecks admission, the selected owned metadata entry and its applied fingerprint in the no-follow writer's pre-rename hook; it leaves metadata and backup bytes unchanged. Desktop library configuration reads follow [`clients/claude-desktop-config-reads.md`](claude-desktop-config-reads.md).

Mode switches establish the replacement before removing the previous connection. A failed
first-party apply (disabled intercept, CA failure, unreadable settings or foreign env) preserves
the gateway; a failed gateway apply preserves the first-party env. After a successful first-party
write, `removeDesktop3pStandardPivot({ replaceWhileEnabled: true })` retires the owned gateway.
A refused pivot that has not changed Desktop rolls back only the managed env keys while they still match this apply;
unrelated settings survive, and rollback failure is reported explicitly. Every gateway-cleanup exception, including unavailable authority, uses that same settled rollback path; a refused or throwing rollback leaves an explicit incomplete-rollback warning. If Desktop already pivoted to standard but credential cleanup is incomplete, first-party stays active and its mode is recorded. After a successful gateway
write, only env values anchored on OpenCodex's CA path are removed. The committed gateway mode and profile fingerprint are persisted together before first-party
cleanup via `src/claude/desktop-gateway-state.ts`. Cleanup failure remains a partial failure, while
subsequent default applies and status retain the gateway choice. A separate persistence failure
is reported explicitly; its mode/profile snapshot is not claimed to have been saved. These file operations are ordered,
not a crash-atomic transaction across the settings file and Desktop library. Mode and fingerprint admission failures use the same unsaved-marker result as persistence failures, including after a partial pivot; applied settings/gateway bytes and incomplete cleanup remain explicit, and gateway marker refusal still reaches first-party cleanup. A later profile/store/apply refusal reports the enable intent and desired profile already saved. Management field-scoped profile/mode writers and desired-intent mirroring live in `src/server/management/claude-desktop-config-writers.ts`. Profile discovery and `src/claude/desktop-gateway-state.ts` marker commits compare the current desired profile with the candidate's source profile; a changed profile returns a conflict instead of replacing the newer choice. Gateway inputs and cleanup fingerprints are refreshed within admission, and first-party rollback captures the settings actually replaced in that phase. tests/claude-integration/claude-config-root-late-admission.test.ts exercises these boundaries with retained flights and a fake clock.
Disabling Desktop integration removes its gateway profile. It removes the owned first-party env
only when `claudeCode.cliFirstParty` is not set; otherwise the env stays for the CLI. With Desktop
first-party ON, `ocx ensure` re-applies a stale env; the proxy port follows the public port.

The settings env does not win everywhere. Desktop resolves the operating-system proxy for the API
host when it spawns the Code tab and, for an HTTP answer, passes it as `HTTPS_PROXY`/`HTTP_PROXY`;
only Claude Code managed settings override that, so a Windows system proxy without a bypass for
`api.anthropic.com` silently routes the Code tab around the intercept. OpenCodex cannot fix this
from its side without writing machine-wide managed settings or the user's proxy configuration, so
`src/claude/desktop-system-proxy.ts` only observes it: on Windows with a Desktop first-party env
(applied or stale), `ocx doctor` reads `ProxyEnable`/`ProxyServer`/`ProxyOverride`/`AutoConfigURL`
and the auto-detect (WPAD) flag in `Connections\DefaultConnectionSettings`, and reports a conflict,
a bypass, no covering proxy, or an undecidable PAC script or WPAD. A failed registry read is
reported as unreadable, never as an absent value, and a stale settings env never earns an `ok`. It
never prints the proxy value and never records a doctor failure, because the CLI and other clients
still route. An applied, selected picker profile uses Desktop's app-owned fixed egress proxy while that proxy is available, including when missing trust leaves the picker pending and `claude.ai` tunnels relay blindly. Missing trust preserves the profile and its selection. The system-proxy observation applies to picker-off installs and pending installs with no applied picker profile.
Doctor verifies the selected profile's loopback CONNECT relay directly, independently of picker trust or effectiveness. Off, absent, unselected, unreadable, stale-settings and unavailable-relay cases retain the registry diagnostic; a credential-bearing main intercept proxy does not count as Desktop's egress relay.

Surfaces: `ocx claude desktop apply [--first-party|--gateway]` in `src/cli/claude-desktop.ts`;
`ocx claude config set --first-party on|off` and the Claude Code page switch control the CLI intent; `ocx ensure` refreshes a stale or absent env while it is on.
`POST /api/claude-desktop/apply` with `mode` ∈ `first-party|gateway|static|hybrid|discovery` and
`GET /api/claude-desktop/status` (`mode`, `riskWarning`, `firstParty.{applied,stale,interceptEnabled,interceptRunning,proxyPort,caCertPath}`)
in `src/server/management/agent-settings-routes.ts`. When no [usable port](../runtime.md#claude-intercept-pair) is bound or configured, only this numeric status field uses `proxyPort: 0` with interception disabled. The native toggle in
`src/server/management/native-integration-routes.ts` applies the resolved mode on enable. Successful toggles with unsaved state return `reason: "first_party_mode_unsaved"` (mode marker) or `reason: "gateway_state_unsaved"` (mode and profile fingerprint); Connect re-apply warns and refreshes observed status. Managed
Windows policy health only applies in gateway mode, because first-party never touches Desktop's own
configuration. Ordinary Chat-tab traffic is out of scope for both modes.

`src/claude/desktop-gateway-state.ts` adopts the exact committed Claude subtree and rebases the live hand-edit guard only after persistence succeeds. Pending disjoint live edits survive; later hand edits remain protected during unrelated whole-config saves. Gateway mode and fingerprint are recorded before cleanup and diagnostic awaits.

### Intercept credential lifetime

`src/claude/intercept/proxy-auth.ts` reads a bounded base64url credential through a checked
regular-file descriptor, rejects links and foreign POSIX owners, and never replaces invalid
existing entries. Creation hardens before no-replace publication. The authenticated listener
reads this current authority for every CONNECT; absence or invalidity denies admission.
Startup refreshes an owned settings env only after a successful CONNECT bind, using the handle's actual port. A port collision leaves settings unchanged; production keeps the configured or derived port so existing Claude processes retain a stable endpoint. An explicit first-party apply can recreate a missing token and the live listener follows it
without restart. Rejected CONNECT requests include a Basic proxy-authentication challenge.
Temporary cleanup failures warn without replacing a committed result or an earlier error;
retained temporary entries keep their ACL memo until absence is confirmed. Established tunnels
are not revoked by this new-connection check.

### First-party model bindings

The intercept preserves the original peer address across Messages request rewrites for local-only provider classification; see the [runtime contract](../runtime.md#claude-intercept-pair). `src/claude/intercept/model-bindings.ts` owns `claudeCode.intercept.modelMap`. In first-party mode the
Code tab picker is filled by claude.ai's model selector config, so no local file can add an opencodex
row; the only lever is the picker's Anthropic id on each request. A binding maps such an id
(`claude-sonnet-4-6`) to a route in the Desktop route vocabulary (`provider/model` or `native/<slug>`).
`src/server/index/serve-options.ts` passes `claudeIntercept` to `handleClaudeMessages` and
`handleClaudeCountTokens` only for the `claude-intercept` ingress; the handlers resolve models against
`claudeCodeForIngress`, a request-scoped `claudeCode` view whose `modelMap` is the global map with the
bindings overlaid (binding wins per key, `native/` targets normalized to the bare slug, global values
left verbatim). The live config object is never copied or persisted with the merged map. Every other
resolution rule is unchanged, so a bound id is translated rather than natively passed through, dated
ids reach undated keys, and an `ocx-route` directive still wins over a bare model id; an explicit gateway selector wins over that legacy fallback. `ocx claude` sessions and the public
Messages listener never see bindings.

`PUT /api/claude-desktop/first-party-bindings` (`{ set?, remove? }`) validates ids and routes against
`buildClaudeDesktopState().models` (available routes, native included), commits through
`mutatePersistedConfig` and adopts the committed `claudeCode` into the live config; `GET
/api/claude-desktop/status` reports `firstParty.modelBindings` and `firstParty.pickerSuggestions`.
Surfaces: `ocx claude desktop bind|unbind` (`src/cli/claude-desktop.ts`) and the dashboard card
`gui/src/components/ClaudeFirstPartyBindings.tsx`. Provider, routing-profile and combo renames rewrite
binding values alongside `modelMap`; keys are Anthropic ids and are never migrated. Invariant tests:
tests/claude-integration/claude-intercept-model-bindings.test.ts and the intercept-versus-public case
in tests/server/claude-intercept-integration.test.ts.

Production apply and status routes use the asynchronous, read-only policy probe in
`src/claude/desktop-policy.ts`. Concurrent requests share one in-flight probe, and its
settled state is cached for 30 seconds. Each registry query is bounded to two seconds;
timeouts and unreadable results report unknown policy state without blocking the server
event loop. Injected probes may return a state or a promise, so isolated callers can exercise the same asynchronous boundary.

### Picker mode: the Desktop egress proxy

The shared CONNECT primitive snapshots and normalizes optional `allowedTargets` authorities at startup; an empty list denies all, and other host/port pairs receive 403
before tunnel selection or dialing. Authentication and loopback refusal remain in force.
The dedicated SSH-remote Claude consumer supplies only `api.anthropic.com:443`; ordinary local and picker consumers omit the option and retain blind forwarding. The option enables no new integration or certificate trust.
Windows trust removal in `src/claude/intercept/picker-trust-windows.ts` requires the exact picker common name and fingerprint before deleting a current-user Root entry. Public recovery certificates are verified as self-signed picker roots before removal; legacy roots may be removed without matching the current installation extension profile.
The Windows client lifecycle lock reuses a successful private runtime-directory ACL verification only while the same directory identity and metadata still match. The lock-only SQLite connection uses an in-memory rollback journal and takes `BEGIN IMMEDIATE` on the same database file, so acquisitions coordinate with older callers without creating and removing an on-disk journal in the verified directory. An observation that changes or cannot be read requires fresh ACL handling. Windows local-CA publication in `src/claude/intercept/local-ca-files.ts` hardens legacy inherited DACLs only after verifying the current owner and exclusively current-user, SYSTEM or Administrators grants; already private directories skip hardening. Newly created exclusive files and directories are hardened before strict owner/ACL verification and before CA access. ACL verification, including inherited SQLite sidecar ACLs, is memoized by bigint device/inode/birthtime within one publication; birthtime distinguishes recycled file IDs while preserving same-volume rename identity. Path and descriptor identity checks remain active on every access, and removed or replaced entries retire their memo.
Native toggle, management/CLI apply, desired reconciliation, startup and picker writers follow the [config-directory hardening barrier](../config.md#opencodex-home-and-live-process-state). Cleanup gates each SQLite lease separately across OS untrust; profile and snapshot writes re-enter after trust/discovery. Admission expires within one ACL deadline without mutation or loss of retained-child ownership. `withFirstPartySecretsSettled` maps timeout to `ca_unavailable` with allowlisted `ca`/`ETIMEDOUT` diagnostics; CA startup never retries this as lease contention, and picker refusal releases its transition lock. Reconciliation and token-producing rollback leaves receive the barrier from their async caller; a CA refusal never wrote settings and needs no settings rollback. tests/claude-integration/claude-intercept-acl-barrier.test.ts gates parent flights and drives deadlines without sleeps. Diagnostics exclude raw exceptions, ACL output, PEMs and tokens.
The authority primitive accepts `validityDays` from 1 through 3650 for short-lived callers; omitted values preserve the existing 3650-day CA lifetime. This parameter does not install trust or rotate an existing authority.

Gateway remains the default Desktop mode. On macOS, Windows and Linux, picker intent defaults on only within the chosen first-party mode: either an explicit Desktop integration `false` or `claudeCode.intercept.picker: false` disables it. Default intent does not install certificate trust; startup and status only inspect trust, and explicit activation owns installation.

When the lifecycle passes `loadPickerRoutes` (the server always does), `startClaudeIntercept` on macOS, or on Windows and Linux with picker intent or an applied profile requiring recovery,
wires Claude Desktop picker mode: a second loopback CONNECT proxy on the dedicated picker proxy
port (`getClaudeInterceptState()?.pickerProxyPort`), used as Desktop's pinned egress proxy. Desktop
also hands that proxy to the Claude Code processes it spawns, and the two trust different CAs, so
the tunnel is chosen per client from the CONNECT head: a tunnel without a browser User-Agent (Claude
Code, trusting only the intercept CA) gets the `api.anthropic.com` intercept and every other target
blind, never the picker; a tunnel with Chromium's `Mozilla/` User-Agent (the app, trusting only the
login keychain on macOS, the current-user Root store on Windows, the user NSS database on Linux) is asked of the picker runtime (`src/claude/intercept/picker-runtime.ts`), which
blind-tunnels every target except `claude.ai:443`.
Production always uses the configured adjacent ports. Lifecycle tests inject only the CONNECT
factory and bind the real handlers on kernel-assigned ports; this preserves request handling while
avoiding the false reservation created by probing and closing a port pair before the ephemeral TLS
listener starts. The injected factory does not change production port selection.
The User-Agent is a routing hint, not a trust boundary: a client that fakes it reaches only what
any local process already reaches (the `api.anthropic.com` intercept is on the Claude Code proxy
too; the `claude.ai` relay verifies upstream and adds no credential) and breaks only its own TLS,
because each terminator presents a certificate only its intended client trusts. `claude.ai:443` is
intercepted only while the runtime's cached
decision is armed: macOS, Windows or Linux, persisted resolved Desktop mode first-party, Desktop intent on,
`claudeCode.intercept.picker !== false`, no disarm latch, listener up, and the current picker CA
trusted in the OS store (`picker-trust.ts`): the login keychain on macOS, the current-user Root store on Windows by exact fingerprint with a verified leaf, the Chromium-selected user NSS database on Linux. A loopback TCP front in `picker-listener.ts`
reads ClientHello ALPN through `src/claude/intercept/client-hello.ts`, reassembling across TCP
splits and up to 16 TLS records within 64 KiB of wire bytes and a 10-second deadline. It splices
the untouched connection to an HTTP/2 server when the client offers `h2`, or to the native
`node:https` HTTP/1.1 relay otherwise. WebSocket connections use the latter: extended CONNECT
is not enabled, so Chromium opens them over HTTP/1.1. HTTP/2 multiplexing avoids the connection
starvation reported in #6511, where SSE subscriptions held Chromium's six per-origin HTTP/1.1
connections and later requests queued before reaching the listener. Upstream remains one
HTTP/1.1 request per client request. Incoming requests and ordinary upstream responses retain
a 64 KiB header allowance for browser session cookies; Bun enforces the HTTP/2 inbound bound
natively, counting name + value + 32 bytes per field and rejecting an oversized stream with
`RST_STREAM ENHANCE_YOUR_CALM` before the request handler runs.
The relay retains its 256-request aggregate ceiling across both HTTP versions and all sessions.
Upload framing, not the method, determines whether input cleanup is needed: HTTP/2 headers
without END_STREAM, or HTTP/1.1 transfer encoding or a positive Content-Length.
Before an upstream response, an accepted upload in `picker-listener.ts` expires after 60 seconds with no body progress. Actual body bytes reset this idle timer, and upstream backpressure pauses it. This idle guard adds neither an overall upload-duration limit nor an additional concurrency cap; existing runtime and protocol limits remain in effect. Body completion, the first upstream response, cancellation and shutdown clear the timer; SSE and long responses do not inherit it. tests/claude-integration/claude-picker-upload.test.ts covers silent upstreams, slot recovery, uploads longer than the idle interval and completed/early-response stream preservation. Rejected unfinished uploads close after their empty reply's writable finishes; HTTP/2 uses the
underlying stream's finish event rather than the compatibility response's finish event, which
waits for both stream halves to close. HTTP/1.1 refusals advertise `Connection: close` only while input is unfinished.
Early replies stop relaying unfinished input only after the downstream writable finishes or the
response closes; upstream request closure alone does not prove a buffered reply was delivered.
After a complete response, HTTP/2 closes only that stream with `RST_STREAM NO_ERROR` (RFC 9113
§8.1), including a complete generated 502. Without a complete downstream response, cleanup uses
`CANCEL` for a premature downstream close or an upstream close without a reply.
HTTP/1.1 refusals, generated 502s and early replies advertise `Connection: close` only while input is unfinished; after the writable finishes,
the listener unpipes the upstream upload, reads and discards remaining input, and ends the socket
gracefully so queued response bytes flush. Before a complete reply, cleanup aborts the HTTP/1.1 socket
without a success response, or cancels only the HTTP/2 stream. The request-side drain adds no upload deadline or byte cap and does not wait for request-body
completion before ending the response side. Bun 1.4.3's HTTP server ends a `Connection: close`
response with `socket.destroySoon()` before the listener's own finish handler runs, which reset
the splice before the reply reached the client; every HTTP/1.1 reply that closes unfinished input
(refusal, generated 502, early upstream reply) therefore replaces that socket's `destroySoon` with
the same resume-and-`end()`. The TCP front
enables half-open reads once a ClientHello is recognized and, when the backend side ends, unpipes
and keeps discarding client ciphertext, so a client still writing an abandoned upload reads the
reply and FIN and can close (Bun 1.4.2 otherwise left it open). That front-side discard is bounded:
once the reply has flushed to the client socket (`finish`), the connection is dropped after
`PICKER_ABANDONED_INPUT_LINGER_MS` (30 s), so a peer that keeps trickling an abandoned upload cannot
hold it until shutdown (#6984). The timer is armed only after the reply has left the process, so
it cannot cut a reply that is still being written; `finish` is not peer receipt, though, and a client
that also stops reading for the whole budget can still lose unread reply bytes when the drop fires.
A connection that closes first cancels the timer. Body completion removes the input-cleanup listeners,
leaving long-lived responses and SSE subscriptions independent of upload cleanup. Completed HTTP/1.1 uploads retain keep-alive on generated 502s and can reuse the same client socket.
tests/claude-integration/claude-picker-upload.test.ts covers headers-only refusals on both
protocols, byte-exact early replies under backpressure, completed uploads with SSE, cancellation,
failure and shutdown cleanup, and healthy sibling streams.
The picker CA (`picker-ca.ts`) carries critical
name constraints permitting only `claude.ai` and excluding every IPv4 and IPv6 address. Its exportable
signing identity is protected by the OS credential store and scoped to the canonical config directory;
normal restarts reuse the same validated certificate and key. No plaintext picker signing key is
stored in that directory; public certificates and non-secret identity metadata remain under
`<OPENCODEX_HOME>/claude-picker/`. Every unbound intercept startup attempt makes a best-effort cleanup of legacy `ca.key` before eligibility checks, including client role, disabled routing/interception, and ephemeral public ports; cleanup failures do not block startup. See the [runtime lifecycle contract](../runtime.md#claude-intercept-pair). Linux, like Windows, constructs the picker CA, credential store and proxy only with picker intent or an applied profile requiring recovery; otherwise the main intercept pair alone starts until an SSH remote requests its dedicated restricted listener. Each Linux picker root is installed under its own NSS nickname (`opencodex Claude Desktop Picker CA <SHA-1>`). Cleanup uses that nickname only and confirms the outgoing DER is absent across the whole database.
On restart the lifecycle keeps the applied profile and restores through the controller with
`allowTrustPrompt: false`. An unchanged approved identity with an available credential store needs
no macOS Certificate Trust Settings add/remove operation. Missing, revoked or unknown trust leaves the picker pending; restart and status never install trust. Explicit `on`, `trust`, or first-party apply completes the trust step, including the Windows current-user Root confirmation when needed.
Legacy predecessor cleanup may still require consent during migration. Native keychain unlock and
application-access dialogs are controlled by macOS; restart or upgrade does not guarantee their absence.
`picker-ca-store.ts` owns the versioned OS credential service, canonical-config identity namespace,
bounded exact-shape payload, full constrained CA profile, validity and P-256 private-key match validation.
`picker-ca-persistence.ts` validates public `authority.json` and `authority-init.json` records under
the canonical CA lock, rejecting symlinks and mismatched pre-open/path and descriptor identities.
Device and inode comparisons use bigint stats so distinct full-width file IDs cannot alias through numeric rounding. Zero inode identities and changed `ctimeNs` between the path snapshot and opened descriptor are rejected. Initialization journals the config identity, new fingerprint and public
predecessor before writing the credential, verifies readback, then commits metadata and publication;
it removes the journal last. Recovery requires matching journal/store identity; missing initialized
credentials, unavailable storage or inconsistent metadata fail closed without publishing a replacement.
Gateway/off startup does not read or initialize an OS picker credential unless an applied picker
profile needs recovery. macOS, Windows and Linux retain a dormant runtime/controller for explicit activation;
Windows and Linux without picker intent or an applied profile defer relay binding and refresh. Activation uses the same persistent authority path.
On macOS trust is added without a policy string: Chromium
skips host-scoped trust settings, so `inspectPickerTrust` treats a current CA whose exported user
trust settings carry `kSecTrustSettingsPolicyString` as untrusted and an explicit trust step replaces it; an
export it cannot read makes trust `unknown`, which never arms. On Windows trust is the current-user Root store entry matching the exact fingerprint with a verified leaf. The PowerShell runner terminates its child on timeout or output-read failure and preserves the failure category. On Linux `src/claude/intercept/picker-trust-linux.ts` selects Chromium’s NSS database. An existing `~/.pki/nssdb` takes priority, then the path is `${XDG_DATA_HOME:-$HOME/.local/share}/pki/nssdb`. Trust requires an unambiguous matching picker root with the SSL `C` flag. The database directory and files must be owned by the current user, without group or world writes or symlinks. Installation checks for `certutil` before creating the selected database. A missing `certutil` (libnss3-tools or nss-tools) reports `unsupported`. The runner terminates the child on timeout or output overflow. A rotated-out picker certificate is removed from the login keychain on macOS, the current-user Root store on Windows or the user NSS database on Linux as its replacement is published, and a failed removal stops the picker arming. Publication of `ca.pem` and `ca-owner.json` happens only inside the
`ca.lock.sqlite` lock (`picker-ca.ts`): lock acquisition is reported separately from the
callback, so a busy lock publishes nothing, and a missing or mismatched owner record for our own
certificate is rewritten under the lock so a second process cannot rotate out a live owner's
authority. The owner record carries the OS process start identity where the platform exposes one,
so a reused PID does not count as the live owner; an older record without one still counts as live
unless, on macOS, the PID's process started after the record was written.
During legacy migration, before a replacement changes `ca.pem`, the outgoing certificate's **public** PEM and its
SHA-1/SHA-256 go to `pending-untrust.json` (mode 0600, no key material); only one such record may
exist, and a default `ensurePickerCa` call (the controller's enable/trust path) refuses while it
does. Activation (`runtime.ts` and the controller via `picker-ca-startup.ts` and `picker-ca-cleanup.ts`) drains that record before and after
migration. When a live owner still publishes the recorded certificate, the drain defers. Otherwise it
untrusts a private copy of the public PEM and acknowledges the exact record after confirmed removal or absence.
On Linux, trust installation holds the authority lock and records the CA fingerprint, canonical NSS path and device/inode identities of the directory and `cert9.db` in `linux-trust-store.json` before adding trust. Rotation copies the store identity to the pending record. Both records and their state directory must be owned by the current user and lack group or other write permissions. The reader checks the journal’s device and inode against the opened descriptor and reads from that descriptor. Cleanup retains the record if its bound store is missing, unsafe or replaced. For an older record without a binding, cleanup checks the legacy, default XDG and current XDG databases. When the exact root is found in one database, cleanup records that identity under the authority lock before deleting. A retry can then confirm absence in the bound store. Multiple matching databases leave the unbound record pending. If the scan finds nothing to remove, cleanup reports how to retry with the original `XDG_DATA_HOME`.
Linux cleanup verifies the pending root's constraints and fingerprint. For same-subject certutil exports, a read-only lookup of the NSS SQL token binds the nickname to its DER. Ambiguous reads and alternate nicknames keep the pending record. Cleanup verifies the exact DER before deletion and checks absence and surviving trust attributes afterward. While the drain is
incomplete and a profile is applied, the lifecycle binds a blind-only CONNECT relay on the
profile's recorded `egressProxyUrl` port instead of the picker: Desktop keeps its network path, no
TLS is terminated, no trust is added, and the profile row, its previous selection and the retry
intent stay untouched. A port held by another process is not taken over; the relay start fails with
a warning and the row stays for the next start. The relay is chosen over restoring the pre-picker
profile because a restore is an ownership-sensitive Desktop write that would discard the retry
intent and cannot repair the URL a running Desktop already pinned. The `claude.ai` relay verifies the upstream
certificate, streams every body and upgrade unchanged, and rewrites only `/bootstrap` and `GET /api/organizations/<org>/model_selector/<surface>` responses for local Desktop Code surfaces (`ccd`, `code`, `code_projects_coordinator`, `code_projects_threads`), never remote `ccr` or VM-backed `cowork` (`picker-bootstrap.ts`; 3P gateway-mode state updates use local IPC, not a `claude.ai` SSE frame), failing open to the original bytes; the model list
comes from a persisted snapshot (`picker-models.ts`), filtered by `resolveAdmittedCodexModelEntitlements` and `claudeCode.desktopModelVisibility` in `src/server/index/claude-intercept-lifecycle.ts` (whose `buildInterceptDesiredClients` observes Desktop mode live), so a catalog fetch never waits on discovery. Picker aliases carry `[1m]` for long windows (`src/claude/long-context.ts`: at least 1M, or at least the 829,800 default compact window), and Claude models on either Anthropic pool only at a genuine 1M. The picker cannot guarantee the Desktop runner's compaction environment, so an 872k route that outgrows its window relies on the `prompt is too long` envelope, which Claude Code compacts on; Desktop 3P `supports1m`/`prefer1m`, discovery `· 1M` rows and generated subagent markers use the same rule. `claudeCode.contextAccounting` (`src/types/config.ts`) is absent for the 1m default; the only stored value is `"200k"`, which stops automatic `[1m]` marking and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` injection, drops Desktop 3P `prefer1m` while keeping `supports1m`, and still lists genuine 1M discovery rows. An explicit `[1m]` selector stays. `ocx claude config set --context-accounting` and `PUT /api/claude-code` write it (`"1m"` deletes the key). A
CONNECT to claude.ai that arrives before the first refresh waits at most 3 s, then goes blind. A
picker proxy bind failure only disables picker mode; a picker construction or start failure closes
every socket the start had bound before rethrowing. Ordinary session cookies within the header
allowance relay unchanged. Upstream header overflow returns an empty 502 and logs the fixed
reason `upstream:headers-too-large`; other records contain only method, `bootstrap` / `model_selector` / `other`,
status, and fixed rewrite outcomes. Header values and request paths are not logged.
Upgraded connections retain raw TLS relay semantics; their upstream bytes do not pass through
the ordinary HTTP response parser. In `src/claude/desktop-3p-startup.ts`, `ensureDesktop3pRegistry` and Messages ingress miss-recovery (`recoverDesktop3pAliasIfNeeded`) rebuild a nonempty partial registry in one bounded, cooldown-guarded flight when a configured `desktopProfile` alias is missing (#9369), failing closed with recoverable HTTP 503 (`desktop_model_mapping_unavailable`) when discovery cannot establish that route and HTTP 400 for aliases outside the active profile (tests/claude-integration/claude-desktop-alias-recovery.test.ts).

### Picker catalog rewrite bounds

`src/claude/intercept/picker-budget.ts` preflights plain JSON before copying injected rows.
Each retained field value and key is limited to 64 KiB of serialized UTF-8, each added row to
256 KiB, and the whole response to 4096 added rows and 2 MiB of added JSON (including separators).
All selected surfaces, including duplicate surface ids, share that budget. The original body plus
reserved additions must fit 16 MiB before deep clones or final serialization. The CLI's explicit
bootstrap fallback uses the same budget, including space for a newly created options property.
A refused rewrite leaves every original row and the upstream response unchanged; it never publishes
a partially extended picker. Small nested capabilities/thinking metadata retain their shape,
while presentation/version stripping, descriptions, context windows, and surface eligibility keep
their existing rules. Regression coverage is in tests/claude-integration/claude-picker-bootstrap.test.ts
and tests/claude-integration/claude-cli-picker.test.ts.

`src/claude/desktop-picker.ts` owns every mutation while a server is running. One controller lock
serializes `enable`, `disable`, and `transition`; the latter wraps a whole Desktop mode change so
cleanup, mode/profile commit, and the optional picker enable cannot race. `runDesktopTransition` uses
that controller when one exists. With no controller (intercept disabled, client role, or a failed
picker-proxy bind), its offline operations remove leftover picker artifacts without creating a
terminator, and refuse enable with `proxy_unavailable`.
Windows with picker intent off retains a dormant controller without binding the relay or starting refresh. Enable checks mode, integration and preference, then binds and starts under the lock. Concurrent enables share one relay; failed lazy binds can retry. State and handle publish the bound port, and shutdown closes it.

The controller disarms the picker runtime before disable or cleanup. The disarm latch makes new
`claude.ai` CONNECTs blind immediately and is cleared only by a completed, checked enable. If an
enable attempt added trust and a later check or profile write fails, it removes that trust again;
an earlier successful picker profile keeps the trust it needs. The owned profile helpers in
`src/claude/desktop-picker-profile.ts` use the standard row `opencodex-picker`, whose file contains
only `egressProxyUrl`. The previous Desktop selection is stored in
`<configDir>/claude-picker/profile-state.json`, never in Desktop's `_meta.json`. On Windows the same row is written through the existing `%LOCALAPPDATA%` configLibrary writer. Full `ocx uninstall` (`src/cli/uninstall-client-state.ts`) runs the same picker cleanup after Desktop disconnect and before config removal: profile release, current-root untrust, then the pending-predecessor drain. Any residual refuses removal, so `ca.pem` and the pending journal still name the root a retry must untrust.

The local controls are `ocx claude desktop picker on|off|status|trust`; CLI help, toggle messages and GUI trust states use OS-neutral certificate-trust wording. With a live server, `on`, `off`, and transition cleanup use the controller; `trust` performs the operator's local OS trust step (login keychain on macOS, current-user Root confirmation on Windows) and then reports the result to the server. Before installing the root, the CLI independently
requires the picker common name on a self-signed CA and the exact critical `claude.ai`-only DNS
and all-IP exclusion constraints, plus the full minted extension profile — critical `CA:TRUE`
basicConstraints, a `keyCertSign|cRLSign`-only keyUsage, a non-critical subjectKeyIdentifier, and
nothing else — so a forged root carrying leaf privileges (SAN, serverAuth EKU, digitalSignature)
is refused. Matching the live server's reported fingerprint is an additional check, not a
replacement for certificate-scope validation. Without a server, `on` is refused and `off` removes
owned artifacts locally. The management surface accepts `GET /api/claude-desktop/picker` and
`PUT /api/claude-desktop/picker` with `{ enabled, persist, trustedLocally?, callerAddedTrust? }`;
unknown keys are rejected, a successful enable/disable or reported refusal returns `200 { ok: true,
picker }`, and enabling without a controller returns `503 { ok: false, code: "picker_proxy_unavailable",
picker }`. `GET /api/claude-desktop/status` and `POST /api/claude-desktop/apply` expose the same
`firstParty.picker` status; first-party apply includes `picker` in its response. Selecting the
profile requires a full Desktop quit and reopen.

## Connected Claude Desktop profiles

The connection's local Codex readiness check follows the [selected-runtime probe contract](../runtime.md#remote-hub-hardening-ownership); general status hands its resolved command to this check instead of probing the version twice.
It does not discover lower-priority alternatives after a valid selection or alter Desktop ownership.

Connected `ocx claude desktop apply` reads the hub's Desktop snapshot and writes the hub origin
and exact hub-issued IDs to the local Desktop configuration. Static/hybrid embed the entries;
discovery-only keeps discovery on the hub. The hub owns family assignments and defaults; local
show/edit/import/export operations do not manage that profile. After hub changes or historical
client-only aliases, apply again and reselect the model. Connected `import --apply` is explicitly
unsupported and refuses before saving the import.

`src/claude/desktop-discovery-inputs.ts` owns the shared Desktop discovery projection used by
startup registry initialization and server discovery. `src/server/index.ts` exposes the explicit
`GET /v1/models?ids=desktop&format=desktop-config` snapshot, shaped as `{version:1,models:[...]}`
and sent with `Cache-Control: no-store`. `src/client/hub-client.ts` downloads it with the existing
data credential; `src/cli/claude-desktop.ts` selects connected apply, and `src/claude/desktop-3p.ts`
writes the resulting local Desktop configuration. No admin token, hub-profile upload or local
alias regeneration is part of this flow. A [retryable snapshot error](claude-desktop-model-visibility.md#where-it-applies),
unsupported hub, invalid snapshot or unavailable model leaves the applied profile in place. Like the
Anthropic model list, the snapshot is empty while the [Messages surface](../data-planes/protocol-paths.md#settings) is closed.

Managed profile assignments persist `claude-opus-4-8-YYYYMMDD` slots across 2026-2035, not 2026
alone. The original 2026-only design held 365 slots and failed with "all 365 encoded date slots are
occupied" once a catalog exceeded 365 routes, because stale assignments are retained by design and
the set only grows. 2026 is still allocated first, so existing assignments keep their slots, and
2027-2035 are reached only after it fills. Years before 2026 stay rejected: dated ids such as
`claude-opus-4-8-20250201` are real Anthropic snapshot ids and the inbound decoder relies on that
distinction. At render time each stored slot becomes a unique `claude-fable-5-pXXX` wire
id, disjoint from the historical three-character hash namespace. Desktop 2.31226 recognizes
the fable prefix in its effort fallback, whereas a suffixed Opus id misses its canonical table
(#7006). This is client compatibility, not authoritative per-provider effort metadata.
Claude Desktop strips terminal
dates when comparing active-session model identity, so writing
the persisted date slots directly would collapse every managed route to `claude-opus-4-8` and
suppress `set_model` between them (#3782). The registry accepts dates and previous
`claude-opus-4-8-pXXX` wire IDs during migration. If an
active real Anthropic id claims a persisted date slot, reconciliation reallocates the non-Anthropic
route before rendering. If any synthetic or compatibility alias matches an active real Anthropic id,
the conflicting routed row or compatibility binding is omitted with a warning, and the real
Anthropic identity remains unclaimed; a profile alias can never overwrite native routing.
`src/claude/desktop-profile.ts` owns the slot range and wire conversion.
The native launcher (`src/cli/claude.ts`) clears proxy-only profile IDs, except genuine
IDs known from the registry or declared models/profile. Active synthetic bindings take
priority over stale declarations. Discovery uses `resolvableDesktop3pAlias` in
`src/claude/desktop-3p.ts`: synthetic IDs must decode to their advertised route;
real Anthropic IDs retain identity passthrough.

Persisted date-shaped Desktop IDs can overlap genuine native model IDs. When available discovery and
mapping evidence cannot resolve one, Messages and count-tokens return HTTP 503 with the fixed
`desktop_model_mapping_unavailable` error rather than classifying it as invalid. Unknown legacy hash aliases
remain HTTP 400; neither case reaches date-stripping or fallback routing. Known/registered IDs,
exact operator mappings and recognized native IDs keep their existing handling. Discovery refresh
or reapplying the connected hub profile may supply the missing mapping; retry alone does not
guarantee resolution.

The remote-alias slice does not change thinking/redacted-thinking replay or prompt-cache
behavior. Those remain the separate request tracked in #3719; proxy admission alone does not
establish native Anthropic passthrough or imply that translated Anthropic caching is disabled.

### Desktop ownership across the connection lifecycle

`src/claude/desktop-remote-store.ts` owns the first protected restoration baseline and the
connection-owned Desktop fields. `src/cli/claude-desktop.ts` handles connected apply, while
`src/client/connect.ts` coordinates key rotation/recovery and disconnect. Reapply and rotation retain the original
baseline. Restoration merges into current user fields, preserves unrelated profiles, and restores
the previous selection only while the managed profile is still selected. A later valid user
selection is not changed. A newly created profile with user additions is retained in readable
standard mode instead of deleting those additions. An ordinary empty Desktop remote-state directory without a receipt is treated as absent; a nonempty, unreadable or symlinked directory remains unsafe.

During initial enrollment, `src/client/state.ts` records a pending key fingerprint before the token
is published. Service uninstall retains only the matching key; an unsafe or unreadable marker leaves cleanup unverified. Connect clears its marker on commit or rollback; the marker
does not claim any Desktop restoration ownership.

A proven legacy current-hub/recognized-key profile without an original baseline can be adopted
by apply, rotation/recovery or direct disconnect without a new flag or prerequisite reapply.
Its explicit standard-fallback outcome is distinct from original restoration: only owned gateway
settings are removed, with user fields and independent valid selection preserved. Unknown keys,
changed managed fields or damaged restoration records remain conflicts, not permission to capture
new originals or overwrite user data. A key Desktop sealed in place (`__sealed__:v1:`) is not unknown: it is checked as a known key, so the profile still matches only while every other managed field does (#9052).

Rotation changes credentials without changing model IDs, family/default choices or selecting the
managed profile again. The CLI reports `rotation: "committed"` only for the new active generation;
`rotation: "rolled_back"` means the previous generation was retained/restored and must not claim
revocation of that previous key. Incomplete recovery keeps the operation unresolved. Disconnect
restores Desktop even with `--keep-catalog`; retries preserve the original catalog choice and must
not clear a newer connection. Authorized uninstall completes or resumes owned Desktop cleanup
before removing OpenCodex state, and preserves recovery state when cleanup conflicts or fails.

The server-owned applied marker (`claudeCode.desktopProfile.appliedFingerprint` and
`appliedAt`) is committed through `src/claude/desktop-applied-marker.ts` only while the
persisted desired profile still matches the exact profile handed to the Desktop writer and
its prior fingerprint and time are unchanged. Sync compares profile presence, content and
both marker fields before committing; an initially absent profile can receive a marker, while
a concurrently deleted or changed profile or a newer marker is left intact and the existing
skip outcome is reported. Provider-change auto-apply requires a present profile and emits a
generic diagnostic when the same comparison declines its marker. Default-family key order
does not change desired content; the comparison uses each family's selected route.

The profile PUT in `src/server/management/agent-settings-routes.ts` validates against a
persisted profile snapshot and commits only `claudeCode.desktopProfile` under the config
mutation lock. Client marker fields are discarded. Unchanged desired content keeps the
latest persisted marker, including one committed while the PUT awaited model discovery;
a concurrent desired-profile edit declines the PUT with 409 instead of being overwritten.

These guarantees concern files on disk. Fully quitting and reopening Desktop is required after
apply, rotation/recovery or restoration; there is no automatic process restart or guarantee that
a running app discarded a key. Local disconnect does not revoke the hub key or remove arbitrary
external copies. Model-list snapshot version 1 remains a read-only contract, not a new lifecycle
or profile-upload API. Thinking replay and prompt caching remain separate in #3719.

The shared Responses path follows the [bounded multipart recovery contract](../subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

Connected `ocx status` diagnostics follow the shared
[status credential binding](../runtime.md#remote-hub-status-credential-binding).

The smaller `_remoteHub` annotation from `src/cli/config-command.ts` is intentionally independent
of Desktop recovery and catalog readiness. It observes only the validated client record and local
data-token ownership, so displaying configuration cannot enter Desktop or client lifecycle work.

## Claude Desktop config-library resolution

`src/cli/claude-desktop-profile.ts` provides explicit runtime profile show/import through GET/PUT `/api/claude-desktop`. Bounded JSON input uses the canonical profile validator and the server retains unavailable-model, applied-marker and concurrent-save guards. Import saves desired state only; existing local show/import/apply commands retain their separate targets. The profile branch is dispatched before apply-mode aliases and never falls back to a local write.

The Desktop profile writer and the management status probe share
`resolveDesktop3pConfigLibraryPath`. The resolver reproduces Desktop's own rule rather than a guess:
an explicit `CLAUDE_USER_DATA_DIR` (or the opencodex override) wins; on Windows
`%LOCALAPPDATA%\Claude-3p` wins; otherwise the Electron user-data path gains a `-3p` suffix if it
does not already have one. `configLibrary` is appended to that root.

`Claude-3p` is Desktop's real directory name, assembled at runtime from `"Claude" + "-3p"`, which is
why searching the app bundle for the literal string finds nothing. It is not a legacy path to migrate
away from. Resolution stays a pure function of (env, platform, home) so the Windows branch is
testable on any host: stubbing `process.platform` does not propagate to `os.platform()` under Bun.

> Decision record: [ADR-0046](../decisions/ADR-0046-claude-desktop-config-library-resolution.md)

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](../dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger. Upstream API-key usage follows the [physical-attempt account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

Connected CLI usage follows the [client-scoped hub usage contract](../dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

Client usage transport follows [the runtime contract](../runtime.md#lifecycle), independently of Desktop inference.

The unregistered executor CLI module stores Remote Workspace state separately from client configuration; see [Remote Workspace](../remote-workspace.md).

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](../remote-workspace.md) owns that integration.

Listener startup diagnostics follow [the runtime lifecycle contract](../runtime.md#lifecycle); malformed optional listener blocks follow [config loading](../config.md#config-surface).
Chat helper admission in `src/server/responses/core.ts` follows the
[deferred stored-main contract](../providers/openai-tiers.md): only a needed Direct OpenAI helper
claims stored main, after terminal vision, routed vision and search exclusions.

Desktop requests routed to the Codex pool use the shared [automatic plan exclusion contract](../providers/openai-accounts.md#automatic-pool-plan-exclusions); explicit account-qualified targets retain their selection semantics.

The management quota DTO keeps Combo editing aligned with scoped inference evidence;
see [Combo editor routing quota](../dashboard-and-usage.md#combo-editor-routing-quota).

Codex pool settings and their consumers follow the [reset-first ordering contract](../providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback, preserved affinity, strategy-specific threshold summaries, and shared short-observation freshness for switch warnings.

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](../transports/responses.md).

Provider summary defaults are Responses-specific and do not rewrite connected Claude Desktop profiles. See [inbound compatibility](../data-planes/inbound-compat.md).

Claude replay carries [Go conversation affinity](../data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch)
privately to final dispatch; preliminary route selection does not inject Go-only headers.

The explicit sync coordinator also accepts Cline CLI as a separate file integration. Its [paired-file recovery](integrations.md#cline-paired-files) is owned by the generic integration journal, independently of Desktop profile snapshots.

`claudeCode.stabilizePromptCache` is a default-off operator setting for
[translated instruction stabilization](../data-planes/inbound-compat.md#opt-in-claude-instruction-stabilization).
Config JSON preserves the boolean; only literal true activates the transform, which drops recognized token footers and retains TaskCreate nudges as trailing user messages.
The lightweight top-level CLI help counts Cline CLI among the fifteen registered export clients; registry parity remains covered by the client help and integration tests.

Native Chat applies qualifying effort ceilings independently of model pins; pin selection precedes the cap and only pins or cap rewrites enter wire mapping. The [catalog effort contract](../catalog.md#ultra-reasoning-level) records the V1/compaction exemptions and caller-preservation boundary.

Pool quota producers and account commands follow the [bounded raw-observation contract](../providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

The account history response can include a [low-confidence effective capacity estimate](../providers/openai-accounts.md#observed-effective-token-capacity); usage normalization retains local-answer provenance so local responses cannot supply samples.

Account quota surfaces use [safe probe diagnostics](../transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

Combo child requests normalize effort and thinking controls against the selected target while retaining reasoning summaries; strict unknown targets preserve caller controls. The [Responses transport owner](../transports/responses.md) documents this boundary, and native Chat also honors explicit per-axis capability declarations; in the default `decide` mode an initial JEV null choice separately strips caller effort.

Live sideband admission and its bounded upstream handshake follow the [runtime contract](../runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.

OpenCode is a separate launcher: its management catalog read retains local admin authority in the parent, while generated provider blocks reference only the child admission environment. It does not change Desktop configuration ownership.

The [explicit model-capability contract](../config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Exact [model input declarations](../config.md#explicit-per-model-capability-declarations) now feed text-only eligibility and catalog hints; existing image-description/omission handling consumes them before the main upstream send.

Provider-scoped approval reviewer settings are projected by the [catalog owner](../catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](../transports/byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](../transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](../transports/streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](../gui-and-management-api.md#fast-selector-rows-setting).

The [compaction routing override](../transports/responses-failover.md#compaction-routing-overrides) is scoped to Codex Responses metadata and original Responses ingress; Claude Messages replay retains its own routing.

## Routed bundled-skill text

Translated tool results in `src/claude/inbound.ts` retain nonempty string `tool_reference.tool_name` values as `Tool loaded: <name>` text lines in the paired `function_call_output`, preserving mixed-content order and the error marker. Each marker ends with a newline and starts with one after text that does not, because text-only tool output is joined without separators downstream. References describe client output; they do not independently authorize executable tools, enable translated server-side deferral, or alter native passthrough. Opt-in [append-only discovery](../data-planes/claude-tool-loading.md) relocates only currently declared deferred definitions on selected Responses routes. tests/claude-integration/claude-inbound-tool-reference.test.ts covers reference-only results, mixed/error output, malformed names, caller immutability and the real Responses parser.

`src/claude/inbound.ts` bounds the text-carrier skill-directory probe to 4,096 UTF-16 code units, plus one character to recognize the terminating newline. A longer first line is preserved intact instead of being scanned or stubbed; normal POSIX, Windows, mixed and UNC separators retain their basename matching. The existing 10,000-character payload threshold and `claudeCode.blockedSkills` policy remain: `claude-api` is blocked by default, and an explicit empty list disables elision. Native Anthropic passthrough and tool-call/result pairing are unchanged. tests/claude-integration/claude-inbound.test.ts covers the exact 4,096/4,097 boundary and a long newline-free carrier.

`src/claude/inbound-content-options.ts` strips Claude Code's leading `x-anthropic-billing-header:` line from a string system prompt or from the first text block of a system array before it becomes Responses `instructions`, dropping a block left empty. The line's `cch` value rotates per request, so keeping it made the translated prefix and the system-derived fallback `prompt_cache_key` change every turn (#6627). The match is anchored at the prompt start, like the Antigravity strip in `src/adapters/google.ts`; native Anthropic passthrough does not use this translation and keeps the client preamble. tests/claude-integration/claude-inbound.test.ts covers string and array systems, header-only blocks, later mentions and key stability. The same module's `declaredAnthropicServerTools` reads the caller's typed `web_search_*` / `web_fetch_*` / `advisor_*` declarations unchanged; `src/server/claude-messages.ts` hands them to the Responses core out of body, like the native reasoning replay, and the core keeps them on `parsed._anthropicServerTools` only for `inboundWire: "anthropic"`, so native declarations remain separate from the translated catalog. Restricted hosted search is omitted from translated Responses/Chat catalogs and valid deferred functions remain callable under the [translated tool admission contract](../data-planes/claude-tool-loading.md#translated-tool-admission). `replayedAnthropicServerBlocks` does the same for the completed `server_tool_use` + `web_search_tool_result` / `web_fetch_tool_result` / `advisor_tool_result` runs in the caller's assistant history, which the translated body drops: each run is keyed by the block that follows it (a `tool_use` id, text, a thinking signature or redacted thinking data); an anchor that repeats anywhere in the assistant history, string content included, names no single owner, so its run stays dropped. Each result must follow exactly one matching server call in the same assistant turn, with the same id and tool type; duplicate ids, orphan results and reversed pairs stay dropped. Calls require a plain input object with a nonempty `web_search.query` or `web_fetch.url` string. An Advisor call requires an empty input object and its result content exactly one documented variant with string fields (`advisor_result.text` or `advisor_redacted_result.encrypted_content`, each with an optional `stop_reason`, or `advisor_tool_result_error.error_code`); `hasNativeOnlyTool` counts the Advisor as carried, so it never makes a translated combo child native-only. Validation walks the original block sequence once and never pairs a result with a later call. The adapter also drops a streamed result whose matching call or complete input is unavailable, preserving the text without synthesizing an empty-input call. The map travels as `parsed._anthropicServerReplay`. tests/claude-integration/claude-translated-server-tools.test.ts covers the Anthropic wire, a third-party Anthropic-compatible endpoint and a GPT leg. The translated Messages lane preserves the caller's output cap for non-canonical Responses gateways; canonical ChatGPT parameter stripping remains in its adapter. An explicit operator `cacheRetention` wins; otherwise `src/claude/inbound.ts` selects long retention when every declared caller breakpoint requests one hour and short retention when any breakpoint pins another TTL ("5m"), including nested content and top-level automatic caching. Breakpoints without a TTL express no preference and take the destination default from `src/adapters/anthropic/cache-retention.ts` (1h on first-party `api.anthropic.com`, 5m elsewhere).

`src/claude/outbound.ts` carries a Responses provider's own `encrypted_content` in an `ocxr1:` `nat` envelope (`src/responses/reasoning-envelope.ts`) only when the serving attempt has committed and `src/server/responses/core-replay.ts` supplied a durable destination and credential owner. The `nat.tag` HMAC binds the exact blob to that owner and the installation's persisted salt. `src/claude/inbound.ts` restores the blob and item id only for the same client-facing model; each route binding verifies the tag against its effective endpoint, including `responsesPath`, and generation-bearing credential, then removes a mismatch from both the raw reasoning item and the parser's thinking-signature carrier before send. Missing owner or tag fails closed, including direct-forward credentials and OAuth generation changes. Native Anthropic ingress projects away every `nat` on both native branches, dropping blob-only blocks and leaving signed or visible-text fields intact. A thinking block that closes before serving commit has no `nat`. Translated bodies that reason request `include: ["reasoning.encrypted_content"]`; a body without reasoning does not. Anthropic `sig` and `red` envelopes keep their existing behavior. tests/claude-integration/claude-native-reasoning-provenance.test.ts covers route ownership and native projection. For a streamed Responses refusal, `src/claude/responses-message-blocks.ts` holds the delta text, charged to the translator budget. On a completed or accepted incomplete turn it sends the terminal refusal text, or the held text if the terminal has none or only its beginning, after the other content. Other endings discard it. Both translators mask the refusal text with the serving attempt's outbound credentials, which `src/server/responses/passthrough-delivery.ts` supplies through the `refusalMask` option.

## Claude Code picker descriptions

Routed discovery projects reasoning support independently of effort rungs: fixed reasoners retain thinking support without controls, toggle-only models expose enabled thinking without adaptive effort, and explicit false capability declarations constrain the projection. Unknown legacy axes retain their ladder-based defaults. `src/claude/model-info.ts` gives every readable (`idStyle: "readable"`, Claude Code CLI) `/v1/models` row a `description` that Claude Code 2.1.257 and later shows under the picker entry instead of the generic "From gateway": `Routed by OpenCodex to native <slug>` for native rows and `Routed by OpenCodex to <provider>/<model>` for routed rows. The 1M copy keeps the base description and a Fast sibling appends ` · Fast`. Fast-eligible native OpenAI models also expose `--fast[1m]` when their ordinary `[1m]` sibling qualifies, preserving the native input ceiling and Fast description in both readable and hashed discovery; routed listing and tier policy are unchanged. tests/codex-integration/fast-row-listing.test.ts and tests/claude-integration/claude-models-discovery.test.ts cover this projection. Desktop 3P rows keep the ModelInfo shape without a description. A routed row's `display_name` is `<label> (<provider>)`, where `configuredRoutedModelLabel` resolves `customModels[].displayName` before `providers.<p>.modelDisplayNames[<id>]` (read from config rather than `CatalogModel.displayName`, which also carries Codex alias and catalog-metadata names) and falls back to the listed model id; 1M and Fast siblings inherit it, native rows never consult it, and a fastMode-rewritten Cursor row keeps its listed id. Claude Desktop 3P `labelOverride` entries (`src/claude/desktop-3p.ts`, `/v1/models?ids=desktop&format=desktop-config` and `buildClaudeDesktopState`) use that same configured label directly when it passes `isDesktop3pLabelValid` (`src/claude/desktop-3p-guard.ts`) and fall back per row otherwise, and `GET /api/claude-desktop/status` marks an applied gateway profile stale when a listed model's configured label changes. `src/claude/gateway-cache.ts` preserves a string `description` when it refreshes and rewrites the gateway-model cache and drops any other type. tests/claude-integration/claude-model-info.test.ts and tests/claude-integration/claude-gateway-cache.test.ts cover both.

## Claude Code routed aliases and the context window

`src/claude/alias.ts` mints Claude Code CLI aliases as `ocx-claude-<provider>--<model>`, or `ocx-claude2-` with `~s`/`~t` escapes when the model id holds `/` or `~`. The id contains `claude`, which the picker requires, and does not start with `claude-`: Claude Code 2.1.278 accounts an unrecognized `claude-` id at 200k and applies `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to it only with `DISABLE_COMPACT=1`. Saved `claude-ocx-`/`claude-ocx2-` ids still decode, and `src/claude/context-windows.ts` and the connected-client map `readConnectedClaudeContextWindows` in `src/cli/claude.ts` register both spellings at the same window, and `decodeFablePickerAlias` in `src/server/claude-messages.ts` keeps a legacy native Fable picker value on the native passthrough, so a saved selector keeps its window lookup until it is re-picked. `effectiveModelEnv` emits a legacy selector configured in an OpenCodex slot in its current spelling (`currentClaudeAliasSpelling`), so Claude Code applies the window to it; a selection saved by Claude Code's own picker is outside OpenCodex's ownership and keeps 200k accounting until it is re-picked. `isProxyOnlyModelId` in `src/cli/claude.ts` treats all four prefixes as proxy-only for native fallback. For an unset Fable tier that qualifies for automatic 1M marking, `effectiveModelEnv` in `src/claude/context-windows.ts` selects `claude-fable-5-2[1m]` when the installed Claude Code is 2.1.290 or newer and `claude-fable-5-1[1m]` when the version is older or unknown. The launcher and the dashboard's management snapshot use the PATH of the process computing the fill. The launcher reads the [management launch view](../gui-and-management-api.md#api-ownership) within its three-second state-read budget, then probes its own CLI if it needs the automatic fill. The shared `claude --version` probe in `src/claude/subagent-force-status.ts` resolves unknown after a 1.5-second deadline, force-terminates the probe child, and shares in-flight and recent results for the same executable lookup context. Launchd and the shell environment export Fable only when configured, so `ocx claude` can choose the automatic fill using its own CLI. A configured Fable slot or an explicit environment value takes precedence.

The automatic Opus and Sonnet pairs and the Claude Code version that decides between them have one definition, `CLAUDE_CODE_TIER_FILLS` in `src/claude/tier-fills.ts`. The launcher, launchd, the shell file and the dashboard's manual block all read it. Launchd values follow the CLI the proxy finds. `olderClaudeCodeTierLines` in `src/claude/shell-tier-fallback.ts` adds a block to `claude-env.sh` that lowers a slot to the older pair only when the slot is unset in OpenCodex, still holds exactly the automatic value, and the shell's own `claude` is provably older (#10025). The block runs in every new shell without starting Claude Code. It looks up the launcher on the shell's `PATH` and follows its links with `/usr/bin/readlink` on macOS. It reads the version from the native installer or Homebrew path, or from `package.json` for npm and Bun. An alias, wrapper script or version-manager shim leaves the version unknown and keeps the shared value. A process that reads only launchd keeps the shared value too. tests/claude-integration/claude-shell-tier-fallback.test.ts runs the block in each installed shell.

Claude Code labels a tier row (Opus, Sonnet, Fable, Haiku) in `/model` as `ANTHROPIC_DEFAULT_<TIER>_MODEL_NAME`, then its own name for a first-party id, then the raw slot value, so an alias slot without a label shows the alias (#6926; read from the 2.1.296 binary). `claudeTierDisplayName` in `src/claude/context-windows.ts` derives the label from the alias in the spelling of the discovery `display_name` (`<slug> (native)`, `<model> (<provider>)`, ` · 1M`, and `(anthropic)` for the native-namespaced Fable picker alias); a trailing `--fast` stays in the model name, because without the catalog a Fast sibling cannot be told from a real `--fast` model, and a non-alias value gets none. The label is paired only with a slot opencodex wrote: `buildClaudeEnv` in `src/cli/claude.ts` labels a slot only when its `setDefault` wrote it, launchd system-env labels only tracked slots and sweeps a tracked label the config no longer produces, and the shell file exports the label inside the branch that exports the slot. A user-set slot or `_NAME` always wins, and `buildNativeClaudeEnv` drops a label equal to the one generated for a slot it strips.

`claudeCode.maxContextTokens` injects only `CLAUDE_CODE_MAX_CONTEXT_TOKENS` on the `ocx claude`, launchd system-env and shell-hook paths; compact stays enabled and neither `DISABLE_COMPACT` nor `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is injected beside it, whatever the value. A `DISABLE_COMPACT` an older release injected and tracked is unset by the system-env produced-key sweep while it still holds the injected `1`; a tracked key the user changed to another value is released from tracking without being deleted, and an untracked user value is never touched. tests/claude-integration/claude-alias.test.ts, `claude-context-windows.test.ts`, `claude-cli.test.ts` and tests/server/system-env.test.ts cover these. For auto-context routed CLI launches, `src/cli/claude-context-settings.ts` replaces generated global compact env with session-only `--settings` when eligible catalog windows are smaller than the common threshold: the default stays unchanged and smaller selectors receive 95% of their window, allowing `/model` switches to choose matching compact settings. Keys are limited to gateway-discovered IDs and launcher model slots. JSON above 4,000 characters on Windows or 32,000 elsewhere preserves the original argv and compact env. Windows also uses that fallback when all candidate arguments together exceed 7,000 characters with the double escaping used by npm local-bin shims in `src/lib/win-exec.ts`. This leaves room for the shim path and shell wrapper within the `cmd.exe` limit. The generated JSON uses Claude Code's command-line settings scope. Explicit `--settings` and `--autocompact` bypass JSON generation and preserve the legacy compact environment variable when present. A usable `CLAUDE_CODE_AUTO_COMPACT_WINDOW` takes precedence over those compact settings in Claude Code. An exported value or disabled/legacy auto-context modes also bypass generation. File handling stays with Claude Code. The helper applies only to routed CLI launches. The [Remote Control argument check](../cli-management.md#ocx-command-selection) preserves the original argv and routed environment. Claude Code expects Remote Control options after the verb.

## Native passthrough tool-call ids

Native Anthropic passthrough in `src/server/claude-messages.ts` forwards the caller's body except for tool-call ids: `sanitizePassthroughToolCallIds` runs the request-scoped allocator from `src/adapters/tool-call-id.ts` over every `*tool_use` id and `*tool_result` `tool_use_id`. Conforming ids are reserved first and stay byte-identical, a non-conforming or overlength id is rewritten to a conforming id of at most 64 characters with call/result pairing kept, and an empty id throws `AnthropicRequestError`, so the request fails with a local 400 before the upstream fetch. tests/claude-integration/claude-native-passthrough.test.ts covers rewriting, pairing, the empty id, the overlength id and collision with an existing valid id.

## Native passthrough stream terminals

Client SSE delivery follows [first-field error-response normalization](../data-planes/error-detail.md#messages-error-bodies-and-headers); the original accounting and terminal evidence described below stays upstream of that boundary. Native passthrough retains recognized, valid `anthropic-ratelimit-*` observations on SSE, JSON, errors and count_tokens. `src/server/anthropic-rate-limit-headers.ts` regenerates values through the [Messages header contract](../data-planes/error-detail.md#messages-error-bodies-and-headers); unknown names and invalid values are omitted. Missing observations are not fabricated. Tests check the forwarded-header contract used by Claude Code statusLine consumers, including fractional utilization and reset values; status and Retry-After retain their existing decisions. tests/claude-integration/claude-native-rate-limit-headers.test.ts exercises the ingress with synthetic fixtures. The opt-in `subscriptionReserve` policy comes from `config.json`. A request is eligible only when it would use native caller-forward OAuth passthrough and sets `x-ocx-priority: background`; all other priority values and unmarked Haiku, subagent and short requests are interactive. `src/claude/subscription-reserve.ts` keys weekly observations in memory by the caller bearer fingerprint and passthrough upstream, with expiry at the earlier of 30 minutes and the reported reset. Managed requests cannot consume caller-forward quota observations. `src/server/claude-messages.ts` keeps the priority header local and sends a selected concrete target through normal routed dispatch, including managed native Messages and the bridge. At the soft threshold (default 0.60), eligible traffic uses the first target that resolves to its named provider and whose billed destination is allowed by the admission scope. Requests carrying a message thread and requests without an eligible target stay on native passthrough. At the hard threshold (default 0.80) the diagnostic records hard reserve. tests/claude-integration/subscription-reserve.test.ts checks both dispatch paths and stale and unrelated observations. The routing pattern is adapted from Hermes-agent (MIT, NousResearch).

`tapAnthropicSseForLog` in `src/server/messages-sse-relay.ts` (re-exported by `src/server/claude-messages.ts`) relays the streamed body of both the native passthrough and the managed native Messages lane (`src/server/messages-native.ts`). The response headers are already sent, so a stall, a byte-cap overflow, or an upstream read failure ends the body with an Anthropic `event: error` frame after a blank-line boundary and a clean close: `timeout_error` for an idle stall, `api_error` for the byte cap, and `api_error` when an upstream read fails mid-stream (a socket reset). The mid-stream reset is logged like the Responses relay's read error: status 502, `terminalStatus: "failed"`, `closeReason: "terminal"`, `transportPhase: "mid_stream"`, a synthetic terminal source, the attempt marked `streamAborted`, `failureDetail` code `stream_failed`, and the usage seen before the reset. The non-streaming fold in the managed lane closes its row with the tap's meta for a reset, a stall or the byte cap, so its row matches the streaming lane's. The request is not replayed. Every one of these frames logs status 502. A stall is `terminalStatus: "incomplete"` with `closeReason: "body_stall"`, the status the Responses relay gives a stall-timeout incomplete. The byte cap is `incomplete` with `closeReason: "body_overflow"`, the same 502 the non-stream passthrough answers for it. Both record `failureDetail` (`body_stall` with the stall window in milliseconds, `body_overflow` with the byte cap), and a reset is `terminalStatus: "failed"`. Either way the row keeps its failure diagnostics in usage.jsonl. A stall or overflow after the turn's own terminal (`message_stop` or an upstream `error` event) is a finished turn: it logs 200 and closes without an error frame, as the read-error branch does. The tap normalizes and scans only newly decoded text, holding a trailing CR and LF across reads so split CRLF and blank-line delimiters stay intact; it forwards the original bytes unchanged. Unfinished frames remain in fragments and are joined only at a frame boundary or tail flush. Tiny fragments are coalesced after at least 4096 code units, avoiding one retained array entry per byte on one-byte feeds. Each code unit is normalized once and joined at most twice; tests/claude-integration/messages-shared-sse.test.ts checks the linear work budget, tiny-fragment coalescing, split UTF-8 and line endings, usage, terminal-tail repair, byte caps and cancellation. At a clean EOF or a stall/reset flush, the held LF and CR rejoin the fragments in wire order and a held CR counts as a line ending; every frame that completes there is inspected as a complete event, and only the remainder after the last blank line is the undelimited tail. Some read failures are not upstream failures. When the cancel signal is already aborted, the rejection is a `499` client cancel, because Bun can reject the read before it dispatches the abort listener. The managed lane passes its upstream controller's signal, so shutdown and turn release count as cancels too. When `message_stop` or an upstream `error` event has been seen, including one still in the buffer without its blank-line delimiter, the turn is complete: it logs 200 and closes with no error frame. A terminal found only in that unterminated tail gets its blank line restored, because an SSE parser drops an event that EOF cuts off. A translator budget overflow is a local cap, so it still errors the stream, and the non-streaming fold answers it with 413. tests/claude-integration/claude-native-passthrough.test.ts and tests/claude-integration/messages-native.test.ts cover both lanes against an upstream that resets after a partial or a complete body, plus both cancel paths. A clean upstream EOF (no reset) ends the turn only when the client already has its terminal (`message_stop` or an upstream `error` event), or when the last message event it received as a complete SSE event was a `message_delta` with a non-error `stop_reason` and nothing but whitespace, comments or a ping follows it undelimited: compatible providers may omit `message_stop`, and the translated adapter accepts the same shape. Those bytes are relayed unchanged and log 200. Every other clean EOF is a cut turn and fails exactly like a mid-stream reset (502, `terminalStatus: "failed"`, `transportPhase: "mid_stream"`, `streamAborted`, an `api_error` frame): a partial body, an EOF after `stop_reason: "error"`, a stop reason left undelimited in the tail, or a message event cut off after an earlier stop reason (later content clears an earlier stop reason). A frame counts as evidence only when its payload `type` and its `event` name agree or the event line is absent, so a `ping`-named frame carrying a `message_stop` payload is not a terminal. In the managed lane, a routed provider with `anthropicEofTolerance` keeps a content-only EOF (no stop reason, nothing cut) as a finished turn, while caller-forward passthrough treats it as a failed turn; an error stop reason or a cut tail fails on both lanes. A done read after the cancel signal aborted is a 499 client cancel, the same rule as a rejected read. The non-streaming fold (`collectAnthropicMessage` in `src/claude/outbound.ts`) frames on a CRLF/CR-normalized copy and names a data-only frame by its payload type, so CRLF and data-only streams fold with their content. tests/claude-integration/messages-native-clean-eof.test.ts covers the tap's verdict for each EOF shape, the cancel race, the fold, and the managed lane end to end.

A native passthrough answered without a stream records a closed `failureDetail` code ([proxy-owned error detail](../data-planes/error-detail.md)), so the row and the failure diagnostics in usage.jsonl name the cause. Buffered upstream errors use fresh normalized client envelopes; the original evidence still supplies the stored detail, `provider_error` with its `type` only for a valid Anthropic error envelope with one of the closed types `invalid_request_error`, `authentication_error`, `permission_error`, `not_found_error`, `rate_limit_error`, `api_error`, `overloaded_error` or `request_too_large`. Upstream messages and arbitrary type strings never enter this diagnostic. Unknown or malformed envelopes, non-JSON bodies and UTF-8 bodies over 64 KiB (65,536 bytes) record `provider_error` without a type. Local header timeout, body stall, byte-cap overflow and cancel record `header_timeout`, `body_stall`, `body_overflow` and `client_closed` with validated guard limits. Fetch failures record `connect_failed` and use fixed client connection-failure wording. Classification uses these stored reasons and HTTP status, so a `permission_error` at 403 is `permission_denied` regardless of upstream message wording. tests/claude-integration/claude-native-passthrough.test.ts covers these cases and checks that echoed account identifiers and request content are absent from both history sinks.

Linked-machine data uses the [connection-bound relay contract](../remote-link.md#connection-bound-relay-authentication); client-local credentials and routing policy remain unchanged.
