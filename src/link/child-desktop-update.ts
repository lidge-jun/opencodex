/**
 * The Home's side of a Desktop Child's headless update (#9395): the Child's own
 * `ocx update --desktop` (src/desktop-update/, #9440) run over the link's pinned SSH channel.
 *
 * The Home sends only its own version. The Child reads its published channel, verifies the payload
 * (signature, published SHA-256, bundle identity and version, codesign and Team ID), swaps the bundle and
 * restarts its runtime through the runtime's owner. `--version` pins the published version to the Home's, so
 * a release published between the check and the apply installs nothing. Both commands always carry `--json`:
 * a Child from before the headless grammar (2.97.0 to 2.100.3) sends that argv to its strict orchestrated
 * parser, which refuses `--desktop` with exit 64 and runs nothing.
 *
 * The Child's `ocx.desktop.headless-update/1` document is reduced to closed tokens here. Remote text (message,
 * reason, capability reason, paths) is read only to branch and is never stored, echoed or logged.
 */
import { LinkSshArgumentError, remoteGatedOcxArgv } from "./ssh-argv";
import { readGatedFraming, type SshResult } from "./child-gated-ocx";
import type { UpdateApplyVerdict, UpdateRoute } from "./child-update-contract";
import { parseStrictSemver } from "../lib/strict-semver";

export const DESKTOP_RESULT_SCHEMA = "ocx.desktop.headless-update/1";
export const DESKTOP_OUTPUT_MAX_BYTES = 65_536;
/** The read-only check: one feed read (at most 256 KiB, 10 s connect, 30 s idle) and local facts. */
export const DESKTOP_CHECK_TIMEOUT_MS = 60_000;
/**
 * The apply: the artifact download is capped at 20 minutes (DESKTOP_ACQUIRE_LIMITS.totalMs), then staging,
 * codesign and the swap, then up to 240 s for the restarted runtime (RUNTIME_DEADLINE_MS).
 */
export const DESKTOP_APPLY_TIMEOUT_MS = 1_740_000;

export type DesktopOutcome = "up-to-date" | "available" | "updated" | "runtime-replaced" | "installed-stopped"
  | "installed-restart-required" | "refused" | "failed" | "busy" | "elevation-required" | "installer-failed" | "installer-uncertain"
  | "reboot-required" | "installed-version-mismatch" | "rolled-back" | "recovery-required" | "old-runtime-serving"
  | "unsupported-installation" | "usage";
const OUTCOMES: ReadonlySet<string> = new Set<DesktopOutcome>(["up-to-date", "available", "updated", "runtime-replaced", "installed-stopped",
  "installed-restart-required", "refused", "failed", "busy", "elevation-required", "installer-failed", "installer-uncertain", "reboot-required",
  "installed-version-mismatch", "rolled-back", "recovery-required", "old-runtime-serving", "unsupported-installation", "usage"]);
const EXIT_CODES: ReadonlySet<number> = new Set([0, 1, 2, 3, 64, 77]);
const PLATFORMS: ReadonlySet<string> = new Set(["windows", "macos", "linux"]);
const ELEVATIONS: ReadonlySet<string> = new Set(["not-required", "elevated", "not-elevated", "available", "unavailable"]);
const KEYS = ["schema", "outcome", "exitCode", "platform", "installKind", "installedVersion", "targetVersion", "artifact", "capability",
  "pendingRecovery", "runtime", "installer", "backup", "reason", "message"] as const;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;

/** What the Home keeps of one document: closed values and versions only. */
export interface DesktopDocument {
  outcome: DesktopOutcome; exitCode: number; platform: "windows" | "macos" | "linux" | null; installKind: string | null;
  installedVersion: string | null; targetVersion: string | null; artifactSha256: string | null;
  capability: { supported: boolean; elevation: string | null } | null; runtimeVersion: string | null;
  /** A closed token when the Child's reason is one; any other text reads as null. Used to branch only. */
  reason: string | null;
}

/** The evidence an update item carries (ocx.link.child-job/1 item key `desktop`). */
export interface DesktopEvidence { outcome: DesktopOutcome; artifactSha256: string | null; runtimeVersion: string | null }

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isVersion = (value: unknown): value is string => typeof value === "string" && value.length <= 128 && parseStrictSemver(value) !== null;
const nullableText = (value: unknown, max: number): boolean => value === null || (typeof value === "string" && value.length <= max);

/**
 * Strict on what the Home reads: one line of at most 64 KiB, one object, this schema, every known key present and of
 * its type, a known outcome and exit code. Keys a later Child adds are ignored, so they never become a verdict.
 */
export function parseDesktopDocument(payload: string): DesktopDocument | null {
  if (Buffer.byteLength(payload, "utf8") > DESKTOP_OUTPUT_MAX_BYTES) return null;
  const text = payload.trim();
  if (text.length === 0 || /[\r\n]/.test(text)) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!isRecord(raw) || raw.schema !== DESKTOP_RESULT_SCHEMA || !KEYS.every(key => Object.hasOwn(raw, key))) return null;
  if (typeof raw.outcome !== "string" || !OUTCOMES.has(raw.outcome)) return null;
  if (typeof raw.exitCode !== "number" || !EXIT_CODES.has(raw.exitCode)) return null;
  if (!(raw.platform === null || (typeof raw.platform === "string" && PLATFORMS.has(raw.platform)))) return null;
  if (!nullableText(raw.installKind, 32) || typeof raw.installedVersion !== "string" || raw.installedVersion.length > 128) return null;
  if (!(raw.targetVersion === null || isVersion(raw.targetVersion))) return null;
  const artifact = raw.artifact;
  if (!(artifact === null || (isRecord(artifact) && nullableText(artifact.name, 256) && typeof artifact.name === "string"
    && typeof artifact.sha256 === "string" && SHA256.test(artifact.sha256)))) return null;
  const capability = raw.capability;
  if (!(capability === null || (isRecord(capability) && typeof capability.supported === "boolean"
    && (capability.elevation === null || (typeof capability.elevation === "string" && ELEVATIONS.has(capability.elevation)))
    && nullableText(capability.reason, 1024)))) return null;
  if (!(raw.pendingRecovery === null || Array.isArray(raw.pendingRecovery))) return null;
  const runtime = raw.runtime;
  if (!(runtime === null || (isRecord(runtime) && (runtime.pid === null || (Number.isSafeInteger(runtime.pid) && (runtime.pid as number) > 0))
    && Number.isSafeInteger(runtime.port) && (runtime.port as number) >= 1 && (runtime.port as number) <= 65_535
    && nullableText(runtime.version, 128)))) return null;
  if (!(raw.installer === null || isRecord(raw.installer)) || !nullableText(raw.backup, 4096) || !nullableText(raw.reason, 1024)
    || typeof raw.message !== "string") return null;
  const runtimeVersion = isRecord(runtime) && isVersion(runtime.version) ? runtime.version : null;
  return {
    outcome: raw.outcome as DesktopOutcome, exitCode: raw.exitCode, platform: raw.platform as DesktopDocument["platform"],
    installKind: raw.installKind as string | null, installedVersion: isVersion(raw.installedVersion) ? raw.installedVersion : null,
    targetVersion: raw.targetVersion as string | null, artifactSha256: isRecord(artifact) ? artifact.sha256 as string : null,
    capability: isRecord(capability) ? { supported: capability.supported as boolean, elevation: capability.elevation as string | null } : null,
    runtimeVersion, reason: typeof raw.reason === "string" && TOKEN.test(raw.reason) ? raw.reason : null,
  };
}

const DESKTOP_GATE = { minVersion: "2.97.0", lacksMarker: "child-ocx-lacks-orchestrated-update", acceptEphemeral: false, reportEntry: false,
  reportClock: false, launcher: "none" } as const;
function assertHomeVersion(version: string): void {
  if (!isVersion(version)) throw new LinkSshArgumentError("invalid Home version");
}
/** Read-only: never installs, never takes the installation lease. POSIX only (the Windows builder refuses update without --plan). */
export function remoteDesktopCheckArgv(homeVersion: string): string[] {
  assertHomeVersion(homeVersion);
  return remoteGatedOcxArgv({ ...DESKTOP_GATE, args: ["update", "--desktop", "--check", "--json", "--version", homeVersion] }, "posix");
}
export function remoteDesktopApplyArgv(homeVersion: string): string[] {
  assertHomeVersion(homeVersion);
  return remoteGatedOcxArgv({ ...DESKTOP_GATE, args: ["update", "--desktop", "--json", "--version", homeVersion] }, "posix");
}

/** The selected ocx ran and printed one document whose exit code is the process's. */
function readRun(result: SshResult): DesktopDocument | null {
  const framing = readGatedFraming(result);
  if (framing.kind !== "ran") return null;
  const document = parseDesktopDocument(framing.payload);
  return document && document.exitCode === framing.code ? document : null;
}

export interface DesktopRoute { updateRoute: UpdateRoute; updateReason: string }
/** No answer, an older Child, or a document the Home cannot read: the plan's own row stands. */
export const DESKTOP_UNCHANGED: DesktopRoute = { updateRoute: "owner-action", updateReason: "desktop-app-owned" };
/** The same for a Debian-package install: its apt guidance (debChildUpdateHint) stands. */
export const DEB_UNCHANGED: DesktopRoute = { updateRoute: "owner-action", updateReason: "deb-managed" };
/** Root the Child's own ocx update --desktop can use without a prompt: it runs as root or sudo -n works. */
const DEB_ELEVATIONS: ReadonlySet<string> = new Set(["elevated", "available", "not-required"]);

/**
 * The route a Desktop Child's check supports. desktop-request only for a macOS bundle whose account can replace it, or a
 * Debian package the account can install as root without a prompt, whose published version is exactly the Home's and
 * newer than the install. unchanged is the plan's own row, kept for no answer, an older Child or an unreadable document.
 */
export function classifyDesktopCheck(result: SshResult | null, homeVersion: string, unchanged: DesktopRoute = DESKTOP_UNCHANGED): DesktopRoute {
  const doc = result ? readRun(result) : null;
  // usage: a headless CLI that predates --version. The owner updates the app once; later updates can come from the Home.
  if (!doc || doc.outcome === "usage") return unchanged;
  const deb = doc.platform === "linux" && doc.installKind === "deb";
  if (deb) {
    // No prompt-free root: a Home update could only stop at elevation-required, so the owner action stays.
    if (doc.outcome === "unsupported-installation" || !doc.capability?.supported || !DEB_ELEVATIONS.has(doc.capability.elevation ?? "")) {
      return unchanged.updateReason === "deb-managed" ? unchanged : { updateRoute: "owner-action", updateReason: "desktop-headless-unsupported" };
    }
  } else if (doc.outcome === "unsupported-installation" || doc.platform !== "macos" || doc.installKind !== "app-bundle" || !doc.capability?.supported) {
    return { updateRoute: "owner-action", updateReason: "desktop-headless-unsupported" };
  } else if (doc.capability.elevation !== "not-required") return { updateRoute: "owner-action", updateReason: "desktop-elevation-required" };
  if (doc.outcome === "refused" && doc.reason === "version_mismatch") return { updateRoute: "none", updateReason: "target-mismatch" };
  if (doc.outcome === "old-runtime-serving") return { updateRoute: "owner-action", updateReason: "desktop-runtime-stale" };
  if (doc.outcome === "up-to-date" && doc.installedVersion === homeVersion) return { updateRoute: "none", updateReason: "up-to-date" };
  if (doc.outcome === "available" && doc.exitCode === 0 && doc.targetVersion === homeVersion) {
    return { updateRoute: "desktop-request", updateReason: "desktop-app-owned" };
  }
  return { updateRoute: "owner-action", updateReason: "desktop-check-failed" };
}

/** Home-written guidance for the owner actions an apply can end in. Never remote text. */
export const DESKTOP_HINTS: Readonly<Record<string, string>> = {
  "desktop-runtime-stale": "OpenCodex Desktop on this Child installed the update, but its proxy still serves the old version; quit and reopen OpenCodex Desktop there.",
  "desktop-runtime-not-running": "OpenCodex Desktop on this Child installed the update, but no proxy is running there; open OpenCodex Desktop on it.",
  "desktop-elevation-required": "This Child's account cannot replace the OpenCodex Desktop app; update it there from the app (tray, Check for Updates).",
  "desktop-headless-unsupported": "This Child's OpenCodex Desktop cannot be updated from the Home; update it there from the app (tray, Check for Updates).",
  "desktop-swap-unsupported": "The volume holding OpenCodex Desktop on this Child cannot swap the app atomically; update it there from the app (tray, Check for Updates).",
  "desktop-recovery-required": "An earlier interrupted Desktop update on this Child needs attention; run ocx update --desktop --check there.",
  "desktop-version-mismatch": "The published OpenCodex Desktop release differs from this Home's version, so nothing was installed; update the Home or wait for the release.",
};

export type DesktopApplyVerdict = UpdateApplyVerdict & { desktop?: DesktopEvidence };

const evidence = (doc: DesktopDocument): DesktopEvidence => ({ outcome: doc.outcome, artifactSha256: doc.artifactSha256, runtimeVersion: doc.runtimeVersion });

/**
 * One closed verdict for an apply. succeeded only when the restarted runtime answered with the Home's version
 * (headless reaches updated only after its runtime settle saw that); every installed-but-unverified state is an
 * owner action, a document the Home cannot read after the command ran is uncertain.
 */
export function classifyDesktopApply(result: SshResult, homeVersion: string): DesktopApplyVerdict {
  const framing = readGatedFraming(result);
  const v = (state: UpdateApplyVerdict["state"], reason: string | null, extra: Partial<DesktopApplyVerdict> = {}): DesktopApplyVerdict =>
    ({ state, reason, ...extra, suppressTarget: extra.suppressTarget ?? false, reobserve: extra.reobserve ?? false });
  if (framing.kind === "transport") return framing.reason === "ssh-failed" ? v("uncertain", "ssh-failed", { reobserve: true }) : v("failed", framing.reason);
  if (framing.kind === "refused") return framing.reason === "child-ocx-ephemeral" ? v("unsupported", "ephemeral")
    : v("owner-action", framing.reason === "child-gate-failed" ? "child-gate-failed" : "legacy-ocx");
  if (framing.kind === "invalid") return v("uncertain", "child-output-invalid", { reobserve: true });
  const doc = parseDesktopDocument(framing.payload);
  if (!doc || doc.exitCode !== framing.code) return v("uncertain", "contract-output-invalid", { reobserve: true });
  const desktop = evidence(doc);
  const from = doc.installedVersion ? { fromVersion: doc.installedVersion } : {};
  switch (doc.outcome) {
    case "updated":
    case "runtime-replaced":
      if (doc.exitCode === 0 && doc.targetVersion === homeVersion && doc.runtimeVersion === homeVersion) {
        return v("succeeded", null, { ...from, toVersion: homeVersion, desktop });
      }
      return v("uncertain", "desktop-outcome-unverified", { reobserve: true, desktop });
    case "up-to-date":
      return doc.installedVersion === homeVersion ? v("up-to-date", null, { fromVersion: homeVersion, toVersion: homeVersion, desktop })
        : v("refused", "downgrade-refused", { ...from, desktop });
    case "installed-stopped": return v("owner-action", "desktop-runtime-not-running", { ...from,
      ...(doc.targetVersion === homeVersion ? { toVersion: homeVersion } : {}), desktop });
    case "old-runtime-serving":
    case "installed-restart-required": return v("owner-action", "desktop-runtime-stale", { ...from, desktop });
    case "refused":
      if (doc.reason === "version_mismatch") return v("refused", "desktop-version-mismatch", { ...from, desktop });
      if (doc.reason === "swap_unsupported") return v("owner-action", "desktop-swap-unsupported", { ...from, desktop });
      // The installed and published versions could not be compared; nothing changed and nothing failed verification.
      if (doc.reason === "version_unknown") return v("failed", "desktop-version-unknown", { ...from, desktop });
      // Signature, published SHA-256, feed source, bundle identity or version, codesign or signer: nothing installed.
      return v("failed", "desktop-verification-refused", { ...from, suppressTarget: true, desktop });
    case "rolled-back":
      if (doc.reason === "interrupted_update_undone") return v("refused", "desktop-interrupted-update-undone", { ...from, desktop });
      return v("failed", "rolled-back", { ...from, suppressTarget: true, desktop });
    case "installed-version-mismatch": return v("failed", "desktop-installed-version-mismatch", { ...from, suppressTarget: true, desktop });
    case "failed": return doc.exitCode === 1 ? v("failed", "desktop-update-failed", { ...from, desktop })
      : v("uncertain", "desktop-outcome-unverified", { reobserve: true, desktop });
    case "busy": return v("busy", "update-in-flight", { ...from, desktop });
    case "elevation-required": return v("owner-action", "desktop-elevation-required", { ...from, desktop });
    case "usage":
    case "unsupported-installation": return v("owner-action", "desktop-headless-unsupported", { ...from, desktop });
    case "recovery-required": return v("owner-action", "desktop-recovery-required", { ...from, desktop });
    default: return v("uncertain", "desktop-outcome-unverified", { reobserve: true, desktop });
  }
}
