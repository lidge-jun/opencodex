import type { Locale, TFn, TKey } from "../i18n/shared";
import { formatBytes } from "../format-bytes";

/** The per-send wire record a request log attempt carries (#9434); every field may be absent. */
export interface LogAttemptWire {
  transport?: string;
  pacingWaitMs?: number;
  responseHeadersMs?: number;
  firstEventMs?: number;
  wsReused?: boolean;
  wsFrame?: string;
  wsFallback?: string;
  requestBytes?: number;
  bodyEncoding?: string;
}

const FALLBACK_KEYS: Record<string, TKey> = {
  "upgrade-timeout": "logs.detail.wire.fallback.upgrade-timeout",
  "upgrade-refused": "logs.detail.wire.fallback.upgrade-refused",
  "socket-error": "logs.detail.wire.fallback.socket-error",
  "send-failed": "logs.detail.wire.fallback.send-failed",
  "frame-too-large": "logs.detail.wire.fallback.frame-too-large",
  "session-unavailable": "logs.detail.wire.fallback.session-unavailable",
  "recent-disconnects": "logs.detail.wire.fallback.recent-disconnects",
};
const CODED_BODIES = new Set(["gzip", "zstd", "deflate", "br"]);
/** Protocol names, printed as written in every locale like byte unit symbols. */
const WSS = "WSS";
const HTTPS_SSE = "HTTPS/SSE";

/** A value the page may print: a whole, non-negative count. Anything else reads as unmeasured. */
function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

const ms = (value: number): string => value + "ms";

/** One caption for an attempt's transport, e.g. "WSS · reused socket · incremental frame · 473 B · first event 120ms". */
export function attemptWireSummary(wire: LogAttemptWire | undefined, t: TFn, locale: string): string | null {
  if (!wire) return null;
  const parts: string[] = [];
  const bytes = count(wire.requestBytes);
  if (wire.transport === "wss") {
    parts.push(WSS);
    if (typeof wire.wsReused === "boolean") parts.push(t(wire.wsReused ? "logs.detail.wire.reused" : "logs.detail.wire.fresh"));
    if (wire.wsFrame === "create" || wire.wsFrame === "incremental") parts.push(t(wire.wsFrame === "create" ? "logs.detail.wire.frame.create" : "logs.detail.wire.frame.incremental"));
    if (bytes !== undefined) parts.push(t("logs.detail.wire.frameBytes", { size: formatBytes(bytes, locale as Locale) }));
    const firstEvent = count(wire.firstEventMs);
    if (firstEvent !== undefined) parts.push(t("logs.detail.wire.firstEventAt", { ms: ms(firstEvent) }));
  } else if (wire.transport === "https") {
    parts.push(HTTPS_SSE);
    const fallback = wire.wsFallback !== undefined ? FALLBACK_KEYS[wire.wsFallback] : undefined;
    if (fallback) parts.push(t("logs.detail.wire.fallback", { reason: t(fallback) }));
    if (bytes !== undefined) {
      const size = formatBytes(bytes, locale as Locale);
      parts.push(wire.bodyEncoding && CODED_BODIES.has(wire.bodyEncoding)
        ? t("logs.detail.wire.codedBodyBytes", { size, encoding: wire.bodyEncoding })
        : t("logs.detail.wire.bodyBytes", { size }));
    }
    const headers = count(wire.responseHeadersMs);
    if (headers !== undefined) parts.push(t("logs.detail.wire.headersAt", { ms: ms(headers) }));
  }
  const pacing = count(wire.pacingWaitMs);
  if (pacing !== undefined) parts.push(t("logs.detail.wire.pacingAt", { ms: ms(pacing) }));
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface RequestTimingRow { key: string; label: string; value: string }

/**
 * The request-level timing rows, read from the last attempt that recorded a send. A row written
 * before these measurements existed gets none; once any is present, a missing one reads unavailable.
 */
export function requestTimingRows(
  detail: { requestBody?: { receiveMs?: number }; attempts?: ReadonlyArray<{ ordinal: number; wire?: LogAttemptWire }> },
  t: TFn,
): RequestTimingRow[] {
  const served = detail.attempts?.filter(attempt => attempt.wire).toSorted((a, b) => b.ordinal - a.ordinal)[0]?.wire;
  const receiveMs = count(detail.requestBody?.receiveMs);
  if (!served && receiveMs === undefined) return [];
  const value = (measured: unknown): string => {
    const valid = count(measured);
    return valid === undefined ? t("logs.detail.wire.unavailable") : ms(valid);
  };
  const upstream: RequestTimingRow = served?.transport === "wss"
    ? { key: "first-event", label: t("logs.detail.wire.toFirstEvent"), value: value(served.firstEventMs) }
    : served?.transport === "https"
      ? { key: "headers", label: t("logs.detail.wire.toHeaders"), value: value(served.responseHeadersMs) }
      : { key: "upstream", label: t("logs.detail.wire.toUpstream"), value: t("logs.detail.wire.unavailable") };
  return [
    { key: "read", label: t("logs.detail.wire.requestRead"), value: value(receiveMs) },
    { key: "pacing", label: t("logs.detail.wire.pacingWait"), value: value(served?.pacingWaitMs) },
    upstream,
  ];
}

