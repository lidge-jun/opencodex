import {
  cliCommandDoctorChecks,
  collectCliPathDiagnostics,
} from "./cli-path-diagnostics";
import {
  collectBundledBunDiagnostic,
  formatBundledBunDiagnosticLines,
} from "./bundled-bun-diagnostic";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir, readConfigDiagnostics } from "../config";
import { collectCredentialExchangeChecks } from "../oauth/credential-doctor";
import { checkPrivateFiles } from "./doctor-private-files";
import { checkCodexUpdateJobList, checkCodexUpdateLeftovers } from "./doctor-codex-update";
import { readPid } from "../config/process-state";
import { inspectDesktopSupervision } from "../service/desktop-supervision.mjs";
import {
  fetchLiveStartupHealth,
  probeUncleanExitState,
  selectStatusStartupHealth,
} from "./status";
import { findLiveProxy } from "../server/proxy-liveness";
import { readInstalledServiceToken } from "../lib/service-secrets";
import {
  collectOrcaCodexHomeDiagnostic,
  resolveCodexHomeDir as resolveCodexHomeDirImpl,
} from "../codex/home";
import {
  scanCodexAgentRolesWithTomlModelFallback,
  scanOpencodexDerivedCodexAgentRolesWithoutModelPin,
} from "../codex/subagent-model-fallback";
import { diagnoseCodexShim } from "../codex/shim";
import { findFirstCodexOnPath } from "../codex/shim-path-resolution";
import { countPendingOpencodexHistory } from "../codex/history-provider";
import {
  inspectCodexCoordinator,
  recoverZeroByteCodexCoordinator,
} from "../codex/coordinator-doctor";
import {
  inspectAbandonedResponseStateTemps,
  inspectResponseSpillStorage,
  reclaimAbandonedResponseStateTemps,
} from "../responses/state";
import {
  CodexUserIdentityRefusal,
  probeCodexCoordinatorNamespace,
  resolveEffectiveUserIdentity,
} from "../codex/user-identity";
import {
  collectProjectCodexConfigWarnings,
  formatProjectCodexConfigWarningsForDoctor,
} from "../codex/project-config-warnings";
import {
  collectLegacyCodexConfigKeyDiagnostics,
  formatLegacyCodexConfigKeyDiagnosticsForDoctor,
} from "../codex/legacy-config-keys";
import {
  collectStartupHealth,
  formatStartupRoutingDetail,
  startupHealthSummary,
} from "../codex/autostart-health";
import {
  collectDesktopSystemProxy,
  formatDesktopSystemProxyLines,
} from "../claude/desktop-system-proxy";
import {
  collectClaudeFirstPartyDoctorReport,
  renderClaudeFirstPartyDoctorLines,
} from "./claude-first-party-doctor";
import {
  displayCodexRuntimePath,
  effortClampAppliesToRuntime,
  liveRemovedEfforts,
  loadLastEffortClamp,
  persistCodexRuntimeAsync,
  resolveAndPersistCodexRuntimeAsync,
  resolveCodexRuntime,
} from "../codex/runtime";
import {
  RECLAIM_RESPONSE_TEMPS_FLAG,
  RECOVER_ZERO_BYTE_COORDINATOR_FLAG,
  WHAM_USAGE_URL,
  chatgptPublicEndpointHint,
  collectCodexDesktopEnvKeyNotice,
  collectCodexEnvKeyReadiness,
  collectConfiguredProxy,
  collectDefaultModelExposure,
  collectOAuthDoctorChecks,
  collectPaths,
  collectProviderApiKeyDiagnostics,
  collectReservedProviderNames,
  collectProxyEnv,
  collectRunningProxyEnv,
  collectWslDualInstall,
  detectFsType,
  fetchNativeMainAdmission,
  fetchServiceMemory,
  formatCodexShimDoctorLines,
  formatCoordinatorDoctorLines,
  formatNativeMainAdmissionLines,
  formatResponseSpillLines,
  formatResponseTempLines,
  formatServiceMemoryLines,
  isOwnershipFence,
  localOwnershipRecheck,
  probeWham,
  proxyDownRestartHint,
} from "./doctor";

/**
 * Whether any FAIL-level condition was seen during this `runDoctor` pass.
 *
 * Module-scoped and reset at the top of `runDoctor` rather than threaded through, because
 * `runDoctor` reports by direct `console.log` across a dozen sections and has no checks
 * collection to inspect. Reset matters for the test suite, which calls `runDoctor` several
 * times in one process; a sticky flag would make the second call fail because the first did.
 */
let doctorSawFailure = false;

function recordDoctorFailure(): void {
  doctorSawFailure = true;
}

/** True when the last `runDoctor` pass saw a FAIL-level condition. */
export function doctorFailed(): boolean {
  return doctorSawFailure;
}

function readMounts(): string | null {
  try {
    return process.platform === "linux" ? readFileSync("/proc/mounts", "utf-8") : null;
  } catch {
    return null;
  }
}

/** Matches the dry run's entry bound so report and reclaim agree on a large backlog. */
const RESPONSE_TEMP_RECLAIM_MAX_CLEANUPS = 4_096;

export async function runDoctor(args: string[] = []): Promise<void> {
  if (args.includes("--fix-codex-runtime")) {
    const resolved = resolveCodexRuntime();
    if (!resolved.newerAvailable) {
      console.log("No newer Codex runtime found; keeping current selection.");
      const current = await resolveAndPersistCodexRuntimeAsync();
      console.log(`Selected: ${displayCodexRuntimePath(current?.runtime.command ?? "codex")} (${current?.runtime.version ?? "unknown"})`);
      return;
    }
    if (resolved.runtime.source === "environment") {
      console.log("CODEX_CLI_PATH currently overrides configured runtimes.");
      console.log(`Unset or update CODEX_CLI_PATH to use ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"}).`);
      console.log("Then run ocx sync.");
      return;
    }
    await persistCodexRuntimeAsync({
      command: resolved.newerAvailable.command,
      version: resolved.newerAvailable.version,
      source: "configured",
    });
    console.log(`Updated Codex runtime to ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"}).`);
    console.log("Run ocx sync to refresh the catalog against this runtime.");
    return;
  }

  if (args.includes(RECOVER_ZERO_BYTE_COORDINATOR_FLAG)) {
    if (!args.includes("--yes")) {
      console.log(`Recovery is explicit and creates a same-directory backup. Re-run: ocx doctor ${RECOVER_ZERO_BYTE_COORDINATOR_FLAG} --yes`);
      process.exitCode = 1;
      return;
    }
    const diagnostics = readConfigDiagnostics().config;
    const live = await findLiveProxy({
      configFn: () => ({ port: diagnostics.port, hostname: diagnostics.hostname }),
    });
    if (live) {
      console.log(`Recovery refused: OpenCodex proxy pid ${live.pid} is still running. Stop the proxy/service and retry.`);
      process.exitCode = 1;
      return;
    }
    const recovered = recoverZeroByteCodexCoordinator();
    if (!recovered.ok) {
      console.log(`Recovery refused: ${recovered.reason}.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Moved the non-authoritative coordinator to ${recovered.backupPath}`);
    console.log("Run `ocx sync` to retry Codex config injection. The backup was preserved and no Codex config/catalog file was changed by recovery.");
    process.exitCode = 0;
    return;
  }

  console.log("opencodex doctor\n");
  // Reset per pass: the suite drives runDoctor several times in one process, and a sticky
  // flag would fail the second call because the first saw a problem.
  doctorSawFailure = false;

  // Ordering note: the memory/runtime section renders after "Running proxy
  // process proxy env" below; helpers live above runDoctor for testability.

  const paths = collectPaths();
  const mounts = readMounts();
  console.log("Paths");
  for (const row of paths) {
    const fs = detectFsType(row.path, mounts);
    const flags = [fs.fstype !== "n/a" ? `fs=${fs.fstype}` : null, fs.isDrvfs || fs.isMntDrive ? "WSL /mnt drive" : null]
      .filter(Boolean).join(", ");
    console.log(`  ${row.exists ? "ok " : "-- "} ${row.label}: ${row.path}${flags ? `  (${flags})` : ""}`);
  }

  // Before any section that reads these files, so a repaired one is already usable below.
  const privateFiles = checkPrivateFiles(getConfigDir(), resolveCodexHomeDirImpl());
  if (privateFiles) {
    console.log("\nPrivate files");
    for (const line of privateFiles.lines) console.log(line);
    if (privateFiles.failed) recordDoctorFailure();
  }

  const codexLeftovers = checkCodexUpdateLeftovers(getConfigDir(), [process.env.CODEX_CLI_PATH, findFirstCodexOnPath()?.path]);
  const codexUpdates = [codexLeftovers, await checkCodexUpdateJobList(getConfigDir(), codexLeftovers)].filter(report => report !== null);
  if (codexUpdates.length > 0) {
    console.log("\nCodex CLI update");
    for (const line of codexUpdates.flatMap(report => report.lines)) console.log(line);
    if (codexUpdates.some(report => report.failed)) recordDoctorFailure();
  }

  console.log("\nocx command selection");
  for (const check of cliCommandDoctorChecks(collectCliPathDiagnostics())) {
    console.log(`  ${check.level === "OK" ? "ok " : "!! "} ${check.message}`);
    if (check.level === "FAIL") recordDoctorFailure();
  }

  // Runs without the proxy on purpose: the worst accumulation happens when the proxy will
  // not start, which is exactly when the in-process periodic reclaim never ticks.
  const reclaimTemps = args.includes(RECLAIM_RESPONSE_TEMPS_FLAG);
  console.log("\nResponse-state temp files");
  // A typo must not silently degrade into "nothing to reclaim" — the operator would read the
  // report as an answer to a question they never actually asked.
  for (const arg of args) {
    if (arg !== RECLAIM_RESPONSE_TEMPS_FLAG && /^--reclaim/.test(arg)) {
      console.log(`  !!  Unrecognized flag ${arg}; did you mean ${RECLAIM_RESPONSE_TEMPS_FLAG}? Reporting only.`);
    }
  }
  for (const line of formatResponseTempLines(
    // The reclaim budget matches the report budget: a report bounded by entries and a removal
    // bounded by a smaller cleanup cap would tell an operator 816 and then silently free 512.
    reclaimTemps
      ? reclaimAbandonedResponseStateTemps({ maxCleanups: RESPONSE_TEMP_RECLAIM_MAX_CLEANUPS })
      : inspectAbandonedResponseStateTemps(),
    reclaimTemps,
  )) console.log(line);

  console.log("\nResponse-state spill files");
  for (const line of formatResponseSpillLines(inspectResponseSpillStorage())) console.log(line);

  const orcaHome = collectOrcaCodexHomeDiagnostic();
  console.log("\nCodex app home targeting");
  console.log(`  ${orcaHome.mismatch ? "!! " : "ok "} Effective Codex home: ${orcaHome.effectiveCodexHome}`);
  if (orcaHome.mismatch) {
    console.log(`  !!  ${orcaHome.warning}`);
    console.log(`      Action: ${orcaHome.action}`);
  } else {
    console.log("      No Orca-owned CODEX_HOME mismatch detected.");
  }

  const doctorConfig = readConfigDiagnostics().config;
  const codexConfigPath = join(resolveCodexHomeDirImpl(), "config.toml");
  const codexConfigText = (() => {
    try { return readFileSync(codexConfigPath, "utf8"); } catch { return null; }
  })();
  const serviceTokenPresent = Boolean(readInstalledServiceToken()?.trim());
  const codexShim = diagnoseCodexShim();
  const codexShimLines = formatCodexShimDoctorLines(codexShim);
  const legacyPathCommand = codexShim.healthy && codexShim.runnable === undefined
    ? (() => { try { return findFirstCodexOnPath(); } catch { return null; } })()
    : undefined;
  const codexEnvKeyReadiness = collectCodexEnvKeyReadiness(
    codexConfigText,
    process.env,
    codexShim,
    serviceTokenPresent,
    codexShimLines.length > 0,
    legacyPathCommand,
  );
  const codexDesktopEnvKeyNotice = collectCodexDesktopEnvKeyNotice(
    codexConfigText,
    doctorConfig.runtimeRole === "client",
  );
  // Use the same attested live startup verdict as `ocx status` when the proxy is already
  // identity-verified. A shell-local systemd probe can be a false negative for a system-wide
  // service because the shell does not inherit the manager-owned environment.
  const live = await findLiveProxy({
    configFn: () => ({ port: doctorConfig.port, hostname: doctorConfig.hostname }),
  });
  const liveStartup = live ? await fetchLiveStartupHealth(live) : null;
  const { startup } = selectStatusStartupHealth(liveStartup, () => collectStartupHealth(doctorConfig),
    live?.pid != null ? () => inspectDesktopSupervision({ targetPid: live.pid! }) : undefined, live?.pid);
  console.log("\nCodex restart safety");
  console.log(`  ${startup.rebootSafe ? "ok " : "!! "} ${startupHealthSummary(startup)}`);
  console.log(`       ${formatStartupRoutingDetail(startup)}`);
  for (const line of codexShimLines) console.log(line);

  console.log("\nCodex runtime selection");
  {
    const resolved = resolveCodexRuntime();
    const selected = resolved.runtime;
    console.log(`  ok  Selected runtime: ${displayCodexRuntimePath(selected.command)} (${selected.version ?? "unknown"}, source=${selected.source})`);
    const envFailures = resolved.failures.filter(item => item.source === "environment");
    for (const failure of envFailures) {
      console.log(`  !!  Invalid CODEX_CLI_PATH: ${failure.reason}`);
    }
    const shimFailures = resolved.failures.filter(item => item.source === "shim");
    if (shimFailures.length > 0) {
      console.log(`  !!  Stale shim target rejected (${shimFailures.length})`);
    }
    if (resolved.replacedConfigured) {
      console.log(`  !!  Preferred runtime unavailable; fell back to ${displayCodexRuntimePath(selected.command)}`);
    }
    if (resolved.newerAvailable) {
      console.log(`  !!  Multiple Codex installations found.`);
      console.log(`  ok  Newer usable runtime found: ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"})`);
      console.log("       Suggested: set CODEX_CLI_PATH to the desired binary and run ocx sync.");
      console.log("       Optional: ocx doctor --fix-codex-runtime");
    }
    // Doctor used to warn on any non-empty `removedEfforts`, while `ocx status` asked
    // `effortClampAppliesToRuntime` — so the two could disagree about the same file, and doctor
    // would tell an operator to install a newer Codex while the resolved runtime was already
    // newer than the one the diagnostic described. Both surfaces now read the same predicate.
    const lastClamp = loadLastEffortClamp();
    if (effortClampAppliesToRuntime(lastClamp, resolved.runtime)) {
      const live = liveRemovedEfforts(lastClamp);
      console.log(`  !!  ${live.join(" and ")} were removed during catalog sync.`);
      console.log("       Suggested: set CODEX_CLI_PATH to a newer Codex binary and run ocx sync.");
    }
  }

  // #2999: which process refreshes the native main login in CODEX_HOME.
  console.log("\nNative main refresh");
  {
    const { loadConfig } = await import("../config");
    const { formatNativeMainRefreshDoctorLines, resolveNativeMainRefreshMode } = await import("../codex/native-main-refresh-mode");
    const resolution = await resolveNativeMainRefreshMode(loadConfig());
    for (const line of formatNativeMainRefreshDoctorLines(resolution)) console.log(line);
  }
  const admission = live
    ? await fetchNativeMainAdmission(live)
    : { status: "unavailable" as const, reason: "proxy-not-found" };
  const recheck = isOwnershipFence(admission) ? localOwnershipRecheck() : undefined;
  for (const line of formatNativeMainAdmissionLines(admission, recheck)) console.log(line);

  // Mirrors `ocx status` through the same comparison rather than a second implementation:
  // two diagnostics disagreeing about whether an install is stale is worse than one (#2701).
  // No extra probe -- findLiveProxy already carried the version back.
  {
    const { packageVersion } = await import("./help");
    const { computeVersionSkew, isConfirmedVersionMatch } = await import("./version-skew");
    const skew = computeVersionSkew(packageVersion(), live?.version);
    if (skew.skewed && skew.warning) {
      console.log(`!! ${skew.warning}`);
    } else if (isConfirmedVersionMatch(skew)) {
      console.log(`ok ocx ${skew.cliVersion} matches the running proxy`);
    }
  }

  const currentProxyEnv = collectProxyEnv();
  const configuredProxy = collectConfiguredProxy();
  const runningProxyEnv = collectRunningProxyEnv({
    readPidFn: () => (live ? live.pid : readPid()),
  });

  console.log("\nCurrent doctor process proxy env (presence only)");
  for (const row of currentProxyEnv) {
    console.log(`  ${row.present ? "set    " : "unset  "} ${row.key}`);
  }

  console.log("\nConfigured proxy (value hidden)");
  console.log(`  ${configuredProxy.present ? "set    " : "unset  "} ${configuredProxy.key} (${configuredProxy.source}; ${configuredProxy.detail})`);

  // Observe-only and warning-level: a bypassed Desktop first-party install still serves the
  // CLI and every non-Desktop client, so this never records a doctor failure.
  const desktopSystemProxyLines = formatDesktopSystemProxyLines(await collectDesktopSystemProxy(doctorConfig));
  if (desktopSystemProxyLines.length > 0) {
    console.log("\nClaude Desktop first-party vs Windows system proxy");
    for (const line of desktopSystemProxyLines) console.log(line);
  }

  console.log("\nClaude Desktop / CLI 1P & SSH Remote");
  const claudeFirstPartyReport = await collectClaudeFirstPartyDoctorReport(doctorConfig);
  for (const line of renderClaudeFirstPartyDoctorLines(claudeFirstPartyReport)) console.log(line);
  if (claudeFirstPartyReport.settings.level === "fail") recordDoctorFailure();

  const providerApiKeys = collectProviderApiKeyDiagnostics(doctorConfig.providers);
  console.log("\nProvider API keys (value hidden)");
  if (providerApiKeys.length === 0) {
    console.log("  ok     no empty env-referenced provider keys detected in this process");
  } else {
    for (const row of providerApiKeys) {
      console.log(`  !!     ${row.detail}`);
    }
  }

  const reservedProviderNames = collectReservedProviderNames(doctorConfig.providers);
  if (reservedProviderNames.length > 0) {
    console.log("\nProvider names");
    for (const line of reservedProviderNames) console.log(`  !!     ${line}`);
  }

  console.log("\nCodex env_key launch readiness");
  if (codexEnvKeyReadiness) {
    console.log(`  !!     ${codexEnvKeyReadiness.detail}`);
    console.log(`         Action: ${codexEnvKeyReadiness.action}`);
  } else {
    console.log("  ok     no broken OpenCodex env_key launch path detected");
  }
  if (codexDesktopEnvKeyNotice) {
    console.log(`  note   ${codexDesktopEnvKeyNotice.detail}`);
    console.log(`         Action: ${codexDesktopEnvKeyNotice.action}`);
  }

  console.log("\nRunning proxy process proxy env (presence only)");
  if (runningProxyEnv.status === "not_running") {
    console.log("  --     no running ocx proxy process found");
  } else if (runningProxyEnv.status === "unavailable") {
    console.log(`  --     pid ${runningProxyEnv.pid}: ${runningProxyEnv.reason}`);
  } else {
    console.log(`  ok     pid ${runningProxyEnv.pid}`);
    for (const row of runningProxyEnv.rows) {
      console.log(`  ${row.present ? "set    " : "unset  "} ${row.key}`);
    }
  }

  console.log("\nMemory / runtime");
  {
    if (!live) {
      console.log(`  --     doctor process Bun ${Bun.version} (this is NOT the service process)`);
      console.log("  --     no running ocx proxy found (no live pid/runtime record)");
    } else {
      const report = await fetchServiceMemory(live);
      for (const line of formatServiceMemoryLines(report)) console.log(line);
    }
  }

  // The bundled dependency is the install's own runtime, distinct from whatever Bun is running
  // doctor or serving the proxy. A skipped postinstall (#8361) is invisible here otherwise.
  // A source checkout or standalone binary has no bundled `bun` dependency, so the
  // section has nothing to say there and prints no heading.
  const bundledBunLines = formatBundledBunDiagnosticLines(collectBundledBunDiagnostic());
  if (bundledBunLines.length > 0) {
    console.log("\nBundled Bun runtime");
    for (const line of bundledBunLines) console.log(line);
  }

  console.log("\nWHAM reachability");
  const probe = await probeWham();
  const detail = probe.status !== null ? `status=${probe.status}` : `error=${probe.classification}`;
  console.log(`  ${probe.ok ? "ok " : "-- "} ${WHAM_USAGE_URL}`);
  console.log(`       ${detail}, ${probe.durationMs}ms, ${probe.authenticated ? "authenticated" : "unauthenticated"}`);

  // Design B upgrade visibility: only the backup manifest authorizes restoring provider
  // metadata. Bare routed rows have unknown provenance and remain unchanged. This read-only
  // probe reports manifest work and database readability; it never mutates.
  console.log("\nCodex history metadata restore");
  // The history failure messages point here; make the visit worthwhile by
  // probing the coordinator namespace the locks live in. The probe exercises
  // identity, runtime-root, and permission checks without taking any lock or
  // creating anything (a doctor run must observe, not initialize).
  try {
    const identity = resolveEffectiveUserIdentity();
    const probe = probeCodexCoordinatorNamespace(identity);
    if (probe.status === "missing") {
      console.log("  ok     history coordinator namespace not created yet (no history operation has run)");
    } else {
      console.log("  ok     history coordinator namespace resolves");
    }
  } catch (cause) {
    const reason = cause instanceof CodexUserIdentityRefusal ? cause.message : String(cause);
    console.log(`  --     history coordinator namespace refused: ${reason}`);
  }
  console.log("\nCodex native-write coordinator");
  for (const line of formatCoordinatorDoctorLines(inspectCodexCoordinator())) console.log(line);
  const recovery = (await import("../codex/change-record")).codexRecoveryReason();
  if (recovery) console.log(`\nCodex recovery\n  !!     ${recovery}`);
  const journalEvidence = (await import("../codex/journal")).describeUnverifiedJournal(resolveCodexHomeDirImpl());
  if (journalEvidence.length) {
    console.log("\nCodex recovery journal");
    for (const line of journalEvidence) console.log(`       ${line}`);
  }
  const pending = countPendingOpencodexHistory();
  if (pending.failed) {
    if (pending.failureReason === "busy") {
      console.log("  --     history database, backup manifest, or rollout file is busy — exact metadata restore is pending");
    } else if (pending.failureReason === "permission") {
      console.log("  --     state DB or backup manifest access was denied — restore state unknown");
    } else {
      console.log("  --     backup manifest or restore target failed integrity checks — manual review required");
    }
  } else if (pending.pendingRows === 0 && pending.backupEntries === 0) {
    console.log("  ok     no manifest-backed provider metadata pending; untracked routed history is unchanged");
  } else {
    console.log(`  --     ${pending.backupEntries} backup manifest entr${pending.backupEntries === 1 ? "y" : "ies"} pending exact metadata restore`);
  }

  console.log("\nProject Codex configs");
  const projectWarnings = collectProjectCodexConfigWarnings();
  if (projectWarnings.length === 0) {
    console.log("  ok     no project-local provider bypass detected");
  } else {
    for (const line of formatProjectCodexConfigWarningsForDoctor(projectWarnings)) {
      console.log(line);
    }
  }

  console.log("\nCodex config compatibility");
  const legacyKeyResult = collectLegacyCodexConfigKeyDiagnostics();
  for (const line of formatLegacyCodexConfigKeyDiagnosticsForDoctor(legacyKeyResult)) {
    console.log(line);
  }

  // Adjacent to the section above because both read Codex's config.toml, and an operator
  // debugging "Codex config" wants the pinned model checked in the same place.
  // Observed once, before the first section that would recommend `ocx start`, so no line recommends a refused start.
  const startupRefusal = live || doctorConfig.runtimeRole === "client" ? null : (await (await import("./startup-refusal-status"))
    .observeStandingStartupRefusal(() => ({ port: doctorConfig.port, hostname: doctorConfig.hostname })))?.message ?? null;
  console.log("\nCodex default model exposure");
  const defaultModelExposure = await collectDefaultModelExposure({ live });
  if (defaultModelExposure.status === "not_exposed") {
    console.log(`  !!     ${defaultModelExposure.detail}`);
    console.log(`         Action: ${defaultModelExposure.action}`);
  } else if (defaultModelExposure.status === "undeterminable") {
    // Not `!!`: nothing is known to be wrong. The one thing this must never do is report an
    // unread set as a broken pin.
    console.log(`  --     ${defaultModelExposure.detail}`);
    console.log(`         Action: ${startupRefusal
      ? "Run 'ocx sync' to write the Codex catalog, then re-run 'ocx doctor'; starting the proxy is refused (see Hints)"
      : defaultModelExposure.action}`);
  } else {
    console.log(`  ok     ${defaultModelExposure.detail}`);
  }
  // Deliberately no `recordDoctorFailure()` and no `process.exitCode` write. A pin that is not
  // exposed is a degraded install, not an unusable one — the operator can still pick another
  // model in the session — and the rule above reserves FAIL for an unusable surface so a warning
  // cannot break a legitimately green pipeline.

  console.log("\nCodex agent role files");
  let roleScanError: unknown;
  const tomlFallbackRoles = scanCodexAgentRolesWithTomlModelFallback(
    resolveCodexHomeDirImpl(),
    cause => {
      roleScanError = cause;
    },
  );
  if (roleScanError) {
    console.log(`  [WARN] unable to scan $CODEX_HOME/agents/*.toml: ${String(roleScanError)}`);
  } else if (tomlFallbackRoles.length === 0) {
    console.log("  ok     no per-role model_fallback fields in $CODEX_HOME/agents/*.toml");
  } else {
    console.log(`  [WARN] ${tomlFallbackRoles.length} agent role file${tomlFallbackRoles.length === 1 ? "" : "s"} contain${tomlFallbackRoles.length === 1 ? "s" : ""} \`model_fallback\`: ${tomlFallbackRoles.join(", ")}`);
    console.log("        Codex >= 0.146 rejects that field as unknown and skips the whole role. Move the chains to opencodex config `subagentModelFallbackByModel` (keyed by primary model) and remove the field from the TOML files.");
  }
  // opencodex does not write these files; the Codex desktop external-agent import does, and it
  // drops the model pin on the way in. Observe-only: doctor never repairs or removes them.
  // Both role scans share the same directory listing, so a failure above already reported the
  // cause; skip the second scan rather than warn twice or print a false "ok".
  if (!roleScanError) {
    const unpinnedDerivedRoles = scanOpencodexDerivedCodexAgentRolesWithoutModelPin(
      resolveCodexHomeDirImpl(),
      cause => {
        roleScanError = cause;
      },
    );
    if (roleScanError) {
      console.log(`  [WARN] unable to scan $CODEX_HOME/agents/*.toml: ${String(roleScanError)}`);
    } else if (unpinnedDerivedRoles.length === 0) {
      console.log("  ok     every opencodex-derived role file in $CODEX_HOME/agents/*.toml pins a model");
    } else {
      console.log(`  [WARN] ${unpinnedDerivedRoles.length} opencodex-derived role file${unpinnedDerivedRoles.length === 1 ? "" : "s"} without a \`model\` pin: ${unpinnedDerivedRoles.map(role => `${role}.toml`).join(", ")}`);
      console.log("        Codex runs these roles on the parent model, so a spawn records one role and another model. The `ocx-route` directive in the file cannot pin them: it is honoured only on the Claude Code `/v1/messages` path and is inert on `/v1/responses`.");
      console.log("        Add `model = \"<id>\"` to each file, or remove them. They usually come from the Codex desktop external-agent import of ~/.claude/agents/ocx-*.md; set `[desktop] external-agent-import-sync-item-types` with `SUBAGENTS = false` to stop it recreating them.");
    }
  }

  const dual = collectWslDualInstall();
  if (dual.wsl) {
    console.log("\nWSL Codex installs");
    console.log(`  ${dual.linuxCodexConfigured ? "ok " : "-- "} Linux ~/.codex/config.toml`);
    if (dual.windowsCodexHomes.length > 0) {
      for (const winHome of dual.windowsCodexHomes) console.log(`  ok  Windows ${winHome}`);
    } else {
      console.log("  --  no Windows-profile .codex detected under /mnt/c/Users");
    }
    console.log(`      effective CODEX_HOME: ${dual.effectiveCodexHome}${dual.effectiveIsWindowsMount ? " (Windows mount)" : ""}`);
    if (dual.interopCodexOnPath) {
      console.log(`  --  codex on PATH is the Windows launcher via interop: ${dual.interopCodexOnPath}`);
    }
  }

  // OAuth reliability: observe-only (no mutations / auto-repair).
  console.log("\nOAuth reliability");
  for (const check of [...await collectOAuthDoctorChecks(), ...collectCredentialExchangeChecks()]) {
    console.log(`  [${check.level}] ${check.message}`);
    // A diagnostic that always exits 0 cannot gate anything, which defeats the point of
    // running it from a script (#2697's sibling defect). FAIL is the level reserved for a
    // surface that is unusable rather than degraded, so it -- and only it -- fails the
    // command. WARN stays exit 0 on purpose: warning on a degraded-but-working install
    // must not break a pipeline that is legitimately green.
    if (check.level === "FAIL") recordDoctorFailure();
  }

  // #857: a running Codex app-server can keep an older in-memory catalog than
  // the one on disk — surface it outside sync time.
  const { collectCodexAppServerCatalogState } = await import("../codex/app-server-processes");
  const catalogState = collectCodexAppServerCatalogState();
  if (catalogState.state === "stale") {
    console.log(`  [WARN] Codex app-server (PID(s): ${catalogState.processes.map(p => p.pid).join(", ")}) started before the on-disk catalog changed; its in-memory model list disagrees with ocx. Action: run \`ocx sync --restart-codex\`, which restarts the app-servers and the Codex desktop app`);
  } else if (catalogState.state === "unknown") {
    console.log("  [WARN] Could not verify whether the running Codex app-server's model catalog is current (start time or catalog unreadable). Action: if the model list looks stale, restart Codex");
  } else if (catalogState.state === "fresh") {
    console.log("  [OK] Codex app-server model catalog is current with the on-disk catalog.");
  }

  // Hints, not fixes.
  const hints: string[] = [];
  const chatgptHint = chatgptPublicEndpointHint(doctorConfig.providers);
  if (chatgptHint) hints.push(chatgptHint);
  const proxyDown = proxyDownRestartHint({
    proxyRunning: Boolean(live),
    port: live?.port ?? doctorConfig.port ?? 10100,
    serviceViable: startup.serviceViable,
    serviceInstalled: startup.serviceInstalled,
    serviceConflict: startup.serviceConflict,
    // Threaded through the same decision helper `ocx status` uses, so the two
    // diagnostics cannot drift. A helper-only change would satisfy a unit test while
    // real `ocx doctor` output never mentioned the crash (#1419).
    staleProcessState: await probeUncleanExitState({
      live: Boolean(live),
      port: doctorConfig.port,
      hostname: doctorConfig.hostname,
    }),
    startupRefusal,
  });
  if (proxyDown) hints.push(proxyDown);
  for (const row of providerApiKeys) {
    hints.push(`${row.detail}. Set ${row.envName} in the shell that starts the proxy, or store a literal key in config (value hidden here).`);
  }
  if (codexEnvKeyReadiness) hints.push(`${codexEnvKeyReadiness.detail}. ${codexEnvKeyReadiness.action}.`);
  // Only the negative verdict becomes a hint. "Could not determine" is usually just a proxy that
  // is not running, which `proxyDownRestartHint` already reports; repeating it here would put a
  // second line in the hint list for one fact.
  if (defaultModelExposure.status === "not_exposed") {
    hints.push(`${defaultModelExposure.detail}. ${defaultModelExposure.action}.`);
  }
  const anyDrvfs = paths.some(p => detectFsType(p.path, mounts).isDrvfs || detectFsType(p.path, mounts).isMntDrive);
  const noProxy = currentProxyEnv.every(p => !p.present) && !configuredProxy.present;
  if (!startup.rebootSafe) {
    if (startup.recommendedAction || startup.desktop?.supervisor) {
      hints.push(`Codex is pinned to the local proxy without persistent startup protection. ${startup.recommendedAction ?? "Reopen OpenCodex and check Start at Login."}`);
    } else {
      const command = startup.recommendedCommand ?? startup.commands.restoreNative;
      hints.push(`Codex is pinned to the local proxy without persistent startup protection. After restart, requests can reconnect indefinitely. Run '${command}'.`);
    }
  }
  if (anyDrvfs) {
    hints.push("State dir is on a Windows-mounted (/mnt) drive. Prefer the Linux home (~) under WSL for token/lock reliability.");
  }
  if (!probe.ok) {
    if (probe.classification === "timeout" || probe.classification === "connect_error") {
      hints.push("WHAM probe could not reach chatgpt.com. On WSL2 this is often NAT/DNS/VPN. Quota cannot prime, so auto-switch stays on unknown scores.");
      if (noProxy) {
        hints.push("No proxy is visible to this doctor process and config.proxy is unset or unresolved. If Windows uses a proxy/VPN, set config.proxy or start ocx from a shell with HTTP(S)_PROXY.");
      }
    }
  }
  if (pending.failed && pending.failureReason === "busy") {
    hints.push("Backed-up history metadata is pending or its state is unreadable. The running proxy retries exact restoration automatically; to force it now, close the Codex app and run 'ocx sync'. Untracked routed history is not relabeled.");
  } else if (pending.failed && pending.failureReason === "permission") {
    hints.push("Backed-up history metadata could not be inspected because access was denied. Fix access to the reported Codex history paths, then run 'ocx sync'; repeated retries do not repair permissions.");
  } else if (pending.failed) {
    hints.push("The history manifest or its target is invalid or changed. Preserve both, inspect the manifest/database/rollout identity, and do not repeatedly run 'ocx sync' until the mismatch is understood. Untracked routed history is not relabeled.");
  } else if (pending.backupEntries > 0) {
    hints.push("Backed-up history metadata is pending. The running proxy retries exact restoration automatically; to force it now, close the Codex app and run 'ocx sync'. Untracked routed history is not relabeled.");
  }
  if (dual.dualInstall && !dual.effectiveIsWindowsMount) {
    hints.push(`Codex is installed on BOTH WSL and Windows. Each side keeps its own ~/.codex (logins, config, catalog are separate); ocx here manages the Linux one. To share a single home, set CODEX_HOME=${dual.windowsCodexHomes[0] ?? `${dual.automountRoot}/c/Users/<you>/.codex`} in WSL (drvfs file locking is less reliable).`);
    hints.push("localhost is one-way in WSL2 NAT mode: Windows-side codex reaches this WSL proxy via localhost (localhostForwarding, on by default), but a Windows-side proxy is NOT reachable from WSL via localhost — use networkingMode=mirrored in .wslconfig for both directions.");
  }
  if (dual.interopCodexOnPath) {
    hints.push("The `codex` found on PATH is the Windows launcher reached through WSL interop; ocx will not shim it (a WSL shim breaks Windows invocations). Install codex inside WSL (npm i -g @openai/codex) or run 'ocx ensure' from Windows.");
  }
  for (const h of claudeFirstPartyReport.hints) hints.push(h);
  if (hints.length > 0) {
    console.log("\nHints");
    for (const h of hints) console.log(`  - ${h}`);
  }
}
