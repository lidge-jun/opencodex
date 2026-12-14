# Headless Desktop update on macOS and Linux (`ocx update --desktop`)

Status: P (plan) — class C4 (installer, signing trust, privileged install, public CLI/JSON contract, release).
Base: `origin/dev` @ 36d2e45f51.

## 1. Why it is Windows-only today (investigation)

- `src/desktop-update/install.ts` `windowsDesktopInstall()` returns null unless `process.platform === "win32"`, the
  CLI is the compiled `ocx.exe` and `opencodex-desktop.exe` sits beside it. `src/desktop-update/cli.ts`
  prints a text refusal and exits 64 for every other installation, even with `--json`.
- `src/desktop-update/release.ts` selects only `platforms["windows-x86_64"]`, only the
  `OpenCodex-<v>-windows-x64.msi` URL, only a signed `file:OpenCodex_<v>_x64_<lang>.msi`, and requires the
  OLE magic. `headless.ts` step 4 is hard-wired to msiexec plus the Windows own-image rename.
- `src/desktop-update/runtime.ts` compares runtime images with `sameWindowsPath`/`win32` only.
- `src/update/orchestrated-plan.ts` maps `installer: "desktop-app"` (any compiled sidecar inside
  `*.app/Contents/` or `.opencodex-desktop`, or a runtime the app supervises) to
  `canApply:false, reason:"desktop-app-owned"` with no pointer to a headless route, so an orchestrator
  cannot tell that `--desktop` exists or whether this platform supports it.
- The feed is already complete: `latest.json` publishes `darwin-aarch64`/`darwin-x86_64` (one universal
  `OpenCodex-<v>-macos.app.tar.gz`, signed `file:OpenCodex.app.tar.gz`), `linux-x86_64` (AppImage, signed
  `file:OpenCodex_<v>_amd64.AppImage`) and `linux-x86_64-deb` (signed `file:OpenCodex_<v>_amd64.deb`), each
  with a `.sha256` sidecar. No new release artifact is needed.

## 2. Windows MSI path audit (gaps found)

| # | Gap | Fix in this unit |
|---|---|---|
| W1 | `--json` gets plain text (no document) for: not a Desktop install, usage error, mutex busy | every exit path prints one `ocx.desktop.headless-update/1` document under `--json` |
| W2 | Result has no platform/kind/artifact digest; an orchestrator cannot record what it installed | additive `platform`, `installKind`, `artifact:{name,sha256}` |
| W3 | The published `.sha256` sidecar is never cross-checked | fetch (64 KiB cap) and require it to equal the SHA-256 of the verified bytes; mismatch refuses (`sha256_mismatch`) |
| W4 | `--check` does not say whether apply can run without a prompt | additive `capability:{supported, elevation}` (Windows: `elevated`/`not-elevated` from TokenElevation) |
| W5 | Exit 64 conflates usage with unsupported installation | keep 64 (compatibility); JSON outcome `unsupported-installation` distinguishes |
Signature, staging ACL, own-image rename, msiexec exit mapping and runtime handoff were reviewed and stay unchanged.

## 3. Design

New platform model (`install.ts`): `detectDesktopInstall()` returns a union
`{platform:"windows",kind:"msi",...}` | `{platform:"macos",kind:"app-bundle",appPath,ocx,desktopExe}` |
`{platform:"linux",kind:"deb",pkg,ocx:"/usr/bin/ocx"}` | `{platform:"linux",kind:"appimage",appImage,appDir,ocx}`.
- macOS: `execPath` realpath is `<X>.app/Contents/MacOS/ocx`, sibling `opencodex-desktop` exists, Info.plist
  `CFBundleIdentifier == com.opencodex.desktop` (plutil). Feed key `darwin-aarch64`|`darwin-x86_64` by arch.
- Linux deb: `debPackageOwning(execPath)` (existing trusted dpkg-query) owns `/usr/bin/ocx`, x64 only.
- Linux AppImage: `APPIMAGE` absolute regular file and `APPDIR` set, `execPath` under `$APPDIR/usr/bin/ocx`.

Targets (`targets.ts`): per kind -> feed key, exact asset URL, signed-file matcher, payload magic.
`release.ts` generalizes `parseDesktopFeed(bytes, target)` / `verifyDesktopPayload`; Windows behaviour is
byte-identical (existing release tests unchanged).

Appliers (one interface `apply(staged) -> InstallOutcome`, all I/O injected):
- MSI (`msi.ts`, unchanged logic moved behind the interface).
- macOS (`macos.ts`): stage dir `<appParent>/.ocx-desktop-update-<rand>` (0700, same volume => atomic rename);
  `tar -tzf` listing must be exactly the `OpenCodex.app/` tree (no absolute, no `..`); `/usr/bin/tar -xzf`;
  verify Info.plist version == target and bundle id; `codesign --verify --deep --strict`; TeamIdentifier must
  equal the installed app's when the installed one has one; staged `ocx --version` == target; remove
  `com.apple.quarantine`; swap: rename installed -> `stage/previous/OpenCodex.app`, staged -> installed; any
  failure renames back (rollback). Read back installed `ocx --version`; mismatch rolls back. Unwritable app
  parent or bundle => `elevation-required` refusal before download.
- Linux deb (`linux.ts`): root or `sudo -n` (probed with `sudo -n /usr/bin/true` before download, else
  `elevation-required`). Verified bytes -> user stage (0700) -> `install -m 0644` into a root-owned
  `mktemp -d` -> `sha256sum` as root must equal the verified digest (closes the swap race) ->
  `env DEBIAN_FRONTEND=noninteractive dpkg -i` -> remove root dir. dpkg rolls back a failed unpack.
  Read back `/usr/bin/ocx --version`.
- Linux AppImage: write verified bytes to `<dir>/.<name>.ocx-update-<rand>` (wx, 0755), re-verify, hardlink
  previous to `<name>.ocx-update-previous`, `rename` over (atomic); read back by hashing installed file.
  Runtime cannot be restarted onto it (the app respawns from its old mount) => outcome
  `installed-relaunch-required` (exit 2) when a runtime was serving.

Runtime (`runtime.ts`): inject `matchesInstalledImage(image)` and `sameInstallDir(app, ocx)`; Windows keeps
current predicates. POSIX image: macOS `/bin/ps -o comm=` (exec path survives the rename), Linux
`/proc/<pid>/exe` with a trailing ` (deleted)` stripped. Same bound restart / service restart / drain flow;
success is still a new attested pid on the same port answering the target version.

Contract (additive; schema name unchanged):
`{schema, outcome, exitCode, platform, installKind, installedVersion, targetVersion, artifact, capability,
runtime, installer, backup, reason, message}`. New outcomes: `unsupported-installation` (64),
`busy` (1), `elevation-required` (77, new), `installed-relaunch-required` (2), `rolled-back` (1).
`ocx update --plan --json`: no new key. `parseChildUpdatePlan` (src/link/child-update-contract.ts:41-57) and the
Node driver validate exact key sets, so any added plan key makes an older Home refuse a newer Child's plan
(`contract-output-invalid`). The plan keeps `canApply:false, reason:"desktop-app-owned"` (it is still not
applicable through `--yes`); the discovery contract for orchestrators is: plan reason `desktop-app-owned`
=> run `ocx update --desktop --check --json`, whose `capability.supported` and `capability.elevation` say
whether `ocx update --desktop --json` can apply headlessly on this host. The `desktop-app-owned` stderr line
(orchestrated-stderr.mjs) names that command.

## 4. Vertical wiring table (core -> contract -> CLI/UI -> defaults/skills/dogfood)

| Layer | Item | Files |
|---|---|---|
| Core | install detection (3 platforms) | src/desktop-update/install.ts |
| Core | feed targets + verification + sha256 | targets.ts, release.ts, trust.ts |
| Core | macOS bundle applier + rollback | macos.ts |
| Core | Linux deb (sudo -n) + AppImage appliers | linux.ts |
| Core | generalized flow + runtime predicates | headless.ts, runtime.ts |
| Contract | headless result fields/outcomes/exit 77 | headless.ts |
| Contract | plan unchanged; stderr pointer to --desktop --check | src/update/orchestrated-stderr.mjs |
| CLI | composition per platform, JSON on every exit | src/desktop-update/cli.ts |
| CLI | help/registry/capability text | src/cli/registry.ts, src/cli/capabilities-base.ts, src/update/index.ts hint |
| Docs | reference + guide + troubleshooting | docs-site/.../lifecycle.md, guides/desktop-app.md, troubleshooting/update-failed.md |
| Docs | maintainer invariants | structure/ops/desktop-supervision.md |
| Skills | generated surface | skills/ocx (bun run skill:surface) |
| Tests | red-first per platform + contract | tests/update/update-desktop-headless-{macos,linux,targets,contract}.test.ts |
| Dogfood | `--check --json` on this Mac (2.100.17 bundle) after release | NOT a CI gate |

## 5. Verification

Red-first: new tests fail on base (no macOS/Linux detection, no sha256 check, text-only refusals).
Commands: focused `bun test tests/update/update-desktop-headless-*.test.ts tests/update/update-orchestrated-*.test.ts
tests/link/*update*`, `bun run test:changed`, `bun run typecheck`, `bun run structure:check`,
`bun run skill:surface:check`, `bun run privacy:scan`, file-size ratchet. PR CI exact head (add `ci:full`
because the change crosses subprocess boundaries). Real macOS apply is NOT a CI gate; a local fixture test
swaps a fake bundle in a temp dir with real tar/plutil (macOS-only test, skipped elsewhere).

## 6. Risks
- macOS shell process keeps its pre-update image until relaunched (same as Windows today and the GUI updater
  between install and restart); reported as `app.relaunchRequired`. Not killed headlessly.
- Running under `sudo` changes HOME, so the runtime is not found; documented: run as the proxy's user.
- AppImage runtime cannot be restarted onto the new image without relaunching the app.


## 7. Plan audit round 1 — dispositions (supersede sections 3–6 where they differ)

Evidence gathered on macOS 26 (this host), recorded for the runtime-handoff finding:
- A Rust binary started as `a.app/desk` and then renamed to `b.app/desk` still reports
  `std::env::current_exe() == a.app/desk` (exec-time path, not the moved vnode). The Desktop shell resolves its
  sidecar from that directory, so after a swap it starts the new bundle's `ocx`.
- A Bun compiled binary renamed the same way still reports `process.execPath == a.app/ocx`, so a detached
  runtime's self-respawn (`restart-replacement.ts:290`) runs the new bundle.
- `ps -o comm=` reports the exec-time path after a rename. Pathname identity after the swap therefore proves
  nothing about bytes, so identity is bound before the swap (below).
- Published payloads: macOS tarball is old-GNU `ustar  `, 334 entries, only types `0` and `5`, longest name 99,
  modes 0644/0755/040755, 297 MB unpacked. The deb is `Package: open-codex`, `Architecture: amd64`,
  `Version` equal to the release version, `control.tar.gz`, files `/usr/bin/ocx` and `/usr/bin/opencodex-desktop`.

| Finding | Disposition |
|---|---|
| P1-1 macOS swap not crash-safe | Swap with `renamex_np(RENAME_SWAP)` (bun:ffi, libSystem): one atomic exchange, the app path is never absent. No two-rename fallback: ENOTSUP/EINVAL refuses (`swap_unsupported`) before anything changes. A journal `transaction.json` in the stage directory is written (fsync) before the swap with `state:"swapping"`, `appPath`, `target`, `previousVersion`, and set to `"swapped"` after. Every `--desktop` run (check and apply) first recovers leftovers `<appParent>/.ocx-desktop-update-*`: no journal or `swapping` with the installed app still at `previousVersion` => delete stage; installed app at `target` and valid signature => delete stage (completed); installed app neither => swap the retained `previous` back and report `recovered`; anything unprovable => keep everything, outcome `recovery-required` (exit 3) naming both paths. Tests drive each journal state with injected fs. |
| P1-2 POSIX handoff unproven | Evidence above for macOS. Identity is bound before replacement: the attested runtime pid's image must equal the installed `ocx` (macOS realpath of `ps -o comm=`; Linux `readlink /proc/<pid>/exe` exactly `/usr/bin/ocx`), and Desktop supervision evidence is captured then too. After install, `settleRuntime` acts only on that same pid/port/runtime record and uses the pre-install verdicts (new `preverified` input); a different or changed runtime is left alone. Success is still only a new attested pid on the same port answering the target; otherwise exit 2 with relaunch guidance. Linux deb owner handoff is NOT proven on real hardware in this unit and is reported as such. |
| P1-3 dpkg failure != rollback | Privileged steps use absolute tools and a sanitized env: `sudo -n /usr/bin/mktemp -d /tmp/ocx-desktop-update.XXXXXXXXXX` (root 0700), `sudo -n /usr/bin/install -m 0644 -o root -g root`, `sudo -n /usr/bin/sha256sum` (must equal the verified digest), `sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C DEBIAN_FRONTEND=noninteractive /usr/bin/dpkg --force-confdef --force-confold -i`, `sudo -n /bin/rm -rf --`. As root the same commands run without sudo. A denial at any step before dpkg => `elevation-required` (77), nothing installed. After dpkg, whatever its exit (including timeout, which never kills dpkg): `dpkg-query -W -f '${db:Status-Abbrev}|${Version}' open-codex`; `ii` + previous version => `installer-failed` (1, verified unchanged); `ii` + target => continue to read-back; anything else => `installer-uncertain` (3) with `sudo dpkg --configure -a` guidance. No rollback is ever claimed. |
| P1-4 macOS unversioned signature / extraction | No system tar. A streaming TS extractor over gunzip admits only types `0`/NUL (file), `5` (dir), `L` (GNU long name, <= 4 KiB) and `x` (pax, only `path`, <= 64 KiB); every other type (links, devices, fifos) refuses. Paths must be under `OpenCodex.app/`, no absolute, empty, `.` or `..` component, no duplicates; <= 20,000 entries, <= 2 GiB unpacked; modes reduced to 0755/0644 (no setuid/setgid/sticky); files created `wx` inside the private 0700 stage. Before any staged code runs: `/usr/bin/plutil -convert json` Info.plist must give `CFBundleIdentifier=com.opencodex.desktop`, `CFBundleExecutable=opencodex-desktop`, `CFBundleShortVersionString=target` (this is the authenticated version binding for the unversioned signed name, under the minisign-verified bytes); `/usr/bin/codesign --verify --deep --strict` must pass. Signer policy: installed TeamIdentifier T => staged must carry T (rotation refuses `signer_changed`); installed ad-hoc/unsigned => staged must still verify. Only then staged `ocx --version` must equal target. |
| P2-5 AppImage | Cut from this unit. Detected (`APPIMAGE` + `APPDIR` + execPath under it) and reported `unsupported-installation` with `capability.reason:"appimage"` and the tray updater guidance. |
| P2-6 contract | Exactly one JSON line on stdout under `--json` for every exit (usage, unsupported, busy, internal error); all progress and subprocess output go to stderr or are captured. Fields always present: `schema, outcome, exitCode, platform|null, installKind|null, installedVersion` (this CLI's version), `targetVersion|null, artifact:{name,sha256}|null, capability:{supported,elevation,reason|null}|null, runtime|null, installer|null, backup|null, reason|null, message`. Outcome => exit: up-to-date/available/updated/runtime-replaced/installed-stopped/recovered 0; refused/failed/installer-failed/busy 1; old-runtime-serving/reboot-required 2; installer-uncertain/installed-version-mismatch/recovery-required 3; usage/unsupported-installation 64; elevation-required 77. Existing fields keep their meaning; strict consumers in-tree: none parse this schema (`rg ocx.desktop.headless-update`). Link Homes keep routing `desktop-app-owned` to owner action; teaching Link to call `--desktop` is out of scope. |
| P2-7 deb identity | Installed: `debPackageOwning('/usr/bin/ocx') === "open-codex"`, `dpkg-query` status `ii`, arch `amd64`, host x64; otherwise unsupported. Payload: own ar + control.tar.gz parse must give `Package: open-codex`, `Architecture: amd64`, `Version: target`. |
| P2-8 wiring/split | New tests registered in `scripts/test-layout/layout.json` and `tests/fixtures/test-layout-expected.json`; ratchet run. One PR in three reviewable commits (contract+Windows, macOS, deb). A macOS-only test performs a real `renamex_np` swap, real `plutil` and ad-hoc `codesign` on a fixture bundle in a temp directory. Real owner handoff on a live install: NOT a CI gate; reported NOT RUN unless dogfooded. |


## 8. Plan audit round 2 — dispositions (supersede section 7 where they differ)

| Finding | Disposition |
|---|---|
| P1 recovery races an active update | `--check` never mutates: it only reports `pendingRecovery` (paths, journal state). Recovery and apply run under an installation-scoped lease at `<appParent>/.ocx-desktop-update.lock` (the existing `acquireOwnershipMutationLease` lease used by the sync/update mutex, non-blocking), held in addition to the per-home mutex, so two homes cannot act on one bundle. The stage directory and its journal (`state:"staging"`) are created together under that lease, so every directory this updater creates has a journal. A directory with no valid journal is never deleted; it is reported (`unrecognizedStage`). |
| P1 dpkg timeout | Timeout => `installer-uncertain` (3) immediately: no package query, no cleanup of the root-owned directory or package, no restart; the message names the directory and `dpkg --audit`. |
| P1 Linux restart unproven | Linux never restarts or stops the runtime in this unit. After a verified deb install with an old runtime serving, the outcome is `installed-restart-required` (2) naming the owner's command (`ocx service restart` for a service-owned runtime, quit and reopen OpenCodex Desktop otherwise). macOS keeps the evidence-backed restart. |
| P2 ii + old version | dpkg non-zero => `installer-failed` with exit 3 on Linux (state may have changed) and the observed `db:Status-Abbrev`/`Version` in the message; no "unchanged" claim. Exit 1 keeps meaning "nothing was attempted or nothing changed" (pre-install refusals, Windows rolled-back MSI). |
| P2 journal durability/identity | Journal writes: temp file in the stage dir (`wx`), fsync, rename over `transaction.json`, fsync the stage dir; the stage dir itself is fsynced into `<appParent>` after creation. Recovery validates: stage is a direct child of `<appParent>` named `.ocx-desktop-update-<32 hex>`, owned by this uid, journal `appPath` equals the detected installation, `previous` bundle Info.plist id `com.opencodex.desktop` with version equal to journal `previousVersion`, installed bundle id equal. Any mismatch => keep everything, `recovery-required` (3). |
| P2 PID reuse | Capture binds pid, process start time (macOS `ps -o lstart=`; not used on Linux in this unit), port, and the runtime record's attestation secret. Immediately before the restart request the record and start time are re-read and must be identical; otherwise nothing is restarted (`runtime-changed`, exit 2). `requestBoundSystemRestart` additionally proves the per-process secret. |


## 9. Plan audit round 3 — dispositions (A-Gate closed at the three-round cap)

| Finding | Disposition |
|---|---|
| P1 timed-out dpkg vs a later retry or another home | dpkg's own frontend/database locks (`/var/lib/dpkg/lock-frontend`, `lock`) are the durable cross-invocation, cross-home exclusion: while a timed-out dpkg still runs, any later `dpkg -i` (ours or apt's) exits without changing anything. Before the privileged steps the apply additionally reads `dpkg-query` status; anything other than `ii` at the installed version (`iU`, `iF`, half-installed, a different version) refuses with `installer-uncertain` (3) and the `sudo dpkg --audit` / `--configure -a` guidance, so a retry never stacks on an unfinished install. |
| P2 JSON table vs new fields | Added to the always-present field list: `pendingRecovery: {stage, state}[] | null` (macOS; null elsewhere). Exit table: `installer-failed` is 1 on Windows (MSI rolled back) and 3 on Linux (dpkg state may have changed); the outcome name is shared, the exit code is per `installKind` and documented. |
| P2 crash between stage mkdir and journal | The stage is created by `mkdtemp` and its journal written immediately after under the installation lease; a crash between the two leaves an unjournaled directory, which is never deleted and is reported in `pendingRecovery` with `state:"unrecognized"` and its path (the app is untouched at that point). |

Base note: origin/dev moved to 917d48afd8 during the audit; the branch is rebased before PR.

