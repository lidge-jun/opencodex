import { codexConversationIdentity } from "../../codex/lineage";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import { resolveChosenTarget } from "./shadow-target-availability";

/**
 * Shadow calls that follow their conversation's provider (#9096).
 *
 * Codex sends title, summary and other helper calls with the same `thread-id`/`session-id`
 * headers as the conversation's ordinary turns, so `codexConversationIdentity` gives both the
 * same conversation key. With `shadowCallIntercept.followConversation` configured, the proxy
 * remembers which provider served the last ordinary turn of each conversation and sends an
 * intercepted helper call to the helper model the operator mapped to that provider.
 *
 * The record is process-local, bounded and never persisted. Without a recorded turn, without a
 * mapping for the provider, or when the mapped model does not resolve, the caller keeps the fixed
 * `shadowCallIntercept.model` target and its existing #5618 behavior.
 */
export const SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES = 2048;

/** Route reason recorded when a helper call went to its conversation's provider. */
export const SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON = "shadow-follow-conversation";

const providerByConversation = new Map<string, string>();
/** Requests whose ordinary turn was recorded, so a later reroute of the same turn can update it. */
const recordedRequests = new WeakSet<Headers>();

function followTargets(config: OcxConfig): Record<string, string> | undefined {
  const targets = config.shadowCallIntercept?.followConversation;
  return targets && Object.keys(targets).length > 0 ? targets : undefined;
}

/** Record the provider that served an ordinary (non-helper) turn of this conversation. */
export function rememberConversationProvider(config: OcxConfig, headers: Headers, providerName: string): void {
  if (!followTargets(config)) return;
  const conversationKey = codexConversationIdentity(headers)?.conversationKey;
  if (!conversationKey) return;
  recordedRequests.add(headers);
  // Re-inserting moves the key to the end, so eviction drops the least recently used conversation.
  providerByConversation.delete(conversationKey);
  providerByConversation.set(conversationKey, providerName);
  if (providerByConversation.size > SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES) {
    const oldest = providerByConversation.keys().next().value;
    if (oldest !== undefined) providerByConversation.delete(oldest);
  }
}

/**
 * Update the record after a subagent fallback rerouted an already recorded ordinary turn, so later
 * helper calls follow the provider that actually served it. Unrecorded requests stay untouched.
 */
export function refreshConversationProvider(config: OcxConfig, headers: Headers, providerName: string): void {
  if (recordedRequests.has(headers)) rememberConversationProvider(config, headers, providerName);
}

/**
 * The helper model mapped to this conversation's last ordinary-turn provider, when it resolves.
 * Returns undefined whenever the caller should keep the fixed shadow-call target.
 */
export function followedShadowCallTarget(
  config: OcxConfig,
  headers: Headers,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const targets = followTargets(config);
  if (!targets) return undefined;
  const conversationKey = codexConversationIdentity(headers)?.conversationKey;
  const providerName = conversationKey ? providerByConversation.get(conversationKey) : undefined;
  if (!providerName || !Object.hasOwn(targets, providerName)) return undefined;
  const model = targets[providerName]!;
  try {
    return "unavailable" in resolveChosenTarget(model, resolve) ? undefined : model;
  } catch {
    return undefined;
  }
}

/**
 * The model both intercept sites rewrite a helper call to: the followed target when one applies,
 * otherwise the fixed `shadowCallIntercept.model`. Undefined when no fixed target is configured.
 */
export function shadowCallTargetModel(
  config: OcxConfig,
  headers: Headers,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const fixed = config.shadowCallIntercept?.model;
  if (!fixed) return undefined;
  return followedShadowCallTarget(config, headers, resolve) ?? fixed;
}

/**
 * Name a followed target in the persisted route decision, so the request log shows that this
 * helper call went to its conversation's provider rather than to the fixed target. Only ordinary
 * turns are recorded by `rememberConversationProvider`; the caller excludes helper, memory,
 * compaction and decision calls so they never move the provider a later helper call follows.
 */
export function markFollowedShadowRoute(route: RouteResult, targetModel: string, fixedModel: string | undefined): void {
  if (targetModel === fixedModel) return;
  route.routeReason = SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON;
  if (route.routeDecision) {
    route.routeDecision = {
      ...route.routeDecision,
      selected: { ...route.routeDecision.selected, reason: SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON },
    };
  }
}

/** Test hook: forget every recorded conversation. */
export function resetShadowFollowConversationForTests(): void {
  providerByConversation.clear();
}
