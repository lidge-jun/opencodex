import type { RequestLogContext } from "./request-log";

export function recordGenerationEvent(logCtx: RequestLogContext, type: unknown, now = Date.now()): void {
  if (typeof type !== "string" || !Number.isFinite(now)) return;
  if (type === "content_block_start" || type === "response.output_item.added") {
    logCtx.generationStartedAt ??= now;
  } else if (type === "content_block_delta" || (type.startsWith("response.") && type.endsWith(".delta"))) {
    recordGenerationOutput(logCtx, now);
  }
}

/** Mark the receipt of a generated delta after the protocol-specific decoder recognizes it. */
export function recordGenerationOutput(logCtx: RequestLogContext, now = Date.now()): void {
  logCtx.generationStartedAt ??= now;
  logCtx.lastOutputAt = now;
}

/** Request-relative `genStartMs` / `lastOutputMs`, present only when both ends were observed. */
export function generationWindowFields(
  logCtx: Pick<RequestLogContext, "generationStartedAt" | "lastOutputAt">,
  requestStartedAt: number,
): { genStartMs?: number; lastOutputMs?: number } {
  const startedAt = logCtx.generationStartedAt;
  const lastAt = logCtx.lastOutputAt;
  if (startedAt === undefined || lastAt === undefined || !Number.isFinite(requestStartedAt)) return {};
  return {
    genStartMs: Math.max(0, startedAt - requestStartedAt),
    lastOutputMs: Math.max(0, lastAt - requestStartedAt),
  };
}
