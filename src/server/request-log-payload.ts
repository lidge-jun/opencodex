import { existsSync, readFileSync } from "node:fs";
import type { ResponsesTerminalStatus } from "../bridge";
import { readCodexCatalogPath } from "../codex/catalog";
import { CODEX_CONFIG_PATH, readRootTomlString } from "../codex/paths";
import { httpStatusFromTerminalError as httpStatusFromClassifiedTerminalError, upstreamErrorMessageFromPayload } from "../lib/errors";
import type { OcxUsage } from "../types";
import { incompleteReasonDetail } from "./request-log-failure-detail";
import { captureUpstreamTerminalDiagnostics, guardedRowCopy, type UpstreamErrorPayload } from "./request-log-terminal-status";
import type { RequestLogContext } from "./request-log";

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Usage a failed Responses terminal reported, from the event or its response object. */
export function failedTerminalUsage(payload: unknown): OcxUsage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const source = "response" in payload ? payload.response : payload;
  return source && typeof source === "object" && "usage" in source ? usageFromResponsesPayload(source.usage) : undefined;
}

export function usageFromResponsesPayload(usage: unknown): OcxUsage | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const raw = usage as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown; cache_write_1h_tokens?: unknown };
    output_tokens_details?: { reasoning_tokens?: unknown };
    total_tokens?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
    completion_tokens_details?: { reasoning_tokens?: unknown };
  };
  if (isTokenCount(raw.input_tokens) && isTokenCount(raw.output_tokens)
    && Number.isSafeInteger(raw.input_tokens + raw.output_tokens)) {
    return {
      inputTokens: raw.input_tokens,
      outputTokens: raw.output_tokens,
      ...(isTokenCount(raw.total_tokens) ? { totalTokens: raw.total_tokens } : {}),
      ...(isTokenCount(raw.input_tokens_details?.cached_tokens)
        ? {
            cachedInputTokens: raw.input_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.input_tokens_details.cached_tokens,
          }
        : {}),
      ...(isTokenCount(raw.input_tokens_details?.cache_write_tokens)
        ? { cacheCreationInputTokens: raw.input_tokens_details.cache_write_tokens }
        : {}),
      ...(isTokenCount(raw.input_tokens_details?.cache_write_1h_tokens)
        ? { cacheCreation1hInputTokens: raw.input_tokens_details.cache_write_1h_tokens }
        : {}),
      ...(isTokenCount(raw.output_tokens_details?.reasoning_tokens)
        ? { reasoningOutputTokens: raw.output_tokens_details.reasoning_tokens }
        : {}),
    };
  }
  if (isTokenCount(raw.prompt_tokens) && isTokenCount(raw.completion_tokens)
    && Number.isSafeInteger(raw.prompt_tokens + raw.completion_tokens)) {
    return {
      inputTokens: raw.prompt_tokens,
      outputTokens: raw.completion_tokens,
      ...(isTokenCount(raw.total_tokens) ? { totalTokens: raw.total_tokens } : {}),
      ...(isTokenCount(raw.prompt_tokens_details?.cached_tokens)
        ? {
            cachedInputTokens: raw.prompt_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.prompt_tokens_details.cached_tokens,
          }
        : {}),
      ...(isTokenCount(raw.prompt_tokens_details?.cache_write_tokens)
        ? { cacheCreationInputTokens: raw.prompt_tokens_details.cache_write_tokens }
        : {}),
      ...(isTokenCount(raw.completion_tokens_details?.reasoning_tokens)
        ? { reasoningOutputTokens: raw.completion_tokens_details.reasoning_tokens }
        : {}),
    };
  }
  return undefined;
}

/**
 * Standalone image relays can observe only a total token count. Keep this separate from
 * `usageFromResponsesPayload` so non-image wires retain their input/output requirement, and never
 * fabricate zero input/output counters for a total-only observation.
 */
export function totalOnlyTokensFromResponsesPayload(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const raw = usage as Record<string, unknown>;
  if ("input_tokens" in raw || "output_tokens" in raw
    || "prompt_tokens" in raw || "completion_tokens" in raw) return undefined;
  return isTokenCount(raw.total_tokens) ? raw.total_tokens : undefined;
}

/**
 * Mark a refusal this proxy synthesized locally. Sets origin to `synthetic` and a
 * distinct local reason so the request log cannot be read as an upstream overload.
 */
// Typed by the two fields it writes rather than by the whole context: the durable-spend tracker
// has to mark a row from a narrow view of it, and widening that view to the full context there
// would pull the entire log shape into a module that touches two of its fields.
export function markLocalRequestLogRefusal(
  logCtx: Pick<RequestLogContext, "localTerminalReason" | "terminalSource">,
  reason: string,
): void {
  logCtx.localTerminalReason = reason;
  logCtx.terminalSource = "synthetic";
}

export function readConfiguredCodexServiceTier(): string | undefined {
  try {
    if (!existsSync(CODEX_CONFIG_PATH)) return undefined;
    return readRootTomlString(readFileSync(CODEX_CONFIG_PATH, "utf-8"), "service_tier") ?? undefined;
  } catch {
    return undefined;
  }
}

export function catalogModelSupportsServiceTier(modelId: string, serviceTier: string | undefined): boolean | undefined {
  if (!serviceTier) return undefined;
  const requestTier = serviceTier.trim().toLowerCase() === "fast" ? "priority" : serviceTier.trim();
  try {
    const catalogPath = readCodexCatalogPath();
    if (!existsSync(catalogPath)) return undefined;
    const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as { models?: unknown };
    const models = Array.isArray(catalog.models) ? catalog.models : [];
    const entry = models.find(model => {
      if (!model || typeof model !== "object") return false;
      return (model as { slug?: unknown; id?: unknown }).slug === modelId
        || (model as { slug?: unknown; id?: unknown }).id === modelId;
    });
    if (!entry || typeof entry !== "object") return undefined;
    const tiers = (entry as { service_tiers?: unknown }).service_tiers;
    return Array.isArray(tiers) && tiers.some(tier => (
      tier && typeof tier === "object" && (tier as { id?: unknown }).id === requestTier
    ));
  } catch {
    return undefined;
  }
}

/**
 * Capture the upstream error reason into the request log context. Codex/consumer surfaces only
 * see an HTTP-mapped error code (502 → upstream_server_error); the granular reason lives inside
 * a `response.failed` SSE payload's `error.message` (the adapter's redacted upstream message) or
 * a non-streaming JSON error body. We keep the FIRST non-empty reason (the original failure) and
 * run it through redactSecretString so secrets never reach /api/logs. Pure; safe on any text.
 */
export function captureUpstreamError(logCtx: RequestLogContext, text: string | null): void {
  if (!text) return;
  let parsed: unknown | undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* retain the raw malformed payload for the bounded fallback below */
  }
  captureUpstreamErrorParsed(logCtx, text, parsed);
}

export function captureUpstreamErrorParsed(
  logCtx: RequestLogContext,
  text: string,
  parsed: unknown | undefined, untypedSse = false,
): void {
  if (parsed !== undefined && parsed !== null) {
    const json = parsed as UpstreamErrorPayload;
    if (!captureUpstreamTerminalDiagnostics(logCtx, json, untypedSse)) return;
    const reason = json?.response?.incomplete_details?.reason;
    if (json.type === "response.incomplete"
      && logCtx.terminalIncompleteReason === undefined
      && typeof reason === "string"
      && reason.trim()) {
      logCtx.terminalIncompleteReason = reason.trim();
    }
    if (logCtx.upstreamError) return;
    const message = upstreamErrorMessageFromPayload(parsed);
    if (typeof message === "string" && message.trim()) {
      logCtx.upstreamError = guardedRowCopy(logCtx, message);
      return;
    }
    // No human-readable error message: fall back to the structured incomplete reason emitted by
    // the bridge on a stall-timeout or adapter EOF (response.incomplete). Maps the raw reason to a
    // reader-facing label so a generic 502 in /api/logs explains WHY the turn ended, not just the
    // mapped HTTP code.
    if (typeof reason === "string" && reason.trim()) {
      const incomplete = incompleteReasonDetail(reason.trim()); // A known reason also gets a closed row detail.
      logCtx.upstreamError = guardedRowCopy(logCtx, incomplete.text);
      if (incomplete.detail) logCtx.failureDetail = incomplete.detail;
    }
    return;
  }
  if (logCtx.upstreamError) return;
  const trimmed = text.trim();
  if (trimmed) {
    logCtx.upstreamError = guardedRowCopy(logCtx, trimmed);
  }
}

/** Map a terminal Responses error object to the HTTP status we record in /api/logs. */
export function httpStatusFromTerminalError(error: {
  type?: string;
  code?: string | null;
  message?: string;
} | undefined): number {
  return httpStatusFromClassifiedTerminalError(error);
}

export function httpStatusForTerminalStatus(status: ResponsesTerminalStatus): number {
  return status === "completed" ? 200 : 502;
}
