/**
 * What OpenCodex Desktop tells the user when the runtime it found runs another version (#8938).
 *
 * A Desktop MSI update replaces the app and its bundled ocx, but a background service installed
 * from the npm package keeps running that package. Attaching to it silently runs this app's
 * dashboard against an older (or newer) runtime. The shell refuses such an attach, and it repeats
 * the warning built here verbatim, so the command named is the one that fixes this machine:
 * which one depends on who runs the proxy, which only the CLI can read.
 *
 * Applies only when this CLI is a Desktop bundle, only to a proxy this home's runtime record
 * attests, and only to an ordered difference. Everything else keeps today's warning, and the
 * shell keeps attaching: a remedy is the shell's signal to refuse, so no row may produce one
 * without a command that works.
 */
import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { isStandaloneBinary } from "../lib/standalone";
import type { SupervisionEvidence } from "../service/desktop-supervision.mjs";
import { resolveServiceOwnership, resolveServiceState, type ServiceOwnershipResolution, type ServiceStateResolution } from "../service/state";
import type { VersionSkew } from "./version-skew";

/** This CLI's own executable and the Desktop executable beside it. */
export interface DesktopBundleCli {
  ocx: string;
  desktop: string;
  platform: NodeJS.Platform;
}

export interface DesktopBundleProbe {
  platform?: NodeJS.Platform;
  execPath?: string;
  standalone?: boolean;
  exists?: (path: string) => boolean;
}

/** The compiled ocx running beside opencodex-desktop(.exe), or null for every other CLI. */
export function desktopBundleCli(probe: DesktopBundleProbe = {}): DesktopBundleCli | null {
  const platform = probe.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") return null;
  if (!(probe.standalone ?? isStandaloneBinary())) return null;
  const execPath = probe.execPath ?? process.execPath;
  const path = platform === "win32" ? win32 : posix;
  const name = platform === "win32" ? "ocx.exe" : "ocx";
  if (platform === "win32" ? !/^[A-Za-z]:[\\/]/.test(execPath) : !execPath.startsWith("/")) return null;
  if ((platform === "win32" ? path.basename(execPath).toLowerCase() : path.basename(execPath)) !== name) return null;
  const ocx = platform === "win32" ? execPath.replaceAll("/", "\\") : execPath;
  const desktop = path.join(path.dirname(ocx), platform === "win32" ? "opencodex-desktop.exe" : "opencodex-desktop");
  if (!(probe.exists ?? existsSync)(desktop)) return null;
  return { ocx, desktop, platform };
}

export interface DesktopSkewContext {
  bundle: DesktopBundleCli | null;
  /** Where the live proxy was found; only "runtime" (this home's record) gets a remedy. */
  liveSource: string | undefined;
  ownership: ServiceOwnershipResolution;
  service: ServiceStateResolution;
  supervision?: SupervisionEvidence;
  /** Same-file comparison; the default canonicalizes, and folds case on Windows. */
  samePath?: (left: string, right: string) => boolean;
}

function defaultSamePath(platform: NodeJS.Platform): (left: string, right: string) => boolean {
  const canonical = (value: string): string => {
    let resolved = value;
    try { resolved = realpathSync(value); } catch { /* compare the literal path */ }
    return platform === "win32" ? win32.normalize(resolved.replaceAll("/", "\\")).toLowerCase() : posix.normalize(resolved);
  };
  return (left, right) => canonical(left) === canonical(right);
}

function quoted(bundle: DesktopBundleCli): string {
  return bundle.platform === "win32"
    ? `"${bundle.ocx}"`
    : `'${bundle.ocx.replaceAll("'", "'\\''")}'`;
}

/** The shell's Check for Updates item; not a command line, but the action that fixes it. */
export const DESKTOP_UPDATE_ACTION = "Check for Updates";

function remedyFor(skew: VersionSkew, context: DesktopSkewContext): { remedy: string; warning: string } | null {
  const bundle = context.bundle;
  const proxy = skew.proxyVersion;
  if (!bundle || !proxy || context.liveSource !== "runtime") return null;
  if (skew.relation !== "cli-newer" && skew.relation !== "proxy-newer") return null;
  if (context.ownership.kind === "unknown") return null;
  const ocx = quoted(bundle);
  const cli = skew.cliVersion;
  if (skew.relation === "proxy-newer") {
    const elevated = bundle.platform === "win32" ? `, or run ${ocx} update --desktop from an elevated terminal` : "";
    return {
      remedy: DESKTOP_UPDATE_ACTION,
      warning: `OpenCodex Desktop ${cli} is older than the running proxy ${proxy}, so it did not attach to it. `
        + `Update OpenCodex Desktop to ${proxy} or later: choose ${DESKTOP_UPDATE_ACTION} in the OpenCodex menu${elevated}.`,
    };
  }
  const head = `OpenCodex Desktop ${cli} is installed, but the running proxy still serves ${proxy}, so this app did not attach to it.`;
  const same = context.samePath ?? defaultSamePath(bundle.platform);
  const stop = `${ocx} stop`;
  const stopWarning = `${head} Stop it with: ${stop}, then choose Retry; OpenCodex Desktop then starts its own ${cli} runtime.`;
  const supervised = context.supervision?.kind === "desktop" && same(context.supervision.app, bundle.desktop);
  const desktopOwned = context.ownership.kind === "owned" && context.ownership.ownership.owner === "desktop";
  if (supervised || desktopOwned) return { remedy: stop, warning: stopWarning };
  if (context.service.kind === "unknown") return null;
  if (context.service.kind === "none") return { remedy: stop, warning: stopWarning };
  const state = context.service.state;
  if (state.bunPath && same(state.bunPath, bundle.ocx)) {
    const restart = `${ocx} service restart`;
    return {
      remedy: restart,
      warning: `${head} The background service runs this app's runtime but has not restarted since the update. `
        + `Restart it with: ${restart}, then choose Retry.`,
    };
  }
  if (typeof state.cliPath === "string" && state.cliPath) {
    // The npm bin name: the Desktop's own PATH entry provides only ocx, so this reaches the
    // package the service runs. An exact version, so the service lands on this app's version.
    const update = `opencodex update --yes --json --version ${cli}`;
    return {
      remedy: update,
      warning: `${head} The background service runs the separately installed opencodex package. `
        + `Update it to ${cli} with: ${update} (if that reports up-to-date, run: opencodex service restart), then choose Retry. `
        + "Taking the proxy over from this app does not last: the service starts it again at the next sign-in.",
    };
  }
  return null;
}

/**
 * The skew with this machine's remedy, or the same object when there is none. `remedy` is set
 * only together with a rewritten warning that names it.
 */
export function withDesktopSkewRemedy(skew: VersionSkew, context: DesktopSkewContext): VersionSkew {
  const found = remedyFor(skew, context);
  return found ? { ...skew, warning: found.warning, remedy: found.remedy } : skew;
}

/** Injectable readers for {@link liveDesktopSkew}; production reads this home's service records. */
export interface LiveDesktopSkewDeps {
  bundle?: () => DesktopBundleCli | null;
  ownership?: () => ServiceOwnershipResolution;
  service?: () => ServiceStateResolution;
  supervision?: SupervisionEvidence;
}

function unknownOnThrow<T>(read: () => T, unknown: (reason: string) => T): T {
  try { return read(); } catch (error) { return unknown(error instanceof Error ? error.message : String(error)); }
}

/**
 * {@link withDesktopSkewRemedy} for a live proxy, reading ownership and install state only when
 * this CLI is a Desktop bundle facing an ordered difference. An unreadable record is unknown,
 * which keeps today's warning.
 */
export function liveDesktopSkew(skew: VersionSkew, liveSource: string | undefined, deps: LiveDesktopSkewDeps = {}): VersionSkew {
  if (skew.relation !== "cli-newer" && skew.relation !== "proxy-newer") return skew;
  const bundle = (deps.bundle ?? desktopBundleCli)();
  if (!bundle) return skew;
  return withDesktopSkewRemedy(skew, {
    bundle,
    liveSource,
    ownership: unknownOnThrow(deps.ownership ?? resolveServiceOwnership, reason => ({ kind: "unknown", reason })),
    service: unknownOnThrow(deps.service ?? (() => resolveServiceState()), reason => ({ kind: "unknown", reason })),
    supervision: deps.supervision,
  });
}

