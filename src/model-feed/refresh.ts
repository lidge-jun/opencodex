import { readBoundedResponseBytes } from "../lib/bounded-body";
import type { MinisignKey } from "../update/minisign.mjs";
import { MODEL_FEED_TRUSTED_KEYS } from "./envelope";
import {
  acceptModelFeedEnvelope,
  currentModelFeed,
  MODEL_FEED_ENVELOPE_MAX_BYTES,
  modelFeedRefreshState,
  setModelFeedCheckState,
  type ModelFeedConfig,
  type ModelFeedErrorCode,
} from "./reader";
import { getConfigDir } from "../config/paths";

export const MODEL_FEED_URL = "https://github.com/lidge-jun/opencodex/releases/download/model-feed/model-feed.json";
export const MODEL_FEED_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
export const MODEL_FEED_FAILURE_BACKOFF_MS = 60 * 1000;
export const MODEL_FEED_MAX_REDIRECTS = 3;
export const MODEL_FEED_REDIRECT_HOSTS: readonly string[] = Object.freeze([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);

type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
interface Flight {
  promise: Promise<ModelFeedRefreshResult>;
}

export interface ModelFeedRefreshOptions {
  readonly config?: ModelFeedConfig;
  readonly configDir?: string;
  readonly trustedKeys?: readonly MinisignKey[];
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  readonly fetchImpl?: FetchImpl;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Test-only URL override; production always uses MODEL_FEED_URL. */
  readonly url?: string;
}

export type ModelFeedRefreshResult =
  | { readonly status: "updated"; readonly revision: number }
  | { readonly status: "not-modified"; readonly revision: number }
  | { readonly status: "skipped"; readonly reason: "rate-limited" | "backoff" }
  | { readonly status: "off" | "no-key" | "stopped" | "failed"; readonly error?: ModelFeedErrorCode };

const flights = new Map<string, Flight>();

function allowedUrl(raw: string, initial: boolean): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  if (initial) return url.href === MODEL_FEED_URL;
  return MODEL_FEED_REDIRECT_HOSTS.includes(host);
}

function stopped(options: ModelFeedRefreshOptions, controller: AbortController): boolean {
  if (options.isCurrent && !options.isCurrent()) return true;
  if (options.signal?.aborted) return true;
  if (controller.signal.aborted && options.signal?.aborted) return true;
  return false;
}

function failure(
  configDir: string,
  error: ModelFeedErrorCode,
  options: ModelFeedRefreshOptions,
  controller?: AbortController,
): ModelFeedRefreshResult {
  if (controller && stopped(options, controller)) return { status: "stopped" };
  setModelFeedCheckState(configDir, { error });
  return { status: "failed", error };
}

async function runRefresh(options: ModelFeedRefreshOptions): Promise<ModelFeedRefreshResult> {
  const configDir = options.configDir ?? getConfigDir();
  const keys = options.trustedKeys ?? MODEL_FEED_TRUSTED_KEYS;
  if (options.config?.enabled === false) return { status: "off" };
  if (keys.length === 0) return { status: "no-key" };
  const now = options.now ?? Date.now;
  const at = now();
  const state = modelFeedRefreshState(configDir);
  if (state.lastSuccessfulCheck !== null && at - state.lastSuccessfulCheck < MODEL_FEED_REFRESH_INTERVAL_MS) {
    return { status: "skipped", reason: "rate-limited" };
  }
  if (state.lastError !== null && state.lastAttemptAt !== null && at - state.lastAttemptAt < Math.min(MODEL_FEED_REFRESH_INTERVAL_MS, MODEL_FEED_FAILURE_BACKOFF_MS * 2 ** Math.max(0, state.consecutiveFailures - 1))) {
    return { status: "skipped", reason: "backoff" };
  }
  setModelFeedCheckState(configDir, { attemptedAt: at });
  const isCurrent = options.isCurrent ?? (() => true);
  if (!isCurrent() || options.signal?.aborted) return { status: "stopped" };
  const fetchImpl = options.fetchImpl ?? (process.env.NODE_ENV === "test" ? null : fetch);
  if (!fetchImpl) return failure(configDir, "fetch-unavailable", options);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Model feed request timed out", "TimeoutError")), timeoutMs);
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    let current = options.url ?? MODEL_FEED_URL;
    const seen = new Set<string>();
    let redirects = 0;
    const memory = currentModelFeed(configDir, keys, undefined);
    const requestHeaders = new Headers({ accept: "application/json" });
    if (memory && state.etag) requestHeaders.set("if-none-match", state.etag);
    for (;;) {
      if (seen.has(current)) return failure(configDir, "redirect_loop", options, controller);
      seen.add(current);
      if (!allowedUrl(current, redirects === 0)) return failure(configDir, redirects === 0 ? "url_refused" : "redirect_refused", options, controller);
      let response: Response;
      try {
        response = await fetchImpl(current, { redirect: "manual", signal: controller.signal, credentials: "omit", headers: requestHeaders });
      } catch {
        return failure(configDir, controller.signal.aborted ? "timeout" : "http-status", options, controller);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location || ++redirects > MODEL_FEED_MAX_REDIRECTS) return failure(configDir, "redirect_loop", options, controller);
        try { current = new URL(location, current).href; } catch { return failure(configDir, "redirect_refused", options, controller); }
        continue;
      }
      if (response.status === 304) {
        response.body?.cancel().catch(() => undefined);
        if (!memory) return failure(configDir, "unexpected_not_modified", options, controller);
        if (!isCurrent() || options.signal?.aborted) return { status: "stopped" };
        setModelFeedCheckState(configDir, { successfulAt: at, error: null });
        return { status: "not-modified", revision: memory.revision };
      }
      if (response.status !== 200) {
        response.body?.cancel().catch(() => undefined);
        return failure(configDir, "http-status", options, controller);
      }
      const body = await readBoundedResponseBytes(response, {
        maxBytes: MODEL_FEED_ENVELOPE_MAX_BYTES,
        signal: controller.signal,
        inactivityTimeoutMs: timeoutMs,
      });
      if (body.oversized) return failure(configDir, "oversize", options, controller);
      if (!isCurrent() || options.signal?.aborted) return { status: "stopped" };
      const accepted = acceptModelFeedEnvelope(body.bytes, { configDir, trustedKeys: keys });
      if (!accepted.ok) return failure(configDir, accepted.error, options, controller);
      if (!isCurrent() || options.signal?.aborted) return { status: "stopped" };
      setModelFeedCheckState(configDir, { successfulAt: at, error: null, etag: response.headers.get("etag") });
      return { status: accepted.changed ? "updated" : "not-modified", revision: accepted.feed.revision };
    }
  } catch (error) {
    if (stopped(options, controller)) return { status: "stopped" };
    return failure(configDir, error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "http-status", options, controller);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

/** Download and publish at most one verified feed for a config directory at a time. */
export function refreshModelFeed(options: ModelFeedRefreshOptions = {}): Promise<ModelFeedRefreshResult> {
  const configDir = options.configDir ?? getConfigDir();
  const existing = flights.get(configDir);
  if (existing) return existing.promise;
  const promise: Promise<ModelFeedRefreshResult> = runRefresh(options).catch(() => ({ status: "failed", error: "http-status" as const }));
  flights.set(configDir, { promise });
  void promise.finally(() => {
    if (flights.get(configDir)?.promise === promise) flights.delete(configDir);
  });
  return promise;
}
