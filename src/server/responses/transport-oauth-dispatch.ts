import { formatErrorResponse } from "../../bridge";
import { resolveAnthropicMessagesUrl } from "../../adapters/anthropic";
import { stripHostedAdvisorBeta } from "../../adapters/anthropic/advisor-tool";
import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { markProxyError } from "../../lib/client-error-body";
import { copyVertexRequestAuthority, hasVertexRequestAuthority, vertexRequestAuthorityIsCurrent } from "../../lib/gcp-adc";
import { isLocalUpstream } from "../../lib/local-upstream";
import { captureCurrentPhysicalSendUsage, rebindPhysicalSend, recordCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { OAuthLoginRequiredError } from "../../oauth";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { bindAnthropicRefusalCredentialForSend } from "../../oauth/anthropic-account-refusal";
import type { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { AnthropicAccountCooldownError, type anthropicRoutingFor } from "../../oauth/anthropic-routing";
import { anthropicPhysicalSendOwnershipIsCurrent, captureAnthropicPhysicalSendOwnership, type AnthropicPhysicalSendOwnership } from "../../oauth/anthropic-send-ownership";
import { credentialGeneration, getAccountCredentialWithStatus } from "../../oauth/store";
import { anthropicBillingPhysicalFetch } from "../../providers/anthropic-billing-ownership";
import type { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { distributedKeyPhysicalFetch, hasConflictingApiKeyHeaders } from "../../providers/api-key-response-ownership";
import { passiveKeyPhysicalFetch } from "../../providers/passive-key-observation";
import { recordAnthropicAccountQuotaFromHeadersForInstance } from "../../providers/quota";
import { providerConnectTimeoutMs, resolveConnectTimeoutMs } from "../../stall-timeout";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { AdmissionModelDeniedError } from "../admission-model-scope";
import type { RequestLogContext } from "../request-log";
import { recordKeyAttemptFailure } from "../request-log-key-failure";
import type { AnthropicImageRecoveryPin } from "./anthropic-image-context";
import { responsesTimeoutProvider, type HandleResponsesOptions } from "./core-options";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { codexWsExecutorBinding, type ProviderFetchOptions } from "./provider-fetch";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { physicalSendGuardInit, physicalSendObserverInit, sendWithConnectionPolicy } from "./http-send";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { HostedAdvisorSpendRefusal } from "./policy-request-scope";
import type { PreparedResponsesRequest } from "./request-prepare";
import { carriesOnlySelectedKey, persistentLoginRotated, persistentSendGuard } from "./provider-persistent-authority";
import { responsesSpendTarget } from "./request-spend-target";
import type { HostedAdvisorDispatchEntry } from "./transport-adapter-binding";
import { CopilotAutoAdapterHandoff, copilotInferenceReceipts, imageRefusals, type CopilotInferenceReceipt, type DispatchBinding, type ImageDispatchPin, type TransportMutableState } from "./transport-copilot-negotiation";

type OAuthDispatchControllerArgs = {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  req: Request;
  requestState: Pick<PreparedResponsesRequest, "route" | "parsed" | "selectedForwardHeaders" | "translatorBudget" | "completedToolBlocks">;
  state: TransportMutableState;
  requestBindings: WeakMap<AdapterRequest, DispatchBinding>;
  hostedAdvisorDispatches: WeakMap<AdapterRequest, HostedAdvisorDispatchEntry>;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  anthropicQuota?: ReturnType<typeof anthropicModelQuotaFor>;
  anthropicRouting?: ReturnType<typeof anthropicRoutingFor>;
  authorizedAnthropicTarget?: string;
  requireAnthropicAdmission: () => void;
  selectionIsCurrent: (binding: DispatchBinding | undefined) => boolean;
  commitKeyAttemptSend: () => void;
  refreshDispatchAdapter: (requestParsed: OcxParsedRequest) => Promise<ProviderAdapter>;
  copilotRefusalResponse: (error: unknown) => Response | undefined;
};

async function observeOAuthResponseAndPinRecovery(
  ctrl: OAuthDispatchControllerArgs,
  capturedImagePins: WeakSet<AnthropicImageRecoveryPin>,
  imageHistoryPins: WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>,
  makeImageDispatch: (wire: AdapterRequest, input: OcxParsedRequest, pin: ImageDispatchPin) => NonNullable<ProviderFetchOptions["dispatchOverride"]>,
  obs: {
    response: Response;
    wireRequest: AdapterRequest;
    binding: DispatchBinding | undefined;
    snapshot: Extract<DispatchBinding, { kind: "oauth" }>["snapshot"] | undefined;
    physicalOwner: AnthropicPhysicalSendOwnership | null;
    ownsBearer: boolean;
    writerGeneration: number;
    pinned?: ImageDispatchPin;
    imageOwnerMatched: boolean;
    recoveryOwner: AnthropicImageRecoveryPin["owner"] | undefined;
    carriesSelectedKey: boolean;
    recoveryCurrent: () => boolean;
    wireMatches: (target: string, headers: Headers) => boolean;
    observeAutoPause: ReturnType<typeof captureAccountAutoPauseAttempt>;
    copilotReceipt?: CopilotInferenceReceipt;
    signal: AbortSignal | undefined;
  },
): Promise<Response> {
  const { logCtx, requestState, requestBindings, anthropicInstance } = ctrl;
  const { route } = requestState;
  let response = obs.response;
  if (obs.ownsBearer && obs.snapshot && obs.physicalOwner) {
    try {
      const current = getAccountCredentialWithStatus(anthropicInstance!, obs.snapshot.accountId);
      if (anthropicPhysicalSendOwnershipIsCurrent(obs.physicalOwner) && obs.snapshot.provider === anthropicInstance && current && !current.needsReauth
        && current.credential.access === obs.snapshot.accessToken && credentialGeneration(current.credential) === obs.snapshot.generation) {
        bindAnthropicRefusalCredentialForSend(response, obs.physicalOwner);
        recordAnthropicAccountQuotaFromHeadersForInstance(anthropicInstance!, obs.snapshot.accountId, response.headers, obs.writerGeneration, response.status, route.modelId, obs.snapshot.generation, obs.physicalOwner.credentialKey);
      }
    } catch { /* best-effort observation cannot fail the response */ }
  }
  const recoveryRefusal = !obs.pinned && response.status === 413 && obs.binding && obs.imageOwnerMatched && obs.recoveryOwner && obs.carriesSelectedKey;
  const recordFailureSpend = !response.ok && (obs.pinned || recoveryRefusal) ? captureCurrentPhysicalSendUsage() : undefined;
  const failureUsage = response.ok ? undefined : await recordKeyAttemptFailure(logCtx, response, obs.signal, recordFailureSpend !== undefined);
  if (failureUsage && obs.pinned) recordFailureSpend?.(failureUsage);
  if (obs.observeAutoPause) response = await obs.observeAutoPause(response);
  if (recoveryRefusal && response.status === 413 && obs.recoveryOwner) {
    const immutableRequest = { ...obs.wireRequest, headers: { ...obs.wireRequest.headers } };
    const bindImageHistory = (wire: AdapterRequest): ImageDispatchPin => ({
      current: () => obs.recoveryCurrent() && requestBindings.get(wire) === obs.binding && obs.wireMatches(wire.url, new Headers(wire.headers)),
      matches: obs.wireMatches,
    });
    const pin: AnthropicImageRecoveryPin = {
      owner: obs.recoveryOwner, request: immutableRequest, isCurrent: obs.recoveryCurrent,
      recordRefusalSpend: recordFailureSpend && (() => recordFailureSpend(failureUsage ?? null)),
      dispatchOverride: (wire, input) => makeImageDispatch(wire, input, bindImageHistory(wire)),
    };
    imageHistoryPins.set(obs.recoveryOwner, bindImageHistory);
    capturedImagePins.add(pin);
    imageRefusals.set(response, imageRefusals.has(response) ? null : pin);
  }
  if (obs.copilotReceipt) copilotInferenceReceipts.set(response, obs.copilotReceipt);
  return response;
}

async function rebuildStaleOAuthDispatchRequest(
  ctrl: OAuthDispatchControllerArgs,
  args2: {
    wireRequest: AdapterRequest;
    requestParsed: OcxParsedRequest;
    owner: "adapter" | "passthrough";
    dispatchInit: RequestInit;
    pinned?: ImageDispatchPin;
    attempt: number;
    rebuildHostedAdvisor?: () => Promise<AdapterRequest>;
  },
): Promise<Response | { destination: string; dispatchInit: RequestInit; pacingChanged: boolean; advisorRebuilt: boolean }> {
  const { config, options, req, requestState, state, requestBindings, hostedAdvisorDispatches, refreshDispatchAdapter, copilotRefusalResponse } = ctrl;
  const { route, translatorBudget } = requestState;
  const { wireRequest, requestParsed, owner, dispatchInit, pinned, rebuildHostedAdvisor } = args2;
  if (options.providerPersistent) {
    // An access token can rotate under a long answer. One rebuild for the same account is allowed.
    const sent = requestBindings.get(wireRequest);
    if (args2.attempt !== 0 || sent?.kind !== "oauth" || ctrl.anthropicInstance || rebuildHostedAdvisor
      || !persistentLoginRotated(sent.snapshot, sent.selection)) throw new Error("OpenCodex Persistent: selection changed");
  }
  let rebuilt: AdapterRequest;
  let advisorRebuilt = false;
  if (rebuildHostedAdvisor) {
    rebuilt = await rebuildHostedAdvisor();
    advisorRebuilt = true;
  } else {
    if (pinned || requestParsed._anthropicImageOwner) throw new Error("Anthropic image recovery account changed before dispatch");
    let nextAdapter: ProviderAdapter;
    try { nextAdapter = await refreshDispatchAdapter(requestParsed); }
    catch (error) {
      if (error instanceof AdmissionModelDeniedError) throw error;
      const refusal = copilotRefusalResponse(error);
      if (refusal) return refusal;
      throw error;
    }
    if (owner === "passthrough" && route.providerName === "github-copilot" && nextAdapter.name === "openai-chat") {
      throw new CopilotAutoAdapterHandoff(nextAdapter);
    }
    bindRouteReasoningReplayScope({
      parsed: requestParsed, providerName: route.providerName, provider: route.provider,
      adapterName: nextAdapter.name, oauthCredentialSnapshot: state.replayOAuthCredentialSnapshot,
    });
    rebuilt = await nextAdapter.buildRequest(requestParsed, {
      completedToolBlocks: requestState.completedToolBlocks, headers: requestState.selectedForwardHeaders,
      providerName: route.providerName, translatorBudget, abortSignal: dispatchInit.signal ?? options.abortSignal ?? req.signal,
      dispatchPacingHeld: true, ...(state.imageTierBias > 0 ? { imageTierBias: state.imageTierBias } : {}),
    });
  }
  const bodySize = checkOutboundBodySize(rebuilt.body, config.maxUpstreamBodyBytes);
  if (!bodySize.admitted) {
    rebuilt.releaseBodyObservation?.();
    return markProxyError(formatErrorResponse(413, "outbound_body_too_large", describeOutboundBodyRefusal(bodySize)), "outbound");
  }
  let refreshedBody: BodyInit | null | undefined = rebuilt.body;
  if (route.provider.adapter === "google" && route.provider.googleMode === "vertex" && typeof dispatchInit.body === "string" && dispatchInit.body !== wireRequest.body) {
    if (rebuilt.body !== wireRequest.body) throw new Error("Vertex request changed during schema repair");
    refreshedBody = dispatchInit.body;
  }
  const headers = new Headers(dispatchInit.headers);
  for (const name of Object.keys(wireRequest.headers)) headers.delete(name);
  for (const [name, value] of Object.entries(rebuilt.headers)) headers.set(name, value);
  if (rebuildHostedAdvisor) headers.delete("content-length");
  wireRequest.releaseBodyObservation?.();
  Object.assign(wireRequest, rebuilt);
  copyVertexRequestAuthority(rebuilt, wireRequest);
  const hostedAdvisor = hostedAdvisorDispatches.get(rebuilt);
  if (hostedAdvisor) hostedAdvisorDispatches.set(wireRequest, hostedAdvisor); else hostedAdvisorDispatches.delete(wireRequest);
  const binding = requestBindings.get(rebuilt);
  if (binding) requestBindings.set(wireRequest, binding); else requestBindings.delete(wireRequest);
  state.sameTargetRequest = wireRequest;
  state.sameTargetParsed = requestParsed;
  state.sameTargetToken = state.transportToken;
  const pacingChanged = !rebuildHostedAdvisor && route.provider.requestPacing?.enabled === true
    && (Boolean(route.provider.requestPacing.keys) || route.provider.requestPacing.keySelection === "round-robin");
  return { destination: rebuilt.url, dispatchInit: { ...dispatchInit, method: rebuilt.method, headers, body: refreshedBody }, pacingChanged, advisorRebuilt };
}

async function executeCurrentOAuthAttempt(
  ctrl: OAuthDispatchControllerArgs,
  args2: {
    destination: string | URL | Request;
    dispatchInit: RequestInit;
    execute: typeof globalThis.fetch;
    wireRequest: AdapterRequest;
    requestParsed: OcxParsedRequest;
    owner: "adapter" | "passthrough";
    explicitAttemptCommit: boolean;
    pinned?: ImageDispatchPin;
    advisorRebuilt: boolean;
    stripAdvisorBeta: boolean;
    pool?: { enabled: boolean; reset: number };
    capturedImagePins: WeakSet<AnthropicImageRecoveryPin>;
    imageHistoryPins: WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>;
    makeImageDispatch: (wire: AdapterRequest, input: OcxParsedRequest, pin: ImageDispatchPin) => NonNullable<ProviderFetchOptions["dispatchOverride"]>;
  },
): Promise<{ response: Response } | { rebuildHostedAdvisor: () => Promise<AdapterRequest> }> {
  const { config, logCtx, options, req, requestState, state, requestBindings, hostedAdvisorDispatches, anthropicInstance, anthropicQuota, authorizedAnthropicTarget, requireAnthropicAdmission, selectionIsCurrent, commitKeyAttemptSend } = ctrl;
  const { route } = requestState;
  const { destination, dispatchInit, execute, wireRequest, requestParsed, owner, explicitAttemptCommit, pinned, advisorRebuilt, stripAdvisorBeta } = args2;
  const ws = codexWsExecutorBinding(execute);
  const persistent = options.providerPersistent;
  const fetchImpl = (route.provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch ?? ws?.http ?? execute;
  const binding = requestBindings.get(wireRequest);
  const hostedAdvisor = hostedAdvisorDispatches.get(wireRequest);
  const advisorCredential = hostedAdvisor?.credential;
  const advisorRefusal = advisorCredential && new HostedAdvisorSpendRefusal("credential-binding");
  const vertexAuthority = hasVertexRequestAuthority(wireRequest);
  const snapshot = anthropicInstance !== undefined && binding?.kind === "oauth" ? binding.snapshot : undefined;
  const target = destination instanceof Request ? destination.url : String(destination);
  if (authorizedAnthropicTarget && target !== authorizedAnthropicTarget) throw new OAuthLoginRequiredError(anthropicInstance!);
  const prepareImageRecovery = () => {
    const recoveryOwner = owner === "adapter" && route.provider.adapter === "anthropic" && route.provider.anthropicImageContextRecovery === true ? requestParsed._providerContinuationOwner : undefined;
    const expectedHeaders = recoveryOwner || persistent ? new Headers(wireRequest.headers) : undefined;
    const expectedKey = binding?.kind === "oauth" ? binding.snapshot.accessToken : binding?.provider.apiKey;
    const carriesSelectedKey = carriesOnlySelectedKey(route.provider, binding?.kind, expectedKey, expectedHeaders);
    const recoveryGeneration = recoveryOwner ? captureConfigGeneration() : undefined;
    const recoveryProvider = route.provider;
    const configuredProvider = recoveryOwner ? config.providers[route.providerName] : undefined;
    const configuredBase = configuredProvider?.baseUrl;
    const wireUrl = wireRequest.url;
    const wireMatches = (finalTarget: string, finalHeaders: Headers): boolean => finalTarget === wireUrl && expectedHeaders !== undefined
      && finalHeaders.get("authorization") === expectedHeaders.get("authorization") && finalHeaders.get("x-api-key") === expectedHeaders.get("x-api-key")
      && finalHeaders.get("x-goog-api-key") === expectedHeaders.get("x-goog-api-key")
      && !finalHeaders.has("api-key") && !finalHeaders.has("cookie");
    const recoveryCurrent = (): boolean => recoveryGeneration === captureConfigGeneration() && route.provider === recoveryProvider
      && config.providers[route.providerName] === configuredProvider && configuredProvider?.baseUrl === configuredBase
      && configuredProvider?.anthropicImageContextRecovery === true && resolveAnthropicMessagesUrl(recoveryProvider) === wireUrl && selectionIsCurrent(binding);
    return { recoveryOwner, carriesSelectedKey, wireMatches, recoveryCurrent };
  };
  const { recoveryOwner, carriesSelectedKey, wireMatches, recoveryCurrent } = prepareImageRecovery();
  let imageOwnerMatched = false;
  const writerGeneration = snapshot ? captureConfigGeneration() : 0;
  const sentHeaders = snapshot ? new Headers(dispatchInit.headers) : undefined;
  const ownsBearer = snapshot !== undefined && sentHeaders?.get("authorization") === `Bearer ${snapshot.accessToken}` && !sentHeaders?.has("x-api-key");
  const releaseFamily = snapshot ? anthropicQuota!.claimAnthropicFamilyRevalidation(snapshot.accountId, route.modelId) : () => {};
  if (!releaseFamily) throw new AnthropicAccountCooldownError(1);
  const observeAutoPause = captureAccountAutoPauseAttempt(route.providerName, binding?.kind === "api-key" ? binding.provider : route.provider, { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined }, new Headers(dispatchInit.headers));
  let response: Response | undefined;
  let copilotReceipt: CopilotInferenceReceipt | undefined;
  let physicalOwner: AnthropicPhysicalSendOwnership | null = null;
  const claimPhysicalAttempt = (): { deferAttemptNote: boolean; deferredCopilotNote: boolean } => {
    requireAnthropicAdmission();
    if (!rebindPhysicalSend(options.sendBudget, responsesSpendTarget(logCtx, route.providerName))) throw new SendBudgetExhaustedError();
    if (snapshot) {
      physicalOwner = captureAnthropicPhysicalSendOwnership(snapshot);
      if (!physicalOwner || !anthropicPhysicalSendOwnershipIsCurrent(physicalOwner)) throw new OAuthLoginRequiredError(anthropicInstance!);
      state.sentOAuthSnapshot = snapshot;
      state.passiveQuotaWriterGeneration = writerGeneration;
    }
    const deferredCopilotNote = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
    const deferAttemptNote = !!persistent || deferredCopilotNote || advisorCredential !== undefined || pinned !== undefined;
    if (!explicitAttemptCommit && !deferAttemptNote) commitKeyAttemptSend();
    return { deferAttemptNote, deferredCopilotNote };
  };
  try {
    const { deferAttemptNote, deferredCopilotNote } = claimPhysicalAttempt();
    const physicalFetch = ((physInput, physicalInit) => {
      const managed = persistent && persistentSendGuard(persistent, {
        provider: route.provider, saved: () => config.providers[route.providerName], binding, owner: ctrl.anthropicInstance && (() => physicalOwner), pool: args2.pool,
        parsed: requestParsed, body: dispatchInit.body, log: logCtx,
        unchanged: () => selectionIsCurrent(binding) && carriesSelectedKey && wireRequest.body === dispatchInit.body,
      });
      // A socket has no guard for the final request, so a managed turn uses HTTP.
      return !managed && ws?.provider === route.provider ? execute(physInput, physicalInit) : sendWithConnectionPolicy(
      passiveKeyPhysicalFetch(distributedKeyPhysicalFetch(anthropicBillingPhysicalFetch(fetchImpl, route.providerName, route.provider), route.providerName, route.provider, target), config, route.providerName, route.provider),
      physInput,
      {
        ...physicalInit, redirect: "manual",
        ...physicalSendObserverInit(observeAutoPause, target, managed || (!explicitAttemptCommit && deferAttemptNote) || pinned ? () => {
          managed?.commit();
          if (!explicitAttemptCommit) commitKeyAttemptSend();
          if (pinned) recordCurrentPhysicalSendUsage(null);
        } : undefined, deferredCopilotNote ? () => {
          const active = logCtx.activeAttempt;
          if (active?.sendCount) copilotReceipt = { attempt: active, ordinal: active.ordinal, sendCount: active.sendCount };
        } : undefined),
        ...(managed || pinned || recoveryOwner || vertexAuthority || advisorCredential || stripAdvisorBeta ? physicalSendGuardInit((finalTarget, finalHeaders) => {
          if (pinned && (!pinned.current() || !pinned.matches(finalTarget, finalHeaders))) throw new Error("Anthropic image recovery destination or credential changed before dispatch");
          if (vertexAuthority && (!selectionIsCurrent(binding) || !vertexRequestAuthorityIsCurrent(wireRequest, finalTarget, finalHeaders))) throw new Error("Vertex credential authority changed before dispatch");
          if (advisorCredential && (stripAdvisorBeta || !selectionIsCurrent(binding) || finalHeaders.get(advisorCredential.header) !== advisorCredential.value || hasConflictingApiKeyHeaders(finalHeaders.keys(), advisorCredential.header))) throw advisorRefusal;
          if (stripAdvisorBeta) stripHostedAdvisorBeta(finalHeaders);
          imageOwnerMatched = wireMatches(finalTarget, finalHeaders);
          managed?.verify(finalTarget, imageOwnerMatched);
        }) : {}),
      },
      { providerName: route.providerName, provider: route.provider },
      );
    }) as typeof globalThis.fetch;
    const connectTimeoutMs = providerConnectTimeoutMs(config, owner === "passthrough" ? undefined : responsesTimeoutProvider(options, route.provider));
    response = await fetchWithHeaderTimeout(target, dispatchInit, dispatchInit.signal ?? options.abortSignal ?? req.signal, resolveConnectTimeoutMs(connectTimeoutMs, { localUpstream: isLocalUpstream(target) }), requestParsed.stream, physicalFetch);
  } catch (error) {
    if (pinned || !advisorRefusal || error !== advisorRefusal || !hostedAdvisor || advisorRebuilt) throw error;
    const signal = dispatchInit.signal ?? options.abortSignal ?? req.signal;
    return { rebuildHostedAdvisor: async () => { signal.throwIfAborted(); const rebuilt = await hostedAdvisor.rebuild(advisorRefusal, signal); if (binding) requestBindings.set(rebuilt, binding); return rebuilt; } };
  } finally { releaseFamily(); }
  return {
    response: await observeOAuthResponseAndPinRecovery(ctrl, args2.capturedImagePins, args2.imageHistoryPins, args2.makeImageDispatch, {
      response, wireRequest, binding, snapshot, physicalOwner, ownsBearer, writerGeneration, pinned, imageOwnerMatched,
      recoveryOwner, carriesSelectedKey, recoveryCurrent, wireMatches, observeAutoPause, copilotReceipt,
      signal: dispatchInit.signal ?? options.abortSignal,
    }),
  };
}

export function createOAuthDispatchController(args: OAuthDispatchControllerArgs) {
  const { options, requestState, state, requestBindings, hostedAdvisorDispatches, selectionIsCurrent } = args;
  const { route, parsed } = requestState;
  const reset = options.providerPersistent && args.anthropicRouting?.captureAnthropicManualSelectionGeneration();
  const capturedImagePins = new WeakSet<AnthropicImageRecoveryPin>();
  const imageHistoryPins = new WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>();
  const oauthDispatch = (
    wireRequest: AdapterRequest,
    requestParsed = parsed,
    owner: "adapter" | "passthrough" = "adapter",
    explicitAttemptCommit = false,
    imagePin?: ImageDispatchPin,
  ): ProviderFetchOptions["dispatchOverride"] => {
    const priorImageOwner = requestParsed._anthropicImageOwner;
    const pinned = imagePin ?? (priorImageOwner ? imageHistoryPins.get(priorImageOwner)?.(wireRequest) : undefined);
    if (priorImageOwner && (!pinned || route.provider.authMode === "forward")) throw new Error("Anthropic image context has no dispatch authority");
    const stripWithheldAdvisorBeta = () => state.hostedAdvisorCredentialWithheld
      || (route.provider.adapter === "anthropic" && options.hostedAdvisorSpendScope?.optionalWithheld === true);
    if (route.provider.authMode === "forward" && !hostedAdvisorDispatches.has(wireRequest) && !stripWithheldAdvisorBeta()) return undefined;
    options.providerPersistent?.estimateSpend(requestParsed, wireRequest.body, args.logCtx);
    return async (input, init, execute, reacquirePacing) => {
      let destination = input, dispatchInit = init, pacingChanged = false, advisorRebuilt = false;
      for (let attempt = 0; attempt < 3 + Number(advisorRebuilt); attempt++) {
        let rebuildHostedAdvisor: (() => Promise<AdapterRequest>) | undefined;
        if (pacingChanged) {
          if (!reacquirePacing) throw new Error("Refreshed dispatch requires pacing readmission");
          await reacquirePacing(route.provider, route.modelId);
          pacingChanged = false;
        }
        if (pinned && !pinned.current()) throw new Error("Anthropic image recovery owner changed before dispatch");
        if (selectionIsCurrent(requestBindings.get(wireRequest)) && vertexRequestAuthorityIsCurrent(wireRequest) && state.copilotSessionExpiresAt > Date.now() + 1000) {
          const outcome = await executeCurrentOAuthAttempt(args, {
            destination, dispatchInit, execute, wireRequest, requestParsed, owner, explicitAttemptCommit, pinned, advisorRebuilt,
            pool: reset === undefined ? undefined : { enabled: args.anthropicRouting!.isAnthropicAccountPoolEnabled(args.config), reset },
            stripAdvisorBeta: stripWithheldAdvisorBeta(), capturedImagePins, imageHistoryPins,
            makeImageDispatch: (wire, reqParsed, pin) => oauthDispatch(wire, reqParsed, "adapter", false, pin)!,
          });
          if ("response" in outcome) return outcome.response;
          rebuildHostedAdvisor = outcome.rebuildHostedAdvisor;
        }
        const rebuilt = await rebuildStaleOAuthDispatchRequest(args, { wireRequest, requestParsed, owner, dispatchInit, pinned, attempt, rebuildHostedAdvisor });
        if (rebuilt instanceof Response) return rebuilt;
        destination = rebuilt.destination; dispatchInit = rebuilt.dispatchInit; pacingChanged = rebuilt.pacingChanged;
        if (rebuilt.advisorRebuilt) advisorRebuilt = true;
      }
      throw new Error("OAuth account selection changed repeatedly before dispatch");
    };
  };
  return {
    oauthDispatch,
    pinAnthropicImageRecovery: (response: Response): AnthropicImageRecoveryPin | undefined => {
      const pin = imageRefusals.get(response);
      return pin && capturedImagePins.has(pin) && pin.isCurrent() ? pin : undefined;
    },
  };
}
