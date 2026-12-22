/**
 * Reading the installed CLI's `ocx stop --json` result for the headless Desktop updater (#8246).
 *
 * The same acceptance the Desktop app applies to its own drain (`desktop/src-tauri/src/runtime_stop.rs`):
 * the `ocx-stop/1` document and the process exit code must agree that this home's runtime is down.
 * Exits 79 and 80 (history cleanup incomplete or deferred) still stopped the runtime; everything
 * else is a failure.
 */

import { STOP_HISTORY_DEFERRED_EXIT_CODE, STOP_HISTORY_INCOMPLETE_EXIT_CODE } from "../update/stop-contract.mjs";

/** The app's Windows drain budget; the CLI receives it as OCX_STOP_DEADLINE_MS. */
export const DRAIN_DEADLINE_MS = 75_000;
export const DRAIN_STOP_DEADLINE_ENV = "OCX_STOP_DEADLINE_MS";

export function parseDrainResult(stdout: string, exitCode: number | null): { ok: boolean; detail?: string } {
  const line = stdout.split(/\r?\n/).map(text => text.trim()).filter(text => text.startsWith("{")).at(-1);
  let summary: Record<string, unknown> | null = null;
  try { summary = line ? JSON.parse(line) as Record<string, unknown> : null; } catch { summary = null; }
  if (!summary || summary.schema !== "ocx-stop/1") {
    return { ok: false, detail: `unreadable stop result (exit ${exitCode ?? "none"})` };
  }
  const proxyDown = summary.proxy === "stopped" || summary.proxy === "stopped-orphan";
  const stopped = exitCode === 0 && summary.ok === true && summary.exitCode === 0 && summary.runtimeDown === true
    && ((summary.outcome === "stopped" && proxyDown) || (summary.outcome === "not-running" && summary.proxy === "not-running"));
  const historyExit = summary.outcome === "history-incomplete" ? STOP_HISTORY_INCOMPLETE_EXIT_CODE
    : summary.outcome === "history-deferred" ? STOP_HISTORY_DEFERRED_EXIT_CODE : null;
  const historyOnly = historyExit !== null && exitCode === historyExit && summary.exitCode === historyExit
    && summary.runtimeDown === true && proxyDown;
  if (stopped || historyOnly) return { ok: true };
  const message = typeof summary.message === "string" ? `: ${summary.message.slice(0, 200)}` : "";
  return { ok: false, detail: `${String(summary.outcome)}/${String(summary.proxy)} exit ${exitCode ?? "none"}${message}` };
}

/**
 * The reason `ocx service restart` gives for not restarting: its first warning or error line,
 * which names the cause, rather than the trailing log path. Bounded; emoji markers dropped.
 */
export function serviceRestartFailureDetail(stderr: string, exitCode: number | null): string {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const marker = /^(?:\u26a0\ufe0f|\u26a0|\u274c)\s*/u;
  const reason = lines.find(line => marker.test(line)) ?? lines.find(line => !/^(?:Log|Diagnostics):/i.test(line));
  const text = reason?.replace(marker, "").slice(0, 400);
  return `exit ${exitCode ?? "none"}${text ? `: ${text}` : ""}`;
}
