import { codexConversationHeaders, codexLineageScopeKey } from "../../codex/lineage";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import { resolveContextPrincipal, type DataPlaneAdmission } from "../auth-cors";
import type { HandleResponsesOptions } from "./core-options";
import { resolveChosenTarget } from "./shadow-target-availability";

/**
 * Shadow calls that follow their conversation's provider (#9096).
 *
 * Codex sends title, summary and other helper calls with the same `thread-id`/`session-id`
 * headers as the conversation's ordinary turns. Within the caller's scope, the proxy
 * remembers which provider the last ordinary turn of each conversation was routed to (whether or
 * not that turn later succeeds) and sends an
 * intercepted helper call to the helper model the operator mapped to that provider.
 *
 * The record is process-local, bounded and never persisted. Without a recorded turn, without a
 * mapping for the provider, or when the mapped model does not resolve, the caller keeps the fixed
 * `shadowCallIntercept.model` target and its existing #5618 behavior.
 */
export const SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES = 2048;

/** Route reason recorded when a helper call went to its conversation's provider. */
export const SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON = "shadow-follow-conversation";

/**
 * The provider of each conversation's last ordinary turn, with the request that recorded it. A
 * later reroute of the same turn may update the record only while that request still owns it.
 *
 * The conversation key is shared by a whole agent tree (one Codex session), so a turn records
 * under its own thread within the session and the session as a whole. A helper call
 * follows its own thread's record first, so a sub-agent turn on another provider never moves the
 * provider its parent's helper calls follow; only a helper call whose thread has no ordinary turn
 * on record falls back to the session's latest turn. A parent-only request (no `thread-id`)
 * belongs to its parent's thread.
 */
interface ShadowConversation {
  thread: string;
  session: string;
  threadIndex: string;
  owner: symbol;
}

interface ProviderRecord {
  providerName: string;
  owner: symbol;
}

const providerByConversation = new Map<string, ProviderRecord>();
const sessionByThread = new Map<string, string>();

/** Called only for an admitted, unidentified loopback origin, before any header filtering. */
export function localShadowFollowScope(headers: Headers): string | undefined {
  if (!currentRequestIsLocal() || headers.has("x-opencodex-api-key") || headers.has("x-api-key")) return undefined;
  return codexLineageScopeKey(headers);
}

/** A translated request can have a different bearer. Capture both decisions on its original ingress. */
export function bridgedConversationScope(req: Request, config: OcxConfig, admission?: DataPlaneAdmission) {
  const clientPrincipalId = resolveContextPrincipal(req, config, admission);
  const localScope = !clientPrincipalId && admission?.kind === "loopback" && config.shadowCallIntercept?.followConversation
    ? localShadowFollowScope(req.headers) : undefined;
  return { replayPrincipal: { clientPrincipalId }, ...(localScope ? { shadowFollowLocalScope: localScope } : {}) };
}

/** Resolve ownership before routing changes the model or a combo changes the request headers. */
export function resolveConversationRoutingContext(req: Request, config: OcxConfig, options: HandleResponsesOptions) {
  const replayPrincipal = options.replayPrincipal
    ? options.replayPrincipal.clientPrincipalId : resolveContextPrincipal(req, config, options.admission);
  let shadowLocalScope: string | undefined;
  if (config.shadowCallIntercept?.followConversation && options.admission?.kind === "loopback" && !replayPrincipal && currentRequestIsLocal()) {
    shadowLocalScope = options.shadowFollowLocalScope;
    if (!shadowLocalScope && !options.replayPrincipal && options.inboundTransport !== "websocket") {
      shadowLocalScope = localShadowFollowScope(req.headers);
    }
  }
  return { replayPrincipal, shadowLocalScope, shadowConversation: captureShadowConversation(config, req.headers, replayPrincipal, shadowLocalScope) };
}

/** Capture once, so a delayed reroute refers to the original caller and conversation. */
export function captureShadowConversation(
  config: OcxConfig, headers: Headers, principal: string | undefined, localScope?: string,
): ShadowConversation | undefined {
  if (!followTargets(config) || (!principal && !localScope)) return undefined;
  const { threadId, sessionId, parentThreadId } = codexConversationHeaders(headers);
  const ownThread = threadId ?? parentThreadId;
  if (!ownThread || (!sessionId && !parentThreadId)) return undefined;
  const scope = principal ? `principal:${principal}` : `loopback:${localScope}`;
  const threadIndex = (id: string) => JSON.stringify([scope, "last-session", id]);
  // An omitted session can be recovered only from this caller's own ordinary turns.
  const session = sessionId ? JSON.stringify([scope, "session", sessionId])
    : sessionByThread.get(threadIndex(parentThreadId!)) ?? JSON.stringify([scope, "parent", parentThreadId]);
  return { session, thread: JSON.stringify([session, ownThread]), threadIndex: threadIndex(ownThread), owner: Symbol() };
}

function setBounded<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  // Re-inserting moves the key to the end, so eviction drops the least recently used record.
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function followTargets(config: OcxConfig): Record<string, string> | undefined {
  const targets = config.shadowCallIntercept?.followConversation;
  return targets && Object.keys(targets).length > 0 ? targets : undefined;
}

/** Record the provider an ordinary (non-helper) turn of this conversation was routed to. */
export function rememberConversationProvider(conversation: ShadowConversation | undefined, providerName: string): void {
  if (!conversation) return;
  const { session, thread, threadIndex, owner } = conversation;
  const record = { providerName, owner };
  for (const key of [session, thread]) setBounded(providerByConversation, key, record, SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES * 2);
  setBounded(sessionByThread, threadIndex, session, SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES);
}

/**
 * Update the record after a subagent fallback rerouted an already recorded ordinary turn, so later
 * helper calls follow the provider the turn was rerouted to. Unrecorded requests stay untouched, a
 * cancelled request never serves its fallback, and a newer turn of the same conversation that
 * recorded meanwhile keeps its record: a refresh only rewrites the record this request wrote.
 */
export function refreshConversationProvider(conversation: ShadowConversation | undefined, providerName: string, cancelled = false): void {
  if (cancelled || !conversation) return;
  const { session, thread, owner } = conversation;
  const record = { providerName, owner };
  for (const key of [session, thread]) {
    if (providerByConversation.get(key)?.owner === owner) {
      setBounded(providerByConversation, key, record, SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES * 2);
    }
  }
}

/**
 * The helper model mapped to this conversation's last ordinary-turn provider, when it resolves.
 * Returns undefined whenever the caller should keep the fixed shadow-call target.
 */
export function followedShadowCallTarget(
  config: OcxConfig,
  conversation: ShadowConversation | undefined,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const targets = followTargets(config);
  if (!targets || !conversation) return undefined;
  const providerName = (providerByConversation.get(conversation.thread) ?? providerByConversation.get(conversation.session))?.providerName;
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
  conversation: ShadowConversation | undefined,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const fixed = config.shadowCallIntercept?.model;
  if (!fixed) return undefined;
  return followedShadowCallTarget(config, conversation, resolve) ?? fixed;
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
  sessionByThread.clear();
}
