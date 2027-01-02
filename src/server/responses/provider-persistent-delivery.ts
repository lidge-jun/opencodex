import { CLIENT_EXECUTED_CALL_TYPE_SET } from "../../responses/client-tool-items";
import type { RouteResult } from "../../router";
import type { OcxParsedRequest } from "../../types";
import type { ResponsesRequestContext } from "./core-options";
import { deliveredRemoteSummary, deliveredToolKinds } from "./provider-persistent-context";
import type { PersistentStep } from "./provider-persistent-step";
import { rememberStandaloneSummary } from "./provider-persistent-summary";
import { recordProviderSummarySource } from "./provider-persistent-turns";

export function settlePersistentDelivery(ctx: Pick<ResponsesRequestContext, "options">, parsed: OcxParsedRequest, route: RouteResult,
  response: Record<string, unknown>, remoteCompaction: boolean): void {
  const { options } = ctx;
  if (options.providerSummarySource && route.routeKind === "explicit-provider" && !route.credentialDomainRewrite) {
    recordProviderSummarySource(ctx, parsed, response);
  }
  if (options.providerPersistent) settleStep(options, options.providerPersistent, response, remoteCompaction);
}

function settleStep(options: ResponsesRequestContext["options"], step: PersistentStep, response: Record<string, unknown>, remoteCompaction: boolean): void {
  const { turn } = step;
  if (remoteCompaction && !deliveredRemoteSummary(turn.window, response.output)) step.close("failed");
  if (step.replay?.phase === "standalone_turn" && response.status === "completed") rememberStandaloneSummary(step.replay);
  const calls = Array.isArray(response.output) && response.output.some(item => CLIENT_EXECUTED_CALL_TYPE_SET.has(item.type));
  if (calls && Array.isArray(response.output)) turn.pendingTools = deliveredToolKinds(response.output);
  else delete turn.pendingTools;
  step.close(response.status !== "completed" ? "failed" : calls || step.compact && !step.summaryOnly ? "tools" : "completed");
  if (turn.state === "tools" || turn.queuedSteer) {
    options.onProviderPersistentPause?.(typeof response.id === "string" ? response.id : "", step.pauseCancellation());
  }
}
