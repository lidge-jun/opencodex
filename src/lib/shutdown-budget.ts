import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  LAUNCHD_EXIT_TIMEOUT_MARGIN_MS,
  LAUNCHD_EXIT_TIMEOUT_MIN_SECONDS,
  PROXY_STOP_EXIT_GRACE_MS,
} from "../update/stop-contract.mjs";

export { DEFAULT_SHUTDOWN_TIMEOUT_MS, PROXY_STOP_EXIT_GRACE_MS };

/** Leave one second of the controller's grace for listener teardown and process exit. */
export const OPTIONAL_SHUTDOWN_GRACE_MS = PROXY_STOP_EXIT_GRACE_MS - 1_000;

export const MAX_SHUTDOWN_TIMEOUT_MS = 300_000;

export function resolveShutdownTimeoutMs(configured?: number): number {
  if (typeof configured !== "number" || !Number.isFinite(configured) || configured < 0) {
    return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }
  return Math.min(Math.floor(configured), MAX_SHUTDOWN_TIMEOUT_MS);
}

export function stopExitWaitMs(drainMs?: number): number {
  return resolveShutdownTimeoutMs(drainMs) + PROXY_STOP_EXIT_GRACE_MS;
}

export function parseServerShutdownBudgetMs(body: unknown): number | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body) || !("shutdownBudgetMs" in body)) return undefined;
  const value = (body as { shutdownBudgetMs?: unknown }).shutdownBudgetMs;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_SHUTDOWN_TIMEOUT_MS) return undefined;
  return Math.floor(value);
}

export function launchdExitTimeoutSeconds(drainMs?: number): number {
  return Math.max(
    LAUNCHD_EXIT_TIMEOUT_MIN_SECONDS,
    Math.ceil((stopExitWaitMs(drainMs) + LAUNCHD_EXIT_TIMEOUT_MARGIN_MS) / 1000),
  );
}
