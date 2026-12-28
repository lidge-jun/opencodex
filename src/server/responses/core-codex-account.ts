import { applyJevQuotaPacing, createPacedDispatchGuard, createPacingDispatchObserver } from "./jev-quota-pacing-apply";
import { codexAccountEgressRoute } from "../../codex/account-egress";
import { conversationStateAccountId, releaseRequestOwnedMainOnOutcome, isKeyedRequestOwnedMain } from "../../codex/request-owned-affinity";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import type { OcxConfig, OcxProviderConfig, OcxParsedRequest } from "../../types";
import type { CodexAuthContext, CodexAuthPolicyConfig } from "../../codex/auth-context";
import type { CodexUpstreamOutcome } from "../../codex/routing";
import type { CodexUpstreamOutcomeMeta } from "../../codex/routing/cooldown-math";
import { isRequestOwnedAffinityKey } from "../../codex/request-owned-affinity-key";
import { codexQuotaScopeForModel, getCodexQuotaHealthSnapshot, isHealthAccountAdmissible } from "../../codex/routing/health-store";
import {
  bindThreadAffinity,
  getThreadAffinity,
  isThreadAffinityExpired,
  isThreadAffinityGenerationLive,
} from "../../codex/routing/thread-affinity";
import {
  recordCodexUpstreamOutcome,
  computeQuotaCooldown,
  formatCodexProviderForLog,
} from "../../codex/routing";
import { claimMainQuotaDispatchForWs, isMainQuotaDispatchLive, renewMainQuotaDispatchForAttempt, type MainQuotaDispatch } from "../../codex/main-account-cache";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  codexCollisionIdentityMatchesAny,
  codexPoolAccountCollisionIdentity,
  type CodexCollisionIdentity,
} from "../../codex/collision-identity";
import { isCodexAccountGenerationLive } from "../../codex/account-store";
import { codexQuotaRotationScope, containsCodexResponseOutput } from "../../codex/quota-rejection";
import { codexFailureWindowOutcomeMeta } from "../../codex/routing/failure-window";
import { applyAccountQuotaFromUpstreamHeaders as applyCapturedCodexQuota } from "../../codex/quota";
import type { RouteResult } from "../../router";
import {
  normalizeUpstreamHostCircuitThreshold,
  upstreamHostHealthKey,
  resetUpstreamHostHealth,
} from "../../codex/upstream-host-health";
import { safeOriginLabel, fetchWithHeaderTimeout, providerFetch } from "./fetch-helpers";
import type { AdapterRequest } from "../../adapters/base";
import { acquirePoolAccountMoveBurstSlot, classifyPoolRecoveryDispatch, type BurstMoveLease } from "../../routing/probe-lease";
import { transientRetryPolicyFor } from "../../providers/key-failover";
import { formatErrorResponse } from "../../bridge";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { upstreamErrorMessageFromPayload, isRateLimitOrQuotaFailureMessage } from "../../lib/errors";
import { isNonReplayableResponse, isAutomaticReplayBlocked, hasUpstreamReplayRefusal, isReplayRefusalResponse, replayRefusalBodyCode, isTransientUpstreamStatus, retainPacedRetryResponse, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { applyClaudeBridgePoolSession } from "../claude-bridge-pool-session";
import {
  codexWsPreOutputRefusalHold,
  codexWsPreOutputRefusalOutcomeRecorded,
  isCodexWsPreOutputRefusal,
  isCodexWsPreludeProjection,
  noteCodexWsPreOutputRefusalOutcome,
  restoreCodexWsPreOutputRefusal,
  type CodexWsPreOutputRefusalHold,
} from "./codex-ws-wire";
import type { RequestLogContext } from "../request-log";
import type { AttemptRecoveryKind } from "../../usage/log";
import type { DataPlaneAdmission } from "../auth-cors";
import type { InboundWire } from "../../providers/registry";
import type { BunRuntimeGateInput } from "./ws-upstream";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { AdmissionLease } from "../../lib/admission";
import {
  resolveCodexModelEntitlements,
  invalidateCodexModelEntitlementsForAccount,
  entitledCodexAccountIdsForModel,
  recordCodexModelDenialEvidence,
} from "../../codex/model-entitlements";
import type { TransientSendBudget } from "../../lib/upstream-retry";
import { resolveAdapter, resolveWireProtocolOverride } from "../adapter-resolve";
import { codexAccountSelectionForTurn } from "../lifecycle";
import { isNativeMainTrafficBlocked } from "../../codex/native-profile-startup";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { bindCodexDaybreakWire, isCodexDaybreakAlias, requestsNativeDaybreak } from "./codex-daybreak-wire";
import { CodexDaybreakSelectionError, daybreakEligibleAccounts } from "../../codex/daybreak-model-choice";
import {
  callerCodexCollisionIdentity,
  callerCodexWorkspaceAccountId,
  codexProbeLeaseId,
  codexTransientProbeGrant,
  codexProbeQuotaScope,
  releaseCodexAuthContextProbeLease,
  resolveCodexAuthContext,
  CodexPoolAuthenticationError,
  CodexAuthContextError,
  CodexAccountCooldownError,
  CodexMainProfileDrainingError,
  CodexMainAccountHardLockError,
  CodexMainAccountCreditsOffError,
  headersForCodexAuthContext,
  applyCodexAuthContextToProvider,
  stripCodexRuntimeProviderFields,
  CodexPoolAccountCreditsOffError,
} from "../../codex/auth-context";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../codex/catalog/native-models";
import { createBoundedSameTargetRecovery, hasWorkflowSendObserver, isRequestExecutionBudget } from "../../lib/request-execution-budget";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { codexRouteCredentialOwnership, readPool401, restoreResponsesClientMetadata, type CodexCredentialOwnershipOptions } from "./core-auth";
import { bindRouteReasoningReplayScope } from "./core-replay";
import {
  conversationStateBindingFromAuth,
  applyAccountChangeConversationStateScrub,
  conversationCarriesUploadedFiles,
} from "./account-change-state";
import {
  recordAdapterReasoning,
  recordAdapterTier,
  noteProviderAttemptSend,
} from "../request-log";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { resolvePassiveRouteSubjectId } from "../passive-route-linker";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { reserveWorkflowSend, workflowSendCeilingReached } from "../../lib/workflow-budget";
import { currentWorkflowBudgetPolicy } from "../../lib/workflow-budget-config";
import type { ResponsesTerminalStatus } from "../../bridge";
import type { CodexWsCooldownTurn } from "./codex-ws-cooldown";

export function sidecarOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
): ((outcome: CodexUpstreamOutcome) => void) | undefined {
  if (authCtx.kind !== "pool" && authCtx.kind !== "main-pool") return undefined;
  const windowMeta = codexFailureWindowOutcomeMeta(authCtx);
  return outcome => recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
    ...windowMeta,
    threadId: authCtx.affinityKey,
    fixedAccount: authCtx.fixedAccount,
    probeLeaseId: authCtx.probeLeaseId,
    probeQuotaScope: authCtx.probeQuotaScope,
    writerGeneration: authCtx.writerGeneration,
    // Quarantine retains its stored-credential fence. main-pool has no stored-record
    // generation; its separate dispatch proof above fences only failure-window samples.
    ...(authCtx.kind === "pool" ? { credentialGeneration: authCtx.generation } : {}),
  });
}




export function codexLogAccountId(authCtx: CodexAuthContext): string | null {
  return authCtx.kind === "pool" || authCtx.kind === "main-pool" ? authCtx.accountId : null;
}

/** The route of the pool account this auth context sends with (`codexAccounts[].egress`), if it has one. */
export function codexPoolAccountEgressRoute(config: OcxConfig, authCtx: CodexAuthContext) {
  return codexAccountEgressRoute(config, codexLogAccountId(authCtx));
}

/** The selected pool account partition plus its configured egress, when available. */
export function codexPoolAccountRoute(config: OcxConfig, authCtx: CodexAuthContext) {
  const accountId = codexLogAccountId(authCtx);
  if (!accountId) return undefined;
  return codexAccountEgressRoute(config, accountId) ?? {
    id: accountId,
    scope: `codexAccounts.${accountId}.egress`,
  };
}

export function isFixedCodexAccount(authCtx: CodexAuthContext): boolean {
  return (authCtx.kind === "pool" || authCtx.kind === "main-pool")
    && authCtx.fixedAccount === true;
}


export function usesCodexForwardPoolAuth(
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
): authCtx is Extract<CodexAuthContext, { kind: "pool" | "main-pool" }> {
  return (authCtx.kind === "pool" || authCtx.kind === "main-pool")
    && provider.authMode === "forward" && provider.adapter === "openai-responses";
}

/**
 * Write a pre-output refusal projection's account outcome once (#6969), for an exit that no other
 * owner records: a caller abort or a local send-budget refusal during the same-account backoff,
 * where the transport-failure path writes no account health and the restored stream never reaches
 * delivery. A projection already recorded by the alternate-account helper is left alone.
 */
export function recordCodexPreOutputRefusalOutcome(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  response: Response,
  modelId: string,
): void {
  if (!isCodexWsPreOutputRefusal(response) || codexWsPreOutputRefusalOutcomeRecorded(response)) return;
  if (!usesCodexForwardPoolAuth(authCtx, provider) || wasPermanentAccountRefusal(response)) return;
  noteCodexWsPreOutputRefusalOutcome(response);
  recordCodexUpstreamOutcome(config, authCtx.accountId, response.status, {
    ...codexFailureWindowOutcomeMeta(authCtx),
    threadId: authCtx.affinityKey,
    fixedAccount: authCtx.fixedAccount,
    modelId,
    probeLeaseId: codexProbeLeaseId(authCtx),
    probeQuotaScope: codexProbeQuotaScope(authCtx),
    transientProbe: codexTransientProbeGrant(authCtx),
    writerGeneration: authCtx.writerGeneration,
  });
}

/**
 * The pre-output refusal hold for Pool and explicitly opted-in canonical main sends (#6969).
 * Never used for a combo child, whose own stream preflight already advances on a zero-output
 * terminal. Every projection a send produces must later pass through
 * {@link PoolPreOutputRefusals.restore}.
 */
export function subscriptionPreOutputRefusalHold(
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  connectMs: number,
  comboAttempt: boolean | undefined,
): CodexWsPreOutputRefusalHold | undefined {
  if (comboAttempt) {
    return undefined;
  }
  if (usesCodexForwardPoolAuth(authCtx, provider) || (authCtx.kind === "main"
    && isCanonicalOpenAiForwardProvider(provider) && transientRetryPolicyFor(provider))) {
    const policy = transientRetryPolicyFor(provider);
    const configuredHoldMaxMs = provider.transientRetryOn5xx?.enabled === false
      ? undefined
      : provider.transientRetryOn5xx?.holdMaxMs;
    return codexWsPreOutputRefusalHold(connectMs, undefined, policy?.holdMaxMs ?? configuredHoldMaxMs);
  }
  return undefined;
}

/**
 * One dispatch's view of its pre-output refusal projections (#6969): the last one the initial
 * transient ladder observed, the single exit where the dispatch itself must record it, and the
 * restore that hands the client the original stream.
 */
export class PoolPreOutputRefusals {
  private last: Response | undefined;
  /** True when the response handed to delivery is a restored projection already recorded. */
  outcomeRecorded = false;

  readonly observe = (response: Response): Response => {
    if (isCodexWsPreOutputRefusal(response)) this.last = response;
    return response;
  };

  /**
   * One owner per exceptional exit of the initial ladder. A caller abort or a local budget refusal
   * during the backoff leaves the transport-failure path writing no account health, so the refusal
   * already observed is recorded here; any other exception keeps that path as its single writer.
   */
  recordOnLocalExit(
    error: unknown,
    aborted: boolean,
    config: OcxConfig,
    authCtx: CodexAuthContext,
    provider: OcxProviderConfig,
    modelId: string,
  ): void {
    if (!this.last || !(aborted || error instanceof SendBudgetExhaustedError)) return;
    recordCodexPreOutputRefusalOutcome(config, authCtx, provider, this.last, modelId);
  }

  /**
   * Called right after the Pool block on every recovery pass: a projection that survived the ladder
   * and the account move becomes the original event stream before any later reader sees it.
   */
  restore(response: Response): Response {
    this.outcomeRecorded = isCodexWsPreOutputRefusal(response) && codexWsPreOutputRefusalOutcomeRecorded(response);
    return restoreCodexWsPreOutputRefusal(response);
  }
}


// A recovery that can publish either of two physical attempts binds the proof to the published head.
const publishedMainQuotaDispatches = new WeakMap<Response, MainQuotaDispatch | null>();

/** Bind the quota proof of the attempt whose head `published` carries; none means no proof. */
export function bindPublishedMainQuotaDispatch(published: Response, dispatch: MainQuotaDispatch | undefined): void {
  publishedMainQuotaDispatches.set(published, dispatch ?? null);
}

/** Live proof that this plain-main response used the observed main credential. */
export function liveMainQuotaDispatch(
  authCtx: CodexAuthContext, provider: OcxProviderConfig, published?: Response,
): MainQuotaDispatch | undefined {
  if (authCtx.kind !== "main") return undefined;
  const dispatch = published && publishedMainQuotaDispatches.has(published)
    ? publishedMainQuotaDispatches.get(published) : authCtx.mainQuotaDispatch;
  if (!dispatch) return undefined;
  if (!isCanonicalOpenAiForwardProvider(provider)
    || provider.authMode !== "forward" || provider.adapter !== "openai-responses") return undefined;
  return isMainQuotaDispatchLive(dispatch) ? dispatch : undefined;
}

export function codexWsQuotaObserver(authCtx: CodexAuthContext, provider: OcxProviderConfig, modelId?: string): CodexWsQuotaObserver | undefined {
  if (!isCanonicalOpenAiForwardProvider(provider)) return undefined;
  if (!usesCodexForwardPoolAuth(authCtx, provider)) {
    const captured = liveMainQuotaDispatch(authCtx, provider);
    if (!captured || authCtx.kind !== "main") return undefined;
    const dispatch = authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(captured);
    return headers => {
      claimMainQuotaDispatchForWs(dispatch);
      if (!isMainQuotaDispatchLive(dispatch)) return;
      applyCapturedCodexQuota(MAIN_CODEX_ACCOUNT_ID, headers, dispatch.configGeneration, dispatch.writer, { modelId });
    };
  }
  const { accountId, writerGeneration } = authCtx;
  const credentialGeneration = authCtx.kind === "pool" ? authCtx.generation : undefined;
  const mainWriter = authCtx.kind === "main-pool" ? authCtx.mainQuotaWriter : undefined;
  return headers => {
    if (credentialGeneration !== undefined && !isCodexAccountGenerationLive(accountId, credentialGeneration)) return;
    applyCapturedCodexQuota(accountId, headers, writerGeneration, mainWriter, { modelId, poolWriter: authCtx.kind === "pool" ? authCtx.poolQuotaWriter : undefined,
      poolResponse: authCtx.kind === "pool" });
  };
}


export function preAuthUpstreamHostCircuitKey(
  route: Pick<RouteResult, "provider" | "providerName" | "codexAccountMode" | "codexAccountId">,
  config: OcxConfig,
  options: { requireResponsesAdapter?: boolean } = {},
): string | null {
  if (
    normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) === 0
    || route.codexAccountMode !== "pool"
    || route.codexAccountId !== undefined
    || route.provider.authMode !== "forward"
    || (options.requireResponsesAdapter !== false && route.provider.adapter !== "openai-responses")
  ) return null;
  return upstreamHostHealthKey(route.providerName, safeOriginLabel(route.provider.baseUrl ?? ""));
}


export function upstreamHostCircuitOpenResponse(retryAfterSeconds: number): Response {
  return formatErrorResponse(
    503,
    "upstream_host_circuit_open",
    "Provider host is temporarily unavailable",
    { retryAfter: String(retryAfterSeconds) },
  );
}


export function normalizeCodexUnsupportedModelDetail(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}


/**
 * The model id an authenticated Codex refusal names, or `undefined` when the body is not that
 * refusal.
 *
 * Extracted rather than string-compared so the caller can learn WHICH model was refused. The
 * route and the wire can legitimately disagree: Daybreak Blue selects a concrete model from
 * the authenticated account's roster before dispatch, so upstream can name the
 * model it was actually sent. Building the expected sentence from `route.modelId` alone made
 * that comparison fail for the one model that is still account-gated, which silently disabled
 * both the alternate-account retry and the same-account ladder built for exactly that case.
 *
 * Accept the HTTP `detail` envelope and the `error.message` envelope emitted by the
 * WebSocket refused-create projection. Both must match the whole sentence, whitespace-collapsed
 * and case-folded, with nothing before or after it. Competing envelopes are ambiguous. No prose is
 * inferred and no other 400 shape is admitted, because a 400 is also what a malformed request
 * earns and that must never read as an entitlement fact.
 */
export function codexUnsupportedModelFromDetail(
  status: number,
  bodyText: string,
): string | undefined {
  if (status !== 400) return undefined;
  try {
    const payload = JSON.parse(bodyText) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    if (containsCodexResponseOutput(record)) return undefined;
    const hasDetail = Object.hasOwn(record, "detail");
    const hasError = Object.hasOwn(record, "error");
    if (hasDetail === hasError) return undefined;
    let detail: unknown = record.detail;
    if (hasError) {
      const error = record.error;
      if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
      const fields = error as Record<string, unknown>;
      if (containsCodexResponseOutput(fields)) return undefined;
      if ([fields.type, fields.code].some(value => value != null && typeof value !== "string")) return undefined;
      detail = fields.message;
    }
    if (typeof detail !== "string") return undefined;
    const matched = /^the '([^']{1,256})' model is not supported when using codex with a chatgpt account\.$/u
      .exec(normalizeCodexUnsupportedModelDetail(detail));
    return matched?.[1];
  } catch {
    return undefined;
  }
}


/**
 * The refused model id when this response is the exact unsupported-model refusal for this
 * request, read from a bounded clone.
 *
 * Same admission rules {@link shouldRetryCodexPoolAccountModel400} always applied, which is now
 * a predicate over this: a truncated or non-display-safe body proves nothing and is refused.
 * Returning the id lets the caller record the denial against the model upstream actually named.
 */
export async function codexPoolAccountModel400Denial(
  response: Response,
  modelId: string,
  signal?: AbortSignal,
  wireModelId?: string,
): Promise<string | undefined> {
  if (isAutomaticReplayBlocked(response)) return undefined;
  return observeCodexPoolAccountModel400Denial(response, modelId, signal, wireModelId);
}

/** Read authenticated model evidence without authorizing another physical send. */
export async function observeCodexPoolAccountModel400Denial(
  response: Response, modelId: string, signal?: AbortSignal, wireModelId?: string,
): Promise<string | undefined> {
  if (response.status !== 400 || isReplayRefusalResponse(response)) return undefined;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    if (!body.displaySafe || body.truncated || replayRefusalBodyCode(body.text)) return undefined;
    return isAllowListedCodexAccountModel400(response.status, body.text, modelId, wireModelId)
      ? codexUnsupportedModelFromDetail(response.status, body.text)
      : undefined;
  } catch {
    return undefined;
  }
}


export function isAllowListedCodexAccountModel400(
  status: number,
  bodyText: string,
  modelId: string,
  wireModelId?: string,
): boolean {
  const refused = codexUnsupportedModelFromDetail(status, bodyText);
  if (refused === undefined) return false;
  return [modelId, wireModelId].some(candidate => (
    candidate !== undefined
    && refused === normalizeCodexUnsupportedModelDetail(candidate)
  ));
}


export async function shouldRetryCodexPoolAccountModel400(
  response: Response,
  modelId: string,
  signal?: AbortSignal,
  wireModelId?: string,
): Promise<boolean> {
  return await codexPoolAccountModel400Denial(response, modelId, signal, wireModelId) !== undefined;
}


/** Pre-stream quota/billing rejections that warrant one alternate-account attempt (#584). */
export function codexQuotaFailureMessage(body: string): string | undefined {
  try {
    const payload = JSON.parse(body) as unknown;
    const canonical = upstreamErrorMessageFromPayload(payload);
    if (canonical !== undefined) return canonical;
    if (typeof payload === "string") return payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    return typeof record.error === "string" ? record.error : undefined;
  } catch {
    // Plain-text gateways remain supported. Valid JSON is inspected only at recognized
    // message fields so echoed request content elsewhere cannot trigger account cooldown.
    return body;
  }
}


export async function shouldRetryCodexPoolAccountQuota(
  response: Response,
  signal?: AbortSignal,
): Promise<boolean> {
  // A post-send WebSocket gateway status must not become a second account's send; the
  // body carries no quota evidence either, but the marker is the contract, not the prose.
  if (isNonReplayableResponse(response)) return false;
  if (response.status === 402 || response.status === 429) {
    // The response does not identify the organization or project whose quota was exhausted.
    // Resolve the alternate before deciding whether its known workspace identity proves that an
    // organization-scoped retry would be futile. Until then, preserve the broad #584 behaviour.
    void signal;
    return true;
  }
  if (response.status < 500 || response.status >= 600) return false;
  try {
    // Reject malformed UTF-8 instead of matching quota words around replacement characters.
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true });
    const message = body.displaySafe && !body.truncated
      ? codexQuotaFailureMessage(body.text)
      : undefined;
    return message !== undefined
      && isRateLimitOrQuotaFailureMessage(message);
  } catch {
    return false;
  }
}


export async function shouldRetryCodexScopedQuotaOnAlternate(
  response: Response,
  firstWorkspaceAccountId: string,
  alternateWorkspaceAccountId: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!firstWorkspaceAccountId || firstWorkspaceAccountId !== alternateWorkspaceAccountId) return true;
  const { codexScopedExhaustionCode } = await import("../../codex/quota-rejection");
  const code = await codexScopedExhaustionCode(response, { signal });
  // Workspace identity binds organization-level limits, but the response supplies no project id.
  return code === undefined || code === "project_spend_limit_exceeded";
}


/**
 * A pre-stream upstream 5xx another Codex account may still be able to serve.
 *
 * `server_is_overloaded` is the shape this exists for. The ChatGPT backend refuses in a few
 * hundred milliseconds, the body carries no quota evidence, and nothing in that exchange is
 * account health — so the pool keeps choosing the same account and every request fails on it
 * while the other accounts sit idle. That is what an operator sees as the pool refusing to move.
 *
 * The status stays exactly as upstream sent it. `classifyCodexUpstreamOutcome` maps 5xx to the
 * transient class, so the account earns an ordinary failure streak and `upstreamFailoverThreshold`
 * decides when it is soft-avoided, rather than a quota cooldown it never earned.
 *
 * Deliberately narrow. {@link isNonReplayableResponse} still refuses: a post-send WebSocket
 * gateway status means the body already reached the origin, so sending it from a second account
 * could duplicate a turn the origin may still be running. A 5xx whose body confirms quota is not
 * routed here either — {@link shouldRetryCodexPoolAccountQuota} classifies that one first and
 * carries the cooldown with it.
 *
 * A WebSocket refusal reaches this predicate only as the opt-in pre-output projection (#6969): the
 * upstream itself ended the turn with a structured 5xx while nothing but empty lifecycle frames had
 * been relayed. It carries no non-replayable marker because nothing could have been observed.
 */
export function shouldRetryCodexPoolAccountTransient(response: Response): boolean {
  return !isNonReplayableResponse(response) && isTransientUpstreamStatus(response.status);
}


export const CODEX_POOL_TRAVERSAL_MAX_ACCOUNTS = 4;
export const CODEX_POOL_TRAVERSAL_ADMISSION_MS = 30_000;

export interface CodexPoolAccountRetryArgs {
  /** One traversal per Responses request, shared across pre-output refusals. */
  traversal?: { visited: Set<string>; identities: CodexCollisionIdentity[]; deadline: number; accountRejected: boolean };
  /** Sanitized caller input, before any selected Pool credential was materialized. */
  callerAuthHeaders: Headers;
  config: OcxConfig;
  /** Actual routed result narrowed to the fields this retry consumes. */
  route: Pick<RouteResult, "providerName" | "modelId" | "provider" | "staticPolicy">;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: CodexCredentialOwnershipOptions & {
    admission?: DataPlaneAdmission;
    codexAuthPolicy?: CodexAuthPolicyConfig;
    visionDescribeTerminal?: boolean;
    abortSignal?: AbortSignal;
    onCodexAuthContextResolved?: (ctx: CodexAuthContext) => void;
    deferCodexResetDerivedCooldown?: boolean;
    /** Private Claude bridge pool identity; alternate selection completes it like the first pick. */
    claudeBridgePoolSession?: string;
    // Narrowed subset of HandleResponsesOptions: the retry rebuilds the adapter, so it
    // needs the inbound scope or the retry could land on a different wire than the
    // first attempt.
    inboundWire?: InboundWire;
    codexWsRuntimeIdentity?: BunRuntimeGateInput;
    translatorBudget: TranslatorBudget;
    turnAdmissionLease?: AdmissionLease;
    resolveCodexModelEntitlements?: typeof resolveCodexModelEntitlements;
    /** The logical request's execution budget: the account move is its fourth send. */
    sendBudget?: TransientSendBudget;
    /** Root workflow this turn belongs to, so the move is charged there as well. */
    workflowRootId?: string;
    /** Compact recovery keeps client metadata even on adapters that do not forward by default. */
    compactionRecoveryKind?: "compaction-v1" | "compaction-v2";
    /** One logical submission's frozen transport decisions, shared by internal retries. */
    codexWsCooldown?: CodexWsCooldownTurn;
  };
  firstAuthCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>;
  firstResponse: Response;
  outcomeStatus: number;
  /** Remaining physical sends under the explicit provider total, if configured. */
  configuredSendsRemaining?: number;
  /**
   * Forbid resolving a DIFFERENT account for this retry.
   *
   * Set when a stored Pool 401 already spent this logical request's account budget on its own
   * refresh and replay. The same-account gated-model retry above stays available, because it
   * sends to the account that was already paying; only the alternate-account resolution below is
   * out of budget.
   */
  sameAccountOnly?: boolean;
  upstream: AbortController;
  connectMs: number;
  stream: boolean;
  /** Keep a buffered canonical client on HTTP/SSE after moving to another Pool account. */
  httpOnly?: boolean;
  /** Pre-output refusal hold for the alternate's WebSocket send (#6969); the caller restores. */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  onPhysicalSend?: (request: AdapterRequest, body: BodyInit | null | undefined) => void;
  onResponse?: (
    response: Response,
    authCtx: CodexAuthContext,
    request: Awaited<ReturnType<ReturnType<typeof resolveAdapter>["buildRequest"]>>,
  ) => void;
}


export type CodexPoolAccountRetryResult =
  | {
    kind: "retried";
    authCtx: CodexAuthContext;
    request: Awaited<ReturnType<ReturnType<typeof resolveAdapter>["buildRequest"]>>;
    upstreamResponse: Response;
    selectedForwardHeaders: Headers;
  }
  | { kind: "no-alternate"; upstreamResponse?: Response }
  | {
    kind: "transport";
    error: unknown;
    authCtx: CodexAuthContext;
  };


/** Keep retry-stage entitlement snapshots inside the native-main selection fence. */
export async function resolveCodexRetryModelEntitlements(
  config: OcxConfig,
  resolver: typeof resolveCodexModelEntitlements,
  turnAdmissionLease?: AdmissionLease,
): Promise<Awaited<ReturnType<typeof resolveCodexModelEntitlements>>> {
  // The initial auth selection has already released its admission before the first
  // response arrives. Re-enter for every refresh so profile switching cannot overlap
  // credential discovery, and omit main entirely when a drain or recovery owns it.
  const selectionAdmission = codexAccountSelectionForTurn(turnAdmissionLease)?.();
  const nativeMainReadsForbidden = isNativeMainTrafficBlocked()
    || selectionAdmission?.mainProfileDraining === true;
  try {
    return await resolver(config, {
      excludeAccountIds: nativeMainReadsForbidden
        ? new Set([MAIN_CODEX_ACCOUNT_ID])
        : undefined,
    });
  } finally {
    selectionAdmission?.release();
  }
}


/** Keep an ambiguous HTTP 403 request-local while retaining the WebSocket prelude policy. */
export async function codexDenialOutcomeMeta(response: Response): Promise<Pick<CodexUpstreamOutcomeMeta, "denial">> {
  if (response.status !== 403) return {};
  const { classifyCodexPreStreamRejection } = await import("../../codex/quota-rejection");
  const { denial } = await classifyCodexPreStreamRejection(response);
  if (denial) return { denial };
  return isCodexWsPreludeProjection(response) ? {} : { denial: "ambiguous" };
}


export function codexQuotaOutcomeMeta(response: Response): {
  retryAfter: string | null;
  resetAt: string[];
} {
  return {
    retryAfter: response.headers.get("retry-after"),
    resetAt: [
      response.headers.get("x-codex-primary-reset-at"),
      response.headers.get("x-codex-secondary-reset-at"),
      response.headers.get("x-codex-tertiary-reset-at"),
    ].filter((value): value is string => !!value),
  };
}


/**
 * A reset timestamp describes a quota window, not an explicit instruction to
 * stop using the whole account. A combo may therefore try a later model in the
 * same request, while Retry-After and headerless quota failures remain blocking.
 */
export function shouldDeferCodexResetDerivedCooldown(response: Response, enabled?: boolean): boolean {
  return enabled === true
    && (response.status === 429 || response.status === 402)
    && computeQuotaCooldown(codexQuotaOutcomeMeta(response)).source === "reset-derived";
}


function recordWrappedCodexQuotaOutcome(
  config: OcxConfig,
  authCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>,
  firstResponse: Response,
  outcomeStatus: number,
  modelId: string,
): void {
  if (outcomeStatus === firstResponse.status || (outcomeStatus !== 429 && outcomeStatus !== 402)) return;
  recordCodexUpstreamOutcome(config, authCtx.accountId, outcomeStatus, {
    ...codexQuotaOutcomeMeta(firstResponse),
    ...codexFailureWindowOutcomeMeta(authCtx),
    threadId: authCtx.affinityKey,
    modelId,
    probeLeaseId: codexProbeLeaseId(authCtx),
    probeQuotaScope: codexProbeQuotaScope(authCtx),
    transientProbe: codexTransientProbeGrant(authCtx),
    writerGeneration: authCtx.writerGeneration,
  });
}

/**
 * One account move in a bounded Responses traversal after a pre-output refusal.
 * The same-account entitlement ladder retains its independent bounds.
 */
export async function retryCodexPoolOnAlternateAccount(
  args: CodexPoolAccountRetryArgs,
): Promise<CodexPoolAccountRetryResult> {
  const {
    callerAuthHeaders, config, route, parsed, logCtx, options, firstAuthCtx, firstResponse,
    outcomeStatus, upstream, connectMs, stream, httpOnly,
  } = args;
  const inboundWire = options.inboundWire ?? "responses";
  const entitlementResolver = options.resolveCodexModelEntitlements ?? resolveCodexModelEntitlements;
  const traversal = args.traversal;
  if (traversal) {
    traversal.visited.add(firstAuthCtx.accountId);
    const firstIdentity = codexPoolAccountCollisionIdentity(config, firstAuthCtx.accountId, firstAuthCtx);
    if (firstIdentity && !codexCollisionIdentityMatchesAny(firstIdentity, traversal.identities)) {
      traversal.identities.push(firstIdentity);
    }
  }
  let retryAuthCtx: CodexAuthContext | undefined;
  // A transient 5xx must record even when this request cannot move: the ordinary terminal
  // recorder only fires for an OK event-stream body, so a pre-stream refusal would otherwise
  // leave the account looking healthy no matter how many times it refused, and the pool would
  // keep handing it the next request.
  const recordUnmovedTransientOutcome = (): void => {
    if (!isTransientUpstreamStatus(outcomeStatus)) return;
    // #6969: one write per projection. After recordFirstOutcome, a late window or permit denial
    // must not record the same refusal again, and a recorded projection tells delivery to skip it.
    if (codexWsPreOutputRefusalOutcomeRecorded(firstResponse)) return;
    noteCodexWsPreOutputRefusalOutcome(firstResponse);
    recordCodexUpstreamOutcome(config, firstAuthCtx.accountId, outcomeStatus, {
      ...codexFailureWindowOutcomeMeta(firstAuthCtx),
      threadId: firstAuthCtx.affinityKey,
      fixedAccount: firstAuthCtx.fixedAccount,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(firstAuthCtx),
      probeQuotaScope: codexProbeQuotaScope(firstAuthCtx),
      transientProbe: codexTransientProbeGrant(firstAuthCtx),
      writerGeneration: firstAuthCtx.writerGeneration,
    });
  };
  // A body-confirmed quota response may arrive under HTTP 5xx. A path that returns the
  // first response without a move must still record the NORMALIZED outcome: the ordinary
  // terminal recorder sees only that wire status and would misclassify it as transient,
  // leaving the exhausted account immediately selectable next turn.
  const recordWrappedQuotaOutcome = (): void => {
    recordWrappedCodexQuotaOutcome(config, firstAuthCtx, firstResponse, outcomeStatus, route.modelId);
  };
  if (args.configuredSendsRemaining === 0 || (traversal && (traversal.visited.size >= CODEX_POOL_TRAVERSAL_MAX_ACCOUNTS || Date.now() >= traversal.deadline))) {
    recordWrappedQuotaOutcome();
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }
  const nativeBlue = !isCodexDaybreakAlias(route.modelId) && requestsNativeDaybreak(route.provider, parsed._rawBody);
  const daybreak = nativeBlue || isCodexDaybreakAlias(route.modelId);
  if (outcomeStatus === 400 && ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(route.modelId)) {
    invalidateCodexModelEntitlementsForAccount(firstAuthCtx.accountId);
    let refreshed;
    try {
      refreshed = await resolveCodexRetryModelEntitlements(
        config,
        entitlementResolver,
        options.turnAdmissionLease,
      );
    } catch (error) {
      await firstResponse.body?.cancel().catch(() => undefined);
      releaseCodexAuthContextProbeLease(firstAuthCtx);
      throw error;
    }
    const refreshedGrants = daybreak ? daybreakEligibleAccounts(refreshed, parsed.modelId, nativeBlue)
      : entitledCodexAccountIdsForModel(refreshed, route.modelId);
    if (refreshedGrants?.has(firstAuthCtx.accountId)) {
      // The authenticated roster still grants this exact model. Retry on the same account:
      // upstream shards can briefly disagree during a gated-model rollout, but a pre-stream 400
      // proves no output was committed and keeps this replay bounded.
      retryAuthCtx = firstAuthCtx;
    }
  }
  // Exact account selectors may retry the same confirmed account above, but must never resolve
  // an alternate. Quota failures and a refreshed entitlement miss remain terminal.
  if (!retryAuthCtx && (firstAuthCtx.fixedAccount || config.activeCodexAccountPinned === firstAuthCtx.accountId || args.sameAccountOnly === true)) {
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }
  // An uploaded file is readable only by the account it was sent to, so NO alternate can serve
  // this body. Which account would be chosen does not change that, which is why this asks before
  // the resolution rather than after it: refusing here reserves no send, cancels no response, and
  // leaves the caller holding the first account's rejection to return unchanged (#4710). The
  // initial-dispatch sites answer with a 400 instead, because there is no earlier response there
  // to fall back to. A same-account replay -- the gated-model 400 ladder above -- is unaffected,
  // since it never leaves the issuing account.
  if (!retryAuthCtx && conversationCarriesUploadedFiles(parsed._rawBody)) {
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }
  // Every account move reserves from the shared physical-send budget. Proven account
  // refusals may use its ordinary allowance under the ingress policy. Other recoveries keep
  // their single alternate. An unused reservation is returned when selection finds no route.
  const executionBudget = isRequestExecutionBudget(args.options.sendBudget)
    ? args.options.sendBudget
    : undefined;
  let accountMovePermit: SingleUseDispatchPermit | undefined;
  if (!retryAuthCtx && executionBudget) {
    const accountRejection = traversal?.accountRejected && executionBudget.policy.accountRejectionTraversal === true;
    const routeKey = `${route.providerName}|${route.modelId}`;
    // A transport may already have reported the initial send numerically.
    // Seed its target so the first move observes explicit transition limits.
    executionBudget.bindPrepaidTarget?.(routeKey);
    const decision = executionBudget.reserveDispatch({
      sendClass: accountRejection ? "account-rejection" : "account-failover",
      targetKey: accountRejection ? routeKey : `${routeKey}|alternate-account|${traversal?.visited.size ?? 1}`,
      freshRetrySpend: args.configuredSendsRemaining !== undefined,
    });
    if (!decision.allowed) {
      recordUnmovedTransientOutcome();
      return { kind: "no-alternate" };
    }
    accountMovePermit = decision.permit;
  }
  try {
    retryAuthCtx ??= await resolveCodexAuthContext(
        // Alternate selection keeps the initial Claude bridge pool identity; the retry's upstream
        // headers are still built from uncompleted callerAuthHeaders below.
        applyClaudeBridgePoolSession(callerAuthHeaders, { codexAccountMode: "pool" }, options),
        config,
        "pool",
        {
          serviceTier: parsed.options.jevQuotaPacing ? undefined : parsed.options.serviceTier,
          excludeAccountId: firstAuthCtx.accountId,
          excludeAccountIds: traversal?.visited,
          excludeIdentities: traversal?.identities,
          signal: options.abortSignal,
          admission: options.admission,
          codexAuthPolicy: options.codexAuthPolicy,
          modelId: route.modelId,
          ...(daybreak ? { daybreakSelection: { model: parsed.modelId, native: nativeBlue } } : {}),
          requestScopedMainCredential: codexRouteCredentialOwnership(callerAuthHeaders, config, {
            provider: route.provider, codexAccountMode: "pool",
          }, options).requestScopedMainCredential,
          beginCodexAccountSelection: codexAccountSelectionForTurn(options.turnAdmissionLease),
          resolveCodexModelEntitlements: entitlementResolver,
        },
      );
  } catch (error) {
    const unexpectedRetryError =
      !(error instanceof CodexPoolAuthenticationError)
      && !(error instanceof CodexAuthContextError)
      && !(error instanceof CodexAccountCooldownError)
      && !(error instanceof CodexMainProfileDrainingError);
    if (unexpectedRetryError) {
      // The reservation is the charge now, so an abandoned move has to hand its send back.
      accountMovePermit?.release();
      await firstResponse.body?.cancel().catch(() => undefined);
      releaseCodexAuthContextProbeLease(firstAuthCtx);
      throw error;
    }
    // The only alternate was main, and main's own policy refused it. The first account declined
    // the model, so its 400 is not why this request cannot be served: returning it reports the
    // model as unsupported while the login that can serve it is waiting for a reset. Let the
    // owner map the policy refusal instead, which names that reset.
    if ((error instanceof CodexMainAccountHardLockError || error instanceof CodexMainAccountCreditsOffError)
      && await shouldRetryCodexPoolAccountModel400(firstResponse, route.modelId, options.abortSignal, parsed.modelId)) {
      accountMovePermit?.release();
      releaseCodexAuthContextProbeLease(firstAuthCtx);
      await firstResponse.body?.cancel().catch(() => undefined);
      return { kind: "transport", error, authCtx: firstAuthCtx };
    }
  }
  // A validated request-owned main bearer is a real alternate when the failed credential was a
  // stored Pool account. It has no Pool account id to promote or cool, but it can own this one
  // bounded replay. The resolver already refuses it when main itself is the excluded credential.
  if (
    retryAuthCtx?.kind !== "pool"
    && retryAuthCtx?.kind !== "main-pool"
    && retryAuthCtx?.kind !== "main"
  ) {
    recordWrappedQuotaOutcome();
    // No usable alternate was resolved, so the reserved move never becomes a send.
    accountMovePermit?.release();
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }

  const retryIdentity = retryAuthCtx.kind === "main"
    ? callerCodexCollisionIdentity(callerAuthHeaders)
    : codexPoolAccountCollisionIdentity(config, retryAuthCtx.accountId, retryAuthCtx);
  if (retryAuthCtx !== firstAuthCtx && traversal
    && ((retryAuthCtx.accountId && traversal.visited.has(retryAuthCtx.accountId))
      || codexCollisionIdentityMatchesAny(retryIdentity, traversal.identities))) {
    recordWrappedQuotaOutcome();
    recordUnmovedTransientOutcome();
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    return { kind: "no-alternate" };
  }

  if (
    (outcomeStatus === 429 || outcomeStatus === 402)
    && !await shouldRetryCodexScopedQuotaOnAlternate(
      firstResponse,
      firstAuthCtx.chatgptAccountId,
      retryAuthCtx.kind === "pool" || retryAuthCtx.kind === "main-pool"
        ? retryAuthCtx.chatgptAccountId
        // A request-owned `main` alternate has no stored account id; its workspace
        // identity is what the caller's own credential materializes upstream.
        : callerCodexWorkspaceAccountId(callerAuthHeaders),
      options.abortSignal,
    )
  ) {
    // Suppressing the move is not suppressing the evidence: a same-workspace refusal
    // still records its normalized quota outcome on the account that produced it.
    recordWrappedQuotaOutcome();
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    return { kind: "no-alternate" };
  }

  // The scope classification above reads the rejection body asynchronously, so the
  // request may have been cancelled while it ran. Re-check before the send below
  // mutates routing state or spends the alternate on a caller that is gone.
  if (options.abortSignal?.aborted || (traversal && Date.now() >= traversal.deadline)) {
    recordWrappedQuotaOutcome();
    recordUnmovedTransientOutcome();
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    return { kind: "no-alternate" };
  }

  const quotaMeta = { ...codexQuotaOutcomeMeta(firstResponse), ...(await codexDenialOutcomeMeta(firstResponse)) };
  if (outcomeStatus === 429 || outcomeStatus === 402) {
    const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
    applyAccountQuotaFromUpstreamHeaders(
      firstAuthCtx.accountId,
      firstResponse.headers,
      firstAuthCtx.writerGeneration,
      firstAuthCtx.kind === "main-pool" ? firstAuthCtx.mainQuotaWriter : undefined,
      { modelId: route.modelId, poolWriter: firstAuthCtx.kind === "pool" ? firstAuthCtx.poolQuotaWriter : undefined,
        poolResponse: firstAuthCtx.kind === "pool" },
    );
  }
  const deferFirstOutcome = shouldDeferCodexResetDerivedCooldown(
    firstResponse,
    options.deferCodexResetDerivedCooldown,
  );
  const recordFirstOutcome = (): void => {
    if (wasPermanentAccountRefusal(firstResponse)) {
      noteCodexWsPreOutputRefusalOutcome(firstResponse);
      return;
    }
    recordCodexUpstreamOutcome(config, firstAuthCtx.accountId, outcomeStatus, {
      ...quotaMeta,
      ...codexFailureWindowOutcomeMeta(firstAuthCtx),
      threadId: firstAuthCtx.affinityKey,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(firstAuthCtx),
      probeQuotaScope: codexProbeQuotaScope(firstAuthCtx),
      transientProbe: codexTransientProbeGrant(firstAuthCtx),
      writerGeneration: firstAuthCtx.writerGeneration,
      // Retry already advanced the RR ring via excludeAccountId — reuse for promotion.
      ...(retryAuthCtx.accountId ? { promoteAccountId: retryAuthCtx.accountId } : {}),
    });
    noteCodexWsPreOutputRefusalOutcome(firstResponse);
  };
  // Only a combo reset-derived outcome is deferred. Retry-After, defaults, and
  // ordinary requests must block the first account before the alternate send.
  if (!deferFirstOutcome) recordFirstOutcome();
  let retryHeaders: Headers;
  let retryProvider: ReturnType<typeof applyCodexAuthContextToProvider>;
  try {
    retryHeaders = headersForCodexAuthContext(callerAuthHeaders, retryAuthCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission);
    retryProvider = applyCodexAuthContextToProvider(stripCodexRuntimeProviderFields(route.provider), retryAuthCtx, "pool");
    // The alternate send is a second physical send of the same turn. Its credential-listed
    // headers were rebuilt from the caller's sanitized set, so restore the provider's permitted
    // client metadata the same way the first send did; the copier never overwrites a header the
    // rebuild or the provider already selected.
    restoreResponsesClientMetadata(retryHeaders, callerAuthHeaders, retryProvider, options.compactionRecoveryKind);
  } catch (error) {
    if (!(error instanceof CodexPoolAccountCreditsOffError) && !(error instanceof CodexInstallationIdUnavailableError)) throw error;
    // Body/entitlement reads above can outlive credit consent. No alternate will send:
    // release its reservation and probes, then let the owner map the policy refusal.
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(firstAuthCtx);
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    await firstResponse.body?.cancel().catch(() => undefined);
    return { kind: "transport", error, authCtx: retryAuthCtx };
  }
  const retryAdapter = resolveAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, retryProvider, inboundWire, route.staticPolicy),
    config.cacheRetention,
    route.providerName,
  );
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: retryProvider,
    adapterName: retryAdapter.name,
    codexAuthContext: retryAuthCtx,
    forwardHeaders: retryHeaders,
  });
  {
    const binding = conversationStateBindingFromAuth(
      retryAuthCtx,
      firstAuthCtx.affinityKey ?? firstAuthCtx.conversationStateKey,
    );
    if (binding) {
      applyAccountChangeConversationStateScrub({
        body: parsed._rawBody,
        headers: retryHeaders,
        parsed,
        preserveReasoningEncryptedContent: isCanonicalOpenAiForwardProvider(retryProvider)
          && parsed._nativeReasoningRetention?.accountSwitch === true,
        bindingKey: binding.bindingKey,
        servingAccountId: binding.accountId,
        priorAccountId: conversationStateAccountId(firstAuthCtx),
        logCtx,
      });
    }
  }
  let request;
  try {
    bindCodexDaybreakWire(retryAdapter, retryProvider, route.modelId, retryAuthCtx, options.admission?.source === "bearer", nativeBlue);
    // A moved account has its own quota history: choose the tier again before rebuilding.
    applyJevQuotaPacing(parsed, { provider: retryProvider, modelId: route.modelId }, retryAuthCtx, Date.now(), config, retryHeaders, options.codexAuthPolicy);
    request = await retryAdapter.buildRequest(parsed, {
      headers: retryHeaders,
      providerName: route.providerName,
      translatorBudget: options.translatorBudget,
    });
  } catch (error) {
    if (error instanceof CodexDaybreakSelectionError) {
      accountMovePermit?.release();
      releaseCodexAuthContextProbeLease(retryAuthCtx);
      return { kind: "no-alternate" };
    }
    if (!(error instanceof CodexInstallationIdUnavailableError)) throw error;
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(firstAuthCtx);
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    await firstResponse.body?.cancel().catch(() => undefined);
    return { kind: "transport", error, authCtx: retryAuthCtx };
  }
  const retrySameConfirmedAccount = outcomeStatus === 400
    && ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(route.modelId)
    && retryAuthCtx.accountId === firstAuthCtx.accountId;
  // Live Daybreak traffic has produced long runs of unsupported-model 400s from different
  // upstream shards even while the authenticated roster continues to grant the model. Permit
  // seven additional same-account sends (eight total including the original), re-checking the
  // exact allow-listed body and fresh entitlement before every later send. Alternate-account and
  // quota recovery each send once per invocation.
  //
  // The ladder replays to the SAME account, so it must reserve under the same target key the
  // other legs use. Folding the account id in made every rung read as a target change, which
  // spent the one cross-account slot a real move needs on a same-account replay.
  const ladderTargetKey = `${route.providerName}|${route.modelId}`;
  // Unconfigured #2097 recovery keeps its historical exception. Configured recovery uses
  // ordinary request permits, so a tighter caller or combo budget can still stop the ladder.
  const maxRetrySends = Math.min(retrySameConfirmedAccount ? 7 : 1, args.configuredSendsRemaining ?? Infinity);
  const sameAccountRecovery = args.configuredSendsRemaining === undefined && retrySameConfirmedAccount && executionBudget
    ? createBoundedSameTargetRecovery(executionBudget, ladderTargetKey, maxRetrySends) : undefined;
  const workflowObserved = sameAccountRecovery?.workflowCountObserved
    ?? (executionBudget && hasWorkflowSendObserver(executionBudget));
  const claimRetrySend = (permit?: SingleUseDispatchPermit): boolean => {
    if (traversal && retryAuthCtx !== firstAuthCtx && Date.now() >= traversal.deadline) {
      permit?.release();
      return false;
    }
    const workflowPolicy = currentWorkflowBudgetPolicy();
    // Legacy permits cannot refund after use(). Check the root first, then use the permit
    // and reserve the root in this same synchronous turn. A failed permit claims no root
    // slot, and a root refusal can still release the unused request reservation.
    if (!workflowObserved && workflowSendCeilingReached(options.workflowRootId, workflowPolicy)) {
      permit?.release();
      return false;
    }
    if (permit && !permit.use()) {
      permit.release();
      return false;
    }
    // Observed sends always own a spend-backed permit, including the bounded same-account
    // exception. Its use() already claimed the root; a root claim alone is no spend grant.
    if (workflowObserved) return permit !== undefined;
    return reserveWorkflowSend(options.workflowRootId, workflowPolicy);
  };
  let retrySendCount = 0;
  // The gated-model 400 has no roster kind; it stays unattributed as before.
  const moveRecovery: AttemptRecoveryKind | undefined = outcomeStatus === 429 ? "oauth-account-429"
    : outcomeStatus === 402 ? "oauth-account-402"
    : isTransientUpstreamStatus(outcomeStatus) ? "transient-5xx" : undefined;
  const movedAccount = retryAuthCtx.accountId !== firstAuthCtx.accountId;
  if (movedAccount || moveRecovery === "oauth-account-429" || moveRecovery === "oauth-account-402") {
    sealCredentialRefusal(logCtx, firstResponse.status, moveRecovery);
  }
  let upstreamResponse = firstResponse;
  const claimAtPhysicalDispatch = daybreak && isCanonicalOpenAiForwardProvider(retryProvider);
  // Confirmed quota moves whose first account is already cooled get a separate per-destination
  // allowance of 3 unanswered moves (later requests wait for that answer). Model 400s, deferred
  // combo cooldowns, and transient 5xx storms stay on the shared recovery ratio window (#4701).
  const quotaBurstMoveEligible = (outcomeStatus === 429 || outcomeStatus === 402)
    && !deferFirstOutcome
    && movedAccount;
  try {
    while (true) {
      let burstLease: BurstMoveLease | undefined;
      // Only an account move can draw the final-recovery reserve and the pool-wide recovery window.
      if (accountMovePermit) {
        // The pool-wide recovery window (or per-destination quota burst allowance) is consulted
        // BEFORE the request-local permit is used. `reserveDispatch` charges at reservation time
        // and `release()` is the only way back, so using the permit first and refusing afterwards
        // would spend a send the request never made.
        if (quotaBurstMoveEligible) {
          const destinationKey = retryAuthCtx.accountId ?? "__caller_main__";
          const burst = await acquirePoolAccountMoveBurstSlot(destinationKey, {
            signal: upstream.signal,
            deadlineAt: traversal?.deadline,
          });
          if (!burst.admitted) {
            accountMovePermit.release();
            accountMovePermit = undefined;
            releaseCodexAuthContextProbeLease(retryAuthCtx);
            recordUnmovedTransientOutcome();
            return { kind: "no-alternate" };
          }
          burstLease = burst.lease;
          const destinationCooledWhileWaiting = (retryAuthCtx.kind === "pool" || retryAuthCtx.kind === "main-pool")
            && !retryAuthCtx.probeLeaseId
            && getCodexQuotaHealthSnapshot(retryAuthCtx.accountId, retryAuthCtx.quotaScope, Date.now())?.cooldownUntil !== undefined;
          if (upstream.signal.aborted
            || (traversal && Date.now() >= traversal.deadline)
            || destinationCooledWhileWaiting) {
            burstLease.settle("neutral");
            burstLease = undefined;
            accountMovePermit.release();
            accountMovePermit = undefined;
            releaseCodexAuthContextProbeLease(retryAuthCtx);
            recordUnmovedTransientOutcome();
            return { kind: "no-alternate" };
          }
        } else if (!classifyPoolRecoveryDispatch("retry").admitted) {
          accountMovePermit.release();
          accountMovePermit = undefined;
          // The alternate context was resolved and will not send. Hand back whatever recovery
          // lease it is holding rather than leaving that account unprobeable.
          releaseCodexAuthContextProbeLease(retryAuthCtx);
          recordUnmovedTransientOutcome();
          return { kind: "no-alternate" };
        }
      }
      const rung = sameAccountRecovery ? sameAccountRecovery.reserve()
        : retrySameConfirmedAccount && executionBudget ? executionBudget.reserveDispatch({
          sendClass: "transient", targetKey: executionBudget.lastTargetKey ?? ladderTargetKey,
          freshRetrySpend: true,
        }) : undefined;
      if (rung && !rung.allowed) {
        burstLease?.settle("neutral");
        if (retrySendCount > 0) break;
        releaseCodexAuthContextProbeLease(retryAuthCtx);
        return { kind: "no-alternate" };
      }
      const permit = accountMovePermit ?? (rung?.allowed ? rung.permit : undefined);
      accountMovePermit = undefined;
      try {
        let budgetRefusal: SendBudgetExhaustedError | undefined;
        const dispatch = async (): Promise<Response | undefined> => {
          // Spend admission must see the credential the retry will use. Restore the original
          // label if admission refuses, while leaving that original response readable.
          const sendingLabel = codexAuthContextLogLabel(retryAuthCtx, config);
          const claim = (): boolean => {
            const previousLabel = logCtx.accountLogLabel;
            logCtx.accountLogLabel = sendingLabel;
            try { return claimRetrySend(permit); }
            finally { logCtx.accountLogLabel = previousLabel; }
          };
          if (claimAtPhysicalDispatch) {
            // Return the old pacing slot while keeping its response available if the budget refuses.
            upstreamResponse = await retainPacedRetryResponse(upstreamResponse, upstream.signal);
          } else {
            if (!claim()) return undefined;
            await upstreamResponse.body?.cancel().catch(() => undefined);
          }
          return await fetchWithHeaderTimeout(
            request.url,
            { method: request.method, headers: request.headers, body: request.body },
            upstream.signal,
            connectMs,
            stream,
            providerFetch(retryProvider, options.codexWsRuntimeIdentity, { account: () => codexPoolAccountRoute(config, retryAuthCtx),
              codexWsCooldown: options.codexWsCooldown,
              httpOnly,
              providerName: route.providerName,
              modelId: route.modelId,
              onPhysicalDispatch: body => {
                upstream.signal.throwIfAborted();
                if (claimAtPhysicalDispatch) {
                  if (!claim()) {
                    budgetRefusal = new SendBudgetExhaustedError();
                    throw budgetRefusal;
                  }
                  void upstreamResponse.body?.cancel().catch(() => undefined);
                }
                args.onPhysicalSend?.(request, body);
                logCtx.accountLogLabel = sendingLabel;
                if (retrySendCount === 0) {
                  const oldAdapter = logCtx.activeAttempt?.adapter;
                  const oldBaseUrl = route.provider.baseUrl;
                  options.onCodexAuthContextResolved?.(retryAuthCtx);
                  route.provider = retryProvider;
                  logCtx.provider = formatCodexProviderForLog(route.providerName, retryAuthCtx.accountId, config);
                  logCtx.providerAdapter = retryAdapter.name;
                  logCtx.usageLogInputTokens = request.usageLog?.inputTokens;
                  noteProviderAttemptSend(logCtx, route.providerName, retryProvider, logCtx.usageLogInputTokens, moveRecovery,
                    { model: route.modelId, adapter: retryAdapter.name });
                  const attempt = logCtx.activeAttempt;
                  if (attempt && (oldAdapter !== retryAdapter.name || oldBaseUrl !== retryProvider.baseUrl || movedAccount)) {
                    const subject = resolvePassiveRouteSubjectId(config, route.providerName, route.modelId, retryProvider, inboundWire, retryAdapter.name);
                    if (subject) attempt.labRouteSubjectId = subject;
                    else delete attempt.labRouteSubjectId;
                  }
                  recordAdapterReasoning(logCtx, request);
                  recordAdapterTier(logCtx, request);
                } else {
                  noteProviderAttemptSend(logCtx, route.providerName, retryProvider, logCtx.usageLogInputTokens, moveRecovery);
                }
              },
              onWireSend: createPacingDispatchObserver(config, { provider: retryProvider, modelId: route.modelId },
                { authCtx: retryAuthCtx }, parsed, () => request),
              preOutputRefusalHold: args.preOutputRefusalHold,
              accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: retryAuthCtx }, headers),
              onCodexWsQuota: codexWsQuotaObserver(retryAuthCtx, retryProvider, route.modelId),
              beforeDispatch: isCanonicalOpenAiForwardProvider(retryProvider)
                ? createPacedDispatchGuard(parsed, request, retryAuthCtx, options.codexAuthPolicy ?? config,
                  route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
            }),
            // Credential-bearing forward send: never follow a redirect into a
            // dead-host rejection after the credential was seen (#914).
            retryProvider.authMode === "forward",
          );
        };
        // Keep the physical producer open through the fetch; use() without its executor span
        // closes it immediately and loses the selected start before a credential rebind.
        const response = await (permit?.execute ? permit.execute(dispatch) : dispatch()).catch(error => {
          if (budgetRefusal && error === budgetRefusal) return undefined;
          throw error;
        });
        if (!response) {
          burstLease?.settle("neutral");
          if (retrySendCount > 0) break;
          releaseCodexAuthContextProbeLease(retryAuthCtx);
          recordUnmovedTransientOutcome();
          return { kind: "no-alternate", upstreamResponse };
        }
        burstLease?.settle(response.ok ? "healthy" : "failed");
        upstreamResponse = response;
      } catch (error) {
        burstLease?.settle(upstream.signal.aborted ? "neutral" : "failed");
        // Only the forward send is a transport boundary. Entitlement resolver throws below are
        // deliberately outside this catch so programming errors retain their original path.
        if (claimAtPhysicalDispatch) await upstreamResponse.body?.cancel().catch(() => undefined);
        return { kind: "transport", error, authCtx: retryAuthCtx };
      } finally {
        burstLease?.settle("neutral");
        permit?.release();
      }
      retrySendCount += 1;
      args.onResponse?.(upstreamResponse, retryAuthCtx, request);
      await readPool401(retryAuthCtx, upstreamResponse, upstream.signal);
      // The alternate account can refuse the same model, and that refusal is evidence about the
      // account that produced it. Read BEFORE the ladder's own break, so the ordinary
      // single-retry path -- every flagship model, which is the #4906 case -- records it too
      // rather than only the gated ladder below. Without this the pool learns nothing from a
      // refusal and the next request repeats the same selection.
      await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });
      const retryModelDenial = await observeCodexPoolAccountModel400Denial(
        upstreamResponse,
        route.modelId,
        options.abortSignal,
        parsed.modelId,
      );
      if (retryModelDenial !== undefined && (retryAuthCtx.kind !== "main-pool"
        || (retryAuthCtx.mainQuotaDispatch && isMainQuotaDispatchLive(retryAuthCtx.mainQuotaDispatch)))) {
        recordCodexModelDenialEvidence(
          retryAuthCtx.accountId,
          retryModelDenial,
          retryAuthCtx.kind === "pool" ? retryAuthCtx.generation : undefined,
        );
      }
      if (isAutomaticReplayBlocked(upstreamResponse) || !retrySameConfirmedAccount || retrySendCount >= maxRetrySends) break;
      // Caller-owned main is an alternate-account replay and can never enter the bounded
      // same-stored-account 400 loop above. Keep that invariant explicit for the account-id reads.
      if (retryAuthCtx.kind === "main") break;
      if (retryModelDenial === undefined) break;
      invalidateCodexModelEntitlementsForAccount(retryAuthCtx.accountId);
      let refreshed: Awaited<ReturnType<typeof resolveCodexModelEntitlements>>;
      try {
        refreshed = await resolveCodexRetryModelEntitlements(
          config,
          entitlementResolver,
          options.turnAdmissionLease,
        );
      } catch (error) {
        await upstreamResponse.body?.cancel().catch(() => undefined);
        await firstResponse.body?.cancel().catch(() => undefined);
        releaseCodexAuthContextProbeLease(firstAuthCtx);
        releaseCodexAuthContextProbeLease(retryAuthCtx);
        throw error;
      }
      const grants = daybreak ? daybreakEligibleAccounts(refreshed, parsed.modelId, nativeBlue)
        : entitledCodexAccountIdsForModel(refreshed, route.modelId);
      if (!grants?.has(retryAuthCtx.accountId)) break;
    }
  } finally {
    request.releaseBodyObservation?.();
  }
  // A real HTTP response proves the host was reached (#914).
  const retryHostKey = upstreamHostHealthKey(route.providerName, safeOriginLabel(request.url));
  if (normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) > 0) {
    resetUpstreamHostHealth(retryHostKey, null);
  } else {
    resetUpstreamHostHealth(retryHostKey);
  }
  if (deferFirstOutcome && upstreamResponse.ok) {
    // Deferral keeps the first account eligible for a later combo model while an
    // alternate attempt is still fallible. Commit its quota outcome only once the
    // alternate account returns a successful HTTP response; otherwise the combo may
    // still need the first account for its next target.
    recordFirstOutcome();
  }
  bindCodexRescuingAccount({
    firstAuthCtx,
    retryAuthCtx,
    outcomeStatus,
    succeeded: upstreamResponse.ok,
    modelId: route.modelId,
  });
  return {
    kind: "retried",
    authCtx: retryAuthCtx,
    request,
    upstreamResponse,
    selectedForwardHeaders: retryHeaders,
  };
}

/**
 * Keep the conversation on the stored Pool account that rescued a 429 or 402 move.
 * Binds only when no live binding already exists for this thread and matching quota scope
 * (never overwriting a concurrent or independent-scope binding), and never for caller-owned
 * `main` credentials or request-owned affinity keys.
 */
export function bindCodexRescuingAccount(args: {
  firstAuthCtx: CodexAuthContext;
  retryAuthCtx: CodexAuthContext;
  outcomeStatus: number;
  succeeded: boolean;
  modelId?: string;
  now?: number;
}): void {
  const { firstAuthCtx, retryAuthCtx, outcomeStatus, succeeded, modelId } = args;
  if (!succeeded || (outcomeStatus !== 429 && outcomeStatus !== 402)) return;
  if (retryAuthCtx.kind !== "pool" && retryAuthCtx.kind !== "main-pool") return;
  if (firstAuthCtx.kind !== "pool" && firstAuthCtx.kind !== "main-pool") return;
  if (retryAuthCtx.fixedAccount || firstAuthCtx.accountId === retryAuthCtx.accountId) return;
  const threadId = firstAuthCtx.affinityKey ?? retryAuthCtx.affinityKey;
  if (!threadId || isRequestOwnedAffinityKey(threadId)) return;
  const firstScope = firstAuthCtx.quotaScope;
  const retryScope = retryAuthCtx.quotaScope ?? codexQuotaScopeForModel(modelId);
  if (firstScope !== undefined && retryScope !== firstScope) return;
  const now = args.now ?? Date.now();
  if (retryAuthCtx.kind === "pool" && !isCodexAccountGenerationLive(retryAuthCtx.accountId, retryAuthCtx.generation)) return;
  if (!isHealthAccountAdmissible(retryAuthCtx.accountId, retryAuthCtx.writerGeneration)) return;
  const existing = getThreadAffinity(threadId, retryScope);
  if (existing && !isThreadAffinityExpired(existing, now) && isThreadAffinityGenerationLive(existing)) return;
  bindThreadAffinity(threadId, retryAuthCtx.accountId, now, retryScope);
}




export function codexForwardTerminalOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  modelId?: string,
  logCtx?: RequestLogContext,
): ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined {
  if (!usesCodexForwardPoolAuth(authCtx, provider)) {
    if (!isKeyedRequestOwnedMain(authCtx) || !isCanonicalOpenAiForwardProvider(provider)) return undefined;
    return (status, httpStatusOverride) => {
      const quota = [httpStatusOverride, logCtx?.terminalHttpStatus].find(value => value === 429 || value === 402);
      const outcome = status === "completed" || (status === "incomplete" && quota === undefined) ? 200 : (quota ?? httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502);
      releaseRequestOwnedMainOnOutcome(authCtx, outcome, modelId);
    };
  }
  const windowMeta = codexFailureWindowOutcomeMeta(authCtx);
  return (status, httpStatusOverride) => {
    const quotaStatus = [httpStatusOverride, logCtx?.terminalHttpStatus]
      .find(value => value === 429 || value === 402);
    if (status === "incomplete" && quotaStatus === undefined) {
      // Normal limit/content-filter/stall terminal — the account served the
      // request. Don't penalize account health; record success to clear any
      // prior soft-avoid so a healthy account isn't stuck avoided.
      recordCodexUpstreamOutcome(config, authCtx.accountId, 200, {
        ...windowMeta,
        threadId: authCtx.affinityKey,
        fixedAccount: authCtx.fixedAccount,
        modelId,
        probeLeaseId: codexProbeLeaseId(authCtx),
        probeQuotaScope: codexProbeQuotaScope(authCtx),
        transientProbe: codexTransientProbeGrant(authCtx),
        writerGeneration: authCtx.writerGeneration,
      });
      return;
    }
    // status === "completed" or "failed": use the semantic HTTP status derived
    // from the terminal SSE error payload (httpStatusFromTerminalError in
    // request-log inspection) instead of collapsing every non-completed terminal
    // to 502. A 400 invalid_request_error must not soft-avoid the account or
    // rebind threads — only genuine transport/5xx failures should trigger
    // transient health recording.
    // httpStatusOverride: the combo WS path inspects SSE payloads into the parent
    // logCtx, but this recorder closes over the child logCtx. The caller passes
    // the parent's terminalHttpStatus so the semantic status is not lost.
    const outcome = status === "completed"
      ? 200
      : (quotaStatus ?? httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502);
    recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
      ...windowMeta,
      ...((outcome === 429 || outcome === 402) && logCtx?.terminalResetAt !== undefined
        ? { resetAt: logCtx.terminalResetAt } : {}),
      threadId: authCtx.affinityKey,
      fixedAccount: authCtx.fixedAccount,
      modelId,
      probeLeaseId: codexProbeLeaseId(authCtx),
      probeQuotaScope: codexProbeQuotaScope(authCtx),
      transientProbe: codexTransientProbeGrant(authCtx),
      writerGeneration: authCtx.writerGeneration,
      // A mid-stream terminal can carry a semantic 401 long after the credential was
      // replaced. It is never replayed — the client already saw output — but it must
      // not retire the replacement either (#2887).
      ...(authCtx.kind === "pool" ? { credentialGeneration: authCtx.generation } : {}),
    });
  };
}

export interface CodexPoolTraversalState {
  visited: Set<string>;
  identities: CodexCollisionIdentity[];
  deadline: number;
}

export async function rotateCodexPoolOnRefusals(args: {
  traversal: CodexPoolTraversalState;
  upstreamResponse: Response;
  authCtx: CodexAuthContext;
  callerAuthHeaders: Headers;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: CodexPoolAccountRetryArgs["options"];
  codex401ReplayKind: string | null | undefined;
  configuredSendsRemaining: () => number | undefined;
  upstream: AbortController;
  connectMs: number;
  stream: boolean;
  httpOnly: boolean;
  preOutputRefusalHold: () => CodexWsPreOutputRefusalHold | undefined;
  observeModelDenial: (response: Response, authCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>) => Promise<unknown>;
  onPhysicalSend: CodexPoolAccountRetryArgs["onPhysicalSend"];
  onResponse: CodexPoolAccountRetryArgs["onResponse"];
  onRetried: (retry: Extract<CodexPoolAccountRetryResult, { kind: "retried" }>) => void;
}): Promise<{ kind: "done"; upstreamResponse: Response } | { kind: "transport"; authCtx: CodexAuthContext; error: unknown }> {
  let upstreamResponse = args.upstreamResponse;
  let authCtx = args.authCtx;
  while (!isReplayRefusalResponse(upstreamResponse) && usesCodexForwardPoolAuth(authCtx, args.route.provider)) {
    let poolRetryOutcome: number | undefined;
    const model400Denial = await args.observeModelDenial(upstreamResponse, authCtx);
    if (wasAccountAutoPaused(upstreamResponse)) {
      poolRetryOutcome = upstreamResponse.status;
    } else if (model400Denial !== undefined) {
      poolRetryOutcome = 400;
    } else if (!authCtx.fixedAccount && await shouldRetryCodexPoolAccountQuota(upstreamResponse, args.options.abortSignal)) {
      // Pre-stream only: once SSE has begun, mid-stream quota stays terminal.
      // ChatGPT sometimes wraps quota exhaustion in a generic 5xx. Normalize only
      // body-confirmed cases to quota evidence so cooldown and rotation both apply.
      poolRetryOutcome = upstreamResponse.status >= 500 ? 429 : upstreamResponse.status;
    } else if (!authCtx.fixedAccount && shouldRetryCodexPoolAccountTransient(upstreamResponse)) {
      // A plain transient 5xx the same-account retry layer could not absorb. Keep the real
      // status so it records as transient rather than quota.
      poolRetryOutcome = upstreamResponse.status;
    }

    const quotaRotationScope = poolRetryOutcome !== undefined
      ? await codexQuotaRotationScope(upstreamResponse, args.options.abortSignal, poolRetryOutcome) : undefined;
    if (poolRetryOutcome !== undefined && quotaRotationScope !== "non_account" && !isAutomaticReplayBlocked(upstreamResponse)) {
      // A stored Pool replay precludes an account move. The gated-model ladder may continue
      // on the same confirmed account.
      const storedReplaySpent = args.codex401ReplayKind === "stored" && !wasAccountAutoPaused(upstreamResponse);
      const previousPoolAccountId = authCtx.accountId;
      const traversableRefusal = model400Denial !== undefined || quotaRotationScope === "account";
      const retry = await retryCodexPoolOnAlternateAccount({
        traversal: { ...args.traversal, accountRejected: traversableRefusal },
        callerAuthHeaders: args.callerAuthHeaders,
        config: args.config,
        route: args.route,
        parsed: args.parsed,
        logCtx: args.logCtx,
        options: args.options,
        firstAuthCtx: authCtx,
        firstResponse: upstreamResponse,
        outcomeStatus: poolRetryOutcome,
        configuredSendsRemaining: args.configuredSendsRemaining(),
        sameAccountOnly: storedReplaySpent,
        upstream: args.upstream,
        connectMs: args.connectMs,
        stream: args.stream,
        httpOnly: args.httpOnly,
        preOutputRefusalHold: args.preOutputRefusalHold(),
        onPhysicalSend: args.onPhysicalSend,
        onResponse: args.onResponse,
      });
      if (retry.kind === "no-alternate" && retry.upstreamResponse) upstreamResponse = retry.upstreamResponse;
      if (retry.kind === "transport") return { kind: "transport", authCtx: retry.authCtx, error: retry.error };
      if (retry.kind === "retried") {
        authCtx = retry.authCtx;
        upstreamResponse = retry.upstreamResponse;
        args.onRetried(retry);
        if (traversableRefusal && retry.authCtx.accountId !== previousPoolAccountId
          && args.traversal.visited.size < CODEX_POOL_TRAVERSAL_MAX_ACCOUNTS && Date.now() < args.traversal.deadline
          && !isAutomaticReplayBlocked(upstreamResponse)
          && (await shouldRetryCodexPoolAccountModel400(upstreamResponse, args.route.modelId, args.options.abortSignal, args.parsed.modelId)
            || (await codexQuotaRotationScope(upstreamResponse, args.options.abortSignal)) === "account")) continue;
      }
    } else if (poolRetryOutcome !== undefined) {
      // A 5xx-wrapped quota refusal whose rotation is vetoed (e.g. non_account or
      // replay-blocked) must still record the normalized quota outcome before delivery
      // observes only the raw 5xx wire status.
      recordWrappedCodexQuotaOutcome(args.config, authCtx, upstreamResponse, poolRetryOutcome, args.route.modelId);
    }
    break;
  }
  return { kind: "done", upstreamResponse };
}
