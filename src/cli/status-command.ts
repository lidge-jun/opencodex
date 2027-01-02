import { terminalSafeText } from "../lib/terminal-safe-text";
import { codexRecoveryReason } from "../codex/change-record";
import { join } from "node:path";
import { findGuiDist } from "../server/gui-static";
import { inspectGuiBundleFreshness, staleGuiBundleLines } from "../server/gui-freshness";
import { readOcxProviderTableBlock } from "../codex/inject/remove";
import { loadConfig } from "../config";
import { readConfigDiagnostics } from "../config/diagnostics";
import { readRuntimePort } from "../config/process-state";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../lib/local-management-capability";
import { fetchBoundLocalManagementRead } from "../server/local-management-read-client";
import { collectRuntimeStatus, SYSTEM_RUNTIME_SCHEMA, type RuntimeStatusLocal, type RuntimeStatusRemote } from "../server/management/runtime-routes";
import { findLiveProxy } from "../server/proxy-liveness";
import { takeFlag } from "./runtime-api";
import { collectStatus, detectMissingCodexCatalogPath, hubStatusLines, missingCodexCatalogLines, remoteHubBannerLine, remoteHubStatusLines, runtimeSupervisorLine, statusDeadProxyLines, statusProxyUp, statusUnusedProxyLines } from "./status";
import { formatStartupRoutingDetail, startupHealthSummary } from "../codex/autostart-health";

const RUNTIME_FETCH_TIMEOUT_MS = 3_000;
type RuntimeStatusPayload = RuntimeStatusLocal | RuntimeStatusRemote;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRuntimeStatusPayload(value: unknown): value is RuntimeStatusPayload {
  if (!isRecord(value) || value.schema !== SYSTEM_RUNTIME_SCHEMA || value.schemaVersion !== 1) return false;
  if (value.scope !== "local" && value.scope !== "remote") return false;
  if (!isRecord(value.sections) || !isRecord(value.engine) || !isRecord(value.wasm)
    || !isRecord(value.helpers) || !isRecord(value.storage) || !isRecord(value.update)) return false;
  if (!isRecord(value.engine.active) || !isRecord(value.engine.selection)) return false;
  if (value.scope === "local") {
    return Array.isArray(value.engine.selection.blockers)
      && isRecord(value.wasm.manifest)
      && isRecord(value.helpers.ownedProcesses)
      && isRecord(value.helpers.remoteLink)
      && isRecord(value.update.job)
      && isRecord(value.update.rollback);
  }
  return true;
}

async function fetchLiveRuntimeStatus(): Promise<RuntimeStatusPayload | null> {
  if (!readRuntimePort()) return null;
  let live: Awaited<ReturnType<typeof findLiveProxy>>;
  try {
    live = await findLiveProxy({
      deadlineAt: Date.now() + RUNTIME_FETCH_TIMEOUT_MS,
      configFn: () => {
        const diag = readConfigDiagnostics({ passive: true });
        return { port: diag.config.port, hostname: diag.config.hostname };
      },
    });
  } catch {
    return null;
  }
  if (!live || live.source !== "runtime") return null;
  const result = await fetchBoundLocalManagementRead(
    live,
    LOCAL_MANAGEMENT_READ_PATHS.systemRuntime,
    { timeoutMs: RUNTIME_FETCH_TIMEOUT_MS, requireResponseProof: true },
  );
  if (result.kind !== "response" || !result.response.ok) return null;
  try {
    const payload = await result.response.json();
    return isRuntimeStatusPayload(payload) ? payload : null;
  } catch {
    return null;
  }
}

async function runRuntimeStatus(wantsJson: boolean): Promise<void> {
  const runtime: RuntimeStatusPayload = (await fetchLiveRuntimeStatus()) ?? collectRuntimeStatus({ source: "local" });
  if (wantsJson) {
    console.log(JSON.stringify(runtime, null, 2));
    return;
  }
  console.log(`Runtime (${runtime.source}, scope: ${runtime.scope}):`);
  console.log(`   Engine: ${runtime.engine.active.engine} v${runtime.engine.active.version ?? "unknown"}${runtime.engine.active.buildSha ? ` (${runtime.engine.active.buildSha.slice(0, 12)})` : ""}`);
  if (runtime.scope === "remote") {
    console.log(`   Selection: ${runtime.engine.selection.engine ?? "unknown"} (blockers: ${runtime.engine.selection.blockerCount ?? "unknown"})`);
    console.log(`   WASM core: ${runtime.wasm.backend} (enabled: ${runtime.wasm.enabled ?? "unknown"}, abi: ${runtime.wasm.abiVersion ?? "unknown"})`);
    console.log(`   Helpers: link=${runtime.helpers.remoteLinkRole}/${runtime.helpers.remoteLinkListenerState}`);
    console.log(`   Storage: schema=${runtime.storage.stateManifestSchema ?? "unknown"}, manifest=${runtime.storage.manifestStatus}`);
    console.log(`   Update: job=${runtime.update.jobStatus}, rollbackEligible=${runtime.update.rollbackEligible ?? "unknown"}`);
    return;
  }
  const { engine, wasm, helpers, storage, update } = runtime;
  console.log(`   Selection: ${engine.selection.engine ?? "unknown"} (requested: ${engine.selection.requested ?? "unknown"}, blockers: ${engine.selection.blockers.length})`);
  console.log(`   WASM core: ${wasm.backend} (enabled: ${wasm.enabled ?? "unknown"}, abi: ${wasm.abiVersion ?? "unknown"}, manifest: ${wasm.manifest.status})`);
  console.log(`   Helpers: owned=${helpers.ownedProcesses.status} (total: ${helpers.ownedProcesses.total ?? "unknown"}, acp: ${helpers.ownedProcesses.acpCount ?? "unknown"}), link=${helpers.remoteLink.role}/${helpers.remoteLink.listenerState} (ocx-child: ${helpers.remoteLink.ocxChildCount ?? "unknown"})`);
  console.log(`   Storage: schema=${storage.stateManifestSchema ?? "unknown"}, manifest=${storage.manifestStatus}, knownStores=${storage.knownStoreCount ?? "unknown"}`);
  console.log(`   Update: installer=${update.installer}, channel=${update.channel}, job=${update.job.status}, rollback=${update.rollback.journalStatus}`);
  if (runtime.source === "local") {
    console.log("   Note: no running proxy answered; showing local offline runtime state.");
  }
}

function parseStatusFlags(argv: string[]): { wantsJson: boolean; wantsRuntime: boolean } {
  const statusArgs = argv.slice(1);
  const wantsJson = takeFlag(statusArgs, "--json");
  const wantsRuntime = takeFlag(statusArgs, "--runtime");
  if (statusArgs.length > 0) {
    console.error("Usage: ocx status [--runtime] [--json]");
    process.exit(1);
  }
  return { wantsJson, wantsRuntime };
}

async function printStatusOAuthSection(status: Awaited<ReturnType<typeof collectStatus>>, local: string): Promise<void> {
  const { collectOAuthHealthEntriesForCli, oauthLoginSummary } = await import("../oauth");
  const { emailMaskingEnabled } = await import("../lib/privacy");
  const { formatOAuthHealthForStatus } = await import("./status-oauth");
  for (const line of remoteHubStatusLines(status.json.remoteHub, status.json.connection.transport)) console.log(`   ${line}`);
  if (status.json.remoteHub.connected) {
    console.log(status.json.remoteHub.stateSource === "unavailable"
      ? status.json.connection.transport === "link"
        ? "   Local-only credential state (Home state is unavailable over Remote Link):"
        : "   Local-only credential state (this is NOT the hub's; the hub's state could not be read):"
      : "   Local-only (not used for routing while connected):");
  }
  console.log(`   OAuth logins${local}:`);
  for (const e of oauthLoginSummary(emailMaskingEnabled(loadConfig()))) {
    console.log(`     ${e.provider.padEnd(10)} ${e.loggedIn ? `✓ logged in${e.email ? ` (${e.email})` : ""}` : "✗ not logged in"}`);
  }
  const oauthHealthBlock = formatOAuthHealthForStatus(await collectOAuthHealthEntriesForCli());
  if (oauthHealthBlock) {
    for (const line of oauthHealthBlock.split("\n")) console.log(`   ${line}`);
  }
}

export async function runStatusCommand(argv: string[]): Promise<void> {
  const { wantsJson, wantsRuntime } = parseStatusFlags(argv);
  if (wantsRuntime) {
    await runRuntimeStatus(wantsJson);
    return;
  }

  const status = await collectStatus({ mainAccountPolicy: wantsJson });
  if (wantsJson) {
    console.log(JSON.stringify(status.json, null, 2));
    return;
  }

  // First line of the report, above the proxy line, deliberately (#4236): on a connected client
  // the provider/login/model lines describe the HUB, and the lines that describe this machine
  // are tagged `(local)`. A reader who sees neither draws the wrong conclusion from a correct
  // report — an agent read `xai ✗ not logged in` off a client and decided the hub could not
  // serve grok.
  const remoteHubBanner = remoteHubBannerLine(status.json.remoteHub, status.json.connection.transport);
  if (remoteHubBanner) console.log(remoteHubBanner);
  // `(local)` only while connected: on a standalone install every line is local, and tagging
  // them all would be noise that trains the reader to skip the tag.
  const local = status.json.remoteHub.connected ? " (local)" : "";
  if (statusProxyUp(status.json)) {
    console.log(`✅ Proxy: ${status.proxyLabel}${local}`);
  } else {
    console.log(`❌ Proxy: ${status.proxyLabel}${local}`);
  }
  if (status.json.proxy.engine) console.log(`   Engine: ${terminalSafeText(status.json.proxy.engine)}${local}`);
  const selection = status.json.engineSelection;
  if (selection) {
    console.log(`   Engine selection: ${selection.engine} (requested: ${terminalSafeText(selection.requested) || '""'})${local}`);
    for (const { kind, id, message } of selection.blockers) console.log(`     Blocker ${kind}/${id}: ${message}`);
  } else if (status.json.engineSelectionUnavailable) {
    console.log(`   Engine selection: unavailable. Check config.json.${local}`);
  }
  console.log(`   Health: ${status.healthLabel}${local}`);
  if (status.json.claudeDesktop.desiredEnabled && !status.json.claudeDesktop.policy.ok) {
    console.log(`   ⚠️  Claude Desktop 3P health: ${status.json.claudeDesktop.policy.status}`);
    console.log(`      ${status.json.claudeDesktop.policy.message}`);
    console.log(`      Action: ${status.json.claudeDesktop.policy.action}`);
  }
  // Printed here, not only in --json: a stale ocx on PATH is exactly the situation where
  // the operator is reading human output and wondering why the CLI disagrees with the
  // dashboard. Adding the JSON field alone would satisfy a test and help nobody (#2701).
  if (status.json.versionSkew.warning) {
    console.log(`   ⚠️  ${status.json.versionSkew.warning}`);
  }
  for (const line of statusUnusedProxyLines(status.json)) {
    console.log(`   ${line}`);
  }
  if (!statusProxyUp(status.json)) {
    // The service summary a few lines below already tells a registered-but-not-serving
    // user to repair. Printing "install the persistent service" unconditionally
    // contradicted it in the same report, and install re-registers: UAC on Windows and a
    // possible WinSW-to-scheduler switch for someone who already has a service.
    const installed = status.json.startup.serviceInstalled && !status.json.startup.serviceConflict;
    // #1419: the records outliving the process is the only evidence the user gets that a
    // previous run ended without cleanup. Deliberately hedged and cause-neutral — cleanup
    // ignores unlink failures and the records carry no session provenance, so this cannot
    // prove a crash, only that the last run left state behind. The restart advice below is
    // not repeated here; one recommendation per report.
    if (status.json.proxy.staleProcessState) {
      console.log("     Stale process records remain, so the previous run may have exited unexpectedly.");
      if (!installed) {
        console.log("     No background service was available to restart it.");
      }
    }
    if (!status.json.proxy.startupRefusal) console.log(installed
      ? "     Restart with 'ocx start', or refresh the installed service: 'ocx service repair'."
      : "     Restart with 'ocx start', or install the persistent service: 'ocx service install'.");
    // Restarting is only half the choice. A user who cannot sign in to Codex at all needs the
    // way out that does not require this proxy to come back (#5261).
    for (const line of statusDeadProxyLines(status.json)) {
      console.log(`     ${line}`);
    }
  }
  console.log(`   Dashboard: ${status.json.dashboard.url}${local}`);
  // The dashboard is a build artifact, so a checkout that moved without `bun run build:gui` keeps
  // serving the previous bundle and every feature added since simply does not appear (#5196's
  // usage panel was invisible this way for five days). Reported next to the dashboard URL, which
  // is where someone looks when the page is wrong.
  for (const line of staleGuiBundleLines(inspectGuiBundleFreshness({
    bundlePath: findGuiDist(),
    sourcePath: join(import.meta.dir, "..", "..", "gui", "src"),
  }))) {
    console.log(`     ${line}`);
  }
  console.log(`   Config: ${status.json.paths.config}${local}`);
  console.log(`   PID file: ${status.json.paths.pid}${local}`);
  console.log(`   Runtime: ${status.json.paths.runtime}${local}`);
  if (runtimeSupervisorLine(status.json.startup)) console.log(`   ${runtimeSupervisorLine(status.json.startup)}`);
  console.log(`   Runtime source: ${status.json.runtime.source}${status.json.runtime.overrideEnv ? ` (${status.json.runtime.overrideEnv})` : ""}${local}`);
  // On a client this is the local default, which routing does not use — the hub applies its own.
  console.log(`   Default provider: ${status.json.defaultProvider}${local}`);
  // One block rather than six scattered lines, and only on a hub: `hubStatusLines` owns the
  // sentences so they are testable without spawning the CLI. It prints no token value.
  if (status.json.hub) {
    for (const line of hubStatusLines(status.json.hub)) console.log(`   ${line}`);
  }
  console.log(status.json.remoteHub.link
    ? `   Remote Link Home: ${status.json.connection.state} (${status.json.remoteHub.link.homePhrase}, ${status.json.remoteHub.link.linkId})`
    : `   ${status.json.connection.transport === "link" ? "Remote Link Home" : "Remote hub"}: ${status.json.connection.state}${status.json.connection.serverUrl ? ` (${status.json.connection.serverUrl})` : ""}`);
  if (status.json.connection.state === "invalid" || status.json.connection.state === "mismatched") {
    console.log(`   ⚠️  ${status.json.connection.reason}`);
  }
  console.log(`   Codex autostart: ${status.json.codexAutostart ? "enabled" : "disabled"}${local}`);
  console.log(`   Restart safety: ${startupHealthSummary(status.json.startup)}${local}`);
  console.log(`   ${formatStartupRoutingDetail(status.json.startup)}${local}`);
  // Independent of whether the proxy is up: a catalog pointer whose file is gone stops Codex
  // loading its config at all, and presents as the same blank wall as dead routing (#5261).
  // Tagged `(local)` on its header like every other local-state line, so a connected client
  // cannot read a finding about its own Codex home as something the hub reported.
  missingCodexCatalogLines(detectMissingCodexCatalogPath())
    .forEach((line, index) => console.log(`   ${line}${index === 0 ? local : ""}`));
  const recovery = codexRecoveryReason();
  if (recovery) console.log(`   ⚠️  Codex is recovering${local}: ${recovery}`);
  if (status.json.startup.routingKind === "native") {
    let retainedProviderTable = false;
    try {
      retainedProviderTable = readOcxProviderTableBlock() !== null;
    } catch {
      // The routing snapshot owns unreadable-config reporting. A later read race must not
      // turn this diagnostic command into a teardown failure.
    }
    if (retainedProviderTable) {
      console.log(`   ⚠️  Codex provider table retained${local}: [model_providers.opencodex] remains while root routing is native. Remove with 'ocx restore --remove-codex-provider-table'; tagged conversations will stop opening.`);
    }
  }
  console.log(`   Service: ${status.json.service.summary}${local}`);
  console.log(`   ${status.json.codexShim.summary}${local}`);
  console.log(`   Codex runtime: ${status.json.codexRuntime.path}${local}`);
  console.log(`   Codex version: ${status.json.codexRuntime.version ?? "unknown"}${local}`);
  console.log(`   Codex source: ${status.json.codexRuntime.source}${local}`);
  console.log(`   Codex home: ${status.json.codexHome.effectiveCodexHome}${local}`);
  if (status.json.codexHome.warning) {
    console.log(`   ⚠️  ${status.json.codexHome.warning}`);
    console.log(`      Action: ${status.json.codexHome.action}`);
  }
  console.log(`   Catalog clamp: ${status.json.codexRuntime.catalogClamp.active ? "active" : "inactive"}`);
  if (status.json.codexRuntime.catalogClamp.removedEfforts.length > 0) {
    console.log(`   Removed efforts: ${status.json.codexRuntime.catalogClamp.removedEfforts.join(", ")}`);
  }
  if (status.json.codexRuntime.warning) {
    console.log(`   ⚠️  ${status.json.codexRuntime.warning}`);
  }
  if (status.json.codexPlugins.applicable) {
    const icon = status.json.codexPlugins.stale ? "⚠️ " : "✅";
    console.log(`   ${icon} Codex bundled plugins: ${status.json.codexPlugins.summary}`);
    if (status.json.codexPlugins.suggestedRepair) {
      console.log(`      Suggested: ${status.json.codexPlugins.suggestedRepair}`);
    }
  }
  await printStatusOAuthSection(status, local);
}
