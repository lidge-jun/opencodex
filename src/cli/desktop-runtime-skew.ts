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
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { detectDesktopInstall, type DetectProbe } from "../desktop-update/install";
import { quotePowerShell } from "../lib/powershell-quote.mjs";
import type { SupervisionEvidence } from "../service/desktop-supervision.mjs";
import { resolveServiceOwnership, resolveServiceState, type ServiceOwnershipResolution, type ServiceStateResolution } from "../service/state";
import type { VersionSkew } from "./version-skew";

/** This CLI's own executable and the Desktop executable beside it. */
export interface DesktopBundleCli {
  ocx: string;
  desktop: string;
  platform: NodeJS.Platform;
}

/**
 * This CLI as a Desktop installation's bundled ocx (the MSI sidecar, the macOS app bundle or the
 * Debian package, as the headless updater recognizes them), or null for every other CLI. An
 * AppImage has no stable ocx path to name, so it gets no remedy.
 */
export function desktopBundleCli(probe: DetectProbe = {}): DesktopBundleCli | null {
  const install = detectDesktopInstall(probe);
  if (!install) return null;
  if (install.kind === "msi") return { ocx: install.ocxExe, desktop: install.desktopExe, platform: "win32" };
  if (install.kind === "app-bundle") return { ocx: install.ocx, desktop: install.desktopExe, platform: "darwin" };
  if (install.kind === "deb") return { ocx: install.ocx, desktop: install.desktopExe, platform: "linux" };
  return null;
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
    ? "& " + quotePowerShell(bundle.ocx)
    : `'${bundle.ocx.replaceAll("'", "'\\''")}'`;
}

/** The shell's Check for Updates item; not a command line, but the action that fixes it. */
export const DESKTOP_UPDATE_ACTION = "Check for Updates…";
/** The tray item of the other running Desktop that supervises the runtime. */
export const DESKTOP_QUIT_ACTION = "Quit";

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
      warning: `OpenCodex Desktop ${cli} is older than the running proxy ${proxy}. `
        + `Update OpenCodex Desktop to ${proxy} or later: choose ${DESKTOP_UPDATE_ACTION} in the OpenCodex tray menu${elevated}.`,
    };
  }
  const head = `OpenCodex Desktop ${cli} is installed, but the running proxy still serves ${proxy}.`;
  const same = context.samePath ?? defaultSamePath(bundle.platform);
  const stop = `${ocx} stop`;
  const stopWarning = `${head} Stop it with: ${stop}, then choose Retry; OpenCodex Desktop then starts its own ${cli} runtime.`;
  // Every command below needs to know who supervises the runtime: an unknown answer is what the
  // package updater refuses on, and another installation's Desktop is not this app's to stop.
  const supervision = context.supervision;
  if (!supervision || supervision.kind === "unknown" || supervision.kind === "unsupported") return null;
  if (supervision.kind === "desktop") {
    // Its live parent is another OpenCodex Desktop process from this installation, which starts a
    // stopped child again after a short backoff; quitting that app stops it for good.
    return same(supervision.app, bundle.desktop)
      ? {
        remedy: DESKTOP_QUIT_ACTION,
        warning: `${head} Another OpenCodex Desktop process from this installation runs it and would start it again. `
          + `Choose ${DESKTOP_QUIT_ACTION} in that app's tray menu, which also stops its proxy, then choose Retry.`,
      }
      : null;
  }
  if (context.service.kind === "unknown") return null;
  if (context.service.kind === "none") return { remedy: stop, warning: stopWarning };
  // A service whose recorded owner is not the CLI: the service verbs refuse a foreign owner and the
  // package updater refuses a Desktop-owned runtime, so no command here would fix it.
  if (context.ownership.kind === "owned" && context.ownership.ownership.owner !== "cli") return null;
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
    // A Windows scheduler service moves onto this app's runtime: this build stops and resumes such
    // a service around its own updates (service.desktop-runtime/1), so the next Desktop update
    // updates the service too. The native (WinSW) backend keeps its package runtime.
    if (bundle.platform === "win32" && state.backend !== "native") {
      const install = `${ocx} service install`;
      return {
        remedy: install,
        warning: `${head} The background service runs the separately installed opencodex package. `
          + `Move it onto this app's runtime with: ${install}, then choose Retry; Desktop updates then also update the service, `
          + "and it falls back to the package runtime if OpenCodex Desktop is uninstalled. "
          + "Taking the proxy over from this app does not last: the service starts it again at the next sign-in.",
      };
    }
    // The npm bin name: the Desktop's own PATH entry provides only ocx, so this reaches the
    // package the service runs. An exact version, so the service lands on this app's version.
    // On macOS and Linux the package launcher hands every other verb to this Desktop's ocx when its
    // terminal command is enabled, and a service verb run there would move the service onto it.
    // `update` itself is never handed off, but the `service repair` it runs after a successful
    // apply inherits its environment, so both commands opt out. Windows hands off by PATH only, and
    // `opencodex` is never the Desktop's command there.
    const prefix = bundle.platform === "win32" ? "" : "OCX_NO_DESKTOP_HANDOFF=1 ";
    const update = `${prefix}opencodex update --yes --json --version ${cli}`;
    const restart = `${prefix}opencodex service restart`;
    return {
      remedy: update,
      warning: `${head} The background service runs the separately installed opencodex package. `
        + `Update it to ${cli} with: ${update} (unless its result shows both "applied":true and "healthy":true, `
        + `run: ${restart}), then choose Retry. `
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
  if (!found) return skew;
  // The call-operator form is PowerShell's; cmd.exe rejects it, and the app's page names no shell.
  const shell = context.bundle?.platform === "win32" && found.warning.includes("& '")
    ? " Run that command in PowerShell."
    : "";
  return { ...skew, warning: found.warning + shell, remedy: found.remedy };
}

/** Injectable readers for {@link liveDesktopSkew}; production reads this home's service records. */
export interface LiveDesktopSkewDeps {
  bundle?: () => DesktopBundleCli | null;
  ownership?: () => ServiceOwnershipResolution;
  service?: () => ServiceStateResolution;
  /** The live runtime's supervision evidence; absent reads as unknown, which names no command. */
  supervision?: () => SupervisionEvidence;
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
    supervision: deps.supervision
      ? unknownOnThrow(deps.supervision, reason => ({ kind: "unknown", reason, desktopSeen: false }))
      : undefined,
  });
}

