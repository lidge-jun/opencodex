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

const providerByConversation = new Map<string, string>();

function followTargets(config: OcxConfig): Record<string, string> | undefined {
  const targets = config.shadowCallIntercept?.followConversation;
  return targets && Object.keys(targets).length > 0 ? targets : undefined;
}

/** Record the provider that served an ordinary (non-helper) turn of this conversation. */
export function rememberConversationProvider(config: OcxConfig, headers: Headers, providerName: string): void {
  if (!followTargets(config)) return;
  const conversationKey = codexConversationIdentity(headers)?.conversationKey;
  if (!conversationKey) return;
  // Re-inserting moves the key to the end, so eviction drops the least recently used conversation.
  providerByConversation.delete(conversationKey);
  providerByConversation.set(conversationKey, providerName);
  if (providerByConversation.size > SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES) {
    const oldest = providerByConversation.keys().next().value;
    if (oldest !== undefined) providerByConversation.delete(oldest);
  }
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

/** Test hook: forget every recorded conversation. */
export function resetShadowFollowConversationForTests(): void {
  providerByConversation.clear();
}
