import { cancelBodyOnAbort, signalWithTimeout } from "../lib/abort";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { sidecarEnter } from "../lib/sidecar-tracker";
import { runOutsideTurnReplay } from "../lib/turn-replay-gate";
import type { SidecarOutcome } from "./executor";
import { safePrefix } from "./format-result";
import { MAX_SIDECAR_RESPONSE_BYTES } from "./parse";
import { appendSafeWebSearchSource } from "./sources";

const RESULT_LIMIT = 5;

export function contextDevKey(): string | undefined {
  const key = process.env.CONTEXT_DEV_API_KEY;
  return key && /^[!-~]+$/.test(key) ? key : undefined;
}

function failure(reason: string): SidecarOutcome {
  return { text: "", sources: [], error: `Context.dev search: ${reason}` };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(payload: unknown, key: string): SidecarOutcome {
  if (!record(payload) || !Array.isArray(payload.results)) return failure("invalid response");
  const sources: SidecarOutcome["sources"] = [];
  const lines: string[] = [];
  for (const item of payload.results) {
    if (!record(item)) continue;
    if ([item.url, item.title, item.description].some(field => typeof field === "string" && field.includes(key))) continue;
    if (!appendSafeWebSearchSource(sources, item)) continue;
    const source = sources[sources.length - 1]!;
    const excerpt = typeof item.description === "string" ? safePrefix(item.description.trim(), 1000) : "";
    const date = typeof item.published_at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(item.published_at)
      ? ` (${item.published_at.slice(0, 10)})` : "";
    lines.push(`- ${source.title ?? source.url}${date}: ${excerpt || "(no excerpt)"} [${source.url}]`);
    if (sources.length === RESULT_LIMIT) break;
  }
  return lines.length ? { text: "Search results:\n" + lines.join("\n"), sources } : failure("no usable results");
}

function httpFailure(status: number, payload: unknown, headers: Headers): SidecarOutcome {
  const code = record(payload) ? payload.error_code : undefined;
  if (status === 401) return failure("credential rejected");
  if (status === 402) return failure("insufficient credits");
  if (status === 403 && code === "ACCESS_POLICY_DENIED") return failure("access policy denied the request");
  if (status === 403 && code === "INSUFFICIENT_PERMISSIONS") return failure("key requires data:execute");
  if (status === 408 || status === 504) return failure("request timed out");
  if (status === 429 && code === "KEYLESS_LIMIT_REACHED") return failure("keyless quota exhausted until 00:00 UTC");
  if (status === 429 && (headers.get("X-Should-Retry") === "false" || (record(payload) && payload.should_retry === false))) {
    return failure("quota exhausted; automatic retry is unavailable");
  }
  const retryAfter = headers.get("Retry-After");
  if (status === 429 && retryAfter && /^\d{1,6}$/.test(retryAfter)) {
    return failure(`rate limited; wait at least ${Number(retryAfter)} seconds`);
  }
  return failure(`upstream returned HTTP ${status}`);
}

async function search(query: string, key: string, timeoutMs: number, parent?: AbortSignal): Promise<SidecarOutcome> {
  if (!key || /[^\x21-\x7e]/.test(key)) return failure("a valid API key is required");
  if (!query.trim() || query.length > 500) return failure("query must contain 1 to 500 characters");
  if (query.includes(key)) return failure("query contains the service credential");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) return failure("invalid timeout");
  const deadline = signalWithTimeout(timeoutMs, parent);
  const exit = sidecarEnter("web-search");
  try {
    deadline.signal.throwIfAborted();
    const response = await fetch("https://api.context.dev/v1/search", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query, limit: RESULT_LIMIT, index: { id: "web" } }),
      redirect: "manual", signal: deadline.signal,
    });
    const detach = cancelBodyOnAbort(response.body, deadline.signal);
    try {
      const body = await readBoundedResponseBytes(response, { signal: deadline.signal, maxBytes: MAX_SIDECAR_RESPONSE_BYTES });
      deadline.signal.throwIfAborted();
      if (body.oversized) return failure("response exceeded byte bound");
      const text = new TextDecoder().decode(body.bytes);
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { payload = undefined; }
      if (!response.ok) return httpFailure(response.status, payload, response.headers);
      return digest(payload, key);
    } finally {
      detach();
    }
  } catch {
    if (parent?.aborted) return failure("request canceled");
    return failure(deadline.signal.aborted ? "request timed out" : "network or response read failure");
  } finally {
    exit();
    deadline.cleanup();
  }
}

export function runContextDevWebSearch(query: string, key: string, timeoutMs: number, signal?: AbortSignal): Promise<SidecarOutcome> {
  return runOutsideTurnReplay(() => search(query, key, timeoutMs, signal));
}
