import {
  STOP_HISTORY_DEFERRED_EXIT_CODE,
  STOP_HISTORY_INCOMPLETE_EXIT_CODE,
  STOP_TEARDOWN_HANDED_OVER_EXIT_CODE,
} from "./stop-contract.mjs";

/**
 * May an update replace package files after `ocx stop` returned?
 *
 * Both updaters ask this: `src/update/index.ts` on the Bun path and `bin/ocx.mjs` on the
 * npm path the dashboard uses. It lives here as plain ESM so the Node launcher can import
 * it, and so the two lanes cannot drift into disagreeing about the same situation — which
 * is how #3008 shipped in the first place, with the fix on one side only.
 *
 * Returns `{ proceed, reason }`. The reasons are:
 *
 * - `stop-failed` — a nonzero status other than the history-only code, or a signal kill.
 *   A signal kill carries no evidence the teardown finished, so it is not a maybe.
 * - `runtime-state` — a PID or runtime-port record survived the stop.
 * - `teardown-outstanding` — a shared-teardown obligation survived the stop. That is a
 *   quarantined receipt awaiting a human: the stop itself can succeed (there was nothing
 *   left to stop), so checking only BEFORE the stop let the retry sail straight through
 *   and install over a teardown that never ran.
 * - `proxy-live` — something is still answering as our proxy on the captured endpoint.
 * - `proxy-unknown` — the probe could not answer. Absence of proof is not proof of
 *   absence, and replacing files under a live server leaves it running a mix of old and
 *   new modules.
 * - `ok` / `history-only` — proceed; the second also prints the manifest warning.
 * - `history-deferred` — proceed; the stop is down but restored nothing, because the
 *   Codex history preflight refused first (#4718). The receipts it kept are the ONLY
 *   obligations it left, which the child proved before choosing this status, so
 *   `teardownOutstanding` seeing them is expected rather than disqualifying. Every other
 *   gate still applies: runtime records and a live or unreadable endpoint abort exactly
 *   as they do for a clean stop, because package replacement under a live server is the
 *   danger this function exists to prevent, and a history refusal says nothing about it.
 * - `handed-over` — proceed; the stop is down and kept its receipt on purpose so the
 *   proxy this update restarts can take the routing over without a native gap (#7423).
 *   It is gated exactly like `history-deferred`: the child proved its receipt is the only
 *   obligation, and runtime records or a live or unreadable endpoint still abort.
 */
export function decidePostStopUpdate({ status, hasRuntimeState, liveness, teardownOutstanding = false }) {
  const historyOnly = status === STOP_HISTORY_INCOMPLETE_EXIT_CODE;
  const historyDeferred = status === STOP_HISTORY_DEFERRED_EXIT_CODE;
  const handedOver = status === STOP_TEARDOWN_HANDED_OVER_EXIT_CODE;
  if (status !== 0 && !historyOnly && !historyDeferred && !handedOver) return { proceed: false, reason: "stop-failed" };
  if (hasRuntimeState) return { proceed: false, reason: "runtime-state" };
  if (teardownOutstanding && !historyDeferred && !handedOver) return { proceed: false, reason: "teardown-outstanding" };
  if (liveness === "live") return { proceed: false, reason: "proxy-live" };
  if (liveness !== "dead") return { proceed: false, reason: "proxy-unknown" };
  if (historyDeferred) return { proceed: true, reason: "history-deferred" };
  if (handedOver) return { proceed: true, reason: "handed-over" };
  return { proceed: true, reason: historyOnly ? "history-only" : "ok" };
}

const STOP_OUTCOMES = new Set([
  "stopped", "not-running", "history-incomplete", "history-deferred", "failed", "approval-changed", "manager-still-active",
]);

/**
 * Read the Windows stop settlement from an `ocx stop --json` document (#9273).
 *
 * Older stops, malformed output and status mismatches return null so callers fail closed.
 * Every field is validated here rather than trusted by the recovery decision.
 */
export function readStopSettlement(stdout, status) {
  if (typeof stdout !== "string" || stdout.length === 0 || stdout.length > 8192) return null;
  if (typeof status !== "number" || !Number.isInteger(status)) return null;
  try {
    const report = JSON.parse(stdout);
    if (!report || typeof report !== "object" || Array.isArray(report)) return null;
    if (report.schema !== "ocx-stop/1" || report.exitCode !== status || report.ok !== (status === 0)) return null;
    if (!STOP_OUTCOMES.has(report.outcome)) return null;
    const s = report.settlement;
    if (!s || typeof s !== "object" || Array.isArray(s) || s.version !== 1) return null;
    if (s.ownership !== "verified" && s.ownership !== "unknown") return null;
    if (s.manager !== "settled" && s.manager !== "unsettled" && s.manager !== "unknown") return null;
    if (s.teardown !== "certified" && s.teardown !== "outstanding" && s.teardown !== "unknown") return null;
    if (s.endpoint !== "dead" && s.endpoint !== "live" && s.endpoint !== "foreign" && s.endpoint !== "unknown") return null;
    return {
      version: 1,
      ownership: s.ownership,
      manager: s.manager,
      teardown: s.teardown,
      endpoint: s.endpoint,
    };
  } catch {
    return null;
  }
}

/**
 * Whether a refused pre-update stop may restore its previous service exactly once (#9273).
 *
 * A dead endpoint alone is not permission: the Windows stop must also have certified that
 * ownership is verified, the service manager is settled, shared teardown completed, and the
 * endpoint is dead. Anything uncertain, direct, live or outstanding keeps refusal guidance.
 */
export function canRecoverServiceAfterStop(decision, liveness, settlement, serviceInstalled, teardownOutstanding) {
  if (teardownOutstanding !== false) return false;
  if (serviceInstalled !== true || liveness !== "dead") return false;
  if (!decision || decision.proceed !== false) return false;
  if (decision.reason !== "stop-failed" && decision.reason !== "runtime-state") return false;
  if (!settlement || settlement.version !== 1) return false;
  return settlement.ownership === "verified"
    && settlement.manager === "settled"
    && settlement.teardown === "certified"
    && settlement.endpoint === "dead";
}

/**
 * What to tell someone whose pre-update stop failed after the proxy stopped answering (#9273).
 *
 * Without certified settlement both updaters refuse and restart nothing. A dead endpoint does
 * not prove the teardown finished, and a service manager can still start the proxy again on its
 * own (the Windows wrapper retries, and the scheduled task restarts on failure), so an automatic
 * restart could race it. The proxy is down, though, and Codex can still be routed to it, so the
 * message says so and names both ways out. Only for a stop that failed (`stop-failed` or
 * `runtime-state`) whose endpoint the post-stop probe proved dead; an unknown endpoint keeps the
 * existing message.
 */
export function stoppedProxyGuidance({ hostname, port, serviceInstalled }) {
  const serve = serviceInstalled ? "'ocx service restart'" : "'ocx start'";
  return `The proxy on ${hostname}:${port} is no longer answering, and Codex may still be routed to it. `
    + `Run ${serve} to serve again, or 'ocx stop' to return Codex to its native setup; then check 'ocx status' and retry the update.`;
}

/** Whether a refused post-stop decision gets {@link stoppedProxyGuidance}. */
export function stopFailedWithProxyDown(decision, liveness) {
  return (decision.reason === "stop-failed" || decision.reason === "runtime-state") && liveness === "dead";
}
