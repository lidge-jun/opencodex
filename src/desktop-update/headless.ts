/**
 * Headless OpenCodex Desktop update (`ocx update --desktop`, #8246).
 *
 * One pass: read the published channel (`./channel.ts`), and when it announces a newer version, download this
 * installation kind's payload under the acquisition contract, verify it with the GUI updater's
 * embedded key and the published SHA-256, hand it to the installation's applier (`./apply.ts`:
 * the Windows MSI in `./msi-apply.ts`, the macOS bundle in `./macos.ts`, the Debian package in
 * `./linux.ts`), then make the serving runtime that version where the platform's owner handoff
 * is proven, or say how to. When nothing newer is published, the same pass still finishes an
 * earlier install whose old runtime is still serving. Every dependency is injected; the
 * production wiring is in `./cli.ts`.
 */
import { DESKTOP_ACQUIRE_LIMITS } from "./trust";
import { DesktopAcquireError, type AcquireTimers } from "./acquire";
import { resolveDesktopCandidate, type DesktopChannel } from "./channel";
import { compareToInstalled, DesktopUpdateRefusal, parseSha256Sidecar, SHA256_SIDECAR_MAX_BYTES, verifyDesktopPayload, verifySha256 } from "./release";
import { settleRuntime, type RuntimeCapture, type RuntimeOutcome, type RuntimeReplaceDeps, type SettleInput } from "./runtime";
import { desktopUpdateCommand, installOcx, type HeadlessInstall, type WindowsDesktopInstall } from "./install";
import { msiApplier, type MsiApplierDeps } from "./msi-apply";
import type { Capability, InstallerView, PayloadApplier, PendingRecovery, RecoveryResult } from "./apply";
import { computeVersionSkew } from "../cli/version-skew";

export { INSTALLER_TIMEOUT_MS, type StagingArea } from "./msi-apply";

export const HEADLESS_RESULT_SCHEMA = "ocx.desktop.headless-update/1";

/**
 * 0 done; 1 nothing installed; 2 installed but the old runtime still serves (or a reboot is
 * pending); 3 uncertain; 64 usage or not a supported installation; 77 elevation unavailable.
 */
export const HEADLESS_EXIT = Object.freeze({ ok: 0, unchanged: 1, runtimeStale: 2, uncertain: 3, usage: 64, elevationRequired: 77 });

export type HeadlessOutcome =
  | "up-to-date"
  | "available"
  | "updated"
  | "runtime-replaced"
  | "installed-stopped"
  | "installed-restart-required"
  | "refused"
  | "failed"
  | "busy"
  | "elevation-required"
  | "installer-failed"
  | "installer-uncertain"
  | "reboot-required"
  | "installed-version-mismatch"
  | "rolled-back"
  | "recovery-required"
  | "old-runtime-serving"
  | "unsupported-installation"
  | "usage";

export type HeadlessPlatform = "windows" | "macos" | "linux";

export interface HeadlessResult {
  schema: typeof HEADLESS_RESULT_SCHEMA;
  outcome: HeadlessOutcome;
  exitCode: number;
  platform: HeadlessPlatform | null;
  installKind: string | null;
  /** The version of the `ocx` running this command, which is the installed version. */
  installedVersion: string;
  targetVersion: string | null;
  /** The verified payload: its release asset name and SHA-256. */
  artifact: { name: string; sha256: string } | null;
  capability: Capability | null;
  /** macOS: earlier interrupted updates still left for a person; null on other platforms. */
  pendingRecovery: PendingRecovery[] | null;
  runtime: { pid: number | null; port: number; version: string | null } | null;
  installer: InstallerView | null;
  /** Where the previous installation was kept, when it was. */
  backup: string | null;
  reason: string | null;
  message: string;
}

export interface HeadlessDeps extends Partial<MsiApplierDeps> {
  install: WindowsDesktopInstall | HeadlessInstall;
  /** The version of the `ocx` running this command, which is the installed version. */
  currentVersion: string;
  fetch(url: string, maxBytes: number): Promise<Uint8Array>;
  /** The installation's applier; without one, the Windows MSI applier from the MSI fields. */
  applier?: PayloadApplier;
  runtimeDeadlineMs?: number;
  runtime: RuntimeReplaceDeps;
  log(line: string): void;
  /** Fixture key for tests only; the production composition never sets it and uses the embedded key. */
  fixturePublicKey?: string;
}

/**
 * Room for a connected client's 90-second restart budget, or a 75-second drain or service
 * restart, followed by the owner's respawn and the replacement's startup.
 */
export const RUNTIME_DEADLINE_MS = 240_000;

function platformOf(install: WindowsDesktopInstall | HeadlessInstall): HeadlessPlatform {
  return "platform" in install ? install.platform : "windows";
}

function defaultApplier(deps: HeadlessDeps): PayloadApplier {
  const install = deps.install;
  if (!("ocxExe" in install)) throw new Error("no applier for this installation");
  const required = ["staging", "moveAsideOwnImage", "restoreOwnImage", "retireMovedImages", "msiexecPath", "spawnInstaller", "timers", "readInstalledVersion"] as const;
  for (const key of required) if (!deps[key]) throw new Error(`the Windows applier needs ${key}`);
  return msiApplier(install, deps as MsiApplierDeps);
}

function runtimeView(live: { pid: number | null; port: number; version?: string } | null): HeadlessResult["runtime"] {
  return live ? { pid: live.pid, port: live.port, version: live.version ?? null } : null;
}

function staleMessage(outcome: Extract<RuntimeOutcome, { kind: "stale" }>, target: string, install: WindowsDesktopInstall | HeadlessInstall): string {
  const live = outcome.live;
  const ocx = installOcx(install);
  const who = live ? `The proxy on port ${live.port}${live.pid !== null ? ` (pid ${live.pid})` : ""} still serves ${live.version ?? "an unknown version"}` : "No proxy answers with the installed version";
  const retry = `Replace it with: ${desktopUpdateCommand(install)} (or quit and reopen OpenCodex Desktop).`;
  switch (outcome.reason) {
    case "foreign-image":
      return `${who}; this installation is ${target}. It runs from ${outcome.detail ?? "another executable"}, not ${ocx}, so it was not stopped. Restart it from the installation that owns it.`;
    case "runtime-newer":
      return `${who}, which is newer than this installation (${target}); it was left running.`;
    case "unattested":
    case "unknown-version":
    case "incomparable":
      return `${who}; this installation is ${target}. Its identity or version could not be verified, so it was not stopped. Run 'ocx status', then restart it through its owner. ${retry}`;
    case "runtime-changed":
      return `${who}; this installation is ${target}. The proxy changed while the update was installed, so it was not stopped. Run 'ocx status'. ${retry}`;
    case "restart-refused":
      return `${who}; this installation is ${target}. The runtime refused a restart (${outcome.detail ?? "refused"}), so nothing was stopped. ${retry}`;
    case "drain-failed":
      return `${who}; this installation is ${target}. Stopping it for OpenCodex Desktop to restart did not complete (${outcome.detail ?? "unconfirmed"}). Run 'ocx status'. ${retry}`;
    case "service-restart-failed":
      return `${who}; this installation is ${target}. Its background service owns it, and '${ocx}' service restart did not replace it (${outcome.detail ?? "unconfirmed"}). `
        + `Nothing else was stopped; the installed version starts the next time that service starts the proxy, for example after a restart. Run 'ocx service status'. ${retry}`;
    case "replacement-timeout":
      return `${who}; this installation is ${target}. A restart was requested but the new version was not observed answering in time. Run 'ocx status'. ${retry}`;
  }
}

/** A result for an exit that happens before any installation is known (usage, unsupported). */
export function headlessEarlyResult(outcome: "usage" | "unsupported-installation" | "busy" | "failed", exitCode: number, installedVersion: string,
  message: string, fields: Partial<Pick<HeadlessResult, "platform" | "installKind" | "capability" | "reason">> = {}): HeadlessResult {
  return { schema: HEADLESS_RESULT_SCHEMA, outcome, exitCode, platform: null, installKind: null, installedVersion, targetVersion: null,
    artifact: null, capability: null, pendingRecovery: null, runtime: null, installer: null, backup: null, reason: null, message, ...fields };
}

/**
 * expectedVersion (`--version`, #9395): the only published version this run may act on. A Home updating a linked
 * Child passes its own version, so a release published between its check and its apply installs nothing.
 * channel (`--tag`): previews are considered only for this run and only when it is "preview".
 */
export async function runHeadlessDesktopUpdate(options: { check: boolean; expectedVersion?: string; channel?: DesktopChannel }, deps: HeadlessDeps): Promise<HeadlessResult> {
  const installed = deps.currentVersion;
  const channel = options.channel ?? "latest";
  const applier = deps.applier ?? defaultApplier(deps);
  const target = applier.target;
  const pathStyle = platformOf(deps.install) === "windows" ? "windows" as const : "posix" as const;
  const ocx = installOcx(deps.install);
  let capability: Capability | null = null;
  try { capability = await applier.capability(); } catch { capability = null; }
  let pendingRecovery: PendingRecovery[] | null = null;
  try { pendingRecovery = applier.pendingRecovery(); } catch { pendingRecovery = null; }
  let artifact: HeadlessResult["artifact"] = null;
  const finish = (fields: Partial<HeadlessResult> & Pick<HeadlessResult, "outcome" | "exitCode" | "message">): HeadlessResult => ({
    schema: HEADLESS_RESULT_SCHEMA, platform: platformOf(deps.install), installKind: target.kind, installedVersion: installed,
    targetVersion: null, artifact, capability, pendingRecovery, runtime: null, installer: null, backup: null, reason: null, ...fields,
  });
  const reportAdvice = () => `Replace it: ${applier.restartAdvice()}.`;
  const runtimeDeadline = () => deps.runtime.now() + (deps.runtimeDeadlineMs ?? RUNTIME_DEADLINE_MS);
  if (options.check) return await run(true);

  // An apply first takes the installation lease and finishes or undoes an interrupted earlier run,
  // whatever the feed says: a crash right after a swap leaves a CLI that already matches the feed.
  let lease: { release(): void } | null;
  try { lease = applier.lease(); } catch { lease = null; }
  if (!lease) {
    return finish({ outcome: "busy", exitCode: HEADLESS_EXIT.unchanged, reason: "installation_busy",
      message: "Another update of this OpenCodex Desktop installation is in progress; retry when it finishes." });
  }
  try {
    let recovery: RecoveryResult | null = null;
    try { recovery = await applier.recover(deps.log); }
    catch (error) {
      return finish({ outcome: "recovery-required", exitCode: HEADLESS_EXIT.uncertain, reason: "pending_recovery",
        message: `Checking for an interrupted earlier update failed (${error instanceof Error ? error.message : String(error)}). Nothing new was installed.` });
    }
    if (recovery) pendingRecovery = recovery.unresolved;
    if (pendingRecovery?.some(entry => entry.state !== "unrecognized")) {
      return finish({ outcome: "recovery-required", exitCode: HEADLESS_EXIT.uncertain, reason: "pending_recovery",
        message: `An earlier interrupted update could not be finished or undone automatically: ${pendingRecovery.filter(entry => entry.state !== "unrecognized").map(entry => `${entry.stage} (${entry.detail})`).join("; ")}. Nothing new was installed.` });
    }
    if (recovery?.restored.length) {
      // The running ocx may be the version that was just undone; decide nothing more on its behalf.
      return finish({ outcome: "rolled-back", exitCode: HEADLESS_EXIT.unchanged, reason: "interrupted_update_undone",
        message: `An earlier update that was interrupted before it was confirmed was undone (${recovery.restored.join(", ")} is back at its previous version). Run the command again to update.` });
    }
    return await run(false);
  } finally {
    lease.release();
  }

  async function run(check: boolean): Promise<HeadlessResult> {
  // 1. The published channel.
  let candidate;
  try {
    candidate = await resolveDesktopCandidate({ channel, installed, target, fetch: deps.fetch, log: deps.log, publicKey: deps.fixturePublicKey });
  } catch (error) {
    return failure(error, null);
  }
  // An install already at the pinned version has nothing to take from a newer feed: it is up to date against the pin,
  // and the not-newer branch below still reports an old runtime that is serving.
  const atPin = options.expectedVersion !== undefined && installed === options.expectedVersion;
  if (options.expectedVersion !== undefined && candidate.version !== options.expectedVersion && !atPin) {
    return finish({ outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, targetVersion: candidate.version, reason: "version_mismatch",
      message: `The published OpenCodex Desktop is ${candidate.version}, not the requested ${options.expectedVersion}; nothing was changed.` });
  }
  if (atPin) candidate = { ...candidate, version: installed };
  const relation = compareToInstalled(installed, candidate.version);

  // 2. Nothing newer: an earlier install may still have an old runtime serving.
  if (relation !== "newer") {
    if (relation === "unknown") {
      return finish({ outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, targetVersion: candidate.version, reason: "version_unknown",
        message: `The installed version ${installed} cannot be compared with the published ${candidate.version}; nothing was changed.` });
    }
    const live = await deps.runtime.findLive();
    // Only this home's attested runtime, older than this installation, is one an install left behind.
    const stale = live?.source === "runtime" && live.version !== undefined
      && computeVersionSkew(installed, live.version).relation === "cli-newer";
    if (check || !stale || applier.runtimeHandoff === "report") {
      return finish({
        outcome: stale ? "old-runtime-serving" : "up-to-date",
        exitCode: stale ? HEADLESS_EXIT.runtimeStale : HEADLESS_EXIT.ok,
        targetVersion: candidate.version, runtime: runtimeView(live),
        message: stale
          ? `OpenCodex Desktop ${installed} is installed, but the running proxy still serves ${live!.version}. ${pathStyle === "posix" ? reportAdvice() : `Replace it with: ${desktopUpdateCommand(deps.install)}`}`
          : `OpenCodex Desktop is up to date (${installed}).`,
      });
    }
    deps.log(`OpenCodex Desktop ${installed} is installed, but the running proxy serves ${live!.version}; replacing it.`);
    // On POSIX a path names whatever bytes an install put there, so the runtime an earlier install left
    // behind is bound now (its image, start time and runtime record) and acted on only through that binding.
    // Without it every later run exited 2 while the old runtime kept the port (fleet, 2026-12-10).
    let binding: Pick<SettleInput, "preverified" | "requirePreverified"> = {};
    if (pathStyle === "posix") {
      let capture: RuntimeCapture | null = null;
      if (live!.pid !== null && deps.runtime.capture) {
        try { capture = await deps.runtime.capture({ ...live!, pid: live!.pid }, ocx); } catch { capture = null; }
      }
      binding = { preverified: capture, requirePreverified: true };
    }
    const settled = await settleRuntime({ installedExe: ocx, targetVersion: installed, deadlineAt: runtimeDeadline(), wasRunning: true, expectedPort: live!.port, pathStyle, ...binding }, deps.runtime);
    return fromRuntime(settled, installed, null, null, "runtime-replaced");
  }

  if (check) {
    const live = await deps.runtime.findLive();
    const blocked = capability?.elevation === "unavailable";
    return finish({ outcome: "available", exitCode: HEADLESS_EXIT.ok, targetVersion: candidate.version, runtime: runtimeView(live),
      message: `OpenCodex Desktop ${candidate.version} is available (installed: ${installed}). ${blocked
        ? `Installing it needs more rights than this account has: ${capability!.reason ?? "elevation unavailable"}.`
        : `Install it with: ${desktopUpdateCommand(deps.install)}${channel === "preview" ? " --tag preview" : ""}`}` });
  }

  // 3. Admission: rights to install, and no other operation on this installation.
  if (capability?.elevation === "unavailable") {
    return finish({ outcome: "elevation-required", exitCode: HEADLESS_EXIT.elevationRequired, targetVersion: candidate.version, reason: "elevation",
      message: `OpenCodex Desktop ${candidate.version} is available, but ${capability.reason ?? "this account cannot install it"}. Nothing was downloaded.` });
  }
  const blocked = applier.installBlocked?.() ?? null;
  if (blocked) {
    const message = `${blocked.message} Nothing was downloaded.`;
    return blocked.denied
      ? finish({ outcome: "elevation-required", exitCode: HEADLESS_EXIT.elevationRequired, targetVersion: candidate.version, reason: "elevation", message })
      : finish({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged, targetVersion: candidate.version, reason: "install-dir-probe-failed", message });
  }
  return await install(candidate);
  }

  async function install(candidate: { version: string; url: string; signature: string }): Promise<HeadlessResult> {
    // 4. The runtime this update must replace, bound before any file changes.
    const found = await deps.runtime.findLive();
    // A proxy without this home's runtime record is not the one this update must replace.
    const before = found?.source === "runtime" ? found : null;
    let capture: RuntimeCapture | null = null;
    if (before && before.pid !== null && pathStyle === "posix" && applier.runtimeHandoff === "restart" && deps.runtime.capture) {
      try { capture = await deps.runtime.capture({ ...before, pid: before.pid }, ocx); } catch { capture = null; }
    }

    // 5. Download and verify: signature, target, container, and the published SHA-256.
    deps.log(`Downloading OpenCodex Desktop ${candidate.version}…`);
    let bytes: Uint8Array;
    let sha256: string;
    const name = target.assetName(candidate.version);
    try {
      bytes = await deps.fetch(candidate.url, DESKTOP_ACQUIRE_LIMITS.maxArtifactBytes);
      verifyDesktopPayload(bytes, candidate, target, deps.fixturePublicKey);
      const expected = parseSha256Sidecar(await deps.fetch(`${candidate.url}.sha256`, SHA256_SIDECAR_MAX_BYTES), name);
      sha256 = verifySha256(bytes, expected);
    } catch (error) {
      return failure(error, candidate.version);
    }
    artifact = { name, sha256 };
    deps.log(`Verified the ${target.label} signature and SHA-256 for ${candidate.version}.`);

    // 6. Install through the installation's applier.
    let applied;
    try {
      applied = await applier.apply({
        candidate, bytes, sha256, log: deps.log,
        verify: staged => { verifyDesktopPayload(staged, candidate, target, deps.fixturePublicKey); verifySha256(staged, sha256); },
      });
    } catch (error) {
      return failure(error, candidate.version);
    }
    if (applied.kind === "stopped") {
      return finish({ outcome: applied.outcome, exitCode: applied.exitCode, targetVersion: candidate.version, runtime: runtimeView(before),
        installer: applied.installer, reason: applied.reason, message: applied.message, backup: applied.backup });
    }

    // 7. The runtime that still serves the old version.
    if (applier.runtimeHandoff === "report") {
      applied.finalize(false);
      const live = await deps.runtime.findLive();
      const old = live?.source === "runtime" && live.version !== candidate.version;
      return finish({
        outcome: old ? "installed-restart-required" : live?.source === "runtime" ? "updated" : "installed-stopped",
        exitCode: old ? HEADLESS_EXIT.runtimeStale : HEADLESS_EXIT.ok,
        targetVersion: candidate.version, runtime: runtimeView(live), installer: applied.installer,
        message: old
          ? `OpenCodex Desktop ${candidate.version} is installed, but the proxy on port ${live!.port} still serves ${live!.version ?? "an unknown version"}; it was left running. ${reportAdvice()}`
          : live?.source === "runtime"
            ? `OpenCodex Desktop ${candidate.version} is installed and the proxy on port ${live.port} serves it.`
            : `OpenCodex Desktop ${candidate.version} is installed. No proxy for this home was found, so none was started.`,
      });
    }
    const settled = await settleRuntime({ installedExe: ocx, targetVersion: candidate.version, deadlineAt: runtimeDeadline(), wasRunning: before !== null,
      ...(before ? { expectedPort: before.port } : {}), pathStyle, ...(pathStyle === "posix" ? { preverified: capture, requirePreverified: true } : {}) }, deps.runtime);
    const keepBackup = settled.kind === "stale";
    applied.finalize(keepBackup);
    return fromRuntime(settled, candidate.version, applied.installer, keepBackup ? applied.backup : null, "updated", applied.rebootRequired);
  }

  function fromRuntime(settled: RuntimeOutcome, target: string, installerResult: InstallerView | null, backup: string | null,
    done: "updated" | "runtime-replaced", rebootRequired = installerResult?.rebootRequired === true): HeadlessResult {
    const reboot = rebootRequired ? " Windows still has to restart to replace some files." : "";
    if (settled.kind === "serving-target") {
      return finish({ outcome: installerResult || settled.replaced || done === "updated" && artifact ? done : "up-to-date", exitCode: HEADLESS_EXIT.ok, targetVersion: target,
        runtime: runtimeView(settled.live), installer: installerResult, backup,
        message: `OpenCodex Desktop ${target} is installed and the proxy on port ${settled.live.port} serves ${target}.${reboot}` });
    }
    if (settled.kind === "not-running") {
      return finish({ outcome: "installed-stopped", exitCode: HEADLESS_EXIT.ok, targetVersion: target, installer: installerResult, backup,
        message: `OpenCodex Desktop ${target} is installed. No proxy for this home was found, so none was started.${reboot}` });
    }
    return finish({ outcome: "old-runtime-serving", exitCode: HEADLESS_EXIT.runtimeStale, targetVersion: target,
      runtime: runtimeView(settled.live), installer: installerResult, reason: settled.reason, backup,
      message: `${staleMessage(settled, target, deps.install)}${backup ? ` The previous installation is kept at ${backup}.` : ""}` });
  }

  function failure(error: unknown, target: string | null): HeadlessResult {
    if (error instanceof DesktopUpdateRefusal) {
      return finish({ outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: error.code,
        message: `Update refused: ${error.message}. Nothing was installed.` });
    }
    if (error instanceof DesktopAcquireError) {
      return finish({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: error.code,
        message: `Download failed: ${error.message}${error.retryable ? " (retryable)" : ""}. Nothing was installed.` });
    }
    return finish({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: "internal",
      message: `Update failed before installation: ${error instanceof Error ? error.message : String(error)}. Nothing was installed.` });
  }
}

export type { AcquireTimers };
