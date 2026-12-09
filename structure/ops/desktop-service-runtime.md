# Windows Desktop Service Runtime

This document describes which runtime a Windows Task Scheduler service bakes when OpenCodex Desktop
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

Discovery reads the installer's `InstallDir` under `Software\opencodex\OpenCodex` from HKLM's 64-bit
view and then HKCU (what the released MSI writes), through one trusted PowerShell whose values come
back base64 UTF-8. HKLM goes first because anything running as this account can write an HKCU value,
so a machine-wide installation wins over a per-user one. Each value is tried in that order and a
failure on the first moves to the second:
the folder must be a drive-letter path below a drive root (no UNC, device or relative form, no dot
segments, already normalized), every component a real directory and not a link or junction, the
realpath equal to the spelling, and `ocx.exe` and `opencodex-desktop.exe` regular files. ACLs are
then checked with `verifyWindowsEntriesAcl`: every ancestor `trusted-ancestry`, the folder and both
executables `write-private` (the `src/lib/local-control-socket.ts` pattern), so a folder other users
can change is refused. The stock `Program Files` folder ACL passes: its inherit-only `CREATOR OWNER`
template grants each new child to its own creator, who already needed create rights on the folder, so
`write-private` admits that one template (`src/lib/windows-owner-acl.ts`). Only after those checks does `ocx.exe` run (hidden, no shell, five seconds,
`OCX_NO_DESKTOP_HANDOFF=1`): `capabilities --contracts` must list `service.desktop-runtime/1`, the
contract a Desktop build lists when its updater stops and resumes such a service, and `--version`
must answer `opencodex <version>`. A usable installation becomes `{ path: ocx.exe, source:
"standalone", desktop, fallback }`, where `fallback` is the package runtime frozen in the same call;
otherwise the package runtime is kept and, when a Desktop was found, one line names each refusal.
When the CLI is the Desktop's own `ocx.exe` (`windowsDesktopInstall`), the service's recorded
package Bun and CLI entry become the fallback instead, so the Desktop's remedy command keeps the same
rollback. The wrapper may run that pair later, so it passes the candidate's checks: canonical
drive-letter paths outside the Desktop folder (another drive is outside), no link or junction in the
path, regular files whose realpath equals the spelling, every ancestor `trusted-ancestry` and both
folders and both files `write-private`. Anything else keeps the plain selection without a fallback.

[Admission](service-and-sidecars.md#windows-selected-runtime-write-preflight) runs the same child probe in a foreign Desktop
`ocx.exe` with `BUN_BE_BUN=1` set on that child only. `admitServiceRuntime` replaces a refused
foreign Desktop selection with its frozen fallback, admits that, and prints why; any other refusal
propagates, and nothing else is discovered. The admitted runtime is what rendering and the install
state use, so the state records `bunPath` = `ocx.exe` and `cliPath: null`.

The wrapper (`buildWindowsServiceScript`) for such an entry adds `OCX_FALLBACK_BUN`/`OCX_FALLBACK_CLI`
after `OCX_BUN` and sends a missing, unreadable or undersized (below the 1 MB placeholder gate)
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

The Desktop side of the contract is described in [desktop supervision](desktop-supervision.md#runtime-ownership-from-the-apps-side):
an in-app update stops such a service before the installer runs and the next run resumes it
(`desktop/src-tauri/src/service_resume.rs`: the pure decision from the resolve `service` projection, the
one-shot `service-resume.json` marker naming the configuration home, and the bundled `ocx service stop`/
`ocx service start` calls). Out of
scope: the Codex shim keeps baking the package runtime, and the native (WinSW) backend keeps its
runtime because its entry has no fallback. Tests: `tests/service/service-desktop-runtime.test.ts`,
`tests/service/service-desktop-runtime-admission.test.ts`,
`tests/windows/windows-service-wrapper-desktop-fallback.test.ts` (runs the wrapper in `cmd.exe`) and
the probe cases in `tests/codex-integration/codex-service-manager-probe.test.ts`.
