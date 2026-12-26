/**
 * Structured summary for `ocx stop --json` (D4 of the app runtime ownership unit).
 *
 * The desktop shell drives the real `ocx stop` as a child process so the receipt-backed
 * teardown, the drain, the Windows respawn verification and the client-config restore run
 * exactly as they do from a terminal. This module makes that run's RESULT readable from
 * outside: a StopRunRecord is threaded through the existing stop path in
 * src/cli/index.ts (the same booleans that already decide the exit code), and
 * summarizeStopRun turns it into one versioned JSON document.
 *
 * Nothing here re-decides anything. If a field of the record is wrong, the fix belongs
 * in the stop path, not in the summarizer.
 */
import { STOP_HISTORY_DEFERRED_EXIT_CODE } from "../update/stop-contract.mjs";

/** Wire version of the stop summary document. */
export const STOP_SUMMARY_SCHEMA = "ocx-stop/1";

export type StopServiceOutcome =
  | "absent"
  | "stopped"
  | "stopped-respawnable"
  | "failed"
  | "state-unknown"
  | "error";

export type StopProxyOutcome =
  | "stopped"
  | "stopped-orphan"
  | "not-running"
  | "stop-failed"
  | "ownership-refused"
  | "unresolvable-pid"
  | "respawned"
  | "unknown";

export type StopSharedTeardownOutcome =
  | "restored"
  | "performed-by-proxy"
  | "refused"
  | "failed"
  | "skipped";

/**
 * Why the checked Windows service stop did not succeed (#7771). Additive on ocx-stop/1:
 * absent when the CLI has no reason to name, so older documents read unchanged.
 */
export type StopServiceReason = "access-denied" | "evidence-unreadable" | "unbound-wrapper" | "unverified-budget";

/** Closed per-substep identifiers for shared client teardown failures (#9674). */
export type StopSharedTeardownStep =
  | "link-file-routing"
  | "codex-ownership"
  | "codex-config"
  | "codex-catalog"
  | "codex-restore"
  | "grok-config";

/** Closed privacy-safe failure classification for a shared teardown substep (#9674). */
export type StopSharedTeardownReason =
  | "locked"
  | "busy"
  | "content-changed"
  | "unverified-journal"
  | "profile-restore-failed"
  | "unsafe"
  | "ownership-refused"
  | "orphaned-marker"
  | "link-receipt-remains"
  | "io-error"
  | "failed";

/** Additive (#9674): structured per-substep diagnostic when shared teardown fails. */
export interface StopSharedTeardownFailure {
  step: StopSharedTeardownStep;
  reason: StopSharedTeardownReason;
  retryable?: boolean;
}

/** Additive stop-settlement evidence for updater recovery (#9273). */
export type StopSettlementOwnership = "verified" | "unknown";
export type StopSettlementManager = "settled" | "unsettled" | "unknown";
export type StopSettlementTeardown = "certified" | "outstanding" | "unknown";
export type StopSettlementEndpoint = "dead" | "live" | "foreign" | "unknown";

export interface StopSettlement {
  version: 1;
  ownership: StopSettlementOwnership;
  manager: StopSettlementManager;
  teardown: StopSettlementTeardown;
  endpoint: StopSettlementEndpoint;
}

/** Windows checked-stop facts recorded where their evidence is known. */
export interface StopSettlementEvidence {
  ownership: StopSettlementOwnership;
  manager: StopSettlementManager;
  endpoint: StopSettlementEndpoint;
}

/** Facts recorded where the stop path already decides them. */
export interface StopRunRecord {
  /** What stopServiceIfInstalledDetailed returned, or "error" when it threw. */
  service: StopServiceOutcome;
  /** Which proxy path ran and how it ended. */
  proxy: StopProxyOutcome;
  /** Who ended up restoring shared client config (native Codex + Grok). */
  sharedTeardown: StopSharedTeardownOutcome;
  /** An inherited pending-teardown receipt blocked the restore. */
  inheritedTeardownBlocks: boolean;
  /** A discharged receipt could not be removed from disk. */
  receiptClearFailed: boolean;
  /** Windows checked stop: the reason a Part A or Part B result was not a success. */
  serviceStopReason?: StopServiceReason;
  /** Operator diagnostic from the checked stop, used in the existing summary message. */
  serviceStopMessage?: string;
  /** Windows checked stop: Part B found another program on the port after ours were gone. */
  portHeldByForeign?: boolean;
  /** Windows checked-stop evidence for the additive `settlement` field (#9273). */
  settlementEvidence?: StopSettlementEvidence;
  /** Any teardown obligation is still in the home after the stop, quarantined receipts included. */
  teardownObligationsRemain?: boolean;
  /** Additive (#9674): per-substep failure diagnostics when shared teardown failed. */
  sharedTeardownFailures?: StopSharedTeardownFailure[];
}

/** The internal booleans that already pick the process exit code. */
export interface StopRunSignals {
  failed: boolean;
  historyOnly: boolean;
  historyDeferred: boolean;
  exitCode: number;
}

export interface StopSummaryJson {
  schema: typeof STOP_SUMMARY_SCHEMA;
  /** Strict exit-code view: true only for exit 0. */
  ok: boolean;
  outcome: "stopped" | "not-running" | "history-incomplete" | "history-deferred" | "failed" | "approval-changed" | "manager-still-active";
  exitCode: number;
  /** True when this stop left no proxy of this home running by its own paths. */
  runtimeDown: boolean;
  service: StopServiceOutcome;
  proxy: StopProxyOutcome;
  sharedTeardown: StopSharedTeardownOutcome;
  /** One stable human-readable line for a caller's UI. */
  message: string;
  /**
   * The single guard fact that failed on a `approval-changed` refusal, when the
   * run can name one. Additive on `ocx-stop/1`; absent on every other outcome.
   */
  detail?: string;
  /** Additive (#7771): see StopRunRecord.serviceStopReason. Omitted when there is none. */
  serviceStopReason?: StopServiceReason;
  /** Additive (#7771): true or false once Part B ran, omitted otherwise; never null. */
  portHeldByForeign?: boolean;
  /** Additive (#9273): Windows stop settlement evidence; omitted when the stop path did not record it. */
  settlement?: StopSettlement;
  /**
   * Additive (#9674), on `history-incomplete` only: whether any teardown obligation, quarantined
   * receipts included, is still in the home. An update may continue only past a proven `false`.
   */
  teardownOutstanding?: boolean;
  /**
   * Additive (#9674), present only when `sharedTeardown === "failed"` and at least one substep
   * failure was classified: closed per-substep diagnostics so callers see which teardown surface
   * failed without scraping stderr.
   */
  sharedTeardownFailures?: StopSharedTeardownFailure[];
}

/** What handleStop returns: the pre-existing boolean plus the structured twin. */
export interface StopOutcome {
  /**
   * The exact boolean the stop path returned before summaries existed (!stopFailed).
   * It is NOT the same as summary.ok: 79/80 stops return true here, because the
   * downtime warning that keys on it applies whenever the runtime went down.
   */
  ok: boolean;
  summary: StopSummaryJson;
}

function stopOutcome(record: StopRunRecord, signals: StopRunSignals): StopSummaryJson["outcome"] {
  if (signals.failed) return "failed";
  if (signals.historyOnly) return "history-incomplete";
  if (signals.historyDeferred) {
    // The deferred exit code is a proven claim; anything else means another obligation
    // was sitting in the home, which the exit-code logic already reports as failure.
    return signals.exitCode === STOP_HISTORY_DEFERRED_EXIT_CODE ? "history-deferred" : "failed";
  }
  if (record.proxy === "not-running") return "not-running";
  if (record.proxy === "stopped" || record.proxy === "stopped-orphan") return "stopped";
  return "failed";
}

function stopMessage(record: StopRunRecord, signals: StopRunSignals, outcome: StopSummaryJson["outcome"]): string {
  if (record.proxy === "respawned") return "The proxy was respawned after the stop; it is still running.";
  if (record.proxy === "ownership-refused") return "The proxy refused the stop; it belongs to a different opencodex home.";
  if (record.proxy === "unresolvable-pid") return "A proxy is answering, but its process id could not be resolved, so it was not stopped.";
  if (record.proxy === "stop-failed") return "The proxy process could not be stopped.";
  if (record.service === "failed") return record.serviceStopMessage ?? "The installed service manager did not stop and may respawn the proxy.";
  if (record.service === "state-unknown") return record.serviceStopMessage ?? "The service manager state could not be read.";
  if (record.service === "error") return "Stopping the installed service failed.";
  if (record.inheritedTeardownBlocks) return "An earlier stop left an outstanding shared teardown that could not be confirmed.";
  if (record.sharedTeardown === "failed") {
    const failures = record.sharedTeardownFailures;
    if (failures && failures.length > 0) {
      const detail = failures.map(entry => `${entry.step}: ${entry.reason}`).join(", ");
      return `The shared teardown failed (${detail}); client configuration may still point at the stopped proxy.`;
    }
    return "The shared teardown failed; client configuration may still point at the stopped proxy.";
  }
  if (record.receiptClearFailed) return "The shared teardown finished, but its receipt could not be removed.";
  if (record.sharedTeardown === "refused") return "The shared teardown was refused before it changed anything; it is still owed.";
  if (signals.historyOnly) return "The proxy stopped; Codex history cleanup did not complete.";
  if (outcome === "history-deferred") return "The proxy stopped; the shared teardown was deferred and is still owed.";
  if (outcome === "not-running") return "No proxy was running.";
  if (outcome === "stopped") return "The proxy stopped.";
  return "The stop failed.";
}

/** The additive #7771 fields of a record, omitted when unset (never null). */
export function stopReasonFields(record: Partial<Pick<StopRunRecord, "serviceStopReason" | "portHeldByForeign">>): Pick<StopSummaryJson, "serviceStopReason" | "portHeldByForeign"> {
  return {
    ...(record.serviceStopReason ? { serviceStopReason: record.serviceStopReason } : {}),
    ...(typeof record.portHeldByForeign === "boolean" ? { portHeldByForeign: record.portHeldByForeign } : {}),
  };
}

function stopTeardownSettlement(record: StopRunRecord): StopSettlementTeardown {
  if (record.inheritedTeardownBlocks || record.receiptClearFailed || record.teardownObligationsRemain) return "outstanding";
  if (record.sharedTeardown === "restored" || record.sharedTeardown === "performed-by-proxy") return "certified";
  if (record.sharedTeardown === "refused" || record.sharedTeardown === "failed") return "outstanding";
  return "unknown";
}

/**
 * Settlement evidence from a Windows Part B result. A survivor reads `live` only when Part B
 * identified our listener on the port; a late wrapper alone says nothing about the endpoint.
 */
export function partBSettlementEvidence(result: { outcome: string; listener?: { identity: string } | null }): StopSettlementEvidence {
  const settled = result.outcome === "freed" || result.outcome === "port-held-by-foreign";
  return {
    ownership: "verified",
    manager: settled ? "settled" : result.outcome === "survived" ? "unsettled" : "unknown",
    endpoint: result.outcome === "freed" ? "dead"
      : result.outcome === "port-held-by-foreign" ? "foreign"
        : result.outcome === "survived" && result.listener?.identity === "ours" ? "live" : "unknown",
  };
}

function stopSettlement(record: StopRunRecord): StopSettlement | undefined {
  if (!record.settlementEvidence) return undefined;
  return {
    version: 1,
    ownership: record.settlementEvidence.ownership,
    manager: record.settlementEvidence.manager,
    teardown: stopTeardownSettlement(record),
    endpoint: record.settlementEvidence.endpoint,
  };
}

/** Pure mapper from the recorded run to the wire document. */
export function summarizeStopRun(record: StopRunRecord, signals: StopRunSignals): StopSummaryJson {
  const outcome = stopOutcome(record, signals);
  const settlement = stopSettlement(record);
  const sharedTeardownFailures = record.sharedTeardown === "failed"
    && record.sharedTeardownFailures
    && record.sharedTeardownFailures.length > 0
    ? record.sharedTeardownFailures
    : undefined;
  return {
    schema: STOP_SUMMARY_SCHEMA,
    ok: signals.exitCode === 0,
    outcome,
    exitCode: signals.exitCode,
    runtimeDown: record.proxy === "stopped" || record.proxy === "stopped-orphan" || record.proxy === "not-running",
    service: record.service,
    proxy: record.proxy,
    sharedTeardown: record.sharedTeardown,
    message: stopMessage(record, signals, outcome),
    ...stopReasonFields(record),
    ...(settlement ? { settlement } : {}),
    ...(outcome === "history-incomplete" && typeof record.teardownObligationsRemain === "boolean"
      ? { teardownOutstanding: record.teardownObligationsRemain } : {}),
    ...(sharedTeardownFailures ? { sharedTeardownFailures } : {}),
  };
}

/** Emit the summary as exactly one JSON document on stdout. */
export function printStopSummary(summary: StopSummaryJson, stdout: { log: (s: string) => void } = console): void {
  stdout.log(JSON.stringify(summary));
}
