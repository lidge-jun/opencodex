# Desktop supervision

This document describes durable Desktop ownership, takeover consent and live
supervision. `src/service/desktop-supervision.mjs` (types in
`src/service/desktop-supervision.d.mts`) owns the platform supervision probe,
including Windows system-directory acquisition, and `createSupervisionLatch`;
durable ownership and consent remain with the owners described below.

## Runtime ownership, from the app's side

When Desktop spawns the bundled proxy, `desktop/src-tauri/src/sidecar.rs` lets it inherit
`OCX_AGY_ACP_DELEGATION` and writes no value of its own, because a written value would override the
[saved Antigravity ACP setting](../providers/antigravity-acp.md#use-policy).
Attaching to an existing proxy or resuming a separately managed service leaves its environment intact.

`desktop/src-tauri/src/identity.rs` holds this installation's own install id: an opaque value minted
once into the app's config directory and never rewritten, exclusively so two launches racing each
other answer to the same one. It exists because the recorded claim names the owning *installation*,
so the app needs a value of its own to compare against; an id kept only in the shared record would
be whoever wrote it last, and a reinstalled app could not tell its own prior consent from another
installation's. The cost is that a reinstall which keeps the directory keeps its consent and one
that loses it asks again.

`desktop/src-tauri/src/ownership.rs` mirrors the claim, the three answers a read can give and the
comparison, all of which are defined by
[background-service runtime ownership](../runtime.md#background-service-runtime-ownership) and not
here. The shell does not read the record: resolving a claim means reading every state path and
failing closed on an unreadable one, on a corrupt anchor and on paths that disagree, and a second
weaker implementation of a question core already answers is the mistake this tree has made before.
The bundled CLI answers ownership and takeover compatibility through `ocx resolve --json`
(`desktop/src-tauri/src/resolve.rs`, inside the launch sequence that
`desktop/src-tauri/src/startup.rs` drives).
It also answers how the live runtime's version compares to the bundled CLI's
(`versionSkew.relation`; future relation strings read as unknown without discarding the live answer), and the shell acts on the direction instead of reparsing the warning.
When this CLI is a Desktop bundle and the proxy this home's runtime record attests runs an ordered
other version, `src/cli/desktop-runtime-skew.ts` rewrites the warning to name the command that fixes
this machine and repeats it in the additive `versionSkew.remedy` (#8938). Windows commands use PowerShell's call operator
(`& '<path>\ocx.exe' <verb>`), the form the default terminal accepts, and the warning never claims a refusal:
the shell's refusal detail says it did not attach, because the same warning also sits beside a still-offered takeover. Unknown ownership names
nothing. A newer runtime asks for the tray's Check for Updates… (plus the elevated `update --desktop`
on Windows). For an older runtime, first match wins: supervision that is missing, unknown or
unsupported, or another installation's Desktop, names nothing; a runtime whose live parent is another
process of this installation's app names that app's tray **Quit** (a bare `ocx stop` would lose to its
restart backoff); an unreadable install state names nothing; no
registered service means `ocx stop`; a registered service whose recorded owner is not the CLI names
nothing, because the service verbs refuse a foreign owner and the package updater refuses a
Desktop-owned runtime; a service whose recorded runtime is the bundled `ocx` needs
`ocx service restart`; a Windows Task Scheduler service on the separately installed package moves onto the
bundled runtime with `ocx service install`; elsewhere, and for the native backend, a package service is
updated to this app's exact
version with `opencodex update --yes --json --version <v>` (then `opencodex service restart` unless its
result shows both `"applied":true` and `"healthy":true`; on macOS and Linux both commands are prefixed
with `OCX_NO_DESKTOP_HANDOFF=1`, because the package launcher would otherwise hand the restart, and the
`service repair` a successful update runs, to the Desktop's `ocx`), and the warning says a
takeover would not last past the next sign-in. Any other runtime, and `match`, `unknown` and
`incomparable` relations, get no remedy. `ocx status` probes the same supervision evidence.
`Resolved::version_refusal`
turns every guest outcome (held consent, an unreadable owner, a blocked takeover, a newer runtime a
takeover would downgrade, a recovery, a declined prompt) into a refused attach when a remedy is present:
the run fails at Attaching with both versions and the verbatim warning and notes the holder, so a launch
waits for Retry and a recovery parks until a different process answers. A supported takeover over an
older runtime is still offered, because approving it replaces the runtime, and the consent panel shows
the warning beside the subject. A Child's client runtime is attached to as before. Without a remedy every
guest path appends the CLI's warning to its phase detail.
Unknown ownership never means "nobody owns it". A supported offer shows the endpoint, home
and owner. After consent, the shell resolves again and refuses a changed answer without
invoking stop. It passes the approved token, endpoint and PID to the CLI's opt-in guarded
stop (`desktop/src-tauri/src/runtime_stop.rs`).
That command checks the evidence and manager-to-PID binding under its ownership mutation lease
before action; it stops the manager or approved PID, waits within a bounded deadline for PID
exit and endpoint silence, and only then requires definitive manager inactivity. A manager
that remains active or becomes unreadable produces terminal `manager-still-active`, not a stop
receipt. The shell also treats `approval-changed`, unreadable output and child timeout as
terminal before its own silence wait or claim. Only parsed `stopped` or validated exit-79
`history-incomplete` proceeds to the refused-probe receipt and `ocx service claim`
(`desktop/src-tauri/src/claim.rs`), which rechecks the approved subject and compatibility.
Declining attaches as a guest; a failed claim does not pretend a stopped runtime was restored.

During an in-app update, `exit::prepare_restart` (the updater's coordinated restart only, never the
tray's Stop or Quit) asks `desktop/src-tauri/src/service_resume.rs` what to do once the drain reports
`Drained`, whether this app never started a runtime or its recorded child has since given the port to
another listener (the drain reads that listener as foreign and leaves it alone; `exit::drain_current`,
`exit::with_service_stopped`): the bundled `ocx resolve --json` carries an additive
`service` projection (`none`, `unknown`, or `registered` with the Windows `backend` and whether its
recorded executable is this CLI's own, `runtime: "this-cli"`). A live Task Scheduler service on this
app's `ocx.exe` would hold the file the installer replaces, so the shell writes a one-shot
`service-resume.json` (the configuration home) into its config directory and runs the bundled
`ocx service stop`; a failed or timed-out stop, or an unanswered resolve, turns the verdict into
`DrainFailed`, which keeps `msiexec` from starting. The marker is written before the stop and kept
when the stop fails, because the task may have ended before its proof failed. The next run that proves
nothing listens on that home (a relaunch, or the recovery after a failed install) runs the bundled
`ocx service start` instead of spawning its own runtime and attaches to the service; the marker is
removed only once that service answers and identifies itself. A failed start ends the run with the
marker kept and names `ocx service start` or `ocx service uninstall`, so no runtime of this app starts
beside a task that may still be coming up. A run that finds the scheduler service on this `ocx` already
live also removes the marker, so a later deliberate `ocx service stop` stays stopped. This is what the
`service.desktop-runtime/1` contract promises. On Windows a Task Scheduler service on the package moves onto
the bundled runtime with `"<ocx>" service install` (the remedy the warning names); the native backend
and other platforms keep the exact-version package update.

On macOS, startup also handles a proxy left running after an app bundle replacement.
`ocx resolve --json` sets `restartBundledService` only when the older listener is attested to
the resolved home and is not a connected client, the service registration names this bundle's
executable directly (a launcher install never qualifies), and the live launchd job's command,
compared with the homes the registration records rather than the per-user plist, and its
process tree bind it to that listener. A normal launch runs the
bundled `ocx service restart` for that home once. It attaches as a guest once resolve reports
a new attested PID serving the bundle version on the original home and port. A failed
restart or verification leaves startup on the diagnostic page with the manual recovery
command.

Both `ocx stop` children Desktop runs — this guarded takeover and the exit/restart drain — receive
their deadline as `OCX_STOP_DEADLINE_MS` (decimal milliseconds from the child's start), computed in
`desktop/src-tauri/src/runtime_stop.rs` in the poll that spawns, after any wait for the spawn guard: the
takeover passes the remaining startup deadline minus five seconds, kept for the silence probe and the
claim that still run under it, and the drain passes its own deadline minus three seconds for spawning
and parsing.
A value that would not be positive is not set. It is an environment variable and not the CLI's
`--deadline-ms` flag because an older bundled CLI rejects an unknown flag and ignores an unknown
variable, so mixed versions keep today's behavior. The drain's `runtime_stop::DEADLINE` is 75
seconds on Windows, where a registered service's checked stop does not fit in the 30 seconds other
platforms keep. The summary's additive `serviceStopReason` (`access-denied`,
`evidence-unreadable`, `unbound-wrapper`, `unverified-budget`; an unknown string stays in the local
diagnostic) and `portHeldByForeign` are optional in `StopSummary`, change no verdict, and append an
actionable sentence to the stop's description — an elevated terminal, a retry from a terminal, a
wrapper started outside the service, unreadable process state, or another program on the port. The
Desktop updater maps those fields to the closed `StopFailureCategory` set (`AccessDenied`,
`UnverifiedBudget`, `UnboundWrapper`, `EvidenceUnreadable`, `ForeignPortHolder`, `Unknown`) from
`drain_current` through `RestartReadiness::DrainFailed` into `InstallFailure` and the tray retry
reason: each recognized reason has one fixed actionable sentence, unknown output is the generic
`Unknown` message, raw diagnostics never reach the page, and the installer refusal and recovery
step stay unchanged. No `Outcome` or `Proxy` value was added, and an older CLI's document reads as
before.

Live supervision is a third independent fact, alongside liveness and durable ownership.
On macOS and Linux, the read-only probe verifies that the runtime's direct parent is
`opencodex-desktop` and the child executable is that app's sibling `ocx`; two complete
process snapshots must agree. The target runtime PID, `ocx.pid`, and the PID in
`runtime-port.json` must agree wherever present; mismatches make supervision unknown.
The attestation secret is never included in supervision evidence. On Windows, `ocx.pid` and `runtime-port.json` must both name the runtime PID; its direct parent must be a live `opencodex-desktop.exe`; both images must have drive-qualified paths, with the runtime matching the Desktop image's sibling `ocx.exe` case-insensitively; parent and child must share a session; and the parent must have been created strictly before the child.
Two snapshots must agree. Each acquisition is one bounded PowerShell `Win32_Process`
read of the runtime row and its parent's row, emitted as JSON. Both snapshots share a
six-second scheduling budget, shortened if the caller supplies an earlier deadline.
Before each acquisition, the caller requires at least
250 ms remaining and assigns the PowerShell subprocess a timeout of at most three
seconds. Synchronous system-directory resolution occurs before that subprocess starts
and has no separate timeout, so these are not hard wall-clock bounds for the complete
inspection. Process evidence is
re-read on every probe; only a successfully resolved system directory is memoized, and
only for the process lifetime, so a failed resolution keeps the retry-on-next-call
recovery contract.

The directory is resolved before the child spawns and no longer comes from the
environment. `SystemRoot`, `windir` and `PATH` are caller-supplied on this path, and
the fixed `C:\Windows` fallback they used to feed was guesswork, so either could answer
a wrong or tampered `powershell.exe`. `src/service/desktop-supervision.mjs` picks by
runtime instead: on Bun, `bun:ffi` calls kernel32 `GetSystemDirectoryW` directly; on
Node, it derives the directory from `process.report.getReport().sharedObjects` and
accepts it only when `kernel32.dll` and `ntdll.dll` each appear exactly once,
drive-qualified, under one shared parent and below the report's 260-character
module-name buffer — a namesake at the limit may already be truncated and is refused —
and only after the candidate passes F_OK existence checks for both DLLs and
`WindowsPowerShell\v1.0\powershell.exe`. The report object also carries the process's
environment values, so the resolver reads only `.sharedObjects` and never logs,
serializes, stores or forwards the report. `bin/ocx.mjs` imports this module under
Node >=18, so it keeps no TypeScript or Bun-only imports; `bun:ffi` is reached through
`createRequire` inside the Bun branch alone. The Node lane assumes the diagnostic
report enumerates each loaded DLL by path — `getReport` has existed since Node 11.8.0
(<https://nodejs.org/api/process.html#processreportgetreporterr>, field layout in
<https://nodejs.org/api/report.html>) — and is verified positively only on Node
24.18.0 / Windows x64 and Bun 1.4.4 / Windows x64; the focused tests inject the
resolver and PowerShell output, and Linux CI runs no Windows acquisition, so neither is
native evidence. WoW64, ARM64, a real Desktop-positive supervisor, compiled packaging
and live installs remain unverified.

The spawned PowerShell receives a minimal environment — `SystemRoot` and `WINDIR` set
to the system directory's parent, `PATH` to the system directory alone and a fixed
`PATHEXT` — with nothing else inherited. Its script disables module autoloading and
imports `Microsoft.PowerShell.Utility` before `CimCmdlets`, because the CimCmdlets
manifest calls `Set-Alias`, which autoload-off cannot supply; the query and the JSON
conversion stay module-qualified.

Missing pid records, an unavailable or ambiguous report, a duplicated or truncated
namesake, an FFI failure and every other inconclusive read all answer `unknown` —
retaining `desktopSeen` when a Desktop image was observed — never proven `none`, and
callers do not fail closed on plain `unknown`. A Desktop image seen inside otherwise
failed evidence keeps the block; without it, an inconclusive read can still allow an
action a complete probe would have vetoed, which is the early-warning residual the
guard table below records. Windows Start at Login is not verified, so live supervision
never grants startup protection there.

Command guards use this live evidence independently of login registration and durable ownership.
Each guarded service command, Node/Bun update run and dashboard restart decision uses one
`createSupervisionLatch()` from `src/service/desktop-supervision.mjs`: `desktop` or
`unknown` with `desktopSeen: true` blocks; only a later positive `none` clears it. A later
plain `unknown` or `unsupported` cannot clear a prior block. Without a prior block, plain
unknown and unsupported preserve the existing durable-owner and liveness decisions.
Service install, repair, start and restart refuse before mutation, including registration staging.
Update gates re-read supervision before stop, package replacement, restoration and recovery;
Orchestrated plans classify a Desktop-owned installation as `desktop-app-owned` and
refuse apply; the package launcher handles orchestrated requests before Desktop handoff.
they refuse even for a separate npm/Bun install. Use the app updater for its bundle, or quit
Desktop before updating the CLI install. Service stop and uninstall remain available.
`src/service/desktop-command-guard.ts` carries that refusal for `src/service/cli.ts`,
`src/service/orchestration.ts` and `src/service/repair.ts`; the update lanes take the same
latch in `src/update/index.ts` and `src/update/restart-ownership.ts`, the update-restart
surface in `src/cli/update-restart.ts`, and stop guidance in
`src/cli/desktop-runtime-guidance.ts`.
After the supervision guard admits a Scheduler install, its checked stop can use the
[install proof budget](windows-checked-stop.md) while preparing the service.
These decisions follow [runtime ownership](../runtime.md#background-service-runtime-ownership).

Update recovery computes the Node install argv (including its backend read) and
the Bun direct-start runtime provenance before the final mutation authorizer.
The spawn arguments then use those prepared values; in-memory argv/environment
formatting is the only allowlisted work between that authorizer and process creation.
`tests/update/update-home-launcher.test.ts` and `tests/update/update-home-recovery.test.ts`
exercise refusal when preparation changes the home observation, plus stable-home starts.

The npm install argv that `updateCommand()` (and the Node launcher's own npm self-update) builds
always carries `--allow-scripts=bun`: npm 12 blocks dependency lifecycle scripts by default, and
bun's postinstall is what unpacks the bundled runtime, so a bare global install would leave the
next `ocx` unable to start (#8361). npm 8 through 11 accept the flag on global installs, so it is
not version-gated. The npm package replacement stages beside the live tree and stops the proxy
before the swap, which is also what releases `node_modules/bun/bin` on Windows; a manual
`npm install -g` under a live proxy still fails with `EBUSY`, so doctor prints the stop, install
and restart sequence for npm-owned installs instead of attempting it.

The bypass ledger classifies these guards as **early warning**, not enforcement:

| Guard | Surface / tier | Known limit and residual risk | Pass-through assertion |
| --- | --- | --- | --- |
| Service install/repair/start/restart | CLI before mutation / E3 | Older PATH CLIs or inconclusive evidence without Desktop seen can allow a second supervisor. | With no prior block, none/unsupported preserve ordinary command behavior. |
| Node/Bun update, including pre-stop and recovery | CLI / E3 | Same limits; Desktop can start after the last check inside the stop window, leaving a short race. | None preserves the ordinary update decision. |
| Dashboard restart veto | Server route / E3 | Older runtimes lack this guard. | None preserves the ordinary restart decision. |
| Stop guidance | Notice only / E1 | Desktop may restart the stopped proxy. | `stop --json` neither probes nor emits the notice. |

When ownership is `none`, `src/service/desktop-startup.ts` can report
`supervisor: { supervisorPid, runtimePid, app }` with `owned: false`. Restart safety
credits this live supervision only when that same app's Start at Login registration is
verified, the proxy is running, and the diagnostic is fresh and viable. This evidence
never creates or changes an ownership claim; unknown ownership and CLI-owned claims do
not enter the unowned diagnostic branch. Unverified login registration produces Desktop
recovery guidance with no recommended shell command.

Older runtimes cannot report this evidence. When an attested live startup verdict has
no desktop diagnostic but a local probe verifies Desktop supervision of that live PID,
status and doctor use the shared selector's local verdict; status JSON records
`startupSource: "local-supervision-override"`. The service summary uses that selected
verdict too. On Windows, the local reading may be owned or unowned but must bind to the same runtime and supervisor PIDs; macOS and Linux require an unowned local reading. A live verdict that already carries desktop diagnostics remains authoritative.

### Desktop runtime ownership acceptance

The consent surface labels the exact ownership subject it is about to record. A relaunch of the
same desktop installation reuses consent when the recorded `owner` and app-local `installId`
still match; the generation is deliberately not part of that comparison, because the recorded
claim this app holds is its own consent, not a freshness token.
Package update and service repair also preserve that grant and its generation ceiling through
`preservedConsent`; they do not perform a new subject comparison. The write path is stricter than the relaunch
path: a different `owner`, different `installId`, moved `consentGeneration` or unreadable ownership record is not reuse
there — a pending approval is revalidated against the full
subject, so a grant, a release or a re-grant that moved the generation between the prompt and
the write cannot be claimed by the stale approval. On relaunch the same list narrows to the
comparison itself: a different `owner` or `installId` makes the app ask again, and an
unreadable record refuses closed rather than reading as unowned.
Uninstall or an explicit handback releases only the live claim and keeps the generation
ceiling, so a later grant cannot be mistaken for the old one. A runtime still attached to an
old package-owned registration is only attachable as a guest until an ownership-aware CLI
records protocol support; the shell must not treat that attachment as durable takeover consent.

`desktop/src-tauri/src/first_run.rs` turns Start at Login on once per installation,
before the tray is built so its checkbox reads the resulting state. A menu bar app
that is not running has no menu bar item, so leaving autostart off by default left an
installed app absent after a reboot. The marker in the app config directory is written
before the login item is touched and is never removed, so a user who turns the setting
off keeps it off; writing it afterwards would let a failed enable retry on every launch.
The behaviour is not macOS-only. The autostart plugin implements the macOS and Linux
registrations and reads or disables the current-user Windows Run entry. Shell enables
on Windows write a quoted executable path followed by `--autostart`, preserving the
plugin's registration name and Task Manager explicit-enable semantics. A Windows-specific
launch-origin migration marker revisits older registrations once, only when already
enabled; entries disabled in the tray or Task Manager stay disabled.

The macOS tray item and the macOS side of this migration judge the login item the way Startup
safety does; see [Desktop Start at Login](../desktop-start-at-login.md).

## Headless Windows Desktop update

`ocx update --desktop` (`src/desktop-update/`) updates a Windows Desktop installation from an
elevated non-interactive session (SSH, a Session 0 service) where the tray updater cannot run.
`install.ts` admits only the compiled `ocx.exe` beside `opencodex-desktop.exe`; anything else
exits 64, and the npm/pnpm Node launcher refuses `--desktop` before any package update.
`src/cli/dispatch.ts` routes the flag to `cli.ts` before the orchestrated grammar sees `--json`, and
`src/cli/preflight-exemptions.ts` skips the shim repair for it. `cli.ts` binds `headless.ts` to the network,
filesystem, Windows Installer, the runtime record and the terminal. Every dependency of
`headless.ts` is injected; the tests drive it with fixture keys, fake timers and fake runners.

Trust is the GUI updater's. `trust.ts` restates `plugins.updater.pubkey` and its endpoint from
`desktop/src-tauri/tauri.conf.json`, and `tests/update/update-desktop-headless-release.test.ts` fails when
they differ. `release.ts` takes the feed's `windows-x86_64` entry (a differing
`windows-x86_64-msi` entry refuses), requires the exact
`github.com/lidge-jun/opencodex/releases/download/v<version>/OpenCodex-<version>-windows-x64.msi`
asset, and verifies through the strict prehashed path of `src/update/minisign.mjs`: both
signatures over the exact trusted-comment bytes, a signed `version:` equal to the announced one
(the app requires the same through `requireSignedVersion`), and a signed `file:` naming this version's x64 MSI with the
full version, prerelease included. The bytes must open with the OLE compound-file signature.
Only a version strictly newer than the running CLI's own is installed. `channel.ts` picks the release: stable, or with
`--tag preview` also a signed preview ([desktop update channels](desktop-update-channels.md)).

`acquire.ts` admits a first hop only on `github.com` under `/lidge-jun/opencodex/releases/` or at the
exact release list `/lidge-jun/opencodex/releases.atom`, and
at most three manual redirects to that prefix, `release-assets.githubusercontent.com` or
`objects.githubusercontent.com`; it refuses non-HTTPS, userinfo and non-default ports, sends no
credentials, caps the feed at 256 KiB, the release list at 8 MiB and the installer at 1 GiB counting before each chunk is
kept, and applies 10-second connect, 30-second idle-read and 20-minute total deadlines.
Content-Length only refuses early. The transport is injected; no production setting reaches a
loopback mock.

`headless.ts` holds the home's sync/update mutex for an apply (`--check` only reads), writes the
verified bytes (`wx`) into a fresh staging directory, reads them back and verifies again.
`staging.ts` places that directory: for an elevated token (`TokenElevation`; an unreadable token
counts as elevated) it is `<GetSystemDirectory parent>\Temp\ocx-desktop-update-<random>`, created by
`CreateDirectoryW` with `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;RC;;;OW)`, so no non-elevated
process of the same user can swap the package, plant a link at the log path, or move the directory
away before the elevated msiexec opens them (Users cannot delete another account's entry in
`Windows\Temp`); a creation failure refuses. A token that is not elevated keeps `mkdtemp` in its own
TEMP, because its msiexec has no more rights than a process that could change the file there.
`image.ts` then copies its own running `ocx.exe` to `ocx.exe.<pid>-<ms>.update-new`, renames the running
file to `ocx.exe.<pid>-<ms>.update-old` and the copy to `ocx.exe` (Windows allows renaming a running
image; otherwise the installer's Restart Manager closes this process and its console and the install
rolls back). The installed name is empty only between those two renames and while Windows
Installer's major upgrade removes and rewrites the file, and the installer finishes or rolls back
its own transaction, so a killed command (Ctrl+C, closed console, dropped SSH session) leaves
nothing to restore (observed on Windows: after `taskkill /F` mid-install the service completed and
`ocx.exe` ran). It then runs `msiexec.exe /i <msi> /qn /norestart /l*v <log>`
from `trustedWindowsSystemDirectory()`
(`src/service/desktop-supervision.mjs`) and waits for its exit code (`msi.ts`). 0 is installed,
3010 and 1641 installed with a reboot pending, 1618 busy, 1602 cancelled, anything else a
rolled-back failure whose log is kept (the moved image is renamed back only if the installed path is
empty). An installer still running after 15 minutes is left alone with its whole staging directory
and the outcome is uncertain (exit 3). The installed `ocx.exe --version` must then equal the target;
a 3010 install still reporting the old version asks for a reboot (exit 2), and a mismatch reports
where the moved image is. Only after a matching read-back is the moved image scheduled for deletion
at restart; each apply first deletes earlier `.update-old`/`.update-new` files no process still maps.
Removing the staging directory is best effort and never changes the outcome. The published `<asset>.sha256` must name the same bytes (`sha256_mismatch` refuses before any install); the result reports `platform`, `installKind`, `artifact` and `capability` (`elevated`/`not-elevated` from TokenElevation).

`runtime.ts` starts no runtime when none of this home's answered before the install (`installed-stopped`:
the command finds the proxy through the invoking account's home, so it has to run as the account that
owns the proxy; a service, SYSTEM task or other account sees none) and
leaves one already serving the target alone. It acts only on a runtime this home attests
(`source: "runtime"` with a pid) that is older than the target and whose Win32 image
(`windowsProcessPair`) is this installation's `ocx.exe` or an image this updater moved aside there, by asking it for its bound in-place
restart through `requestBoundSystemRestart` with `respawnRunsInstalledImage`. That option lets a
CLI-newer skew proceed because every respawn runs the installed bytes: a Desktop child exits 75
and the app starts its sibling `ocx.exe`, a service child exits for its manager, and a detached
runtime relaunches its own image. The request carries a deadline wide enough for a connected
client's own restart budget. A connected client kept by its service answers 409
`restart_supervised_service`, and the installed `ocx service restart` (which confirms a different
serving pid or exits 1) is the owner path it names; an unproven service owner is left alone. A
connected-client runtime under the app answers 409 `restart_supervised_desktop` instead; only when `inspectDesktopSupervision` proves this
installation's `opencodex-desktop.exe` supervises exactly that pid does `drain.ts` run the installed
`ocx stop --json` with `OCX_STOP_DEADLINE_MS`, as the app's own update drain does, accepting the
`ocx-stop/1` result only when it and the exit code agree the runtime is down (or exits 79/80,
Codex history only); the app itself also needs its child's exit and a refusing port, and for 79 `teardownOutstanding: false` (`update_drain.rs`, #9674). The
app's supervisor then starts its sibling `ocx.exe` after its backoff. Success is a different pid in
this home's attested runtime record, on the replaced runtime's port, answering `/healthz` with the
target version within 240 seconds; a proxy found on the configured port without this home's record
(another home's, for example) neither counts as the runtime before the install nor as its
replacement. Another image, an unattested or newer runtime, an unknown version, a
refused restart, an unconfirmed drain or service restart, or a timeout is reported with the restart command and exit 2; nothing else is
stopped. The Desktop shell process keeps its pre-update image until it is relaunched.

`ocx status` on a Desktop bundle uses the same remedy (`liveDesktopSkew` in
`src/cli/desktop-runtime-skew.ts`, applied in `src/cli/status.ts`), so the terminal and the app name the
same command for the same runtime.

## Headless macOS and Linux Desktop update

The same command updates the other Desktop installation kinds. `install.ts`
`detectDesktopInstall` admits a compiled `ocx` at `<X>.app/Contents/MacOS/ocx` beside
`opencodex-desktop` whose Info.plist names `com.opencodex.desktop`, or `/usr/bin/ocx` owned by the
`open-codex` Debian package (`debPackageOwning`, `ii`, amd64, x64 host). An AppImage (`APPIMAGE`
and `APPDIR` set, `execPath` under it) is recognized only to report `unsupported-installation`.
`headless.ts` owns the feed decision, download, signature and published-SHA-256 checks
(`release.ts`, `targets.ts`: per-kind feed key, exact asset, signed `file:` name and container
magic; the macOS archive's signed name is `OpenCodex.app.tar.gz` with no version), the runtime
handoff and the `ocx.desktop.headless-update/1` result; an applier (`apply.ts`) owns capability,
recovery, the installation lease and turning verified bytes into a read-back version.
`msi-apply.ts` is the Windows path above, moved behind that seam unchanged.

macOS (`macos.ts`, bindings in `posix-system.ts`): the verified bytes are unpacked from memory by
`archive.ts`, which admits only file and directory entries under one `OpenCodex.app/` root, verifies
every header checksum, refuses links, devices, absolute, empty, `.` and `..` components,
duplicates and entries before their directory, reduces modes to 0755/0644, caps entries and
unpacked size, and creates every file `wx` inside a 0700 stage `<appParent>/.ocx-desktop-update-<32
hex>`. Before staged code runs, the staged Info.plist must give this bundle id, executable and
exactly the announced version (the version binding the unversioned signature lacks),
`codesign --verify --deep --strict` must pass, and a Team ID on the installed bundle must equal
the staged one; only then must the staged `ocx --version` equal the target. The bundles are exchanged
with `renamex_np(RENAME_SWAP)`; ENOTSUP/EINVAL refuses with nothing changed and there is no
two-rename fallback, so the app path always holds a complete bundle. A journal
(`transaction.json`, temp file + fsync + rename + directory fsync) records
`staging → swapping → swapped → committed`; a read-back mismatch swaps back (`rolled-back`).
Every apply, before reading the feed (a crash right after a swap leaves a CLI that already matches it), takes an installation-scoped lease (`<appParent>/.ocx-desktop-update.lock`, the ownership
mutation lease) besides the per-home mutex, then recovers leftovers by reading both bundles: the
installed one at the journal's previous version means remove the stage; target plus `committed`
means remove; target with the previous bundle staged means swap back; anything else, an unjournaled
directory, another uid's or another app's stage is kept and reported (`pendingRecovery`;
recognized-but-unresolved stops the run with `recovery-required`, exit 3). `--check` never
recovers or takes the lease. A Rust or Bun process renamed with its bundle keeps its exec-time path
(`std::env::current_exe`, `process.execPath`, `ps -o comm=`), so the app's sidecar respawn, a
detached self-respawn and `launchd` start the new bundle; pathname identity after the swap proves
nothing about bytes, so `captureMacRuntime` binds the attested runtime before the swap (image equals
the installed `ocx`, Desktop supervisor, `ps -o lstart=` plus a digest of the runtime record's
secret) and `settleRuntime` with `requirePreverified` acts only when `revalidateMacRuntime` finds
the same process; a missing binding, another pid or a changed identity leaves it running
(`unattested`/`runtime-changed`). With nothing newer published, a stale POSIX runtime that this run did not bind is only reported, never restarted. A folder that cannot be listed is reported as `uninspectable` and stops an apply, never read as "nothing to recover". Recovery removes a stage or swaps back only when the bundle that stays passes `codesign --verify` (for the previous bundle only if it verified before the update, recorded as `previousVerified` in the journal), and an undo ends the run as `rolled-back`. A stale outcome keeps the previous bundle and reports it in
`backup`; the next apply's recovery removes it.

Linux (`linux.ts`): capability is root, or `sudo -n /usr/bin/true`; otherwise apply refuses with
`elevation-required` (exit 77) before downloading. The package's own `control` (read from the
verified bytes) must be `open-codex`, amd64, the target version, and `dpkg-query` must report the
installed package `ii` at the running version, or the run stops as `installer-uncertain` rather
than stack on an unfinished install. Every privileged step is
`/usr/bin/env -i PATH=… LC_ALL=C DEBIAN_FRONTEND=noninteractive` with absolute tools, through
`/usr/bin/sudo -n` unless root: `mktemp -d` (root 0700), `install -o root -m 0644`, `sha256sum`
(must equal the verified digest), `dpkg --force-confdef --force-confold -i`, `rm -rf`. A denial
before dpkg is `elevation-required`. dpkg's frontend and database locks exclude a second install
across homes. A dpkg past 15 minutes is left running with its package and no follow-up
(`installer-uncertain`); a non-zero dpkg is `installer-failed` with exit 3 and the observed
`db:Status-Abbrev`/version, never a rollback claim. Success needs dpkg's record and `/usr/bin/ocx
--version` at the target. The Linux owner handoff is not proven, so the runtime is never stopped:
an old one yields `installed-restart-required` (exit 2) with `ocx service restart` or reopening the
app. `ocx update --plan --json` is unchanged (its key set is exact-match in
`src/link/child-update-contract.ts`); `desktop-app-owned`'s stderr line names
`ocx update --desktop --check --json`, whose `capability` tells an orchestrator whether this host
can update headlessly. `--version <v>` (#9395) pins the published version: right after the feed is parsed, any other
version ends `refused`/`version_mismatch` (exit 1) before a download, on `--check` and on an apply, unless the install is already at that version, which takes the not-newer path (`up-to-date` or `old-runtime-serving`); a Home updating a linked
Child passes its own version (`src/link/child-desktop-update.ts`). `cli.ts` prints exactly one result document under `--json` for every exit,
usage, unsupported installation, a busy home and an unexpected throw included; `posix-system.ts` keeps a bounded tail of tool output while draining it. Tests: `tests/update/update-desktop-headless-{targets,archive,macos,linux,contract}.test.ts`.

## Windows Desktop service runtime

This section describes which runtime a Windows Task Scheduler service bakes when OpenCodex Desktop
is installed, and how the Desktop's updater stops and resumes a service that runs its executable.
Admission itself follows the [selected-runtime write preflight](service-and-sidecars.md#windows-selected-runtime-write-preflight).

A Task Scheduler service written from an npm/source CLI used to bake the package's Bun and
`src/cli/index.ts`, which an OpenCodex Desktop MSI update never reaches, so the app and the service
drifted apart (#8938). `src/service/desktop-runtime.ts` `selectServiceRuntime` now feeds the
scheduler seams (`installServiceSafely`, the fresh scheduler install, `installWindows`, and
`repair`/`restart`/bare `ocx service` when the recorded backend is the scheduler; `ocx update`'s
post-update repair goes through the same path). Off Windows, for the native (WinSW) backend, with
`OCX_NO_DESKTOP_HANDOFF=1`, or with an `override` selection (`OPENCODEX_BUN_PATH`), it is exactly
`durableBunRuntime()` with no other I/O; a test process never reads this machine's registry unless
a reader is injected.

Scheduler discovery reads the installer's `InstallDir` under `Software\opencodex\OpenCodex`
through a trusted PowerShell. When the process token confirms an unelevated account with no
linked administrator token, it tries the 64-bit machine registry view (HKLM) and then the user
view (HKCU). For elevated, split or unknown tokens it reads only the machine view.

Each candidate must be a normalized drive-letter path below the drive root. Every component
must be a real directory with no reparse point and its realpath must match the spelling.
Both `ocx.exe` and `opencodex-desktop.exe` must be regular files. The ordinary-user path
verifies ancestors under `trusted-ancestry` and the install directory and executables under
`write-private`. Machine-only discovery uses the corresponding `machine-trusted-ancestry`
and `machine-write-private` policies in `src/lib/windows-owner-acl.ts`. These require machine
ownership and confine write and create permissions to SYSTEM, Administrators and
TrustedInstaller across the inspected path, including the volume root.

Once these checks pass, `ocx.exe` runs hidden without a shell and with a five-second timeout
and `OCX_NO_DESKTOP_HANDOFF=1`. It must report `service.desktop-runtime/1` from
`capabilities --contracts` and answer `opencodex <version>` to `--version`. If no Desktop
qualifies, selection keeps the runtime of the invoked installation and reports any candidate
refusals. Machine-only discovery can keep the package runtime even on a normally configured
system drive if the root grants broader create permissions. In that case, running the
installed Desktop's `ocx.exe` directly selects that installation without automatic discovery.

The ordinary-user path freezes the package runtime beside a selected Desktop. If the invoked
CLI is the Desktop's own `ocx.exe`, this path can instead recover the saved Bun and CLI paths
as a fallback. Both must be canonical regular files outside the Desktop directory, with no
reparse points, `trusted-ancestry` ancestors and `write-private` containing folders and files.
Machine-only discovery selects a qualifying machine Desktop without a package fallback and
skips recovery of a saved per-user package runtime.

[Admission](service-and-sidecars.md#windows-selected-runtime-write-preflight) runs the same
child probe in a foreign Desktop `ocx.exe` with `BUN_BE_BUN=1` set for that child. A refused
foreign Desktop with a frozen fallback switches to that fallback and admits it. Without a
fallback, the refusal propagates. Rendering and install state use the admitted runtime, so
an admitted Desktop records `bunPath` = `ocx.exe` and `cliPath: null`.

A wrapper with a frozen fallback (`buildWindowsServiceScript`) adds
`OCX_FALLBACK_BUN` and `OCX_FALLBACK_CLI` after `OCX_BUN` and sends a missing, unreadable or undersized (below the 1 MB placeholder gate)
`%OCX_BUN%` to `:desktop_missing`: up to `DESKTOP_RUNTIME_WAITS`
(24) five-second waits for the file to come back (an MSI replaces it), then `:fallback_run`. A Desktop
runtime that exits `DESKTOP_RUNTIME_QUICK_EXITS` (5) times within the minute it started goes to
`:desktop_failing` and then `:fallback_run`. `:fallback_run` sets `OCX_FALLBACK_ACTIVE`, so later
iterations go straight back to the package runtime while `ocx.exe` is still missing or undersized, and applies the
placeholder size gate to the fallback Bun and `call :fallback_start`, a `setlocal` block that sets
`OCX_BUN_RUNTIME_SOURCE=bundled` and `OCX_BUN_RUNTIME_PATH` as a pair, launches
`"%OCX_FALLBACK_BUN%" "%OCX_FALLBACK_CLI%" start --port N` and returns its exit code with `endlocal &
exit /b`; the stay-out code still stops the loop, and once `ocx.exe` passes the checks again the next
iteration clears the flag and starts it. This wrapper never calls the package backup restore, which needs
the `OCX_PKG_DIR` only a package wrapper sets. The
single `"%OCX_BUN%"` launch line is unchanged. `src/service-manager-probe.ts` accepts the two names in
its ordered allowlist, reads the runtime markers from the prefix only, and compares the control flow
with the real fallback generator (no legacy variants for it); a half pair or an edited fallback launch
is not a generated wrapper. Checked stop binds wrappers by image and script path and is unaffected.

The Desktop side of the contract is described in [runtime ownership from the app's side](#runtime-ownership-from-the-apps-side):
an in-app update stops such a service before the installer runs and the next run resumes it
(`desktop/src-tauri/src/service_resume.rs`: the pure decision from the resolve `service` projection, the
one-shot `service-resume.json` marker naming the configuration home, and the bundled `ocx service stop`/
`ocx service start` calls). Out of
scope: the Codex shim keeps baking the package runtime, and the native (WinSW) backend keeps
the directly selected runtime. Tests: `tests/service/service-desktop-runtime.test.ts`,
`tests/service/service-desktop-runtime-admission.test.ts`,
`tests/windows/windows-service-wrapper-desktop-fallback.test.ts` (runs the wrapper in `cmd.exe`) and
the probe cases in `tests/codex-integration/codex-service-manager-probe.test.ts`.
