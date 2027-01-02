import { formatErrorResponse } from "../../bridge";
import { sanitizeReasoningInputContent } from "../../adapters/openai-responses/reasoning";
import { stripProviderInputItemMetadata } from "../../adapters/openai-responses/request-strips";
import { requiresPlaintextReasoningReplay } from "../../adapters/openai-responses/passthrough";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { codexPoolAffinityKey, type CodexAuthContext } from "../../codex/auth-context";
import { NATIVE_RESERVE_MODEL } from "../../codex/catalog/native-models";
import { CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE, isCodexReserveOptInMissing, isCodexReserveRequestEligible } from "../../codex/loopback-target";
import type { NativeMainRefreshDependencies } from "../../codex/main-account";
import { resolveComboId } from "../../combos";
import { assertModelNotDenied, ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../../lib/error-destination";
import type { RequestExecutionBudget } from "../../lib/request-execution-budget";
import { resolveProviderApiKey } from "../../providers/key-store";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers-destination";
import { captureOpenAiVirtualWirePolicy, resolveOpenAiCompactModel } from "../../providers/openai-virtual-models";
import { ProviderCapabilityError } from "../../providers/registry";
import { repairLegacyDottedToolCallNames } from "../../responses/legacy-dotted-tool-name-repair";
import { parseRequest } from "../../responses/parser";
import { findInvalidRetainedCompactionEnvelope } from "../../responses/retained-compaction";
import { NoEligiblePolicyCandidateError, routeCompactionModel, routeConcreteModel, type RouteResult } from "../../router";
import { evidenceFromBody } from "../../routing/request-evidence";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { CapturedAdmissionPolicy } from "../../types/admission-policy";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, assertRouteAllowedByScope, projectAdmissionModelDeniedLog, resolveAdmissionModelScope } from "../admission-model-scope";
import { ForwardAdmissionCredentialError, hasForwardableCodexBearer, resolveContextPrincipal, validateForwardAdmissionCredential, type DataPlaneAdmission } from "../auth-cors";
import { captureAdmissionPolicy } from "../capture-admission-policy";
import { parseFastOnlyRowId } from "../fast-row";
import { providerCapabilityRefusal } from "../provider-capability-refusal";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "../request-decompress";
import type { RequestLogContext } from "../request-log";
import { reasoningReplayConversationIdFromResponsesRequest, sessionIdHeaderFromRequest, sessionLaneIdFromRequest } from "../request-log-conversation";
import { redactHostedImageDisplayPaths } from "../responses-hosted-image-display";
import { accountChangeFileReferenceRefusal, applyAccountChangeConversationStateScrub, conversationStateBindingFromAuth } from "./account-change-state";
import { prepareDaybreakSelection } from "./codex-daybreak-wire";
import { warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { recallComboForLane } from "./combo-session-recall";
import { applyCompactFastTier } from "./compact-fast-tier";
import { applyCompactionRoutingOverride, autoCompactionAbortResponse, wrapAutoCompactionGpt6LunaErrorResponse, type CompactionRoutingOverride } from "./compaction-routing";
import { isAutoCompactionLunaRoute } from "./gpt-compaction-routing";
import { decodeRequestErrorResponse } from "./core";
import { previewXaiOauthWireModel } from "./core-normalize";
import { hardLockSideRerouteForCompact } from "./hard-lock-side-reroute";

export interface CompactIngressOptions {
  clientModelLabel?: ClientFacingModelLabel;
  advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  compactionRoutingOverride?: CompactionRoutingOverride | null;
  nativeMainRefreshDependencies?: NativeMainRefreshDependencies;
  onRequestBodyRead?: () => void;
  sendBudget?: RequestExecutionBudget;
}

export interface ParsedCompactIngress {
  options: CompactIngressOptions;
  raw: { model: string; input?: unknown; service_tier?: unknown; [key: string]: unknown };
  compactTier?: string;
  compactFastRow: ReturnType<typeof parseFastOnlyRowId>;
  route: RouteResult;
  selectedModelId: string;
  nativeBlue: boolean;
  daybreakCompact: boolean;
  restored: ReturnType<typeof prepareDaybreakSelection>["restored"];
  customReserveForward: boolean;
  compactAccountMode?: "direct" | "pool";
  substituteMainCredential: boolean;
  requestScopedMainCredential: boolean;
}

function applyCompactRouteMetadata(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  admission?: DataPlaneAdmission;
  options: CompactIngressOptions;
  clientModelLabel: ClientFacingModelLabel;
  raw: { model: string; input?: unknown; service_tier?: unknown; [key: string]: unknown };
  compactTier?: string;
  compactFastRow: ReturnType<typeof parseFastOnlyRowId>;
  compactRequestedModel: string;
  route: RouteResult;
}): ParsedCompactIngress | Response {
  const { req, config, logCtx, admission, options, clientModelLabel, raw, compactTier, compactFastRow, compactRequestedModel, route } = args;
  const selectedModelId = route.modelId;
  const { nativeBlue, aliasBlue: daybreakCompact, restored } = prepareDaybreakSelection(
    req, route, config, logCtx, raw,
    admission?.kind === "loopback" && !options.compactionRoutingOverride ? compactRequestedModel : undefined,
  );
  logCtx.requestedModel = compactRequestedModel;
  logCtx.model = selectedModelId;
  logCtx.routeDecision = route.routeDecision;
  logCtx.policyEligibility = route.policyEligibility;
  logCtx.provider = route.codexAccountNamespace ? `${route.providerName}-${route.codexAccountNamespace}` : route.providerName;
  logCtx.spendPoolId = route.providerName;
  logCtx.providerAdapter = route.provider.adapter;
  if (isCodexReserveOptInMissing(config, selectedModelId, admission) && isCanonicalOpenAiForwardProvider(route.provider)) {
    return formatErrorResponse(400, "invalid_request_error", CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE);
  }
  const virtual = resolveOpenAiCompactModel(route.providerName, selectedModelId);
  if (virtual) {
    route.modelId = virtual.wireModelId;
    captureOpenAiVirtualWirePolicy(route, virtual);
    logCtx.model = virtual.selectedModelId;
    logCtx.resolvedModel = virtual.wireModelId;
    logCtx.wireModel = virtual.wireModelId;
  } else {
    logCtx.resolvedModel = route.modelId;
  }
  try {
    assertModelNotDenied(config.deniedModels, clientFacingModelText(clientModelLabel), { providerName: route.providerName, modelId: route.modelId });
  } catch (err) {
    if (err instanceof ModelDeniedError) return modelDeniedResponse(projectModelDeniedLog(err, logCtx));
    throw err;
  }
  if (compactFastRow) applyCompactFastTier(raw, route, config);
  const customReserveForward = selectedModelId === NATIVE_RESERVE_MODEL
    && isCodexReserveRequestEligible(config, admission)
    && isCanonicalOpenAiForwardProvider(route.provider);
  const compactAccountMode = route.codexAccountMode ?? (nativeBlue ? "direct" : undefined);
  const substituteMainCredential = admission?.source === "bearer" && (compactAccountMode !== undefined || customReserveForward);
  const requestScopedMainCredential = compactAccountMode !== undefined && !substituteMainCredential && hasForwardableCodexBearer(req.headers, config);
  if (compactAccountMode === "direct" && !substituteMainCredential) {
    try { validateForwardAdmissionCredential(req.headers, config); }
    catch (err) {
      if (err instanceof ForwardAdmissionCredentialError) return formatErrorResponse(401, "authentication_error", err.message);
      throw err;
    }
  }
  return {
    options, raw, compactTier, compactFastRow, route, selectedModelId, nativeBlue, daybreakCompact,
    restored, customReserveForward, compactAccountMode, substituteMainCredential, requestScopedMainCredential,
  };
}

function recallCompactComboModel(
  req: Request, config: OcxConfig, options: CompactIngressOptions,
  compactFastRow: ReturnType<typeof parseFastOnlyRowId>, compactModel: string,
): string {
  if (!options.compactionRoutingOverride && !compactModel.includes("/") && !compactFastRow && !resolveComboId(config, compactModel)) {
    const recalledComboId = recallComboForLane(config, sessionLaneIdFromRequest(req.headers), compactModel);
    if (recalledComboId) return `combo/${recalledComboId}`;
  }
  return compactModel;
}

export async function parseAndRouteCompactRequest(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  admission: DataPlaneAdmission | undefined,
  baseOptions: CompactIngressOptions,
): Promise<ParsedCompactIngress | Response> {
  let options: CompactIngressOptions = {
    ...baseOptions,
    advisorAdmissionPolicy: baseOptions.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, admission),
  };
  let body: unknown;
  try {
    body = await readJsonRequestBody(req, undefined, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
  } catch (err) {
    return decodeRequestErrorResponse(err, "responses-compact");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return formatErrorResponse(400, "invalid_request_error", "Invalid compaction request body");
  }
  const clientModelLabel = options.clientModelLabel ?? clientFacingModelLabel(options.compactionRoutingOverride?.sourceModel ?? (body as { model?: unknown }).model);
  options = { ...options, clientModelLabel };
  warnEagerCodexToolCatalog(body, req.headers, { surface: "compact", logicalRequest: logCtx });
  redactHostedImageDisplayPaths(body);
  if (!options.compactionRoutingOverride) {
    options = { ...options, compactionRoutingOverride: applyCompactionRoutingOverride(body, req.headers, config, {
      endpoint: "compact", ownerPrincipal: resolveContextPrincipal(req, config, admission) ?? "anonymous",
    }) };
  }
  const abortResponse = autoCompactionAbortResponse(options.compactionRoutingOverride);
  if (abortResponse) return abortResponse;
  const sideReroute = options.compactionRoutingOverride?.autoGptFallback
    ? undefined : await hardLockSideRerouteForCompact(req, config, admission, body, options.compactionRoutingOverride);
  if (sideReroute && "response" in sideReroute) return sideReroute.response;
  if (sideReroute) options = { ...options, compactionRoutingOverride: sideReroute.override };
  const raw = body as { model?: unknown; input?: unknown; service_tier?: unknown; [key: string]: unknown };
  if (typeof raw.model !== "string" || raw.model.length === 0) {
    return formatErrorResponse(400, "invalid_request_error", "compaction request requires a model");
  }
  const invalidEnvelope = findInvalidRetainedCompactionEnvelope(raw.input);
  if (invalidEnvelope) return formatErrorResponse(400, "invalid_request_error", invalidEnvelope.message);
  options.onRequestBodyRead?.();
  const rawModel = raw.model;
  const compactTier = typeof raw.service_tier === "string" ? raw.service_tier : undefined;
  const compactFastRow = parseFastOnlyRowId(config, () => rawModel);
  let compactModel = compactFastRow ? compactFastRow.baseId : rawModel;
  if (compactFastRow) raw.model = compactModel;
  const compactRequestedModel = options.compactionRoutingOverride?.sourceModel ?? (compactFastRow ? `${compactFastRow.baseId}--fast` : rawModel);
  compactModel = recallCompactComboModel(req, config, options, compactFastRow, compactModel);
  if (raw.model !== compactModel) raw.model = compactModel;
  let route: RouteResult;
  try {
    route = options.compactionRoutingOverride?.autoGptFallback
      ? routeConcreteModel(config, compactModel)
      : routeCompactionModel(config, compactModel, evidenceFromBody(raw));
    if (options.compactionRoutingOverride?.autoGptFallback && !isAutoCompactionLunaRoute(route)) {
      return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride,
        formatErrorResponse(503, "service_unavailable_error", "Luna compaction destination changed."));
    }
    const callerTier = raw.service_tier;
    assertRouteAllowedByScope(resolveAdmissionModelScope(config, admission), clientModelLabel, {
      providerName: route.providerName,
      modelId: previewXaiOauthWireModel({
        options: { serviceTier: compactFastRow ? "priority" : typeof callerTier === "string" ? callerTier : undefined },
      }, route, config, "responses"),
    });
  } catch (err) {
    if (err instanceof ProviderCapabilityError) return providerCapabilityRefusal(err);
    if (err instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(err, logCtx));
    if (err instanceof ModelDeniedError) return modelDeniedResponse(projectModelDeniedLog(err, logCtx, clientFacingModelText(clientModelLabel)));
    if (err instanceof NoEligiblePolicyCandidateError) logCtx.routeDecision = err.trace;
    return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride,
      formatErrorResponse(404, "invalid_request_error", err instanceof Error ? err.message : String(err)));
  }
  return applyCompactRouteMetadata({
    req, config, logCtx, admission, options, clientModelLabel,
    raw: raw as ParsedCompactIngress["raw"], compactTier, compactFastRow, compactRequestedModel, route,
  });
}

export function prepareCompactBodyAndGateway(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  admission?: DataPlaneAdmission;
  ingress: ParsedCompactIngress;
  compactProvider: OcxProviderConfig;
  headers: Headers;
  authCtx: CodexAuthContext;
}): Response | {
  compactBody: Record<string, unknown>;
  headers: Headers;
  compactPrincipalId?: string;
  gatewayTransport?: ReturnType<typeof buildResponsesTransport>;
  gatewayReplayParsed?: OcxParsedRequest;
  compactUrl: string;
} {
  const { req, config, logCtx, admission, ingress, compactProvider, authCtx } = args;
  let headers = args.headers;
  const { reasoning: _reasoning, ...compactBodyRaw } = ingress.raw as typeof ingress.raw & { reasoning?: unknown };
  if (ingress.restored) Object.assign(compactBodyRaw, { access_programs: ingress.restored });
  if (config.autoSpeed?.enabled && typeof compactBodyRaw.service_tier === "string"
    && compactBodyRaw.service_tier.trim().toLowerCase() === "auto") delete compactBodyRaw.service_tier;
  const isOpenAi = isOpenAiOperatedResponsesDestination(compactProvider);
  const requirePlaintext = !isOpenAi && requiresPlaintextReasoningReplay(compactProvider);
  const compactBody = repairLegacyDottedToolCallNames(stripProviderInputItemMetadata(sanitizeReasoningInputContent(compactBodyRaw, {
    preserveRawReasoningContent: !isOpenAi && compactProvider.preserveResponsesReasoningContent === true,
    dropNullContentChannel: !isOpenAi,
    stripEncryptedContent: requirePlaintext,
    requirePlaintextReasoning: requirePlaintext,
  }))) as Record<string, unknown>;
  const binding = conversationStateBindingFromAuth(authCtx, codexPoolAffinityKey(req.headers));
  if (binding) {
    const refusal = accountChangeFileReferenceRefusal({ body: ingress.raw, bindingKey: binding.bindingKey, servingAccountId: binding.accountId });
    if (refusal) return refusal;
    applyAccountChangeConversationStateScrub({ body: ingress.raw, headers, bindingKey: binding.bindingKey, servingAccountId: binding.accountId, logCtx });
    applyAccountChangeConversationStateScrub({ body: compactBody, bindingKey: binding.bindingKey, servingAccountId: binding.accountId, logCtx });
  }
  const compactPrincipalId = resolveContextPrincipal(req, config, admission);
  const gatewayTransport = !isCanonicalOpenAiForwardProvider(compactProvider) && compactProvider.supportsNativeCompactEndpoint === true
    ? buildResponsesTransport(
      { ...compactProvider, apiKey: compactProvider.apiKey ? resolveProviderApiKey(compactProvider.apiKey) : undefined },
      { headers: req.headers },
      { clientPrincipalId: compactPrincipalId },
    )
    : undefined;
  if (gatewayTransport) {
    headers = new Headers(gatewayTransport.headers);
    if (binding) applyAccountChangeConversationStateScrub({ body: compactBody, headers, bindingKey: binding.bindingKey, servingAccountId: binding.accountId, logCtx });
  }
  const gatewayReplayParsed = gatewayTransport ? parseRequest(ingress.raw) : undefined;
  if (gatewayReplayParsed) {
    gatewayReplayParsed.modelId = ingress.route.modelId;
    gatewayReplayParsed._clientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
    const clientThreadId = reasoningReplayConversationIdFromResponsesRequest({
      clientThreadId: gatewayReplayParsed._clientThreadId,
      threadIdHeader: req.headers.get("thread-id"),
      cursorConversationId: gatewayReplayParsed._cursorConversationId,
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    });
    if (clientThreadId) gatewayReplayParsed._reasoningReplayScope = { clientThreadId, clientPrincipalId: compactPrincipalId };
  }
  const base = isCanonicalOpenAiForwardProvider(compactProvider) ? CODEX_FORWARD_BASE_URL : (compactProvider.baseUrl ?? "").replace(/\/+$/, "");
  const compactUrl = gatewayTransport ? `${gatewayTransport.url.replace(/\/+$/, "")}/compact` : `${base}/responses/compact`;
  return { compactBody, headers, compactPrincipalId, gatewayTransport, gatewayReplayParsed, compactUrl };
}
