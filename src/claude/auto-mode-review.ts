import { DANGEROUS_TOOL_USE_BETA } from "../adapters/anthropic/beta-body-pairs";
import { addProtocolEntryReason } from "../protocols/trace";

/** Response header naming a route that will not return an Auto mode review verdict. */
export const AUTO_MODE_REVIEW_HEADER = "x-opencodex-auto-mode-review";
export const AUTO_MODE_REVIEW_UNAVAILABLE = "unavailable";

/** The lane that declined to forward the review, named in the one-time proxy log line. */
export type AutoModeReviewLane = "translated" | "native";

export function requestsAutoModeReview(betaHeader: string | null | undefined, body: unknown): boolean {
  if (body !== null && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "safeguards")) return true;
  return (betaHeader ?? "").split(",").some(beta => beta.trim().toLowerCase() === DANGEROUS_TOOL_USE_BETA);
}

const unavailable = new WeakSet<object>();
const warnedLanes = new Set<AutoModeReviewLane>();

/**
 * Record that this request's review cannot be performed: a protocol trace reason, the response
 * header, and one proxy log line per lane per process. The log never names the caller's model.
 */
export function reportAutoModeReviewUnavailable(
  logCtx: object,
  lane: AutoModeReviewLane,
  warn: (line: string) => void = console.warn,
): void {
  unavailable.add(logCtx);
  addProtocolEntryReason(logCtx, "auto-mode-review-unavailable");
  if (warnedLanes.has(lane)) return;
  warnedLanes.add(lane);
  warn(`[claude] auto-mode-review=unavailable lane=${lane}: Auto mode server review was requested, but this route `
    + "does not forward `safeguards` (first-party Anthropic only), so no safeguard_results verdict is returned and "
    + "the client reports no_verdict (server_no_result). Select a first-party Anthropic route for server review, or "
    + "set inferenceGatewayAutoModeServerChecks to false in the Claude Desktop gateway profile to use Claude Code's built-in check.");
}

export function withAutoModeReviewHeader(response: Response, logCtx: object): Response {
  if (!unavailable.has(logCtx)) return response;
  try {
    response.headers.set(AUTO_MODE_REVIEW_HEADER, AUTO_MODE_REVIEW_UNAVAILABLE);
  } catch {
    /* immutable headers: the trace reason and the proxy log still report it */
  }
  return response;
}

export function resetAutoModeReviewWarningsForTest(): void {
  warnedLanes.clear();
}
