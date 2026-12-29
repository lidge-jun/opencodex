/**
 * What to tell the operator after a failed self-update (#5624).
 *
 * The transactional updater (`transactional-install.mjs`) either leaves the live package
 * untouched, rolls it back, or — only on a double fault — leaves it moved aside with a recovery
 * marker. Each of those needs a different next step, and the one command a user most often
 * reaches for after a failed update, a bare `npm install -g` under a live proxy, is the one that
 * fences the proxy (#5496). So the guidance stops the proxy first.
 *
 * Plain ESM with no Bun APIs: the Node launcher (`bin/ocx.mjs`) imports it.
 */

import { quotePowerShell } from "../lib/powershell-quote.mjs";
import { pnpmGlobalCommandArgs } from "./pnpm-global-install.mjs";

const PACKAGE_SPEC = /^((?:@[\w.-]+\/)?[\w.-]+)@(.*)$/s;
const VERSION_OR_TAG = /^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|[A-Za-z][0-9A-Za-z-]*)$/;
/**
 * Only a version or a tag gets into a command to copy. Anything else a registry answers becomes the latest tag.
 * @param {string} arg
 */
function knownPackageSpec(arg) {
  const [, name, version] = PACKAGE_SPEC.exec(arg) ?? [];
  return name === undefined || VERSION_OR_TAG.test(version ?? "") ? arg : name + "@latest";
}

/**
 * Manual replacement must wait for recovery and stop the runtime through its owner first.
 * @param {{ bin: string; args: string[]; owner?: import("./pnpm-global-install.mjs").PnpmGlobalOwner; platform?: NodeJS.Platform }} command
 * @returns {string[]}
 */
export function manualUpdateFailureGuidance({ bin, args, owner, platform = process.platform }) {
  const windows = platform === "win32";
  const quote = value => /^[a-zA-Z0-9_@./:=-]+$/.test(value) ? value
    : windows ? quotePowerShell(value) : "'" + value.replaceAll("'", "'\\''") + "'";
  const commandBin = owner ? owner.commandPath : bin;
  const specs = args.map(knownPackageSpec);
  const commandArgs = owner ? pnpmGlobalCommandArgs(specs, owner) : specs;
  const install = (windows ? "& " : "") + [commandBin, ...commandArgs].map(quote).join(" ");
  return [
    "Next: run 'ocx status' and let any in-progress recovery finish.",
    "If a proxy is running, stop it through its owner ('ocx stop', the owning service, or the desktop app) and confirm it has stopped before installing.",
    (windows ? "Then run in PowerShell: " : "Then run: ") + install,
    "After installation completes, restart through the owning service ('ocx service restart') or desktop app; run 'ocx start' if unmanaged.",
  ];
}

const RECOVERY_PAGE = "https://opencodex.me/troubleshooting/update-failed/#if-an-update-could-not-put-your-settings-back";

/**
 * How to settle the files after a state restore that failed or stopped. It works without a runnable package,
 * because the new version may be broken. Whatever starts before the end would read files of which only some were
 * put back. The receipt decides: a restore writes it after its last check and before its first change. Without it every
 * file is still the one of the new version, which is installed again. With it nobody is asked to finish the restore by
 * hand, because that means to merge keys, compare formats and check owners, which only restoreState does. Until a
 * command or a start runs it again, such a person needs help, so that has to exist before a release. The snapshot folder
 * goes last: as long as it is there, the new version refuses to start and its startup repair does not put the previous
 * one back. A previous version from before this check does neither, so everything that starts a proxy stays stopped to
 * the end. The Windows task script repairs the package without asking, so its task is disabled before anything is ended.
 * @param {string} [snapshotDir]
 * @param {string} [situation]
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function stateRestoreRecoverySteps(snapshotDir, situation = "Your settings from before the update were not put back, or only in part, so nothing was started.", platform = process.platform) {
  const windows = platform === "win32";
  return [
    situation,
    snapshotDir ? "They are saved in this folder: " + snapshotDir : "They are saved in the newest 'update-' folder in 'backups' in your OpenCodex home.",
    "Next, before you start or update OpenCodex:",
    "  1. Let running work finish. " + (windows ? "If the scheduled task 'opencodex-proxy' exists, disable and end it now, because it can put the previous version back by itself. " : "")
      + "End the desktop app by force, because quitting it runs 'ocx stop'. Stop every background service and close clients that start through ocx. Then end every OpenCodex proxy of your account that is left by force, also those of other OpenCodex homes."
      + " Do not use 'ocx stop', because it can change some of these files. Keep all of them stopped and do not sign out or restart the computer until the last step, because the previous version may start without a check.",
    "  2. Copy your OpenCodex home, which contains that folder, to a safe place. Make this copy only once. It holds credentials.",
    "  3. Look into that folder. Do not copy or move any of its files into place by hand, because only the restore merges your current keys and checks the files.",
    "     If it holds neither update-snapshot-receipt.json nor a 'live' folder, the restore changed nothing. Leave your files as they are and go on with step 4.",
    "     In every other case, also if you cannot look into it, stop here. Keep everything stopped, keep all folders as they are, and ask for help.",
    "  4. Install the newer version again, because the installed package may be incomplete.",
    "  5. Last, move the folder out of 'backups'. Until then the new version refuses to start." + (windows ? " Then enable the scheduled task again." : ""),
    "The commands for your system are in " + RECOVERY_PAGE,
  ];
}

/** Phases in which the live package was never touched. */
const UNTOUCHED_PHASES = new Set(["stage", "verify", "compatibility", "authorize", "swap-backup", "snapshot"]);

/** The attempt was refused before the proxy was stopped or anything was downloaded. */
export function updateAdmissionFailure(error) {
  const lines = ["Update admission failed: " + (error instanceof Error ? error.message : String(error)) + ". No new update was started."];
  if (["EJOURNALOWNER", "ELKGOWNER"].includes(error?.code)) {
    lines.push("Run the update as the account that owns this directory, and do not let every user write to it.");
  } else if (["EJOURNALLINK", "ELKGLINK"].includes(error?.code)) {
    lines.push("Replace this link with a normal directory, then run 'ocx update' again.");
  }
  return lines;
}

/**
 * @param {{ phase?: string; rolledBack?: boolean; code?: string; snapshotDir?: string; pkgName: string; version?: string; tag?: string; platform?: NodeJS.Platform }} failure
 * @returns {{ previousVersionKept: boolean; lines: string[] }}
 */
export function npmUpdateFailureGuidance({ phase, rolledBack, live, code, snapshotDir, pkgName, version, tag, platform = process.platform }) {
  // No install command here: a manual install of the refused version would skip the check.
  if (phase === "compatibility") {
    return {
      previousVersionKept: true,
      lines: [
        "The previous version is still installed, and no data was changed.",
        "Next: follow the reason above, or update to a version that can read this home's data.",
        "Do not install the refused version by hand for this home. That skips the check and can lose data.",
      ],
    };
  }
  if (phase === "state-restore") {
    return {
      previousVersionKept: false,
      lines: [...stateRestoreRecoverySteps(snapshotDir, undefined, platform), "Keep the previous version, whose folder is named above, until your settings are in order."],
    };
  }
  if (phase === "journal") {
    return {
      previousVersionKept: true,
      lines: [
        "The new version is installed and the previous version is kept next to it, but the update record could not be written.",
        "Next: check free disk space, then run 'ocx start' to finish the update.",
      ],
    };
  }
  if (phase === "external-install") {
    return {
      previousVersionKept: false,
      lines: ["Another version was installed during this update. It was left in place.", "Next: run 'ocx status', then 'ocx start'."],
    };
  }
  const manual = manualUpdateFailureGuidance({
    bin: "npm", args: ["install", "-g", "--allow-scripts=bun", pkgName + "@" + (version || tag || "latest")], platform,
  });
  const kept = live === "untouched" || UNTOUCHED_PHASES.has(phase ?? "") || rolledBack === true;
  if (!kept) {
    return {
      previousVersionKept: false,
      lines: [
        "The previous version was moved aside and could not be put back automatically.",
        "Next: run the \"restore\" command recorded in .ocx-recovery.json next to the package (or move the kept folder named in the error above back into place if that file is missing), or follow the manual reinstall steps below.",
        ...manual,
      ],
    };
  }
  const permissionDenied = code === "EACCES" || code === "EPERM" || code === "EROFS";
  if (permissionDenied) {
    return {
      previousVersionKept: true,
      lines: [
        "The previous version is still installed.",
        platform === "win32"
          ? `This user could not write the install folder (${code}). Run the update from an elevated terminal (Run as administrator) or as that folder's owner, or reinstall OpenCodex into a user-writable folder (for example under %APPDATA%\\npm):`
          : `This user could not write the install folder (${code}). Update it as that folder's owner, or reinstall OpenCodex in a folder this user owns:`,
        ...manual,
      ],
    };
  }
  return {
    previousVersionKept: true,
    lines: [
      "The previous version is still installed.",
      "Next: run 'ocx update' again. If it fails the same way, reinstall manually:",
      ...manual,
    ],
  };
}

/**
 * Generic dashboard failures retain the launcher's exit status. Its output can carry local
 * paths, so point at the terminal where the launcher prints the phase-specific step.
 */
export const GUI_UPDATE_FAILURE_NEXT_STEP =
  "Run 'ocx update' in a terminal to see the reason and the exact recovery step.";

// The dashboard withholds the stop child's output, so each reason carries the same
// reason-specific safe recovery step documented for `ocx stop --json`.
const stopMessages = new Map([
  ["access-denied", {
    message: "Windows denied access during the service stop.",
    action: "Run 'ocx stop' from an elevated terminal in the same Windows account",
  }],
  ["evidence-unreadable", {
    message: "OpenCodex could not read the Windows service or process state needed to verify the stop.",
    action: "Check 'ocx service status' and the stop message, then run 'ocx stop' in the same Windows account",
  }],
  ["unbound-wrapper", {
    message: "OpenCodex could not verify ownership of the Windows service wrapper.",
    action: "End the wscript.exe/cmd.exe wrapper running the service script for this installation, then run 'ocx stop' in the same Windows account",
  }],
  ["unverified-budget", {
    message: "The remaining time was insufficient to verify the Windows service stop.",
    action: "Run 'ocx stop --deadline-ms <ms>' with a longer total deadline from a terminal in the same Windows account",
  }],
]);
export const DASHBOARD_STOP_ARG = "--ocx-dashboard-stop=";

// The worker appends this private argument after logging the public command. Consume it
// before the launcher starts children. Older launchers ignore the argument and construct
// their own stop and package-manager argv; neither receives the worker's correlation value.
export function takeDashboardStopToken(argv, platform) {
  const arg = argv.at(-1);
  if (platform !== "win32" || argv[2] !== "update" || !argv.includes("--update-worker-result")
    || typeof arg !== "string" || !arg.startsWith(DASHBOARD_STOP_ARG)) return null;
  const token = arg.slice(DASHBOARD_STOP_ARG.length);
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  argv.pop();
  return token;
}

/** A failed stop whose report names none of the reasons above, carried only beside proxy-down or restoration. */
const UNCLASSIFIED_STOP = "unclassified";
const PROXY_DOWN = new Set(["service", "direct"]);
const PROXY_RESTORED = new Set(["service"]);

function stopReportReason(result) {
  if (result.status !== 1 || result.signal || result.error
    || typeof result.stdout !== "string" || result.stdout.length > 8192) return null;
  try {
    const report = JSON.parse(result.stdout);
    if (report?.schema === "ocx-stop/1" && report.ok === false && report.outcome === "failed"
      && report.exitCode === 1 && stopMessages.has(report.serviceStopReason)) return report.serviceStopReason;
  } catch { /* Old or malformed output keeps the generic update failure. */ }
  return null;
}

/**
 * Only the stdout of the launcher's own stop --json child is a stop report. `proxyDown` is the
 * launcher's own finding that the failed stop left the proxy proven not answering (#9273):
 * `service` or `direct` names how it was run, so the dashboard can name the restart. It rides on
 * the same token-bound line, with `unclassified` standing in for a stop reason the report lacks.
 */
export function dashboardStopMarker(token, result, proxyDown = null, proxyRestored = null) {
  if (!token) return null;
  const down = PROXY_DOWN.has(proxyDown) ? ` proxy-down=${proxyDown}` : "";
  const restored = PROXY_RESTORED.has(proxyRestored) ? ` proxy-restored=${proxyRestored}` : "";
  const reason = stopReportReason(result) ?? ((down || restored) ? UNCLASSIFIED_STOP : null);
  return reason ? `ocx-dashboard-pre-stop/1 ${token} ${reason}${down}${restored}` : null;
}

function readDashboardMarker(token, result) {
  if (!token || result.status !== 1 || result.signal || result.error || typeof result.stdout !== "string") return null;
  const stdout = result.stdout.trimEnd();
  const line = stdout.slice(stdout.lastIndexOf("\n") + 1);
  const prefix = `ocx-dashboard-pre-stop/1 ${token} `;
  if (!line.startsWith(prefix)) return null;
  const [reason, ...flags] = line.slice(prefix.length).split(" ");
  if (!reason || flags.length > 2 || !(stopMessages.has(reason) || reason === UNCLASSIFIED_STOP)) return null;
  let proxyDown = null, proxyRestored = null, index = 0;
  if (flags[index]?.startsWith("proxy-down=")) {
    const kind = flags[index].slice("proxy-down=".length);
    if (!PROXY_DOWN.has(kind)) return null;
    proxyDown = kind; index++;
  }
  if (flags[index]?.startsWith("proxy-restored=")) {
    const kind = flags[index].slice("proxy-restored=".length);
    if (!PROXY_RESTORED.has(kind)) return null;
    proxyRestored = kind; index++;
  }
  if (index !== flags.length || (proxyDown && proxyRestored)) return null;
  if (reason === UNCLASSIFIED_STOP && !proxyDown && !proxyRestored) return null;
  return { reason, proxyDown, proxyRestored };
}

export function readDashboardStopReason(token, result) {
  const marker = readDashboardMarker(token, result);
  return marker && marker.reason !== UNCLASSIFIED_STOP ? marker.reason : null;
}

/** `service` or `direct` when the launcher proved the failed stop left the proxy down (#9273). */
export function readDashboardProxyDown(token, result) {
  return readDashboardMarker(token, result)?.proxyDown ?? null;
}

/** `service` when the launcher restored the previous background service after a refused stop (#9273). */
export function readDashboardProxyRestored(token, result) {
  return readDashboardMarker(token, result)?.proxyRestored ?? null;
}

export function dashboardStopFailureMessage(reason, proxyDown = null, proxyRestored = null) {
  const recovery = stopMessages.get(reason);
  if (proxyRestored === "service") {
    const why = recovery ? ` ${recovery.message}` : "";
    return `Update stopped before package replacement.${why} The previous background service was restored and is healthy at the unchanged version; the package was not replaced. Run 'ocx update' again to install the update.`;
  }
  const down = proxyDown === "service" || proxyDown === "direct"
    ? `The proxy is no longer answering, and Codex may still be routed to it. Run '${proxyDown === "service" ? "ocx service restart" : "ocx start"}' to serve again, or 'ocx stop' to return Codex to its native setup; then check 'ocx status' and retry the update.`
    : null;
  if (!recovery) return down ? `Update stopped before package replacement. ${down}` : null;
  const verified = `Update stopped before package replacement. ${recovery.message} ${recovery.action}. Once the stop is verified, run 'ocx update'.`;
  return down ? `${verified} ${down}` : verified;
}
