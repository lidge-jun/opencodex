# Codex Desktop compatibility

## Explicit restart

`ocx system codex-restart` requests a Codex app-server restart through the management
endpoint. `src/codex/app-server-restart-service.ts` also requests a full quit and relaunch of the
desktop app whenever a root shell is running, because the picker is built at shell launch and an
app-server restart cannot refresh it. A shell at or before the mtime of the catalog
`config.toml` binds through `model_catalog_json` is provably stale. Picker freshness resolves
the binding relative to that config file, including the basename shared by Windows and WSL.
A newer shell is still
`unknown`: its start time cannot prove which binding it loaded, because an earlier sync may
have rebound an already-existing, byte-identical catalog. An unbound config or an unreadable
shell list or catalog mtime is unknown; an unreadable shell start time is unknown unless another
readable shell is already known stale. A binding this request's own
sync changed is stale. Both states request the full restart; `desktopApp.pickerState` reports
which reading decided. A closed desktop is left closed. `config.toml`'s own mtime is not
evidence, because injection rewrites identical bytes.
`src/cli/capabilities.ts` and `src/cli/system-command.ts` warn that unsaved client state
may be lost and report which outcome happened.
The unconfirmed path sends no restart request; JSON output preserves refused outcomes.

On macOS the explicit dashboard restart handles the default SSH control socket separately.
The listener PID, its start time and the socket are rechecked before every signal.
The request gives Codex five seconds to drain, sends a second TERM for Codex's forced
shutdown, and after another three seconds uses SIGKILL only if the same server still owns
the socket. It waits up to another 1.5 seconds to confirm exit after SIGKILL. Pinned Link
Child calls can run unattended: they require observed idle state and send at most one TERM,
waiting up to five seconds for exit. The idle probe reads loaded threads within the local
RPC concurrency limit. A failed idle probe sends no signal (`withheld`); the pinned sync then
stays successful and prints `ocx-fanout:restart-withheld:codex-busy`, which the Home maps to a
skipped restart (`restart-skipped:child-busy`). Lock contention, an owner change and every
unverified outcome still fail the pinned sync. Only a process whose `--listen` is the default
control socket can be selected as the SSH server.
The request verifies the replacement listener before reporting success; it reuses an SSH
reconnect or starts Codex through its own daemon manager after the old process exits. The
daemon-start invocation uses the standard Codex execution trust check.
The dashboard skips non-bundle stdio servers and code-mode workers while selecting the
default SSH server by control socket ownership. Explicit CLI catalog restarts preserve
the existing matching process set outside the separately managed SSH listener.
An SSH refusal leaves the catalog sync and local desktop restart decision in place. When
the CLI cannot verify the SSH step, Unix listeners are excluded from its generic signal path.
The response retains the pre-signal classifier reading and reports the SSH and local
outcomes independently.

`tests/codex-integration/codex-app-server-restart-service.test.ts` and
`tests/clients/desktop-app-restart.test.ts` cover the decision.

Under the test preload's `OCX_TEST_HOME_GUARD=1`,
`src/codex/desktop-app-restart.ts` skips real restart without an injected executor.
`src/cli/restart-scope.ts` reports that skip. `NODE_ENV=test` alone does not control
this boundary. `tests/clients/desktop-app-restart.test.ts` covers the contract.
The same function refuses with the `selection_mutation_busy` skipped reason while a cli-update
worker holds admission through installer termination and readback: refusal precedes the restart lock, discovery, any app
quit and the handoff, and a lock-acquisition throw still releases the shared gate. See the
[update commit window](../codex-cli-update.md#worker-realm-and-the-selection-commit-window).

## Windows launch context

`src/codex/desktop-app/windows.ts` captures an already active loopback compatibility
PAC from the main package process only when its exact URL is registered by the current
process-local serving runtime. The runtime publishes a fresh generation after its listeners
bind and revokes it before cleanup. Disk state and URL shape cannot establish this ownership;
stopped, expired, foreign or unregistered runtimes refuse capture before termination.
The adapter rechecks the captured generation immediately before package activation, so even
a replacement runtime serving identical ports cannot inherit the old restart approval.
Helpers cannot override it and conflicting main
processes refuse before termination. No other process arguments are carried forward.
Captured command lines stay internal, outside restart results and diagnostic logs.
Capture failures return `relaunch_context_failed` and release the restart lock before any process is signalled; the CLI reports that the app was not stopped.
An explicitly empty or whitespace-only root command line remains unknown after CIM parsing and refuses context capture; an unreadable helper cannot erase a known root PAC.

`src/codex/desktop-compatibility/windows-package-command.ts` validates the canonical
loopback URL shape, rechecks the discovered package manifest, activates with
`IApplicationActivationManager`, and verifies the package identity and actual PAC
argument. Normal launches keep the existing AppsFolder route. A standalone compatibility
launch refuses an already running app; it never quits an app or installs a watcher.
Activation reads the final non-empty JSON line after trimming a BOM or preceding warnings. Invalid output and executor failures remain unverified, without automatic relaunch retries.
The process probe and activation each use a fixed PowerShell script. They decode package inputs
from base64-encoded UTF-8 JSON in the child environment.
The process probe resolves current-user ownership by limited-query process-token SID with creation-time PID binding and keeps `GetOwner` only as the unreadable-token fallback; its output format and probe budget are unchanged.
`tests/clients/desktop-compatibility-launch.test.ts` covers restart integration and the
real Windows parser/COM service without launching the user's app.

## Certificate persistence

`src/codex/desktop-compatibility/certificate-store.ts` is a separately callable store
for a 30-day authority constrained to `chatgpt.com`, with IP exclusions and a TLS-server-only EKU. An explicit
feature-owned directory and lifecycle lease protect one atomic envelope. Its public
certificate is bound to a CurrentUser-DPAPI-protected private payload.

Reopening reuses the same key and fingerprint. Corrupt, foreign-user and expired state
refuses instead of silently replacing a trusted identity. Renewal is reported within
the last seven days. The store does not register certificates, start listeners, enable
compatibility settings or change the running app. A deliberate renewal validates the
replacement envelope before atomic publication and compares the existing identity again.
Failure before publication preserves the original removable identity; staging is cleaned.
An older authority without the server-only EKU reports `renewal-required`: serving and trust
registration refuse it, while exact trust removal and deliberate renewal remain available.

`src/codex/desktop-compatibility/windows-key-protection.ts` calls CurrentUser
`CryptProtectData`/`CryptUnprotectData` in-process on Windows x64, loading `crypt32.dll`
from the `GetSystemDirectoryW` path and clearing unprotected output before `LocalFree`.
Windows ARM64, where Bun FFI is unavailable, keeps the trusted PowerShell helper with
bounded stdin/stdout. The helper uses only .NET calls and never a cmdlet, because the first
cmdlet in a session pays module discovery, which a cold profile turns into the whole budget.
Both write the same blob format; neither puts secrets on a command
line or falls back to plaintext. CurrentUser protects against other OS identities, not
another process using the same credentials.
`tests/clients/desktop-compatibility-authority.test.ts` covers persistence, refusal,
a real Windows DPAPI round trip with synthetic data, a PowerShell-written key opening
in-process, and the helper's cmdlet-free script on every platform.

## Certificate setup API

`src/server/management/desktop-compatibility-routes.ts` exposes the authenticated
`/api/codex/desktop-compatibility/certificate` setup endpoint. GET is read-only public metadata and OS-trust inspection;
it does not decrypt a key, create a file, acquire a lease or register trust. POST
requires a current GUI session with a Desktop-purpose grant on trusted standalone loopback ingress and explicit confirmation.
Trust mutations also require the exact SHA-256 fingerprint. Raw admin tokens and ordinary
pairing alone cannot supply Desktop scope. A current automatically issued loopback session can
receive it by exchanging a valid Desktop-purpose grant; its issuance remains loopback.
No session mutates before that step-up succeeds, so the grant carries the consent rather than the
session's issuance mode. Consuming it requires the current session's own origin, CSRF token and
loopback listener, and a forwarded or proxied request is refused outright. The exchange refuses a
remembered-admin session before it reads the body: that cookie carries the durable admin token, so
it proves possession rather than the operator's presence at this machine. A Desktop grant never
mints pairing, a general session or data-key disclosure authority.
The certificate response carries request-specific `mutationAuthorized` metadata. The local
dashboard uses `gui/src/pages/desktop-compatibility-authorization.tsx` for the Desktop grant
exchange through `authorizeDesktop` in `gui/src/desktop-compatibility-api.ts`: POST consumes the
grant on `/api/codex/desktop-compatibility/authorization`, then GET on that same endpoint verifies
Desktop scope. The existing browser session and credentials are retained before refreshing status
and enabling actions. Authorization never submits a certificate/runtime mutation or changes auto-start.
Both dashboard editions mount that same component: the classic overlay in
`gui/classic/src/pages/codex-desktop-compatibility.tsx` resolves the step-up from `gui/src` through the
overlay plugin, so `/classic/` offers the Desktop grant rather than the ordinary pairing form, which
cannot issue Desktop scope. Either edition treats a `desktop_authorization_required` refusal of a
certificate, runtime or startup-setting write as lost scope: the open confirmation closes, the
actions and the auto-start switch disable, and the step-up becomes available again.
Machine-session changes discard pending consent and disable actions until fresh authority is read.
The startup-setting child synchronously aborts its own in-flight operation on a machine-session
change and rejects late completions by generation. An interrupted preference operation stays
uncertain until a fresh settings GET, independently of refreshed certificate authorization.
`gui/tests/desktop-compatibility-panel.test.tsx`, `gui/tests/classic-desktop-compatibility-authorization.test.tsx`
(which resolves the page through the classic overlay, not either file directly) and
`tests/server/management-desktop-compatibility-routes.test.ts` cover the UI and real
Desktop grant boundary for both loopback-issued and locally paired sessions.

`ocx gui pair --desktop --origin <dashboard-origin>` uses the attested runtime and private-home
one-use intent through a separately signed pairing path. `/api/codex/desktop-compatibility/authorization`
consumes that purpose only for the existing current browser session. After common management admission,
GET returns HTTP 200 with `ok: true`, `supported`, `authorized` and `rememberedSession`, including absent or unsupported
Desktop scope. Both editions hide the grant form for a remembered session and direct the operator to a private browser window on the same local origin; its fresh loopback session has separate credentials. POST returns HTTP 200 with `ok: true`, `authorized: true` on success, 400 for malformed
JSON/body shape, or 403 `desktop_authorization_required` for a refused grant exchange.
The scope expires after at most five minutes without renewal and disappears with session revocation,
eviction, restart or an observed role/listener change. It changes neither pairing issuance nor key
disclosure authority. Certificate, runtime and startup-setting POSTs revalidate it before reading
the body and after body/import awaits immediately before their service calls. An admitted operation
finishes even if its scope expires while the service runs. Hub and connected-client writes stay refused.

`src/codex/desktop-compatibility/certificate-service.ts` serializes setup and refuses
busy operations. Only prepare may generate a key. Trust/removal load existing validated
state, recheck its fingerprint, and never repair missing state by creating a new root.
Removal refuses while the app is running or its process state cannot be established.
An expired key is loadable only for removal, not for renewed trust.
Explicit renewal first proves the app absent and verifies old trust removal, then replaces
the encrypted envelope. Unknown or refused removal never loses the old key. The new root
remains untrusted until a separate fingerprint-bound confirmation; renewal never creates
an automatic trust prompt or accumulates old trusted roots.

`src/codex/desktop-compatibility/windows-certificate-trust.ts` uses the CurrentUser Root
store and exact certificate bytes. Mutations require the matching private key from the
protected store, not status metadata. Idempotent actions skip repeated OS changes;
uncertain command completion is resolved by an independent readback. Unknown readback
remains unknown. Public responses contain no PEM, private-key objects or subprocess output.

Sibling instances refuse certificate mutations because OS trust is shared user state.
The registry declares the certificate-status CLI verb as deferred to the desktop
compatibility integration owner; it currently has an authenticated HTTP contract only.

## Optional compatibility runtime

`src/codex/desktop-compatibility/runtime.ts` owns an explicit, default-off runtime.
Construction and status do not start listeners, load credentials or enroll trust. Start
checks routing and package proof first, then loads an existing DPAPI key, verifies CurrentUser
trust and a fresh native file-login identity before creating loopback TLS/CONNECT/PAC listeners.
Admission requires a healthy
current-user Microsoft Store package with the expected Codex family, package publisher, basename
and App entry. The package full name includes the version and participates in the trial identity.
HTTP, identity verification and upgraded sockets use the explicit desktop egress policy
described in the [transport inventory](../transports/inventory.md#native-desktop-proxy-egress).
Invalid proxy routes refuse rather than falling back to direct egress.
Native routing verification binds both the actual listener address family and port; the companion
is IPv4-only. Ambiguous localhost aliases cannot qualify, and listener identity changes revoke observation.
It accepts the native `/v1` base path and the `/backend-api/codex` alias when experimental context management is enabled.

`relay-listener.ts` forwards HTTP with the existing upstream-header filter, cookies and
streaming bodies, and pipes upgraded TLS sockets without decoding their frames. The
upstream is fixed to chatgpt.com; request Host cannot select another destination. CONNECT
allows only chatgpt.com:443. PAC has a certificate-relative deadline and `DIRECT` fallback.
HTTP and upgraded requests accept the case-insensitive DNS spelling of that exact Host,
with optional port443, while other hosts, ports and non-origin request targets remain refused.
The package launcher uses only the runtime-owned PAC and never kills an existing app.

`connection-store.ts` preserves the PAC nonce and two public loopback ports in a bounded,
strictly validated `connection.json` beside the protected authority. No account, credential,
key or expiry is stored there. First publication is create-only under a lifecycle lease;
another identity cannot be overwritten. Startup binds the recorded ports and revalidates
publication before exposing a launch URL. A conflict or malformed file fails without new
port allocation. Existing cached PACs can reconnect after a service restart using the same
authority and endpoints; correction always restarts in Observe. Certificate renewal still
requires a closed app, so its next launch fetches the new certificate-relative PAC deadline.
If both publication and temporary-file cleanup fail, the cleanup-required error retains both causes; cleanup never throws from a `finally` block or reports the residue as removed.

`usage-controller.ts`, `usage-activation.ts` and `usage-policy.ts` implement a maximum
three-minute, explicitly confirmed account-UI trial after a fresh supported exhaustion
snapshot. They cannot assert selected-provider isolation. Two usage gate booleans may
change, and a plain `rate_limit_reached` value of `rate_limit_reached_type` becomes `null`,
because Codex Desktop 26.1120 keeps Send disabled while that reason is present; quota windows,
credits, spending limits and other responses remain original.
An original available or protected usage record disarms Apply and advances its generation.
Available credits, unlimited credits and active Luna Reserve are ineligible for correction even
when the ordinary rate limit is exhausted. Their original snapshots disarm Apply too; unknown
Reserve schemas pass unchanged. Neither observation nor correction changes entitlement state.
Later exhaustion does not resume that trial; it requires another explicit activation.
Pending response checks from the previous generation cannot emit a correction after recovery.
An explicit non-empty foreign account, user or plan in a usage record invalidates the trial,
clears its observation and outputs, and excludes that stream from refresh. A failed fresh
activation identity check also invalidates the current trial. A verification result from an
older binding or generation cannot invalidate a newer trial. Resuming correction requires
another matched exhaustion observation and explicit activation; native cache refresh remains unconfirmed.
Native identity verification also binds an opaque reader-local credential generation from a stable file-stat/content snapshot. Replacement, token rotation and A-to-B-to-A restoration invalidate pending identity checks and response correction; they require a fresh observation runtime. Neither credential hashes nor tokens appear in public status. `tests/clients/desktop-compatibility-native-identity.test.ts` exercises delayed verification and build-check races with synthetic auth files.
Fresh identity checks, generation changes, unknown schemas and elapsed deadlines refuse
correction. `usage-sse-controller.ts` preserves event metadata and original sequence IDs;
records over its default 256 KiB cap pass through unchanged until the record delimiter,
after which framing resumes for later records.
`usage-refresh.ts` closes only usage streams bound by validated original account records.
`usage-controlled-fetch.ts` removes stale validators from changed JSON and controlled SSE.
Response production is reported separately from app-cache or UI confirmation.
Observation counters distinguish validated JSON/SSE snapshots from merely registered streams;
only identity-bound, untainted active streams count as `validatedActiveStreams`. Counts and the
last snapshot time describe this relay's lifetime, including responses sent by diagnostic clients.
They never establish a source PID, authoritative gate coverage or composer recovery. Both
`sourceProcessVerified` and `composerRecoveryVerified` remain false. Invalid/foreign snapshots do
not advance these counters. Conversation initialization and other non-WHAM endpoints retain
their original response bytes, including `blocked_features` and `limits_progress`.

The `routed-provider-capacity` activation scope is a standing alternative to that trial for an
exhausted ChatGPT account whose user routes turns to other OpenCodex providers. It needs the same
account-wide consent and identity check but no exhaustion observation, and it has no trial
deadline. Each eligible record is corrected only while `routed-capacity.ts` finds a configured,
enabled provider other than the native ChatGPT forward provider with a non-exhausted quota report,
or a route with a resolvable active API key for which OpenCodex has no quota probe. If a report
exists, its exhaustion result takes precedence. A failed supported quota probe does not count as
capacity. API routes retain the limits enforced by their upstream provider. Otherwise the
original record passes. The runtime rechecks capacity every 30 seconds
and closes bound usage streams when it changes, so the app reads a matching snapshot. A failed
capacity read is not a change. The watch is bound to the activation generation, so each routed
activation starts from a fresh baseline even when observation and a new activation both happen
between two ticks, and a read that finishes under another generation is discarded. Recovery,
protected observations and later exhaustion do not end the policy; observation, Stop, an identity,
package or routing change, and the certificate deadline do. The correction remains account-wide:
GPT turns submitted while it is active still reach the exhausted account and fail upstream.
`tests/clients/desktop-compatibility-routed-capacity.test.ts` covers the policy.

`routing-binding.ts` records the server's actual bound data/companion ports. Shutdown
unregisters only its matching owner. `routing-preflight.ts` verifies bounded native root
TOML and any selected root profile against those ports, rejecting foreign providers,
remote destinations, authless mode, unknown profiles and process-level app overrides.
The verifier binds parsed root TOML values, actual listener ports and the configured provider/model/fallback
routing inputs to its first valid observation. A change or failed check invalidates that runtime
even if the old settings return; stop/start creates a fresh observation context. Unrelated
OpenCodex preferences, TOML formatting, object-key order and the native root `mcp_servers`
table do not invalidate the routing snapshot. Desktop refreshes that tool-transport table
after launch; all other native fields, including unknown ones and selected profiles, remain bound.
It does not claim knowledge of project-local overrides or a conversation's selected model.
Each record that would be corrected checks routing and the proof-verified installed build asynchronously,
then rechecks account identity and trial generation before emitting it. `installed-build.ts` uses
`src/codex/desktop-compatibility/windows-package-proof.ts` for native proof. Windows PowerShell 5.1
looks up the exact installed package for the current user, requires the Store signature kind and
healthy deployment status, and calls
[Package.VerifyContentIntegrityAsync](https://learn.microsoft.com/en-us/uwp/api/windows.applicationmodel.package.verifycontentintegrityasync)
to verify the installed contents through Windows' signed MSIX package integrity mechanism
([AppxBlockMap.xml and AppxSignature.p7x](https://learn.microsoft.com/en-us/windows/msix/package/signing-package-overview#package-integrity-enforcement)).
It independently requires Windows Authenticode status Valid for the expected OpenAI code-signing
subject on `ChatGPT.exe`. The manifest and executable stay open with read-only sharing during
these checks; the manifest's application entry and identity are read only after its path is
validated and its handle is held, before the content and signer checks. A failed proof still
reports the observed package version. The probe compares their handle-resolved paths to the
registered paths, checks their ancestors for reparse points, and hashes their bytes with SHA-256
from the held handles. Any
unavailable, failed or inconsistent check refuses admission. The probe coalesces concurrent
checks, refreshes proof on each new check and aborts and reaps its bounded child on shutdown.
Background refresh runs once a minute in Observe, every ten seconds during Apply and stops at
the safety deadline. Failed checks disarm Apply. Originals continue to relay.

The package name, digests, signer thumbprint and path evidence stay private. An observed identity
change or failed proof invalidates trial generation, prior exhaustion and outputs before another
correction. A package-identity A-to-B-to-A transition also revokes the old consent. Later success
requires a new original exhaustion observation and explicit account-wide consent. Stop/start
replaces the observation context and fences off late completions.

Both compatibility launch entry points pass the approved build to the activation command.
Runtime-owned launch runs process discovery and full activation proof in asynchronous children,
leaving PAC and relay requests serviceable. Concurrent launch requests share the owned pending
child, which is bound to the build revision it launched. Stop aborts and drains it before
releasing runtime ownership. Completion rechecks the runtime, then initiates cleanup after a
refused or indeterminate activation even if the build revision moved meanwhile, and only then
refuses success to any caller whose verified revision differs from the launched one or from the
current probe. The synchronous managed-restart adapter retains its separate existing execution
contract.
The managed restart also checks the captured runtime generation and build revision after the stop
ladder. Before activation, the command rechecks the live registration and the full proof against
the approved package while holding the two files open. Windows activates by AUMID. Readback uses
one process handle to check the exact package full name and kernel-reported image path, then
checks the PAC argument and the held image file's SHA-256 before returning success. A refused or
indeterminate activation unbinds launch ownership and invalidates the account-wide trial and
its exhaustion observation before initiating listener and socket cleanup. Closure is confirmed
only when cleanup succeeds; a failure retains `cleanup-required` until Stop succeeds. A process may still start.
The runtime leaves any returned PID alone. A fresh runtime start returns to Observe and requires
another eligible exhaustion record and explicit Apply consent.
The checks rely on Windows deployment, filesystem and code-signing trust. The executable hash
covers the on-disk image, and verification is bounded to the described probe and launch points.
Each completed check also publishes a `buildAssessment` record on runtime status holding only
`assessedVersion`, `observedVersion`, `verified` and `completedAt`. A status read never starts
a probe, a runtime without a real probe omits the field, and an aborted or in-flight check never
replaces the last completed assessment, including across stop/start probe replacement and early
routing failures. A newly completed failed probe supersedes that prior observation; retained
metadata is diagnostic only and never authorizes a new start or Apply. `observedVersion` is reported only when the discovered
package matches the assessed family, App entry and canonical basename, so a foreign or unidentifiable
install reports `null` rather than raw discovery data, an identified newer build reports its own
version once its official package proof completes, and a failed or missing read is unverified rather
than a stale success. Admission binds the official package proof rather than one exact
version: a verified newer client reports its own observed version next to `assessedVersion`,
which remains the baseline holding native acceptance evidence. The changed package identity
still revokes an earlier trial before another correction, and per-build consumer coverage
stays a separate receipt outside this verdict.

`runtime-ownership.ts` serializes certificate mutations against active/starting runtimes.
The existing sibling guard blocks all runtime mutations in sibling instances. Core shutdown
registration occurs only after successful startup. Cleanup stops owned listeners and streams;
a failed cleanup retains ownership and reports `cleanup-required`, never a false `off` state.

`src/server/management/desktop-compatibility-runtime-routes.ts` provides GET status and
current local GUI-session POST start/stop/observe/apply/launch with Desktop scope, explicit confirmation and
separate account-wide consent for apply. That session is refused until it consumes a
Desktop-purpose grant. No setting, login, quota, automatic startup or dashboard preference is
changed by this API. The separate startup preference below never saves the short trial.
An `apply` body may name `scope: "routed-provider-capacity"` to start the standing policy; the
default remains the short `account-ui-compatibility` trial.
The status CLI verb remains deferred to this integration owner.

## Dashboard controls

`gui/src/pages/codex-desktop-compatibility.tsx` is a lazy Codex Set tab at
`#codex-set/desktop`. It uses the machine API base, never the shared hub base. Managed
OpenCodex client mode does not offer these controls because its local listener deliberately
does not admit durable machine mutations through a dashboard bootstrap session.

**Set up everything** (`runCompatibilitySetup`) is one confirmed click that sends, in order and only
when status shows the step is missing, the same single POSTs as the individual buttons: prepare,
trust, start, a settings write turning on both `startOnProxyStart` and `routedProviderUnlock`, then
`apply` with `scope: "routed-provider-capacity"` (after an Observe that ends a running trial). Trust of
an existing prepared certificate is bound to the fingerprint the user confirmed and refuses with
`certificate_changed` if it differs; a certificate prepared by the same run binds the fingerprint read
right after preparation. Setup succeeds only when the final runtime is running routed, otherwise it
fails with `setup_incomplete`. Nothing is retried: a failure needs a status refresh, then a new
confirmed click, which resumes after the last completed step.
A failure after the settings write throws `CompatibilitySetupError`, which carries the preferences
the server confirmed and one certificate and runtime read (GETs only). The panel publishes both and
shows them as separate results, saved for the next proxy start and the current service state, so a
refused or unconfirmed routed activation does not hide that the preferences were saved.

The startup setting row has a routed toggle whose enable path needs its own consent checkbox, discarded
on a machine-session change. It saves the preference, then `syncRoutedRuntime` moves a running service
into the routed policy (or back to observation when turned off). If the save succeeded but the runtime
step did not, a refresh reads both settings and runtime and, while they disagree, offers a runtime-only
retry; the settings POST is never replayed.

The panel reports ready, and folds the pairing card into a collapsed section, only when the certificate
is trusted, the service runs routed now, and both startup preferences are saved. That describes the
current runtime plus the saved intent: the next proxy start resumes the routed policy without action
only when startup observation starts (its prerequisites and readiness hold) and the routed activation
is accepted; otherwise the proxy warns as described under "Proxy startup preference". Interactive
panel actions, including Open Codex, still need a valid Desktop authorization.

`gui/src/desktop-compatibility-api.ts` projects public status and issues one POST per action through
`fetchDesktopSession` in `gui/src/api.ts`, bypassing automatic renewal, admin fallback and replay.
`gui/src/pages/desktop-compatibility-authorization.tsx` exchanges a code once, validates Desktop scope,
then refreshes certificate/runtime status and the startup revision. Earlier actions and consent are discarded.
Fingerprint-bound trust/renew/removal and the account-wide trial require separate acknowledgement.
Observe/start/stop/launch follow explicit button actions. No action is replayed after an uncertain
response; a fresh status read is required. Changing the API target remounts the panel and discards
pending consent. `useClientResource` owns bounded, visibility-aware reads and invalidates earlier
reads when a mutation result is published. Certificate status is not repeatedly polled; runtime
status polls only while the tab is active. Consent copy exists in all locale catalogs.
Trial consent and pending withdrawal distinguish stopped response correction from unconfirmed native cache refresh; the panel never reports cache rollback as confirmed.
The panel offers renewal only for prepared, trusted, expired or renewal-required identities. Unknown trust permits fingerprint-verified removal but not renewal; invalid keys expose neither action.
The `blockedByBuild` message describes correction as unavailable, advises Store repair or
reinstallation after repeated verification failures, and requires a successful check, fresh
exhaustion observation and consent for a new trial. The separate running-state `reconnectHint`
points to explicit package launch after the user saves drafts and closes Codex. As runtime facts,
a listening service does not establish native app connectivity, ordinary launches or updates
can omit the managed PAC argument, and a certificate reinstall cannot authorize an unverified
or changed build. Those limitations are not additional claims about the visible help text.

## Proxy startup preference

`desktopCompatibility.startOnProxyStart` is opt-in and defaults absent/off. The strict schema
rejects candidate writes containing unknown options, while invalid hand edits disable startup.
`src/server/index/desktop-compatibility-startup.ts` gates optional imports on this intent,
Windows, non-test execution and non-sibling/non-client ownership. It keeps `startServer`
synchronous and does not await before the Lab activation boundary. Unsupported prerequisites
warn without stopping the model proxy or installing trust.
When the CLI supplies its readiness gate, observation waits for post-startup native configuration
sync before loading its runtime. A failed sync or a two-minute pending limit leaves observation
off with a generic diagnostic; shutdown cancels this optional wait without delaying proxy exit.

`desktopCompatibility.routedProviderUnlock` is a separate opt-in boolean. When it is true and
observation starts, startup activates the `routed-provider-capacity` policy with account-wide
consent; a refusal or activation error leaves observation running and warns that only the policy
did not start, with the refusal reason or a generic `activation-failed` code. It changes
nothing when observation does not start. The dashboard's auto-start switch omits the field and
preserves it; the dashboard's routed switch saves it and then changes a running service's mode
(see Dashboard controls).

`service.ts` shares one runtime between startup and management. Server shutdown retains
the asynchronous teardown, waits for in-flight startup, and prevents a late start after stop.
The saved preference does not launch Codex, enroll or renew certificates, or resume a trial.
A settings write changes only these next-process preferences; the auto-start switch does nothing
else, and only the routed switch follows its write with a live mode change. The settings API
requires local GUI provenance, explicit boolean intent and a revision of the displayed field.
`startup-settings.ts` uses the existing config mutation lock/rebase writer, then reads back
the real file. Unrelated concurrent fields survive. `adoptPersistedDesktopCompatibility`
updates only this field and its live comparison baseline, so a later unrelated save cannot
undo the committed preference or overwrite newer disk edits. Publication-side errors remain
errors, with verified disk state adopted rather than speculative rollback or request replay.
Invalid/missing configuration cannot be recreated by toggling this setting.

The desktop usage compatibility identity accepts the personal plus, pro, prolite and promax plans. Workspace, free and unknown plans remain ineligible for usage rewriting.
