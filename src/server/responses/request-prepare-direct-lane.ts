import type { HandleResponsesOptions } from "./core-options";
import type { PolicyRequestEvidence } from "../../routing/evaluator";
import type { RequestLogContext } from "../request-log";
import type { RouteResult } from "../../router";
import type { OcxParsedRequest } from "../../types";
import { markProtocolEntry, protocolMarkFeatures } from "../../protocols/trace";
import { isAntigravityRoute } from "../antigravity-direct-eligibility";
import { evidenceFromBody } from "../../routing/request-evidence";

/** The Antigravity direct lane's exit path. */

/** Policy-routing evidence. The direct lane's settings-only body has no conversation to scan. */
export function routeEvidence(options: Pick<HandleResponsesOptions, "directRequest">, parsed: OcxParsedRequest): PolicyRequestEvidence {
  return options.directRequest?.evidence ?? evidenceFromBody(parsed._rawBody);
}

export function restoreDirectRequestConversation(options: HandleResponsesOptions, body: unknown, logCtx: RequestLogContext): void {
  const direct = options.directRequest;
  if (!direct) return;
  options.directRequest = undefined;
  if (body && typeof body === "object" && !Array.isArray(body)) Object.assign(body, direct.bridgeConversation());
  if (options.clientEncoder) options.clientEncoder = { ...options.clientEncoder, requestLane: "bridge" };
  markProtocolEntry(logCtx, {
    inbound: direct.protocol,
    lane: "bridge",
    reasonCodes: ["not-migrated"],
    features: protocolMarkFeatures(logCtx) ?? [],
  });
}

export function leaveDirectLaneIfRerouted(
  options: HandleResponsesOptions,
  route: Pick<RouteResult, "providerName" | "modelId" | "provider">,
  parsed: OcxParsedRequest,
  logCtx: RequestLogContext,
): void {
  const direct = options.directRequest;
  if (!direct) return;
  if (route.providerName === direct.providerName && route.modelId === direct.modelId && isAntigravityRoute(route)) return;
  restoreDirectRequestConversation(options, parsed._rawBody, logCtx);
}
