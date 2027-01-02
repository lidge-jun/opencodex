import { hostedAdvisorCredentials } from "../../adapters/anthropic/advisor-tool";
import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { isOpenCodeGoResponsesUrl } from "../../adapters/opencode-go-additional-tools";
import { applyChatToolDispatch } from "../../claude/chat-tool-dispatch";
import { isRec } from "../../claude/inbound-records";
import { appendLoadedToolDefinitions, toolLoadingModelMatches } from "../../claude/inbound-tool-loading";
import type { RequestExecutionBudget } from "../../lib/request-execution-budget";
import { observeResponseSendReadings } from "../../lib/response-send-readings";
import { observeResponseServedModel } from "../../lib/response-served-model";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { usesApiKeyAccount } from "../../providers/label";
import { releaseProviderRequestSlot, waitForProviderRequestSlot, type ProviderRequestSlot } from "../../providers/request-pacing";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import { bindAttemptDeliveryRecorder } from "../../usage/attempt-delivery";
import { recordObservedServedModel, type AttemptRecoveryKind } from "../../usage/log";
import { withIncompleteCharges, withoutProviderCost } from "../../usage/provider-cost";
import { persistentResponsesAdapter } from "../../adapters/openai-responses/persistent";
import { resolveAdapter } from "../adapter-resolve";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { resolvePassiveRouteSubjectId } from "../passive-route-linker";
import { noteProviderAttemptSend, rebindCacheDiagnosticBody, recordAdapterReasoning, recordAdapterTier, recordAdapterTierMetadata, recordAttemptRequestedEffort, recordKeyAttemptUsage, type RequestLogContext } from "../request-log";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import { completeParsedAttemptCharge, noteMissingAttemptCharge, noteParsedAttemptUsage } from "../request-log-attempt-usage";
import { observeProviderFailureEvent } from "../request-log-failure-detail";
import { bindCodexDaybreakWire, isCodexDaybreakAlias, requestsNativeDaybreak } from "./codex-daybreak-wire";
import { attachInheritedConfigurationUpdateReasoning } from "./configuration-update-effort";
import type { HandleResponsesOptions, ResponsesAdmissionState } from "./core-options";
import { deepSeekImageFileBody, needsDeepSeekImageFiles } from "./deepseek-image-files";
import { providerFetch } from "./provider-fetch";
import type { HostedAdvisorSpendRefusal } from "./policy-request-scope";
import type { PreparedResponsesRequest } from "./request-prepare";
import { copilotInferenceReceipts, type DispatchBinding, type TransportMutableState } from "./transport-copilot-negotiation";

export type HostedAdvisorDispatchEntry = {
  credential: NonNullable<ReturnType<typeof hostedAdvisorCredentials.get>>;
  rebuild: (refusal: HostedAdvisorSpendRefusal, signal: AbortSignal) => Promise<AdapterRequest>;
};

type AccountingArgs = {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  requestState: Pick<PreparedResponsesRequest, "route" | "inboundWire">;
  state: TransportMutableState;
};

function bindKeyUsageFromBridgeForRequest(
  args: AccountingArgs,
  markMissingUsage: (attempt: RequestLogContext["activeAttempt"]) => void,
  usage: OcxUsage | undefined,
  sidecarUsage = false,
): void {
  const { logCtx, options, requestState, state } = args;
  logCtx.usageFromBridge = true;
  if (logCtx.activeAttempt && sealedCredentialRefusals.has(logCtx.activeAttempt)) return;
  if (usesApiKeyAccount(requestState.route.provider)) {
    if (!logCtx.activeAttempt?.usage && usage) recordKeyAttemptUsage(logCtx, usage);
    markMissingUsage(logCtx.activeAttempt);
    const parsedUsage = logCtx.activeAttempt?.usage;
    const metered = sidecarUsage && usage && usage.providerCost === undefined ? withoutProviderCost(parsedUsage) : parsedUsage;
    logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, metered);
    if (logCtx.activeAttempt) logCtx.activeAttempt.usage = logCtx.usage;
  } else if (state.guardedOAuthAttemptOrdinal !== undefined && logCtx.activeAttempt?.ordinal !== state.guardedOAuthAttemptOrdinal) {
    markMissingUsage(logCtx.activeAttempt);
    logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, logCtx.activeAttempt?.usage);
  } else if (usage) {
    logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, usage);
    if (logCtx.activeAttempt) logCtx.activeAttempt.usage = logCtx.usage;
  }
  options.onBridgeUsageBound?.();
}

export function createTransportAttemptAccounting(args: AccountingArgs) {
  const { config, logCtx, requestState, state } = args;
  const { route, inboundWire } = requestState;
  const attemptsMissingUsage = new Set<number>();
  const attemptSendDeferred = (): boolean =>
    usesApiKeyAccount(route.provider) || (route.providerName === "github-copilot" && route.provider.authMode !== "forward");
  const noteRoutedAttemptSend = (estimate: number | undefined, recovery?: AttemptRecoveryKind): void => {
    if (attemptSendDeferred()) state.pendingKeySend = { estimate, recovery };
    else noteProviderAttemptSend(logCtx, route.providerName, route.provider, estimate, recovery);
  };
  const commitRoutedAttemptSend = (estimate: number | undefined, recovery?: AttemptRecoveryKind, resolved = state.copilotCandidate): void => {
    if (state.copilotCandidate) {
      logCtx.model = state.copilotCandidate.model;
      logCtx.providerAdapter = state.copilotCandidate.adapter;
      if (state.copilotCandidate.accountLogLabel) logCtx.accountLogLabel = state.copilotCandidate.accountLogLabel;
      else delete logCtx.accountLogLabel;
      if (state.servingOAuthSnapshot) {
        state.genericFailoverAccountId = state.servingOAuthSnapshot.accountId;
        state.sentOAuthSnapshot = state.servingOAuthSnapshot;
      }
    }
    noteProviderAttemptSend(logCtx, route.providerName, route.provider, estimate, recovery, resolved);
  };
  const commitKeyAttemptSend = (): void => {
    if (!attemptSendDeferred()) return;
    const pending = state.pendingKeySend;
    state.pendingKeySend = undefined;
    commitRoutedAttemptSend(pending?.estimate ?? logCtx.usageLogInputTokens, pending?.recovery);
  };
  const bindPassiveSubject = (adapter: string, model: string): void => {
    const attempt = logCtx.activeAttempt;
    if (!attempt || sealedCredentialRefusals.has(attempt)) return;
    const subject = resolvePassiveRouteSubjectId(config, route.providerName, model, route.provider, inboundWire, adapter);
    if (subject) attempt.labRouteSubjectId = subject;
    else delete attempt.labRouteSubjectId;
  };
  const stampAdapterAttemptMetadata = (request: AdapterRequest, adapterName: string): void => {
    logCtx.providerAdapter = adapterName;
    logCtx.usageLogInputTokens = request.usageLog?.inputTokens;
    attachInheritedConfigurationUpdateReasoning(logCtx, request);
    recordAdapterReasoning(logCtx, request);
    recordAdapterTier(logCtx, request);
  };
  const commitRunTurnAttemptSend = (requestParsed: OcxParsedRequest, recovery?: AttemptRecoveryKind): void => {
    const selected = state.runTurnAdapter!;
    state.pendingKeySend = undefined;
    commitRoutedAttemptSend(logCtx.usageLogInputTokens, recovery, { model: route.modelId, adapter: selected.name });
    logCtx.providerAdapter = selected.name;
    bindPassiveSubject(selected.name, route.modelId);
    recordAttemptRequestedEffort(logCtx);
    recordAdapterTierMetadata(logCtx, selected.tierLogForRunTurn?.(requestParsed));
  };
  const commitAdapterAttemptSend = (request: AdapterRequest, adapter: string, recovery?: AttemptRecoveryKind): void => {
    state.pendingKeySend = undefined;
    const identity = state.copilotCandidate ?? { model: route.modelId, adapter };
    commitRoutedAttemptSend(request.usageLog?.inputTokens, recovery, identity);
    stampAdapterAttemptMetadata(request, identity.adapter);
  };
  const createCredentialReplayAttempt = (status: number, recovery: AttemptRecoveryKind) => {
    sealCredentialRefusal(logCtx, status, recovery);
    let dispatched = false;
    return (request: AdapterRequest, adapter: string, transportRecovery?: AttemptRecoveryKind): void => {
      const identity = state.copilotCandidate ?? { model: route.modelId, adapter };
      if (!dispatched) state.pendingKeySend = undefined;
      commitRoutedAttemptSend(request.usageLog?.inputTokens, dispatched ? transportRecovery : recovery, identity);
      if (dispatched) return;
      bindPassiveSubject(identity.adapter, identity.model);
      stampAdapterAttemptMetadata(request, identity.adapter);
      dispatched = true;
    };
  };
  const markMissingUsage = (attempt: typeof logCtx.activeAttempt): void => {
    if (attempt?.usage && attemptsMissingUsage.has(attempt.ordinal)) attempt.usage = withIncompleteCharges(attempt.usage);
  };
  return {
    attemptsMissingUsage, markMissingUsage, attemptSendDeferred, noteRoutedAttemptSend, commitRoutedAttemptSend,
    commitKeyAttemptSend, bindPassiveSubject, commitRunTurnAttemptSend, commitAdapterAttemptSend, createCredentialReplayAttempt,
    isCurrentInferenceResponse: (response: Response): boolean => {
      if (route.providerName !== "github-copilot" || route.provider.authMode === "forward") return true;
      const receipt = copilotInferenceReceipts.get(response);
      const attempt = logCtx.activeAttempt;
      return receipt !== undefined && receipt.attempt === attempt && receipt.ordinal === attempt.ordinal && receipt.sendCount === attempt.sendCount;
    },
    trackGuardedOAuthAttemptUsage: (): void => { if (route.provider.authMode === "oauth") state.guardedOAuthAttemptOrdinal = logCtx.activeAttempt?.ordinal; },
    noteAttemptMissingCharge: (): void => {
      if (logCtx.activeAttempt) noteMissingAttemptCharge(logCtx.activeAttempt);
      if (logCtx.usage?.providerCost !== undefined) logCtx.usage = withoutProviderCost(logCtx.usage);
    },
    bindKeyUsageFromBridge: (usage: OcxUsage | undefined, sidecarUsage = false): void => bindKeyUsageFromBridgeForRequest(args, markMissingUsage, usage, sidecarUsage),
  };
}

type SelectionResolverArgs = {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  req: Request;
  admissionState: ResponsesAdmissionState;
  requestState: Pick<PreparedResponsesRequest, "route" | "parsed" | "inboundWire" | "substituteMainCredential" | "translatorBudget">;
  state: TransportMutableState;
  requestBindings: WeakMap<AdapterRequest, DispatchBinding>;
  adapterBindings: WeakMap<ProviderAdapter, DispatchBinding>;
  hostedAdvisorDispatches: WeakMap<AdapterRequest, HostedAdvisorDispatchEntry>;
  selectionIsCurrent: (binding: DispatchBinding | undefined) => boolean;
  refreshRunTurnAdapter: (requestParsed: OcxParsedRequest) => Promise<ProviderAdapter>;
  commitKeyAttemptSend: () => void;
  attemptsMissingUsage: Set<number>;
  markMissingUsage: (attempt: RequestLogContext["activeAttempt"]) => void;
};

async function executeSingleAdapterTurnAttempt(
  args: SelectionResolverArgs,
  rawRunTurns: WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>,
  selectedAdapter: ProviderAdapter,
  attempt: number,
  selectionRefreshed: boolean,
  [requestParsed, incoming, emit]: Parameters<NonNullable<ProviderAdapter["runTurn"]>>,
): Promise<{ refused: boolean }> {
  const { config, options, requestState: { route }, adapterBindings, selectionIsCurrent, commitKeyAttemptSend } = args;
  const binding = adapterBindings.get(selectedAdapter), run = rawRunTurns.get(selectedAdapter);
  if (!run) throw new Error("Selected provider no longer supports this turn transport");
  let sent = false, refused = false, attemptSlot: ProviderRequestSlot | undefined;
  try {
    attemptSlot = attempt === 0 && !selectionRefreshed && incoming.pacingSlot
      ? incoming.pacingSlot : await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, incoming.abortSignal);
    incoming.abortSignal?.throwIfAborted();
    if (!selectionIsCurrent(binding)) { refused = true; throw new Error("Account selection changed before turn admission"); }
    const beforeCredentialSend = (): void => {
      incoming.abortSignal?.throwIfAborted();
      incoming.beforeCredentialSend?.();
      if (!selectionIsCurrent(binding)) { refused = !sent; throw new Error("Account selection changed before turn dispatch"); }
    };
    const beforePhysicalSend = (): void => {
      incoming.abortSignal?.throwIfAborted();
      if (sent) {
        const distributedKey = binding?.kind === "api-key" && (binding.provider._apiKeyAttempt?.distributed || binding.provider._apiKeyAttempt?.cacheAffinity);
        if (distributedKey && !selectionIsCurrent(binding)) throw new Error("API key became unavailable during the turn");
        return;
      }
      beforeCredentialSend(); incoming.beforePhysicalSend?.();
    };
    const fetch = providerFetch(route.provider, options.codexWsRuntimeIdentity, {
      providerName: route.providerName, modelId: route.modelId, pacingSlotAcquired: true, pacingSlot: attemptSlot, turnScopedPacing: true,
      accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined }, headers),
      beforeDispatch: beforePhysicalSend,
      onPhysicalDispatch: () => { sent = true; if (incoming.onGuardedDispatch) incoming.onGuardedDispatch(); else if (!selectedAdapter.reportsPhysicalSends) commitKeyAttemptSend(); },
    });
    await run(requestParsed, { ...incoming, pacingSlot: attemptSlot, providerFetch: fetch, beforePhysicalSend, beforeCredentialSend, onPhysicalSend: send => { sent = true; incoming.onPhysicalSend?.(send); } }, event => { if (!refused) emit(event); });
  } catch (error) { if (!refused) throw error; }
  finally { releaseProviderRequestSlot(attemptSlot); }
  return { refused };
}

async function runSelectedAdapterTurn(
  args: SelectionResolverArgs,
  rawRunTurns: WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>,
  selectedAdapter: ProviderAdapter,
  ...runTurnArgs: Parameters<NonNullable<ProviderAdapter["runTurn"]>>
): Promise<void> {
  const [requestParsed, incoming] = runTurnArgs;
  const { options, adapterBindings, selectionIsCurrent, refreshRunTurnAdapter } = args;
  const producer = options.sendBudget && "beginSpendProducer" in options.sendBudget
    ? (options.sendBudget as RequestExecutionBudget).beginSpendProducer?.() : undefined;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      incoming.abortSignal?.throwIfAborted();
      const selectionRefreshed = !selectionIsCurrent(adapterBindings.get(selectedAdapter));
      if (attempt === 0 && selectionRefreshed) releaseProviderRequestSlot(incoming.pacingSlot);
      if (selectionRefreshed) selectedAdapter = await refreshRunTurnAdapter(requestParsed);
      const { refused } = await executeSingleAdapterTurnAttempt(args, rawRunTurns, selectedAdapter, attempt, selectionRefreshed, runTurnArgs);
      if (!refused) return;
      if (attempt < 2) selectedAdapter = await refreshRunTurnAdapter(requestParsed);
    }
    throw new Error("Account selection changed repeatedly before turn dispatch");
  } finally { producer?.close(); }
}

function wrapAdapterToolLoadingAndAdvisor(args: SelectionResolverArgs, resolved: ProviderAdapter, provider: OcxProviderConfig): void {
  const { config, logCtx, options, requestState, state, hostedAdvisorDispatches } = args;
  const { route, parsed, inboundWire } = requestState;
  const discovery = options.anthropicToolLoadingSource;
  const directToolLoadingRoute = inboundWire === "anthropic" && !options.comboAttempt && !route.combo && route.routeKind !== "combo"
    && route.routeKind !== "policy" && !options.policyFallbackCandidate && !options.policyRequestScope?.eligibility;
  const wireModel = `${route.providerName}/${parsed._wireModelOverride ?? route.modelId}`;
  if (discovery && directToolLoadingRoute && provider.adapter === "openai-chat" && toolLoadingModelMatches(config.claudeCode?.chatToolDispatchModels, wireModel)) {
    applyChatToolDispatch(resolved, discovery);
  }
  if (discovery && directToolLoadingRoute && provider.adapter === "openai-responses" && toolLoadingModelMatches(config.claudeCode?.appendOnlyToolLoadingModels, wireModel)) {
    const buildWithOriginalCatalog = resolved.buildRequest.bind(resolved);
    resolved.buildRequest = (requestParsed, incoming) => {
      const destination = buildResponsesTransport(provider, incoming).url;
      if (isOpenCodeGoResponsesUrl(destination) || isXaiResponsesDestination({ baseUrl: destination })) return buildWithOriginalCatalog(requestParsed, incoming);
      const original = requestParsed._rawBody;
      const projected = isRec(original) ? appendLoadedToolDefinitions(original, discovery) : original;
      if (projected === original) return buildWithOriginalCatalog(requestParsed, incoming);
      rebindCacheDiagnosticBody(projected, logCtx.cacheDiagnosticDraft);
      return buildWithOriginalCatalog({ ...requestParsed, _rawBody: projected }, incoming);
    };
  }
  const buildWithHostedAdvisorPolicy = resolved.buildRequest.bind(resolved);
  resolved.buildRequest = (requestParsed, incoming) => {
    state.hostedAdvisorSpendGuard?.(requestParsed, provider);
    const built = buildWithHostedAdvisorPolicy(requestParsed, incoming);
    if (resolved.name !== "anthropic") return built;
    return Promise.resolve(built).then(request => {
      const credential = hostedAdvisorCredentials.get(request);
      if (credential) hostedAdvisorDispatches.set(request, {
        credential,
        rebuild: async (refusal, signal) => {
          if (!state.hostedAdvisorSpendGuard) throw refusal;
          state.hostedAdvisorSpendGuard(requestParsed, provider, refusal);
          state.hostedAdvisorCredentialWithheld = true;
          const rebuilt = await buildWithHostedAdvisorPolicy(requestParsed, { ...incoming, abortSignal: signal });
          if (hostedAdvisorCredentials.has(rebuilt)) throw refusal;
          return rebuilt;
        },
      });
      return request;
    });
  };
}

function attachDeepSeekUploadWrapper(
  args: SelectionResolverArgs,
  resolved: ProviderAdapter,
  binding: DispatchBinding | undefined,
): void {
  const { options, req, requestState, requestBindings, selectionIsCurrent } = args;
  const { route } = requestState;
  const build = resolved.buildRequest.bind(resolved);
  const fileProvider = route.provider;
  const fileProviderName = route.providerName;
  const fileConsentGeneration = captureConfigGeneration();
  resolved.buildRequest = async (requestParsed, incoming) => {
    const guardedIncoming = incoming ? { ...incoming, beforePhysicalSend: () => { incoming.beforePhysicalSend?.(); if (!selectionIsCurrent(binding)) throw new Error("Credential selection changed before auxiliary send"); } } : incoming;
    const request = await build(requestParsed, guardedIncoming);
    if (binding) requestBindings.set(request, binding);
    const allowedImageFileModels = fileProvider.modelCapabilities
      ? Object.entries(fileProvider.modelCapabilities).filter(([, cap]) => cap?.deepseekImageFiles === true).map(([model]) => model) : [];
    if (!allowedImageFileModels.includes(request.outboundModelId ?? requestParsed.modelId) || !needsDeepSeekImageFiles(request)) return request;
    const consentModel = request.outboundModelId ?? requestParsed.modelId;
    try {
      const uploadFetch = providerFetch(fileProvider, options.codexWsRuntimeIdentity, {
        httpOnly: true, providerName: fileProviderName, modelId: requestParsed.modelId,
        beforeDispatch: () => {
          if (!selectionIsCurrent(binding)) throw new Error("Credential selection changed before image upload");
          if (captureConfigGeneration() !== fileConsentGeneration || fileProvider.modelCapabilities?.[consentModel]?.deepseekImageFiles !== true) {
            throw new Error("DeepSeek image file consent changed before image upload");
          }
        },
      });
      const uploadSignal = incoming.abortSignal ?? options.abortSignal ?? req.signal;
      const pacedUpload: typeof fetch = incoming.dispatchPacingHeld
        ? (async (input, init) => {
          const slot = await waitForProviderRequestSlot(fileProviderName, fileProvider, requestParsed.modelId, init?.signal ?? uploadSignal, { concurrency: false });
          try { return await uploadFetch.unpacedFetch!(input, init); }
          finally { releaseProviderRequestSlot(slot); }
        }) as typeof fetch
        : uploadFetch;
      const body = await deepSeekImageFileBody(request, pacedUpload, uploadSignal, { allowedModels: allowedImageFileModels, budget: incoming.translatorBudget });
      if (body !== undefined) {
        request.releaseBodyObservation?.();
        request.body = body;
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        request.headers = Object.fromEntries(headers);
        request.releaseBodyObservation = incoming.translatorBudget.observeExternallyCapped("passthrough_serialization", Buffer.byteLength(body, "utf8"));
      }
    } catch (error) { request.releaseBodyObservation?.(); throw error; }
    return request;
  };
}

function attachAdapterObserversAndUpload(
  args: SelectionResolverArgs,
  rawRunTurns: WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>,
  resolved: ProviderAdapter,
  provider: OcxProviderConfig,
  binding: DispatchBinding | undefined,
): void {
  const { logCtx, requestState, state, attemptsMissingUsage, markMissingUsage } = args;
  const observedResponses = new WeakSet<object>();
  const countedReadings = new WeakSet<object>();
  const parserOwnsUsage = (): boolean => usesApiKeyAccount(provider) || state.guardedOAuthAttemptOrdinal !== undefined;
  const observeUsage = (event: AdapterEvent, response: object): void => {
    if (!("usage" in event) || !event.usage) return;
    const attempt = logCtx.activeAttempt;
    if (!countedReadings.has(response)) {
      countedReadings.add(response);
      if (attempt && !sealedCredentialRefusals.has(attempt)) noteParsedAttemptUsage(attempt);
    }
    if (parserOwnsUsage() && !observedResponses.has(response)) {
      observedResponses.add(response);
      recordKeyAttemptUsage(logCtx, event.usage);
      markMissingUsage(attempt);
    }
  };
  const observeLeg = (response: object) => {
    const recordSpend = logCtx.spendTracker?.captureRoutedSendUsage?.();
    const ordinal = logCtx.activeAttempt?.ordinal;
    let reported = false, readings = 0;
    const releaseReadings = observeResponseSendReadings(response, reading => { recordSpend?.(reading ?? null, readings === 0 ? "issuing" : "newest"); readings++; });
    const end = (): void => {
      releaseReadings();
      if (reported || ordinal === undefined || !parserOwnsUsage()) return;
      attemptsMissingUsage.add(ordinal);
      const live = logCtx.activeAttempt;
      markMissingUsage(live?.ordinal === ordinal ? live : logCtx.attempts?.find(attempt => attempt !== live && attempt.ordinal === ordinal));
    };
    return {
      event(event: AdapterEvent): void {
        if (!reported && "usage" in event && event.usage) { reported = true; if (readings === 0) recordSpend?.(event.usage); }
        if (event.type === "done" || event.type === "incomplete" || event.type === "error") end();
      },
      end,
    };
  };
  const delivery = bindAttemptDeliveryRecorder(requestState.translatorBudget, () => {
    const attempt = logCtx.activeAttempt;
    return attempt && !sealedCredentialRefusals.has(attempt) ? attempt : undefined;
  });
  const observeEvent = (event: AdapterEvent, response: object): void => {
    delivery.noteAdapterEvent();
    observeUsage(event, response);
    observeProviderFailureEvent(logCtx, event);
  };
  const parseStream = resolved.parseStream.bind(resolved);
  resolved.parseStream = async function* (...parseArgs) {
    const leg = observeLeg(parseArgs[0]);
    try { for await (const event of parseStream(...parseArgs)) { observeEvent(event, parseArgs[0]); leg.event(event); yield event; } }
    finally { leg.end(); }
  };
  if (resolved.parseResponse) {
    const parseResponse = resolved.parseResponse.bind(resolved);
    resolved.parseResponse = async (...parseArgs) => {
      const leg = observeLeg(parseArgs[0]);
      const events = await parseResponse(...parseArgs);
      events.forEach(event => { observeEvent(event, parseArgs[0]); leg.event(event); });
      leg.end();
      return events;
    };
  }
  attachDeepSeekUploadWrapper(args, resolved, binding);
  if (resolved.runTurn) {
    const runTurn = resolved.runTurn.bind(resolved);
    rawRunTurns.set(resolved, (requestParsed, incoming, emit) => {
      const response = {};
      return runTurn(requestParsed, incoming, event => { observeEvent(event, response); emit(event); });
    });
    resolved.runTurn = (requestParsed, incoming, emit) => runSelectedAdapterTurn(args, rawRunTurns, resolved, requestParsed, incoming, emit);
  }
}

function bindAdapterReasoning(adapter: ProviderAdapter, logCtx: RequestLogContext): ProviderAdapter {
  const record = (reasoningLog: AdapterRequest["reasoningLog"]) => recordAdapterReasoning(logCtx, { reasoningLog });
  const fetchResponse = adapter.fetchResponse?.bind(adapter);
  if (fetchResponse) {
    adapter.fetchResponse = (request, ctx) => fetchResponse(request, request.reasoningLog ? { ...ctx, onReasoningLog: record } : ctx);
  }
  const run = adapter.runTurn?.bind(adapter);
  if (!run) return adapter;
  adapter.runTurn = (parsed, incoming, emit) => {
    let pending: AdapterRequest["reasoningLog"];
    const guarded = incoming.onGuardedDispatch;
    const deferred = adapter.reportsPhysicalSends || guarded;
    if (!deferred) record(undefined);
    return run(parsed, {
      ...incoming,
      onReasoningLog(log) {
        pending = log;
        if (!deferred) record(log);
      },
      onPhysicalSend(send) {
        incoming.onPhysicalSend?.(send);
        if (adapter.reportsPhysicalSends) record(pending);
      },
      onGuardedDispatch: guarded && (() => { guarded(); record(pending); }),
    }, emit);
  };
  return adapter;
}

export function createSelectionAdapterResolver(args: SelectionResolverArgs) {
  const { config, logCtx, admissionState, requestState, state, adapterBindings } = args;
  const { route, parsed } = requestState;
  const rawRunTurns = new WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>();
  return (provider: OcxProviderConfig, retention = config.cacheRetention): ProviderAdapter => {
    if (state.copilotAutoAdapter) provider = { ...provider, adapter: state.copilotAutoAdapter };
    // A managed turn reads and checks every reply itself, so it cannot relay a Responses stream.
    const create = (row: OcxProviderConfig) => resolveAdapter(row, retention, route.providerName);
    const resolved = args.options.providerPersistent && provider.adapter === "openai-responses" ? persistentResponsesAdapter(create, provider) : create(provider);
    bindCodexDaybreakWire(resolved, provider, route.modelId, admissionState.authCtx, requestState.substituteMainCredential,
      !isCodexDaybreakAlias(route.modelId) && requestsNativeDaybreak(provider, parsed._rawBody));
    wrapAdapterToolLoadingAndAdvisor(args, resolved, provider);
    const bindServedModel = (response: object): void => { observeResponseServedModel(response, model => recordObservedServedModel(logCtx, model)); };
    if (resolved.parseStream) {
      const parseStreamServed = resolved.parseStream.bind(resolved);
      resolved.parseStream = (...parseArgs) => { bindServedModel(parseArgs[0]); return parseStreamServed(...parseArgs); };
    }
    if (resolved.parseResponse) {
      const parseResponseServed = resolved.parseResponse.bind(resolved);
      resolved.parseResponse = (...parseArgs) => { bindServedModel(parseArgs[0]); return parseResponseServed(...parseArgs); };
    }
    if (route.provider.authMode === "forward") return bindAdapterReasoning(resolved, logCtx);
    const binding: DispatchBinding | undefined = route.provider.authMode === "oauth"
      ? state.oauthSelection && state.servingOAuthSnapshot ? { kind: "oauth", selection: { ...state.oauthSelection }, snapshot: state.servingOAuthSnapshot } : undefined
      : { kind: "api-key", provider: { ...route.provider } };
    if (binding) adapterBindings.set(resolved, binding);
    attachAdapterObserversAndUpload(args, rawRunTurns, resolved, provider, binding);
    return bindAdapterReasoning(resolved, logCtx);
  };
}
