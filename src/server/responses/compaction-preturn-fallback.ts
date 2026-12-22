import { carryCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import { carryProxyError, isProxyQuotaExhaustion } from "../../lib/client-error-body";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { isCyberPolicyCode, isTerminalRefusalCode } from "../../lib/errors";
import { isHardPolicyOrOriginRefusal } from "../../lib/hard-refusal";
import type { TranslatorBudget } from "../../lib/translator-budget";
import {
  carryReplayRefusal,
  isAutomaticReplayBlocked,
  isNonReplayableUpstreamCode,
  replayRefusalBodyVerdict,
} from "../../lib/upstream-retry";
import { resolveComboId } from "../../combos/identifiers";
import { previewRouteModel, type RouteResult } from "../../router";
import {
  fallbackDeviceIds,
  resolveFallbackPolicy,
  type FallbackAdmission,
} from "../../routing/fallback-policy";
import { resolvePolicyProfileId } from "../../routing/profile";
import type { AdapterEvent, OcxConfig } from "../../types";
import { parseSyntheticRowId } from "../fast-row";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import { carryResponseToolOwnership } from "./response-tool-ownership";

type Options = HandleResponsesOptions & { translatorBudget: TranslatorBudget };
type Dispatch = (req: Request, config: OcxConfig, log: RequestLogContext, options: Options) => Promise<Response>;

export type PreTurnModelSwitchReason = "model_downshift" | "comp_hash_changed";

export interface PreTurnModelSwitchCompaction {
  sourceModel: string;
  reason: PreTurnModelSwitchReason;
}

const PRE_TURN_SWITCH_REASONS: ReadonlySet<string> = new Set<PreTurnModelSwitchReason>([
  "model_downshift",
  "comp_hash_changed",
]);

/**
 * Normalized (`lowercase`, `-` -> `_`) codes that already stop client retries or represent
 * terminal spend/billing/policy/quota verdicts. Leaving them untouched preserves Codex's own
 * UsageLimitReached/QuotaExceeded/SpendLimit classification and prevents bypassing refusals.
 */
const NON_FALLBACK_429_CODES: ReadonlySet<string> = new Set([
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "spend_limit_exceeded",
  "budget_reached",
  "request_send_budget_exhausted",
  "fallback_refused",
  "insufficient_quota",
  "credit_balance_exhausted",
  "credit_balance_too_low",
  "insufficient_balance",
  "billing_hard_limit_reached",
  "overage_request_limit_exceeded",
  "monthly_request_count",
  "payment_required",
  "claude_subscription_cooldown",
  "organization_usage_limit_exceeded",
  "usage_limit_exceeded",
  "usage_limit_reached",
  "usage_not_included",
  "flex_unavailable",
]);

const NON_FALLBACK_429_TYPES: ReadonlySet<string> = new Set([
  "fallback_refused",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "usage_not_included",
  "insufficient_quota",
  "billing_error",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeErrorToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replaceAll("-", "_");
  return normalized.length > 0 ? normalized : undefined;
}

function isNonFallback429Token(code: unknown, type: unknown): boolean {
  const rawCode = typeof code === "string" ? code : undefined;
  const normalizedCode = normalizeErrorToken(code);
  const normalizedType = normalizeErrorToken(type);
  if (
    isNonReplayableUpstreamCode(rawCode)
    || isNonReplayableUpstreamCode(normalizedCode)
    || isCyberPolicyCode(rawCode)
    || isCyberPolicyCode(normalizedCode)
    || isTerminalRefusalCode(rawCode)
    || isTerminalRefusalCode(normalizedCode)
  ) {
    return true;
  }
  if (normalizedCode !== undefined && NON_FALLBACK_429_CODES.has(normalizedCode)) return true;
  if (normalizedType !== undefined && (NON_FALLBACK_429_TYPES.has(normalizedType) || NON_FALLBACK_429_CODES.has(normalizedType))) {
    return true;
  }
  return false;
}

/**
 * Recognize a Codex Responses V2 pre-turn model-switch compaction request (`model_downshift`
 * or `comp_hash_changed`). Every supplied metadata copy must parse cleanly and agree; on
 * WebSocket only the per-frame `client_metadata` copy counts so a stale handshake header
 * cannot misclassify a later turn.
 */
export function isPreTurnModelSwitchCompactionRequest(
  body: unknown,
  headers: Headers,
  options: { transport?: "websocket" } = {},
): PreTurnModelSwitchCompaction | null {
  const raw = record(body);
  if (!raw || typeof raw.model !== "string" || !raw.model.trim()) return null;
  if (!Array.isArray(raw.input) || !raw.input.some(item => record(item)?.type === "compaction_trigger")) return null;

  const copies: unknown[] = [];
  if (options.transport !== "websocket") {
    const header = headers.get("x-codex-turn-metadata");
    if (header !== null) copies.push(header);
  }
  const client = record(raw.client_metadata);
  if (client && Object.hasOwn(client, "x-codex-turn-metadata")) {
    copies.push(client["x-codex-turn-metadata"]);
  }
  if (copies.length === 0) return null;

  let agreedReason: PreTurnModelSwitchReason | undefined;
  for (const copy of copies) {
    if (typeof copy !== "string") return null;
    try {
      const parsed = record(JSON.parse(copy));
      if (parsed?.request_kind !== "compaction") return null;
      const compaction = record(parsed.compaction);
      if (
        compaction?.trigger !== "auto"
        || compaction.implementation !== "responses_compaction_v2"
        || compaction.phase !== "pre_turn"
        || typeof compaction.reason !== "string"
        || !PRE_TURN_SWITCH_REASONS.has(compaction.reason)
      ) {
        return null;
      }
      const reason = compaction.reason as PreTurnModelSwitchReason;
      if (agreedReason !== undefined && agreedReason !== reason) return null;
      agreedReason = reason;
    } catch {
      return null;
    }
  }
  if (agreedReason === undefined) return null;
  return { sourceModel: raw.model.trim(), reason: agreedReason };
}

function sourceSelectorOf(config: OcxConfig, selector: string): string {
  const { fastRow, effortRow } = parseSyntheticRowId(selector, config);
  return fastRow?.baseId ?? effortRow?.baseId ?? selector;
}

function hasAnyProviderDeny(fallback: OcxConfig["fallback"]): boolean {
  const providers = fallback?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return false;
  return Object.values(providers).some(entry => {
    const switches = record(entry);
    return switches?.model === false || switches?.provider === false;
  });
}

/**
 * Check whether OCX-11 fallback policy permits handing a pre-turn previous-model compaction
 * back to Codex's newly selected model. Because Codex holds the newly selected model locally
 * and does not declare whether it shares a provider with the previous model, both `"model"`
 * and `"provider"` fallback must be allowed across the live config and any captured caller
 * policies; missing provider identity fails closed when provider-scoped denials exist.
 */
export function preTurnCompactionFallbackAllowed(
  config: OcxConfig,
  query: {
    requestedModel: string;
    sourceProvider?: string;
    extraRoutes?: readonly string[];
    admission?: FallbackAdmission;
    now?: number;
  },
): boolean {
  const now = query.now ?? Date.now();
  const baseSelector = sourceSelectorOf(config, query.requestedModel);
  const comboId = resolveComboId(config, baseSelector);
  const policyId = resolvePolicyProfileId(config, baseSelector);
  const routes = [
    query.requestedModel,
    baseSelector,
    ...(comboId ? [`combo/${comboId}`] : []),
    ...(policyId ? [`policy/${policyId}`] : []),
    ...(query.extraRoutes ?? []),
  ].filter((value, index, all) => value.length > 0 && all.indexOf(value) === index);

  let sourceProvider = query.sourceProvider;
  if (!sourceProvider && !comboId && !policyId) {
    try {
      sourceProvider = previewRouteModel(config, baseSelector).providerName;
    } catch {
      /* unresolved selector stays undefined and fails closed below if provider policies exist */
    }
  }

  const deviceIds = fallbackDeviceIds(config, query.admission, now);
  const callerPolicies = query.admission?.callerPolicy?.fallbackPolicies ?? [];
  if (!sourceProvider && (hasAnyProviderDeny(config.fallback) || callerPolicies.some(c => hasAnyProviderDeny(c.config.fallback)))) {
    return false;
  }

  for (const kind of ["model", "provider"] as const) {
    if (!resolveFallbackPolicy(config, { kind, routes, provider: sourceProvider, deviceIds }).allowed) {
      return false;
    }
    for (const captured of callerPolicies) {
      if (!resolveFallbackPolicy(captured.config, {
        kind,
        routes,
        provider: sourceProvider,
        deviceIds: captured.deviceIds,
      }).allowed) {
        return false;
      }
    }
  }
  return true;
}

async function isRetryablePreTurn429Body(response: Response, signal: AbortSignal): Promise<boolean> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    if (!body.displaySafe || body.truncated) return false;
    if (isHardPolicyOrOriginRefusal(body.text)) return false;
    const verdict = replayRefusalBodyVerdict(body.text);
    if (verdict.refusalCode !== undefined || verdict.explicitVeto) return false;
    const trimmed = body.text.trim();
    if (!trimmed) return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return true;
    }
    const root = record(parsed);
    if (!root) return true;
    const responseEnvelope = record(root.response);
    const carriers = [
      root,
      record(root.error),
      record(root.last_error),
      responseEnvelope,
      record(responseEnvelope?.error),
      record(responseEnvelope?.last_error),
    ];
    for (const carrier of carriers) {
      if (!carrier) continue;
      if (carrier.retryable === false) return false;
      if (isNonFallback429Token(carrier.code, carrier.type)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extraRoutesFromLog(config: OcxConfig, logCtx: RequestLogContext): string[] {
  const routes: string[] = [];
  if (typeof logCtx.comboId === "string" && logCtx.comboId.length > 0) {
    routes.push(`combo/${logCtx.comboId}`);
  }
  if (typeof logCtx.comboFailureRoute === "string" && logCtx.comboFailureRoute.length > 0) {
    routes.push(logCtx.comboFailureRoute);
  }
  if (typeof logCtx.requestedAlias === "string" && logCtx.requestedAlias.length > 0) {
    routes.push(logCtx.requestedAlias);
  }
  const trace = logCtx.routeDecision;
  if (trace?.profile?.id) routes.push(`policy/${trace.profile.id}`);
  if (trace?.requestedModel) {
    routes.push(trace.requestedModel);
    const traceComboId = resolveComboId(config, sourceSelectorOf(config, trace.requestedModel));
    if (traceComboId) routes.push(`combo/${traceComboId}`);
  }
  return routes;
}

/**
 * When Codex sends a pre-turn V2 compaction on the previous model (`model_downshift` or
 * `comp_hash_changed`) and that model returns a pre-output retryable HTTP 429 carrying
 * `Retry-After`, Codex's `RetryPolicy::ServerDirected` stream retry loop sleeps for the
 * entire `Retry-After` window (e.g. hours) instead of immediately falling back to the
 * newly selected model via `should_retry_with_current_model` (#9543).
 *
 * Omitting `Retry-After` on that exact pre-output 429 — only when replay-safe, with zero
 * emitted output, no active compactionRouting override, no routing-profile handoff in
 * progress, and allowed by OCX-11 fallback policy — lets Codex skip sleeping on the
 * previous model and fall back immediately.
 */
export async function runWithPreTurnCompaction429Fallback(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: Options,
  dispatch: Dispatch,
): Promise<Response> {
  if (
    options.compactionRecoveryAttempted
    || options.comboAttempt
    || options.policyFallbackCandidate !== undefined
    || options.internalDecisionCall
    || options.compactionRecoveryKind === "compaction-v1"
    || (options.inboundWire && options.inboundWire !== "responses")
  ) {
    return dispatch(req, config, logCtx, options);
  }

  let outerBodyParsed = false;
  let match: PreTurnModelSwitchCompaction | null = null;
  let sourceRoute: RouteResult | undefined;
  let partialOutput = false;
  let replayUnsafe = false;
  let adapterNonRetryable = false;
  const signal = options.abortSignal ?? req.signal;

  const childOptions: Options = {
    ...options,
    onRequestBodyParsed(body) {
      options.onRequestBodyParsed?.(body);
      // Latch the outer request selector once: combo children spread `...options` and
      // re-invoke `onRequestBodyParsed` with each concrete target model, which must not
      // overwrite the caller's `combo/<id>` or alias selector.
      if (outerBodyParsed) return;
      outerBodyParsed = true;
      match = isPreTurnModelSwitchCompactionRequest(body, req.headers, {
        transport: options.inboundTransport,
      });
    },
    onCompactionRecoveryRoute(route) {
      options.onCompactionRecoveryRoute?.(route);
      sourceRoute = { ...route };
    },
    onCompactionRecoveryAdapterEvent(event: AdapterEvent) {
      options.onCompactionRecoveryAdapterEvent?.(event);
      if (event.type === "heartbeat") {
        replayUnsafe ||= event.replayUnsafe === true;
      } else if (event.type === "error") {
        adapterNonRetryable ||= event.retryable === false || isNonFallback429Token(event.code, event.errorType);
      } else if (event.type !== "done") {
        partialOutput = true;
      }
    },
  };

  const response = await dispatch(req, config, logCtx, childOptions);
  if (
    !match
    || response.status !== 429
    || !response.headers.has("retry-after")
    || childOptions.compactionRoutingOverride
    || partialOutput
    || replayUnsafe
    || adapterNonRetryable
    || signal.aborted
    || req.signal.aborted
    || isAutomaticReplayBlocked(response)
    || isProxyQuotaExhaustion(response)
  ) {
    return response;
  }

  const candidate = match as PreTurnModelSwitchCompaction;
  // Routing profiles (`policy/<id>`) run multi-candidate fallback in `policy-fallback.ts`
  // outside `handleResponses`: keep their `Retry-After` intact for `guardFallbackHop`.
  if (
    sourceRoute?.routeKind === "policy"
    || logCtx.routeDecision?.routeKind === "policy"
    || resolvePolicyProfileId(config, sourceSelectorOf(config, candidate.sourceModel)) !== null
  ) {
    return response;
  }

  if (!(await isRetryablePreTurn429Body(response, signal))) return response;
  // The combo trace records the initial pick. The last observed route can also differ
  // from a retained 429. Prefer the provider carried by the returned failure.
  const trace = logCtx.routeDecision;
  const canonicalProvider = trace?.routeKind === "combo" || logCtx.comboId
    ? logCtx.comboFailureProvider ?? sourceRoute?.providerName
    : trace?.selected?.provider ?? sourceRoute?.providerName;
  if (!preTurnCompactionFallbackAllowed(config, {
    requestedModel: candidate.sourceModel,
    sourceProvider: canonicalProvider,
    extraRoutes: extraRoutesFromLog(config, logCtx),
    admission: options.admission,
  })) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("retry-after");
  const next = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  carryResponseToolOwnership(response, next);
  carryReplayRefusal(response, next);
  carryProxyError(response, next);
  carryCodexAccountCooldownResponse(response, next);
  return next;
}
