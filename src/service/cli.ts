import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../config/config-dir";
import { registerLegacyBackup } from "../update/legacy-promotion.mjs";
import { restoreNativeCodexAsync } from "../codex/inject";
import { describeRetainedCodexProviderTable } from "../codex/inject/restore";
import { stripGrokConfig } from "../grok/inject";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { withClientLifecycleSync, type ClientLifecycleLockDeps } from "../client/lifecycle-lock";
import { pendingClientConnectMayOwnToken, readClientConnectionState } from "../client/state";
import { readServiceApiTokenState, serviceApiTokenFilePath } from "../lib/service-secrets";
import { statusWinswRaw, type WinswStatus } from "../lib/winsw";
import { withWindowsServiceMutationLock } from "../lib/windows-service-mutation-lock";
import { maybeShowStarPrompt } from "../cli/star-prompt";
import { serviceStatusReport } from "./diagnostics";
import { collectServiceStatusJson } from "./status-json";
import { assertServiceAuthEnvironment } from "./auth-preflight";
import { assertServiceEnvironmentMatchesInstall } from "./guards";
import { resolveServiceListenPort } from "./definition";
import { markServiceLog, reportServiceServing, servingRuntimePid } from "./health";
import { platformOps, proxyStillLiveAfterStop, stopTrackedProxyForServiceCommand, installServiceSafely, installFreshWindowsSchedulerSafely, removeServiceInstallState, isServiceInstalled, isServiceViable } from "./orchestration";
import { repairService } from "./repair";
import type { ServiceRepairVerb } from "./repair";
import { TASK, plistPath, readServiceBackend, releaseServiceOwner, resolveServiceOwnership, serviceStatePaths } from "./state";
import { ownershipMutationLeaseStatusLine } from "./ownership-mutation-lease.mjs";
import { foreignServiceOwnerRefusal, unknownServiceOwnerRefusal } from "./repair";
import type { ServiceBackend } from "./state";
import { unitPath } from "./systemd";
import { inspectWindowsSchedulerServiceStatus, schtasksErrorDetail, probeWindowsSchedulerTask, startWindowsSchedulerService, windowsSchedulerStartRecovery } from "./windows-scheduler";
import { assertHeadlessSchedulerReinstallAllowed } from "./windows-ops";
import type { WindowsSchedulerTaskProbe } from "./windows-scheduler";
import { win32 } from "node:path";
import { serviceDiagnosticsSummary } from "./diagnostics";
import { runServiceClaim } from "./claim";
import { createSupervisionLatch, desktopServiceCommandRefusal } from "./desktop-command-guard";
import { linuxServiceBootHint } from "./linux-linger";
import { diagnoseDesktopStartup, desktopLoginStatusSummary } from "./desktop-startup";
import { completeWindowsServiceStopReceipt, windowsServiceRemovalStop, windowsServiceStopBeforeRestore } from "./cli-windows-stop";

/**
 * `restart` is NO LONGER folded into `repair`.
 *
 * It used to be, and on macOS that made it a lie: `repair` now returns early when the plist
 * is already current and the job is loaded from it (#4236), so `ocx service restart` of a
 * healthy service restarted nothing and the operator had to run `launchctl kickstart -k` by
 * hand. The two verbs share the whole repair path and diverge only in `repairService`, which
 * kicks the launchd job the no-op left running. A BARE `ocx service` still maps to `repair`
 * (see {@link selectServiceSubcommand}): it is an idempotent "make it current", not a
 * request to bounce a healthy hub.
 */
export function normalizeServiceSubcommand(sub?: string): string {
  return sub ?? "install";
}

const SERVICE_JSON_STATUS_ONLY = "--json applies to `ocx service status` only.";

export interface ParsedServiceArgs {
  sub: string;
  backend: ServiceBackend | null;
  invalid: string[];
  /** `--json`: accepted for `status` only; planServiceCommand rejects it elsewhere. */
  json: boolean;
  allowUac?: boolean;
}

export type ServiceInstallationState = "installed" | "absent" | "unknown";

export interface ServiceInstallationProbe {
  state: ServiceInstallationState;
  detail?: string;
}

export interface ServiceInstallationProbeHooks {
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  probeWindowsTask?: () => WindowsSchedulerTaskProbe;
  nativeStatus?: () => WinswStatus;
}

/**
 * Read only enough registration state to choose between install and repair.
 * Windows must keep query failure distinct from proven absence: treating an
 * unreadable scheduler/SCM as absent would send a bare command into the
 * elevated registration path and recreate the original #2287 failure.
 */
export function probeServiceInstallation(
  hooks: ServiceInstallationProbeHooks = {},
): ServiceInstallationProbe {
  const platform = hooks.platform ?? process.platform;
  const exists = hooks.exists ?? existsSync;
  if (platform === "darwin") {
    return { state: exists(plistPath()) ? "installed" : "absent" };
  }
  if (platform === "linux") {
    return { state: exists(unitPath()) ? "installed" : "absent" };
  }
  if (platform !== "win32") return { state: "absent" };

  let scheduler: WindowsSchedulerTaskProbe;
  try {
    scheduler = (hooks.probeWindowsTask ?? probeWindowsSchedulerTask)();
  } catch (cause) {
    scheduler = { status: "unknown", detail: schtasksErrorDetail(cause) };
  }
  let native: WinswStatus;
  try {
    native = (hooks.nativeStatus ?? statusWinswRaw)();
  } catch {
    native = "unknown";
  }

  if (scheduler.status === "present" || native === "started" || native === "stopped") {
    return { state: "installed" };
  }
  if (scheduler.status === "unknown" || native === "unknown") {
    const parts = [
      scheduler.status === "unknown" ? `Task Scheduler: ${scheduler.detail}` : null,
      native === "unknown" ? "WinSW status could not be determined" : null,
    ].filter((part): part is string => Boolean(part));
    return { state: "unknown", detail: parts.join("; ") };
  }
  return { state: "absent" };
}

/**
 * A bare invocation is an idempotent "make the installed service current"
 * operation. First-time setup still installs, but an existing registration must
 * use the repair path so Windows avoids unconditional elevated registration; repair may
 * still refresh a stale scheduler definition.
 * Backend flags remain an explicit install request because they select which
 * registration mechanism to create.
 */
export function selectServiceSubcommand(
  parsed: ParsedServiceArgs,
  options: { hasExplicitSubcommand: boolean; installed: boolean },
): string {
  if (!options.hasExplicitSubcommand && parsed.backend === null && options.installed) return "repair";
  return parsed.sub;
}

export type ServiceCommandPlan =
  | { ok: true; parsed: ParsedServiceArgs; command: string }
  | { ok: false; message: string };

export function planServiceCommand(
  args: string[],
  options: { platform?: NodeJS.Platform; probeInstallation?: () => ServiceInstallationProbe; readBackend?: () => ServiceBackend } = {},
): ServiceCommandPlan {
  const parsed = parseServiceArgs(args);
  if (parsed.invalid.length > 0) {
    return { ok: false, message: `Unknown service option: ${parsed.invalid.join(" ")}` };
  }
  if (parsed.json && parsed.sub !== "status") {
    return { ok: false, message: SERVICE_JSON_STATUS_ONLY };
  }
  if (parsed.backend && parsed.sub !== "install") {
    return { ok: false, message: "--native/--scheduler apply to `ocx service install` only; other subcommands use the installed backend." };
  }
  if (parsed.backend === "native" && (options.platform ?? process.platform) !== "win32") {
    return { ok: false, message: "--native (WinSW) is Windows-only." };
  }

  const hasExplicitSubcommand = args.some(arg => !arg.startsWith("--"));
  if (parsed.allowUac) {
    if (!hasExplicitSubcommand || parsed.sub !== "install" || (options.platform ?? process.platform) !== "win32"
      || (parsed.backend ?? (options.readBackend ?? readServiceBackend)()) !== "scheduler") {
      return { ok: false, message: "--allow-uac requires an explicit Windows service install using the Task Scheduler backend." };
    }
    parsed.backend = "scheduler";
  }
  let installed = false;
  if (!hasExplicitSubcommand && parsed.backend === null) {
    const probe = (options.probeInstallation ?? probeServiceInstallation)();
    if (probe.state === "unknown") {
      const suffix = probe.detail ? ` (${probe.detail})` : "";
      return {
        ok: false,
        message: `Could not safely determine whether the service is installed${suffix}. Run 'ocx service status' and retry; use explicit 'ocx service install' only after confirming it is absent.`,
      };
    }
    installed = probe.state === "installed";
  }
  return {
    ok: true,
    parsed,
    command: selectServiceSubcommand(parsed, { hasExplicitSubcommand, installed }),
  };
}

/**
 * `ocx service [sub] [--native|--scheduler]`. The first non-flag token is the
 * subcommand; backend flags are only meaningful for `install` (validated by the caller).
 */
export function parseServiceArgs(args: string[]): ParsedServiceArgs {
  let sub: string | undefined;
  let backend: ServiceBackend | null = null;
  let json = false;
  let allowUac = false;
  const invalid: string[] = [];
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "--allow-uac") allowUac = true;
    else if (arg === "--native") {
      if (backend === "scheduler") { invalid.push("--native (conflicts with --scheduler)"); continue; }
      backend = "native";
    }
    else if (arg === "--scheduler") {
      if (backend === "native") { invalid.push("--scheduler (conflicts with --native)"); continue; }
      backend = "scheduler";
    }
    else if (arg.startsWith("--")) invalid.push(arg);
    else if (sub === undefined) sub = arg;
    else invalid.push(arg);
  }
  return { sub: normalizeServiceSubcommand(sub), backend, invalid, json, ...(allowUac ? { allowUac } : {}) };
}

/** Remove the service credential only when no client connection can own it. */
export function removeServiceTokenAfterUninstall(
  lockDeps: ClientLifecycleLockDeps = {},
): "removed" | "absent" | "retained" | "unverified" {
  try {
    return withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      const path = serviceApiTokenFilePath();
      try { lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
        throw error;
      }
      if (readClientConnectionState().kind !== "disconnected") return "retained";
      const token = readServiceApiTokenState();
      if (token.kind !== "present") return token.kind === "absent" ? "absent" : "unverified";
      if (pendingClientConnectMayOwnToken(token.fingerprint)) return "retained";
      unlinkSync(path);
      return "removed";
    }), lockDeps);
  } catch {
    // Lock, state-read and unlink failures all leave cleanup unverified, not successful.
    return "unverified";
  }
}

/** Execute a service verb while preserving client-owned credentials during uninstall. */
export async function serviceCommand(...args: (string | undefined)[]): Promise<void> {
  const filteredArgs = args.filter((a): a is string => Boolean(a));
  const supervisionLatch = createSupervisionLatch();
  const execute = async (): Promise<void> => {
    // `claim` is not an install verb: it is deliberately outside planServiceCommand (whose
    // backend/installation checks do not apply to an ownership write) and outside
    // assertServiceEnvironmentMatchesInstall — a takeover is not an install.
    if (filteredArgs[0] === "claim") {
      const code = await runServiceClaim(filteredArgs.slice(1));
      if (code !== 0) process.exitCode = code;
      return;
    }
    // Planning reads manager state. Repeat it only after the writer lock is held, otherwise a
    // bare command can choose install from a snapshot another service command already changed.
    const plan = planServiceCommand(filteredArgs);
    if (!plan.ok) {
      console.error(plan.message);
      process.exit(1);
    }
    const { parsed, command } = plan;
    // Before any manager action: a refusal from the first start must land after this mark (#9230).
    const logMark = markServiceLog();
    const refusal = desktopServiceCommandRefusal(command, undefined, supervisionLatch);
    if (refusal) {
      console.error(refusal);
      process.exitCode = 1;
      return;
    }
  // Answered before platformOps() resolves: the JSON status reaches no install, start, stop,
  // repair or migration path, and an unsupported platform still gets a document, not an exit.
  if (command === "status" && parsed.json) {
    console.log(JSON.stringify(await collectServiceStatusJson(), null, 2));
    return;
  }
  if (command === "repair" || command === "restart") {
    const verb: ServiceRepairVerb = command === "restart" ? "restart" : "repair";
    assertServiceEnvironmentMatchesInstall();
    assertServiceAuthEnvironment();
    // A throw used to escape straight to the top level, so the one command that can
    // leave a macOS hub evicted never reached its own serving check (#4236, defect 1f).
    // Still ask whether anything is listening: on darwin the rollback inside installLaunchd
    // may have brought the previous job back, and on Windows the preserve/restart protocol
    // may have done the same. The operator needs both halves of that answer, and the exit
    // code stays non-zero either way.
    //
    // The failure text travels INTO that report rather than being printed here. Printing it
    // here and then letting the report reach its success line stated both outcomes for one
    // run — "❌ Service repair failed: ... exit code 199" beside "✅ opencodex service
    // repaired and serving on port 10100" — and the checkmark was the false half: the
    // existing registration had been restarted, not repaired (#4914).
    let repairError: unknown;
    // A restart must end with a different runtime answering. The pid that answers now is what
    // the serving check compares against; a surviving wrapper's old child still answers healthz
    // and used to be reported as "restarted and serving" (#7771). Repair may keep a healthy
    // runtime by design, so only restart asks for a replacement.
    const replacing = verb === "restart" ? await servingRuntimePid() : null;
    try {
      await repairService({ verb, supervisionLatch });
    } catch (error) {
      repairError = error;
      process.exitCode = 1;
    }
    // All three platforms: a repair that reports success while nothing serves is the
    // defect class this unit exists to close. Windows bakes its port into the
    // scheduler wrapper or the WinSW XML, both of which installedServiceListenPort()
    // now reads.
    await reportServiceServing(verb === "restart" ? "restarted" : "repaired", { replacing, logMark }, repairError);
    if (repairError !== undefined) process.exitCode = 1;
    else if (verb === "repair") adoptLegacyBackup();
    return;
  }
  // Non-install subcommands follow the backend recorded at install time (state v2).
  const backend: ServiceBackend = parsed.backend ?? (process.platform === "win32" ? readServiceBackend() : "scheduler");
  const ops = platformOps(backend);
  if (!ops) {
    console.error("ocx service supports macOS (launchd), Windows (Task Scheduler), and Linux (systemd).");
    process.exit(1);
  }
  switch (command) {
    case "install":
      assertServiceEnvironmentMatchesInstall();
      assertServiceAuthEnvironment();
      // The install may advance provenance, but it may take back only the owner it observed
      // before touching the registration. A desktop successor that claims ownership while
      // the install is running must survive the late release below.
      const ownershipBeforeInstall = resolveServiceOwnership();
      if (ownershipBeforeInstall.kind === "unknown") {
        console.error(`❌ ${unknownServiceOwnerRefusal(ownershipBeforeInstall.reason, "install")}`);
        process.exitCode = 1;
        break;
      }
      // A manually started proxy can still own the configured port while the service
      // registration is absent or unloaded. Stop both the registered manager and any
      // tracked standalone listener before loading the freshly written service assets.
      // Otherwise launchd/Task Scheduler can register successfully while its child
      // restart-loops on EADDRINUSE, and the old standalone process makes the install
      // verification report a false success.
      try {
        if (process.platform === "win32" && backend === "scheduler") {
          const scheduler = probeWindowsSchedulerTask(TASK);
          if (scheduler.status === "unknown") {
            throw new Error(`Task Scheduler state could not be verified before install: ${scheduler.detail}`);
          }
          if (scheduler.status === "absent") {
            await installFreshWindowsSchedulerSafely({ supervisionLatch, allowUac: parsed.allowUac });
          } else {
            // A headless (S4U, at-startup) task is kept headless, which only an administrator can
            // register; refuse a non-elevated reinstall before preparation stops the proxy.
            assertHeadlessSchedulerReinstallAllowed();
            await installServiceSafely(backend, ops.install, { supervisionLatch });
          }
        } else {
          await installServiceSafely(backend, ops.install, { supervisionLatch });
        }
      } catch (error) {
        console.error(`❌ Service install cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        break;
      }
      // ONLY now. `install` is the verb that takes the runtime back, and it does so after the
      // registration exists — releasing first meant a cancelled UAC prompt, a failed
      // registration or an aborted cleanup left the retained npm registration looking
      // CLI-owned, so the next incidental repair would reactivate it.
      //
      // `repair` and `restart` refuse under a foreign owner precisely because they run
      // incidentally — from a tray helper, from `ocx update`, from a doctor suggestion — and
      // undoing a takeover the user consented to must be something the user asked for.
      {
        const released = releaseServiceOwner(ownershipBeforeInstall, { allowRevisionAdvance: true });
        if (released) {
          console.log(
            `ℹ️  The desktop app owned the background runtime (install ${released.installId}, `
            + `consent generation ${released.consentGeneration}); this install took it back.`,
          );
        }
      }
      // The wrapper was written moments ago in this process, so the configured port
      // and the baked one cannot have diverged yet — unlike `start`, which reads the
      // installed artifact instead.
      await reportServiceServing("installed", { port: resolveServiceListenPort(), logMark });
      adoptLegacyBackup();
      if (process.platform === "linux") console.log(linuxServiceBootHint());
      // Service users never reach the `ocx start` prompt: the proxy they run is the
      // supervised child, which always carries OCX_SERVICE=1. This command, though, is
      // hand-typed in a real terminal, so it is the one interactive moment they get.
      // Same one-time marker and same guards (TTY, gh auth, agent deferral) apply.
      await maybeShowStarPrompt();
      break;
    case "start": {
      // The installed launcher preserves the recorded CODEX_SQLITE_HOME: a
      // changed sqlite_home/CODEX_SQLITE_HOME/CODEX_HOME would start the service
      // on the recorded database while this shell resolves another, splitting
      // native Codex history between databases. Same guard `stop` already runs.
      assertServiceEnvironmentMatchesInstall();
      // `start` activates the npm registration, so it refuses on the same terms repair does.
      // The Windows tray starts the service automatically, which would otherwise put a second
      // proxy beside the one the desktop app is running without anyone asking for it.
      // `stop` and `uninstall` are deliberately NOT gated: they deactivate.
      //
      // Reported rather than thrown: the tray drives this through `runTrayProxyStart`, which
      // does not catch, and a refusal is a decision rather than a crash.
      const ownership = resolveServiceOwnership();
      const refusal = ownership.kind === "unknown"
        ? unknownServiceOwnerRefusal(ownership.reason, "start")
        : ownership.kind === "owned" && ownership.ownership.owner !== "cli"
          ? foreignServiceOwnerRefusal(ownership.ownership, "start")
          : null;
      if (refusal) {
        console.error(`❌ ${refusal}`);
        process.exitCode = 1;
        break;
      }
      // Only a confirmed missing Scheduler registration becomes advice; anything else still throws.
      const missingTask = startWindowsSchedulerService(() => { ops.start(); },
        process.platform === "win32" && backend === "scheduler" ? windowsSchedulerStartRecovery : () => null);
      if (missingTask) {
        console.error(`❌ ${missingTask}`);
        process.exitCode = 1;
        break;
      }
      await reportServiceServing("started", { logMark });
      break;
    }
    case "stop": {
      assertServiceEnvironmentMatchesInstall();
      // Windows (#7771): Part A, the teardown receipt, the tracked proxy and Part B, with the
      // restore below only after all of them; the receipt completes once the restore ran.
      let windowsReceipt: string | undefined;
      if (process.platform === "win32") {
        const checked = await windowsServiceStopBeforeRestore();
        if (!checked.ok) { process.exitCode = 1; break; }
        windowsReceipt = checked.nonce;
      } else {
        // Only stop what is actually installed. The unguarded call ran a real `launchctl unload`
        // (and its Linux twin) even with nothing installed.
        if (ops.status() !== null || isServiceInstalled()) {
          ops.stop();
        }
        await stopTrackedProxyForServiceCommand();
      }
      {
        // Verify rather than trust the stop command: a surviving wrapper respawns its child
        // seconds later, and restoring native Codex on top of a live proxy is the failure #764
        // reports as "stop reports success without stopping the proxy". Windows confirmed it above.
        const survivor = process.platform === "win32" ? null : await proxyStillLiveAfterStop();
        if (survivor) {
          console.error(
            `❌ service stop did not take effect: a proxy is still listening on port ${survivor.port}.`
            + "\nNative Codex was NOT restored, because doing so while the proxy is running leaves"
            + " both pointing at each other. Check for a second service backend (`ocx service status`)"
            + " or a manually started proxy, then re-run `ocx service stop`.",
          );
          process.exitCode = 1;
          break;
        }
        const restore = await restoreNativeCodexAsync({ stopping: true });
        if (restore.success) {
          console.log("✅ service stopped + native Codex restored.");
          // Success is not the whole answer when routing came down but the provider table
          // stayed. Saying only "restored" here is how a user finds an unexplained
          // opencodex table in their config weeks later (#4812).
          if (restore.retainedCodexProviderTable) {
            console.log(`   ${describeRetainedCodexProviderTable(restore.retainedCodexProviderTable)}`);
          }
        }
        else console.error(`⚠️ service stopped, but native Codex restore FAILED: ${restore.message}\nRun \`ocx restore\` (or check $CODEX_HOME/config.toml) before using native Codex.`);
        if (!restore.success) process.exitCode = 1;
        // The Grok fence is the other managed config this command owns. Leaving it behind
        // pointed grok at a dead endpoint while native Codex was already restored.
        const grok = stripGrokConfig();
        if (grok.changed) console.log(`↩️  ${grok.message}`);
        else if (!grok.ok) {
          // A failed strip leaves Grok aimed at a proxy this command just stopped. Exiting
          // 0 tells a script the teardown finished when half of it did not.
          console.error(`⚠️  ${grok.message}`);
          process.exitCode = 1;
        }
        // The shared teardown ran; only then is the receipt's obligation discharged.
        if (restore.success && grok.ok) completeWindowsServiceStopReceipt(windowsReceipt);
      }
      break;
    }
    case "status": {
      if (process.platform === "win32" && backend === "scheduler") {
        console.log(await inspectWindowsSchedulerServiceStatus());
      } else {
        // Replaces raw `ops.status()` output, which on darwin is a `launchctl list`
        // line: registration reported as if it were service. serviceStatusReport
        // subsumes the not-installed case and adds the serving / stale-plist split.
        console.log(await serviceStatusReport());
      }
      // A busy lease is why a supervised start can keep failing while the line above only
      // says "not running"; report its recorded PID with unverified identity and lease age here.
      const lease = ownershipMutationLeaseStatusLine(serviceStatePaths());
      if (lease) console.log(lease);
      console.log(`Diagnostics: ${serviceDiagnosticsSummary()}`);
      const desktop = diagnoseDesktopStartup();
      if (desktop) console.log(desktopLoginStatusSummary(desktop));
      break;
    }
    case "uninstall":
    case "remove":
      assertServiceEnvironmentMatchesInstall();
      // #7771: the removal's receipt is claimed before the child stop and discharged only
      // after the shared restore below, exactly like `ocx service stop`.
      let windowsRemovalReceipt: string | undefined;
      if (process.platform === "win32") {
        // #7771: a task deleted under a live `:loop` wrapper leaves it relaunching the proxy.
        const removal = await windowsServiceRemovalStop();
        if (!removal.ok) process.exit(1);
        windowsRemovalReceipt = removal.nonce;
      } else {
        try { ops.stop(); } catch (err) {
          console.warn(`⚠️  Service stop failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        await stopTrackedProxyForServiceCommand();
      }
      try {
        ops.uninstall();
      } catch (err) {
        console.error(`❌ Service uninstall failed: ${err instanceof Error ? err.message : String(err)}`);
        console.error("The service may still be installed. Check with 'ocx service status' or remove manually.");
        process.exit(1);
      }
      {
        const restore = await restoreNativeCodexAsync();
        if (!restore.success) {
          console.error(`⚠️ native Codex restore FAILED: ${restore.message}\nRun \`ocx restore\` before using native Codex.`);
          process.exitCode = 1;
        }
        else if (restore.retainedCodexProviderTable) {
          console.log(`↩️  ${describeRetainedCodexProviderTable(restore.retainedCodexProviderTable)}`);
        }
        const grok = stripGrokConfig();
        if (grok.changed) console.log(`↩️  ${grok.message}`);
        else if (!grok.ok) {
          console.error(`⚠️  ${grok.message}`);
          process.exitCode = 1;
        }
        // The shared teardown ran; only then is the receipt's obligation discharged.
        if (restore.success && grok.ok) completeWindowsServiceStopReceipt(windowsRemovalReceipt);
      }
      removeServiceInstallState();
      const tokenCleanup = removeServiceTokenAfterUninstall();
      if (tokenCleanup === "retained") console.warn("⚠️  Service token kept because client state may own it.");
      else if (tokenCleanup === "unverified") console.warn("⚠️  Service token cleanup could not be verified; inspect client state before deleting it.");
      console.log("✅ service uninstalled.");
      break;
    default:
      console.error("Usage: ocx service [install|repair|restart|start|stop|status|uninstall|remove|claim] [--native|--scheduler]");
      console.error("       With no subcommand, installs when absent or repairs/restarts an existing service.");
      console.error("       repair: refresh the installed backend, reloading it only when the definition changed; stale Windows tasks may request admin approval.");
      console.error("       restart: the same refresh, but always restarts the service — on macOS a healthy job is kickstarted in place.");
      console.error("       --native (Windows only): register a real SCM service via WinSW instead of Task Scheduler.");
      process.exit(1);
  }
  };

  const preliminary = parseServiceArgs(filteredArgs);
  // `claim` parses its own --json. Any other verb is refused here, before the Desktop check
  // and the Windows mutation lock, so a misplaced --json never reaches either.
  if (preliminary.json && preliminary.sub !== "status" && preliminary.sub !== "claim") {
    console.error(SERVICE_JSON_STATUS_ONLY);
    process.exitCode = 1;
    return;
  }
  if (preliminary.invalid.length === 0) {
    const refusal = desktopServiceCommandRefusal(preliminary.sub, undefined, supervisionLatch);
    if (refusal) {
      console.error(refusal);
      process.exitCode = 1;
      return;
    }
  }
  const windowsMutation = process.platform === "win32"
    && preliminary.invalid.length === 0
    && preliminary.sub !== "status";
  if (windowsMutation) {
    await withWindowsServiceMutationLock(execute);
    return;
  }
  await execute();
}


// Only the service operation that verified its registration may retire the old wrapper's path.
function adoptLegacyBackup(): void {
  try {
    if (process.exitCode || !isServiceViable()) return;
    registerLegacyBackup({ home: getConfigDir(), packageDir: resolve(dirname(fileURLToPath(import.meta.url)), "../..") });
  } catch {
    console.warn("opencodex: the previous installation was retained for later recovery.");
  }
}
