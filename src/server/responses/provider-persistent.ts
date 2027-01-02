import { PERSISTENT_DEFAULT_EFFORT, resolveProviderPersistent, sameGrant, smallestOutput, type ProviderPersistentPolicy } from "../../config/provider-persistent";
import { hasProxyMode } from "../../config/provider-persistent-prompt";
import { routedSlug } from "../../providers/slug-codec";
import { isPersistentReasoningEffort } from "../../reasoning-effort";
import { holdsManagedHistory } from "../../responses/anthropic-replay-binding";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { isAdmissionCurrent } from "../auth-cors";
import { effortCapAllows } from "../effort-policy";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import type { ResponsesRequestContext } from "./core-options";
import { requestTurnMetadata, type SessionProvenance } from "./hard-lock-session-provenance";
import { admitSelection, bindCaller, identifyRequest, isDirectTurn, type ManagedRequest } from "./provider-persistent-admission";
import { persistentKeylessOwner } from "./provider-persistent-authority";
import { budgetIndex } from "./provider-persistent-clock";
import { isSummaryRequest, isUserTrigger } from "./provider-persistent-context";
import { advanceHistory, type ClientStep, matchLiveTurn, openTurn, readUserInput, refuseHistory } from "./provider-persistent-continuity";
import { restoreCheckpoints } from "./provider-persistent-history";
import { dropProxyMode, fromSubagent, hasGrantEntry, hasNativePersistent, selectedRow, selectsNativePersistent } from "./provider-persistent-request";
import { ReviewDelivery } from "./provider-persistent-steer";
import { PersistentStep } from "./provider-persistent-step";
import type { SummaryReplay } from "./provider-persistent-summary";
import { denied, digest, finishTurn, foreignRoot, overdue, processStarted, record, ROOT_TTL, releaseAbandoned, roots, startSweeping, turns } from "./provider-persistent-turns";

export function restoreProviderHistory(ctx: ResponsesRequestContext, parsed: OcxParsedRequest, route: RouteResult): Response | undefined {
  if (!parsed._providerContinuationOwner && route.provider.modelPersistent && Object.hasOwn(route.provider.modelPersistent, route.modelId)) {
    parsed._providerContinuationOwner = persistentKeylessOwner(route.providerName, route.provider, route.modelId);
  }
  const active = ctx.options.providerPersistent?.turn;
  const caller = active?.caller ?? ctx.options.providerHistoryCaller;
  if ((caller || parsed._anthropicReasoningReplay && holdsManagedHistory(parsed)) && !restoreCheckpoints(parsed, caller, active?.history)) {
    return denied(ctx, "the verification history changed. Continue in a fork of this thread, or start a new one");
  }
  return undefined;
}

export const bindManagedTurn = (ctx: ResponsesRequestContext, route: RouteResult, parsed: OcxParsedRequest) =>
  ctx.options.providerPersistent?.bind(ctx, route, parsed);

export function closeUndelivered({ providerPersistent: step }: ResponsesRequestContext["options"]): void {
  if (step && !step.streaming) step.close();
}

/** /compact can replace the model and has no streaming turn contract, so refuse it first. */
export function persistentCompactRefusal(ctx: Pick<ResponsesRequestContext, "req" | "config" | "logCtx">, body: unknown) {
  if (!record(body)) return;
  const header = requestTurnMetadata({}, ctx.req.headers) ?? undefined;
  const frame = requestTurnMetadata(body, ctx.req.headers, "websocket") ?? undefined;
  if (roots.size && (foreignRoot(header, undefined) || foreignRoot(frame, undefined) || foreignRoot(
    record(body.client_metadata) ? body.client_metadata : undefined, undefined))) {
    return denied(ctx, "legacy compact cannot reuse a Persistent turn");
  }
  const reasoning = record(body.reasoning) ? body.reasoning : undefined;
  const native = hasNativePersistent(body, reasoning);
  const selected = header?.reasoning_effort === "persistent" || frame?.reasoning_effort === "persistent";
  const wire = isPersistentReasoningEffort(reasoning?.effort);
  if (!native && !selected && !wire) return;
  if (fromSubagent(ctx.req.headers, header, frame)) {
    dropProxyMode(body);
    return;
  }
  const { provider, model } = selectedRow(ctx.config, body.model);
  if (hasGrantEntry(provider, model) || hasProxyMode(body.input) && (wire || !selectsNativePersistent(body.model, provider, model))) {
    return denied(ctx, "OpenCodex Persistent summaries require the streaming Responses route");
  }
}

function readClientStep(ctx: ResponsesRequestContext, request: ManagedRequest, caller: string | undefined,
  { policy, replay }: { policy?: ManagedRequest["policy"]; replay?: SummaryReplay }): ClientStep | Response {
  const { body, md, key, active, selector, name, model, binding } = request;
  const { input } = body;
  const compact = !!replay || !!active && !!md && isSummaryRequest(body, md, active.window);
  const remote = compact && Array.isArray(input) && input.at(-1)?.type === "compaction_trigger";
  if (!active && typeof md?.turn_trigger === "string" && md.turn_trigger !== "exec" && !isUserTrigger(md.turn_trigger)) {
    return denied(ctx, "this turn did not start with a new user message. Type the request and send it");
  }
  if (!md || !key || !caller || !policy || selector !== routedSlug(name, model) || !Array.isArray(input)
    || !isDirectTurn(ctx.options, request, !!replay?.fixed, compact, remote)) {
    return denied(ctx, "expected a direct root Codex turn with a full, matching history");
  }
  const now = Date.now();
  const started = md.turn_started_at_unix_ms;
  const clock = !replay && typeof started === "number"
    ? budgetIndex(input, request.profile ?? policy, started, !active || active.window.preparing === true) : -1;
  if (typeof started === "number" && now >= started + policy.budgetSeconds * 1000) return overdue(ctx, policy);
  // After a proxy restart this turn would come back with fresh counters.
  if (typeof started !== "number" || !Number.isSafeInteger(started) || started <= processStarted || started > now
    || (!replay && clock < 0)) {
    return denied(ctx, "missing or stale turn budget. Refresh the catalog and start a new turn");
  }
  if (binding && !binding.current()) return denied(ctx, "missing or expired Link binding");
  if (binding && !binding.clientCancellation) return denied(ctx, "the Link Child needs HTTP cancellation support. Update the Child and sync");
  return { ...request, md, key, caller, policy, input, replay, compact, remote, started, now, clock };
}

/** Neither saving a cap nor the dashboard switch advances the config generation, so ask again before each send. */
function grantWatch(config: OcxConfig, name: string, model: string, policy: ProviderPersistentPolicy): () => string | undefined {
  let seen: unknown[] = [];
  return () => {
    if (!effortCapAllows(config, policy.effort)) return "effortCap is now below this turn's effort";
    const provider = config.providers[name];
    const current = [provider, provider?.modelPersistent, provider?.modelPersistent?.[model]];
    if (current.some((part, index) => part !== seen[index])) {
      if (!provider || !sameGrant(resolveProviderPersistent(provider, model, name), policy)) return "Persistent was switched off or changed for this model";
      seen = current;
    }
    return undefined;
  };
}

export function admitProviderPersistent(ctx: ResponsesRequestContext, body: unknown, source?: SessionProvenance): Response | undefined {
  const { req, config, options } = ctx;
  if (!record(body) || (options.inboundWire && options.inboundWire !== "responses")) return;
  const request = identifyRequest(ctx, body, source);
  if (!request || request instanceof Response) return request;
  const caller = bindCaller(ctx, request);
  const selection = admitSelection(ctx, request, caller);
  if (!selection || selection instanceof Response) return selection;
  const client = readClientStep(ctx, request, caller, selection);
  if (client instanceof Response) return client;
  const { active, md, input, policy, replay, compact, binding } = client;
  const live = matchLiveTurn(ctx, client);
  if (live instanceof Response) return live;
  const historyRefusal = refuseHistory(ctx, client, live.restored);
  if (historyRefusal) return historyRefusal;
  const requested = body.max_output_tokens ?? policy.maxOutputTokens;
  if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0) return denied(ctx, "invalid output limit");
  if (requested < smallestOutput(client.provider!, client.model, policy.effort)) return denied(ctx, "max_output_tokens leaves no room for an answer at this turn's effort. Raise it or leave it out");
  const turn = openTurn(ctx, client);
  if (turn instanceof Response) return turn;
  const { steering, textOnly, amended } = readUserInput(turn, client, live);
  advanceHistory(turn, client, live, steering);
  const reviewTask = turn.review && (amended ?? turn.review.root(input, md.turn_id));
  if (turn.review && !reviewTask) {
    finishTurn(turn, "failed");
    return denied(ctx, "cannot verify the complete original task within the review limit");
  }
  if (turn.review?.noTools) body.tool_choice = "none";
  turn.delivery = !compact ? new ReviewDelivery(input, md) : undefined;
  turn.state = "running";
  if (!replay?.fixed) {
    if (!active) {
      releaseAbandoned(turn.thread);
      roots.set(digest([md.turn_id]), client.now + ROOT_TTL);
    }
    turns.set(client.key, turn);
  }
  startSweeping();
  const admission = options.admission;
  const step = new PersistentStep(turn, client.name, client.wire!, client.model, Math.min(policy.maxOutputTokens, requested),
    options.abortSignal ?? req.signal, compact, steering, textOnly, () =>
      isAdmissionCurrent(admission, advisorPlanRootConfig(config)) && (binding?.current() ?? true), replay);
  if (!replay?.fixed) step.grantFailure = grantWatch(config, client.name, client.model, turn.policy);
  step.deliveredSteer = live.replacement;
  step.amended = !!amended && !compact;
  step.task = reviewTask;
  options.providerPersistent = step;
  options.abortSignal = step.signal;
  const { effort: _selected, ...reasoning } = body.reasoning as Record<string, unknown>;
  body.reasoning = policy.effort === PERSISTENT_DEFAULT_EFFORT ? reasoning : { ...reasoning, effort: policy.effort };
  body.max_output_tokens = step.maxTokens;
  return undefined;
}
