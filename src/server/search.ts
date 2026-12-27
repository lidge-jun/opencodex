import { providerCapabilityError, ProviderCapabilityError } from "../providers/registry";
import { providerCapabilityRefusal } from "./provider-capability-refusal";
import { CodexInstallationIdUnavailableError } from "../codex/installation-id";
import { CodexAccountRouteUnavailableError, codexAccountFetch } from "../codex/account-egress-runtime";
import { isolateCodexPoolClientMetadata, mergeCodexSelectedHeaders } from "../codex/forward-transport-headers";
import { codexUsageLimitNamed } from "../codex/quota-rejection";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
/**
 * /v1/alpha/search relay.
 *
 * codex-rs's built-in search client executes CLIENT-SIDE: it POSTs `alpha/search` against the
 * configured base_url with the same ChatGPT bearer auth used for model requests. Under Design B
 * injection base_url is this proxy, so the request otherwise dies on the /v1/* JSON-404 guard.
 * The endpoint is private to the ChatGPT Codex backend, so the honest answer while a forward
 * provider is configured is to copy bytes. When none is, a configured web-search sidecar
 * (anthropic / xai / gemini / exa) can still answer — see src/web-search/alpha-search.ts.
 * That fallback never runs while a forward candidate exists, and never borrows a different
 * paid backend than the one the operator named.
 */
import { formatErrorResponse } from "../bridge";
import { openAiSidecarCreditRefusal } from "../providers/openai-sidecar-credit";
import {
  CodexAccountCooldownError,
  CodexMainAccountHardLockError,
  codexMainProfileDrainingResponse,
  cooldownErrorResponse,
  CodexAuthContextError,
  CodexMainProfileDrainingError,
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
} from "../codex/auth-context";
import { hardLockSearchAlternative, mayVerifySearchHardLock } from "./hard-lock-search";
import { codexAccountNamespaceForModel } from "../codex/account-namespace-match";
import { NATIVE_RESERVE_MODEL } from "../codex/catalog/native-models";
import { isCodexReserveRequestEligible } from "../codex/loopback-target";
import type { DataPlaneAdmission } from "./auth-cors";
import {
  admissionScopeDenial,
} from "./admission-model-scope";
import { formatCodexProviderForLog } from "../codex/routing";
import { signalWithTimeout } from "../lib/abort";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { InvalidProviderEgressError } from "../lib/provider-egress";
import { ExplicitProxyExemptedError } from "../lib/proxy-env";
import { sidecarEnter } from "../lib/sidecar-tracker";
import type { OcxConfig } from "../types";
import {
  listOpenAiForwardSidecarCandidates,
  resolveFirstUsableOpenAiSidecar,
  type ExactOpenAiSidecarAccount,
} from "../providers/openai-sidecar";
import { previewRouteModel, routeModel } from "../router";
import { handleAlphaSearchSidecarFallback, handleDevinAlphaSearch } from "../web-search/alpha-search";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { ForwardAdmissionCredentialError, validateForwardAdmissionCredential } from "./auth-cors";
import type { RequestLogContext } from "./request-log";
import { codexLogAccountId, decodeRequestErrorResponse } from "./responses";
import type { AdmissionLease } from "../lib/admission";
import { codexAccountSelectionForTurn } from "./lifecycle";
import { codexModelAvailabilityErrorResponse, codexSidecarPoolErrorResponse } from "./responses/codex-auth-error";

/**
 * Default TOTAL deadline for one search relay. alpha/search is non-streaming JSON — response
 * headers arrive only when the search finishes — so the budget must cover the whole request.
 * Overridable via config.search.timeoutMs; never config.connectTimeoutMs, whose documented
 * contract is the DNS/TCP/TLS/header-arrival budget (a 10s connect budget would kill every
 * long-running search).
 */
const SEARCH_UPSTREAM_TIMEOUT_MS = 200_000;
export const SEARCH_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

export async function handleSearch(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  turnAdmissionLease?: AdmissionLease,
  admission?: DataPlaneAdmission,
): Promise<Response> {
  let body: unknown;
  try {
    body = await readJsonRequestBody(req, undefined, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
  } catch (err) {
    return decodeRequestErrorResponse(err, "search");
  }
  const model = (body as { model?: unknown } | null)?.model;
  if (typeof model === "string" && model) logCtx.model = model;

  if (typeof model === "string" && model.trim()) {
    try {
      const route = previewRouteModel(config, model);
      if (route.providerName === "devin" || route.staticPolicy.model.adapter === "devin") {
        const denial = admissionScopeDenial(config, admission, model, route);
        if (denial) return denial;
        logCtx.provider = route.providerName;
        // The row charges the model admission judged, not the selector: `combo/search` resolves to
        // one of the combo's targets, and `devin/swe-2` to `swe-2`. The selector stays requested.
        logCtx.requestedModel = model;
        logCtx.model = route.modelId;
        logCtx.routeDecision = route.routeDecision;
        return handleDevinAlphaSearch(
          body,
          route.providerName,
          config.search?.timeoutMs ?? SEARCH_UPSTREAM_TIMEOUT_MS,
          req.signal,
        );
      }
    } catch (error) {
      if (error instanceof ProviderCapabilityError) return providerCapabilityRefusal(error);
      // Preview is advisory: existing relay/fallback still owns unsupported or unroutable models.
    }
  }

  // Ingress already validated this bearer as a proxy admission key. The sidecar resolver
  // keeps it non-forwardable and materializes the selected stored ChatGPT credential.
  // Other callers still owe the forwarding guard, including calls without admission.
  if (admission?.source !== "bearer") {
    try { validateForwardAdmissionCredential(req.headers, config); }
    catch (err) {
      if (err instanceof ForwardAdmissionCredentialError) return formatErrorResponse(401, "authentication_error", err.message);
      throw err;
    }
  }

  let exactAccount: ExactOpenAiSidecarAccount | undefined;
  let relayBody = body;
  const accountNamespace = typeof model === "string"
    ? codexAccountNamespaceForModel(config.codexAccountNamespaces, model)
    : undefined;
  if (accountNamespace && typeof model === "string") {
    try {
      const route = routeModel(config, model);
      if (!route.codexAccountId || route.codexAccountNamespace !== accountNamespace) {
        return formatErrorResponse(400, "invalid_request_error", "Invalid Codex account-qualified search model");
      }
      // This branch resolves a model through the router and bills the account it
      // names, so a scoped key is held to the same destination rule it is held
      // to on the inference path.
      const denial = admissionScopeDenial(config, admission, model, route);
      if (denial) return denial;
      exactAccount = { accountId: route.codexAccountId, modelId: route.modelId };
      logCtx.provider = `${route.providerName}-${accountNamespace}`;
      logCtx.routedProvider = route.providerName;
      logCtx.routeDecision = route.routeDecision;
      // The ChatGPT search endpoint only understands the native model slug. The
      // account namespace is proxy routing syntax and must not cross the wire.
      relayBody = { ...(body as Record<string, unknown>), model: route.modelId };
    } catch (err) {
      return formatErrorResponse(
        400,
        "invalid_request_error",
        err instanceof Error ? err.message : "Invalid Codex account-qualified search model",
      );
    }
  }

  if (isCodexReserveRequestEligible(config, admission) && (exactAccount?.modelId ?? model) === NATIVE_RESERVE_MODEL) {
    return formatErrorResponse(400, "invalid_request_error",
      "Luna Reserve compatibility is only available as a conversation model, not the standalone search relay. Choose another search model.");
  }
  const forward = config.providers.openai;
  const unsupported = forward && !forward.disabled && providerCapabilityError("openai", forward);
  if (unsupported) return providerCapabilityRefusal(unsupported);
  const candidates = listOpenAiForwardSidecarCandidates(config);
  if (candidates.length === 0) {
    return handleAlphaSearchSidecarFallback(body, config, req.signal, logCtx, admission);
  }

  let openAiDenial: Response | undefined;
  if (!accountNamespace) {
    // The canonical OpenAI candidate and requested model are known before Pool selection.
    // A backend-only routed session may run selection to prove a hard-lock refusal.
    // A selected account ends verification before credential acquisition or dispatch.
    const searchModel = typeof model === "string" && model.trim() ? model : undefined;
    const denial = admissionScopeDenial(config, admission, searchModel, {
      providerName: candidates[0]!.providerName, modelId: searchModel,
    });
    if (denial) {
      if (candidates[0]?.accountMode !== "pool" || !mayVerifySearchHardLock(req, config, body, admission)) return denial;
      openAiDenial = denial;
    }
  }

  let upstream: Awaited<ReturnType<typeof resolveFirstUsableOpenAiSidecar>>;
  try {
    upstream = await resolveFirstUsableOpenAiSidecar(candidates, req.headers, config, {
      exactAccount,
      searchMode: openAiDenial ? "verify-hard-lock" : "relay",
      signal: req.signal,
      admission,
      beginCodexAccountSelection: codexAccountSelectionForTurn(turnAdmissionLease),
    });
    if (openAiDenial) {
      upstream?.releaseProbeLease?.();
      return openAiDenial;
    }
    if (!upstream) {
      return formatErrorResponse(
        401,
        "authentication_error",
        "web search relay needs ChatGPT auth (Authorization header)",
      );
    }
    logCtx.provider = accountNamespace
      ? `${upstream.providerName}-${accountNamespace}`
      : formatCodexProviderForLog(upstream.providerName, codexLogAccountId(upstream.authContext), config);
    logCtx.routedProvider = accountNamespace ? upstream.providerName : undefined;
  } catch (err) {
    if (req.signal.aborted) return formatErrorResponse(499, "client_closed_request", "search request canceled by client");
    if (err instanceof CodexInstallationIdUnavailableError) return formatErrorResponse(503, "server_busy", err.message);
    if (err instanceof CodexMainAccountHardLockError) {
      // A proven routed session's search may use the operator-named web-search backend instead.
      const alternative = await hardLockSearchAlternative(req, config, body, logCtx, admission, exactAccount !== undefined, openAiDenial !== undefined);
      if (alternative) return alternative;
    }
    if (openAiDenial) return openAiDenial;
    if (err instanceof CodexAccountCooldownError) {
      return cooldownErrorResponse(err, Date.now(), accountNamespace);
    }
    if (err instanceof CodexMainProfileDrainingError) return codexMainProfileDrainingResponse();
    if (err instanceof CodexThreadAffinityExpiredError) {
      return formatErrorResponse(409, "invalid_request_error", "Codex thread account affinity expired; start a new session");
    }
    if (err instanceof CodexAuthContextError) {
      const safeAccountLabel = accountNamespace
        ? `openai-${accountNamespace}`
        : formatCodexProviderForLog("openai", err.accountId, config);
      console.error(`[search] Pool account ${safeAccountLabel} token failed; reauthentication required`);
      return formatErrorResponse(401, "authentication_error", "Selected Codex account needs reauthentication");
    }
    if (err instanceof CodexModelAvailabilityError) return codexModelAvailabilityErrorResponse(err);
    if (err instanceof CodexPoolAuthenticationError) return codexSidecarPoolErrorResponse(err);
    throw err;
  }

  const headers = mergeCodexSelectedHeaders(
    { "content-type": "application/json", ...resolveProviderHeaders(upstream.provider.headers) }, upstream.headers,
  );
  const url = `${upstream.provider.baseUrl}/alpha/search`;
  const timeoutMs = config.search?.timeoutMs ?? SEARCH_UPSTREAM_TIMEOUT_MS;
  const linkedSignal = signalWithTimeout(timeoutMs, req.signal);
  const sidecarExit = sidecarEnter("search");
  let upstreamResponse: Response | undefined;
  try {
    upstream.beforeDispatch?.();
    const send = codexAccountFetch(codexLogAccountId(upstream.authContext), { config });
    upstreamResponse = await send(url, {
      method: "POST",
      headers,
      body: JSON.stringify(isolateCodexPoolClientMetadata(
        relayBody, upstream.authContext.kind === "pool" ? upstream.authContext.chatgptAccountId : undefined,
      )),
      signal: linkedSignal.signal,
      // Hosted search may send no headers until it finishes. Keep a longer configured deadline
      // from being cut short by the transport's idle timer. The linked signal owns total time.
      ...(timeoutMs > SEARCH_UPSTREAM_TIMEOUT_MS ? { timeout: timeoutMs } : {}),
      // Credential-bearing: do not follow a cross-origin 3xx. Bun strips `Authorization`
      // across origins but forwards nonstandard headers such as `chatgpt-account-id`,
      // `session_id`, and `x-codex-turn-metadata` to the redirect target.
      redirect: "manual",
    });
    const observed = await readBoundedResponseBytes(upstreamResponse, {
      maxBytes: SEARCH_RESPONSE_MAX_BYTES,
      signal: linkedSignal.signal,
    });

    // Search has its own rate limit. Only a named usage limit may cool the account down for model turns.
    if (upstreamResponse.status === 429 &&
        (observed.oversized || !await codexUsageLimitNamed(new Response(observed.bytes), SEARCH_RESPONSE_MAX_BYTES))) {
      upstream.releaseProbeLease?.();
    } else {
      upstream.recordOutcome?.(upstreamResponse.status, upstreamResponse.status === 429);
    }

    if (observed.oversized) {
      return formatErrorResponse(
        502,
        "upstream_error",
        `search response too large (exceeded ${SEARCH_RESPONSE_MAX_BYTES} bytes)`,
      );
    }
    const relayHeaders: Record<string, string> = {};
    const contentType = upstreamResponse.headers.get("content-type");
    if (contentType) relayHeaders["content-type"] = contentType;
    return new Response(observed.bytes, { status: upstreamResponse.status, headers: relayHeaders });
  } catch (err) {
    if (err instanceof CodexAccountRouteUnavailableError || err instanceof InvalidProviderEgressError || err instanceof ExplicitProxyExemptedError) {
      upstream.releaseProbeLease?.();
      return formatErrorResponse(503, "server_busy", "The configured search network route is unavailable");
    }
    if (err instanceof CodexInstallationIdUnavailableError) {
      upstream.releaseProbeLease?.();
      return formatErrorResponse(503, "server_busy", err.message);
    }
    if (req.signal.aborted) {
      upstream.releaseProbeLease?.();
      return formatErrorResponse(499, "client_closed_request", "search request canceled by client");
    }
    const policyRefusal = openAiSidecarCreditRefusal(err);
    if (policyRefusal) return cooldownErrorResponse(policyRefusal, Date.now(), accountNamespace);
    if (linkedSignal.signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      upstream.recordOutcome?.("timeout");
      return formatErrorResponse(504, "upstream_error", "search upstream timed out");
    }
    upstream.recordOutcome?.("connect_error");
    return formatErrorResponse(
      502,
      "upstream_error",
      upstream.authContext.kind === "pool"
        ? "The search relay could not reach the upstream for the selected account"
        : `search relay failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    sidecarExit();
    linkedSignal.cleanup();
    // A response that aborted before the reader attached still owns its upstream socket.
    // Consumed/cancelled bodies are already closed; locked bodies remain owned by the reader.
    const pendingBody = upstreamResponse?.body;
    if (pendingBody && !pendingBody.locked) {
      try { void pendingBody.cancel().catch(() => undefined); } catch { /* already closed */ }
    }
  }
}
