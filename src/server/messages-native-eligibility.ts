import { anthropicBodyElidesBlockedSkill } from "../claude/inbound";
import { isClaudeWebSearchToolName } from "../claude/outbound";
import type { ProtocolReasonCode } from "../protocols/contract";
import { featuresFromMessagesBody } from "../protocols/features";
import { forcedMessagesToolChoiceHandling } from "../protocols/forced-tool-choice";
import { credentialDomainFor } from "../protocols/opaque-state";
import { resolveProtocolSettings } from "../protocols/settings";
import type { RouteResult } from "../router";
import type { OcxConfig } from "../types";
import { resolveAdvisorModelForRoute } from "./advisor-destination";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { isCommandCodeDecisionRoute } from "../providers/command-code-decision-models";
import { isDeclaredEmbeddingModel } from "../providers/embedding-models";
import { requiresVisionPreprocessing } from "../vision";
import { resolvePinnedEffort } from "./effort-policy";

/** Why the managed native Messages lane declines a route, as a protocol reason code. */
export type NativeMessagesDeclineReason = Extract<
  ProtocolReasonCode,
  | "rollout-disabled"
  | "cross-wire-ir"
  | "auth-mode-not-native"
  | "oauth-account-pool"
  | "combo-or-policy-route"
  | "effort-row"
  | "fast-row"
  | "vision-preprocessing"
  | "bridge-only-policy"
  | "compatibility-reject"
  | "forced-tool-choice"
>;

/** Request facts the body cannot carry. */
export interface NativeMessagesSelector {
  /** A synthetic effort row was requested. */
  effortRow?: boolean;
  /** A synthetic fast row was requested. */
  fastRow?: boolean;
  routeSelector?: string;
  /** The Claude settings this ingress reads (intercept bindings applied); defaults to config's. */
  claudeCode?: OcxConfig["claudeCode"];
  /**
   * Runtime fact, supplied by a caller that is about to send: two or more usable Anthropic OAuth
   * accounts are stored, so the bridge would rotate accounts on a 429
   * (`hasAnthropicFailoverQuorum`). It reads the account store, so the planner never supplies it
   * and judges OAuth from config alone.
   */
  oauthFailoverQuorum?: boolean;
  clientUserAgent?: string | null;
  webSearchBackendAvailable?: boolean;
}

type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function webSearchSidecarMayEngage(body: Readonly<Rec>, config: OcxConfig): boolean {
  const sidecar = { ...config.webSearchSidecar, ...config.claudeCode?.webSearchSidecar };
  if (sidecar.enabled === false) return false;
  if (!Array.isArray(body.tools)) return false;
  const declared = body.tools.some(tool => isRec(tool) && typeof tool.type === "string" && tool.type.startsWith("web_search"));
  if (!declared) return false;
  const choice = body.tool_choice;
  if (isRec(choice)) {
    if (choice.type === "none") return false;
    if (choice.type === "tool") return typeof choice.name === "string" && isClaudeWebSearchToolName(choice.name);
  }
  return true;
}

function bridgeOnlyPolicyApplies(
  route: RouteResult,
  body: Readonly<Rec>,
  config: OcxConfig,
  selector: NativeMessagesSelector,
): boolean {
  if (resolvePinnedEffort(route, selector.routeSelector, config) !== undefined) return true;
  if (anthropicBodyElidesBlockedSkill(body, selector.claudeCode ?? config.claudeCode)) return true;
  // Preserve explicit managedMessagesNativeOAuth first-party OAuth wire fidelity; only decline
  // native Messages for advisor on API-key / local routes (OAuth default already uses the bridge).
  if (route.provider.authMode !== "oauth" && config.advisor?.enabled === true && resolveAdvisorModelForRoute(route, config) !== null) return true;
  return selector.webSearchBackendAvailable !== false && webSearchSidecarMayEngage(body, config);
}

function credentialDeclineReason(
  route: RouteResult,
  config: OcxConfig,
  selector: NativeMessagesSelector,
): NativeMessagesDeclineReason | undefined {
  const provider = route.provider;
  if (provider.authMode === undefined || provider.authMode === "key") return undefined;
  if (provider.authMode !== "oauth") return "auth-mode-not-native";
  if (!resolveProtocolSettings(config, route.providerName).rollout.managedMessagesNativeOAuth) return "auth-mode-not-native";
  if (!configuredAnthropicInstance(config, route.providerName)) return "auth-mode-not-native";
  if (!credentialDomainFor(provider)?.firstPartyAnthropic) return "auth-mode-not-native";
  return undefined;
}

export function nativeMessagesDeclineReason(
  route: RouteResult,
  body: Readonly<Record<string, unknown>>,
  config: OcxConfig,
  selector: NativeMessagesSelector = {},
): NativeMessagesDeclineReason | undefined {
  if (isDeclaredEmbeddingModel(route.provider, route.modelId)) return "compatibility-reject";
  if (!resolveProtocolSettings(config, route.providerName).rollout.managedMessagesNative) return "rollout-disabled";
  const provider = route.provider;
  if (provider.adapter !== "anthropic") return "cross-wire-ir";
  // Command Code decision models are not chat models (#8997); the bridged path refuses them.
  if (isCommandCodeDecisionRoute(provider, route.modelId)) return "compatibility-reject";
  const credentialDecline = credentialDeclineReason(route, config, selector);
  if (credentialDecline) return credentialDecline;
  if (route.combo || route.routeKind === "combo" || route.routeKind === "policy") return "combo-or-policy-route";
  if (selector.effortRow) return "effort-row";
  if (selector.fastRow) return "fast-row";
  if (featuresFromMessagesBody(body).has("request.images")
    && requiresVisionPreprocessing(config, provider, route.modelId, route.providerName)) {
    return "vision-preprocessing";
  }
  if (bridgeOnlyPolicyApplies(route, body, config, selector)) return "bridge-only-policy";
  // The bridge refuses this choice. With "auto" the sender replaces it here, so no native tool is lost.
  if (forcedMessagesToolChoiceHandling(body, route.modelId, config, selector.clientUserAgent)?.action === "refuse") return "forced-tool-choice";
  return undefined;
}

export function isNativeMessagesRouteEligible(
  route: RouteResult,
  body: Readonly<Record<string, unknown>>,
  config: OcxConfig,
  selector?: NativeMessagesSelector,
): boolean {
  return nativeMessagesDeclineReason(route, body, config, selector) === undefined;
}
