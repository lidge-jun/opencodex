import { providerCapabilityRefusal } from "./provider-capability-refusal";
import { CodexInstallationIdUnavailableError } from "../codex/installation-id";
import { formatErrorResponse } from "../bridge";
import {
  CodexAccountCooldownError,
  CodexAuthContextError,
  CodexMainProfileDrainingError,
  codexMainProfileDrainingResponse,
  cooldownErrorResponse,
  isCodexAuthContextUsable,
  materializeCodexUpstreamAuthAsync,
  releaseCodexAuthContextProbeLease,
  resolveCodexAuthContext,
  type CodexAuthContext,
} from "../codex/auth-context";
import { MAIN_CODEX_ACCOUNT_ID, MainAccountTokenRefreshError, MainAuthJsonChangedDuringRefreshError } from "../codex/main-account";
import { NativeProfileError } from "../codex/native-profile-types";
import { formatCodexProviderForLog } from "../codex/routing";
import type { AdmissionLease } from "../lib/admission";
import { captureExplicitOpenAiCallerAuth, resolveFirstUsableOpenAiSidecar, selectOpenAiImagesProvider } from "../providers/openai-sidecar";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import type { OcxConfig } from "../types";
import { admissionScopeDenial } from "./admission-model-scope";
import {
  isProxyAdmissionSecret,
  resolveDataPlaneAdmissionSecret,
  validateForwardAdmissionCredential,
  type DataPlaneAdmission,
  type DataPlaneAdmissionOptions,
} from "./auth-cors";
import { codexAccountSelectionForTurn } from "./lifecycle";
import type { RequestLogContext } from "./request-log";
import { authorizationCredential } from "../lib/authorization-scheme";
import { nativeMainRefreshFailureResponse } from "./responses/codex-auth-error";

/** Codex's GPT-Live default since openai/codex b05266d61b (core/src/realtime_conversation.rs). */
export const LIVE_AUDIO_MODEL = "gpt-live-1.1-codex";

/** Public GPT-Live names a Frameless client may use for the Codex live models this relay reaches. */
const LIVE_MODEL_ALIASES = new Map([
  ["gpt-live-1", "gpt-live-1-codex"],
  ["gpt-live-1.1", "gpt-live-1.1-codex"],
]);

/** The live model a Frameless request will run: an alias resolved, nothing named meaning the default. */
export function resolveLiveAudioModel(model: string | null | undefined): string {
  if (!model) return LIVE_AUDIO_MODEL;
  return LIVE_MODEL_ALIASES.get(model) ?? model;
}

/** Audio keys remain identifiable even on the otherwise unauthenticated local listener. */
export function resolveAudioAdmission(
  headers: Headers,
  config: OcxConfig,
  options: DataPlaneAdmissionOptions = {},
): DataPlaneAdmission | null {
  const dedicated = headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", options);
  const authorization = headers.get("authorization")?.trim();
  if (authorization) {
    const token = /^Bearer\s+([^\s,]+)$/i.exec(authorization)?.[1];
    return token ? resolveDataPlaneAdmissionSecret(token, config, "bearer", options) : null;
  }
  const key = headers.get("x-api-key")?.trim();
  return key ? resolveDataPlaneAdmissionSecret(key, config, "x-api-key", options) : null;
}

export interface AudioUpstream {
  providerName: string;
  providerBaseUrl: string;
  headers: Record<string, string>;
  keyed: boolean;
  authContext?: CodexAuthContext;
  recordOutcome?: (status: number | "timeout" | "connect_error") => void;
  release: () => void;
  /** Sends over the provider's own proxy route; without it the process-wide route applies. */
  send?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface AudioUpstreamOptions {
  admission: DataPlaneAdmission;
  /**
   * The model the upstream will run, or undefined when the request names none. A key with a
   * model list is then refused, as on the native voice path (`src/server/live.ts`).
   */
  model: string | undefined;
  lease?: AdmissionLease;
  exactAccountId?: string;
  providerName?: string;
  signal?: AbortSignal;
}

/** Keep client admission, account selection, and outbound credentials as separate values. */
export async function resolveAudioUpstream(
  incoming: Headers,
  config: OcxConfig,
  log: RequestLogContext,
  options: AudioUpstreamOptions,
): Promise<AudioUpstream | Response> {
  const candidates = selectOpenAiImagesProvider(config, false, options.providerName);
  if (candidates.unsupported && !candidates.forwardCandidates.length) return providerCapabilityRefusal(candidates.unsupported);
  const headers = new Headers(incoming);
  const bearer = authorizationCredential(headers);
  if (bearer && isProxyAdmissionSecret(bearer, config)) {
    headers.delete("authorization");
    headers.delete("chatgpt-account-id");
  }
  headers.delete("x-opencodex-api-key");
  headers.delete("x-api-key");
  headers.delete("sec-websocket-protocol");
  let context: CodexAuthContext | undefined;
  try {
    options.signal?.throwIfAborted();
    const candidate = candidates.forwardCandidates[0];
    if (candidate) {
      let selected: Headers;
      let recordOutcome: AudioUpstream["recordOutcome"];
      const beginCodexAccountSelection = codexAccountSelectionForTurn(options.lease);
      if (candidate.accountMode === "direct" && options.exactAccountId === undefined
        && !captureExplicitOpenAiCallerAuth(incoming, config)) {
        context = await resolveCodexAuthContext(headers, config, "direct", {
          admission: options.admission,
          substituteMainCredentialForDirect: true,
          beginCodexAccountSelection,
          signal: options.signal,
        });
        options.signal?.throwIfAborted();
        selected = await materializeCodexUpstreamAuthAsync(headers, context, {
          config,
          admission: options.admission,
          substituteMainCredential: true,
          signal: options.signal,
        });
      } else {
        const resolved = await resolveFirstUsableOpenAiSidecar(candidates.forwardCandidates, headers, config, {
          admission: options.admission,
          beginCodexAccountSelection,
          signal: options.signal,
          // Account selection needs some model id; an unnamed live call keeps the default it always used.
          ...(options.exactAccountId ? { exactAccount: { accountId: options.exactAccountId, modelId: options.model ?? LIVE_AUDIO_MODEL } } : {}),
        });
        if (!resolved) return formatErrorResponse(401, "authentication_error", "Connect a ChatGPT account to use audio");
        context = resolved.authContext;
        selected = resolved.headers;
        recordOutcome = resolved.recordOutcome;
      }
      options.signal?.throwIfAborted();
      if (!isCodexAuthContextUsable(context, config)) {
        releaseCodexAuthContextProbeLease(context);
        return formatErrorResponse(401, "authentication_error", "Selected audio account is unavailable");
      }
      validateForwardAdmissionCredential(selected, config);
      // Every audio surface — file transcription, the dictation socket, voice
      // call-create and the sideband join — resolves its upstream here, and
      // `options.model` is the model that upstream will run, not a selector the
      // caller can rewrite afterwards. One check therefore covers all of them.
      const forwardDenial = admissionScopeDenial(config, options.admission, options.model, {
        providerName: candidate.providerName,
        modelId: options.model,
      });
      if (forwardDenial) {
        releaseCodexAuthContextProbeLease(context);
        return forwardDenial;
      }
      log.provider = formatCodexProviderForLog(candidate.providerName, context.accountId, config);
      if (options.model !== undefined) log.model = options.model;
      return {
        providerName: candidate.providerName,
        providerBaseUrl: candidate.provider.baseUrl,
        headers: Object.fromEntries(selected),
        keyed: false,
        authContext: context,
        recordOutcome,
        release: () => releaseCodexAuthContextProbeLease(context),
      };
    }
    if (candidates.keyed && options.exactAccountId === undefined) {
      const { providerName, provider, apiKey } = candidates.keyed;
      const selected = new Headers(resolveProviderHeaders(provider.headers));
      selected.set("authorization", `Bearer ${apiKey}`);
      validateForwardAdmissionCredential(selected, config);
      const keyedDenial = admissionScopeDenial(config, options.admission, options.model, {
        providerName,
        modelId: options.model,
      });
      if (keyedDenial) return keyedDenial;
      log.provider = providerName;
      if (options.model !== undefined) log.model = options.model;
      return {
        providerName, providerBaseUrl: provider.baseUrl, headers: Object.fromEntries(selected),
        keyed: true, release: () => {},
      };
    }
    return formatErrorResponse(400, "invalid_request_error", "Audio requires a connected ChatGPT account or OpenAI API provider");
  } catch (error) {
    releaseCodexAuthContextProbeLease(context);
    if (error instanceof CodexInstallationIdUnavailableError) return formatErrorResponse(503, "server_busy", error.message);
    if (error instanceof CodexAccountCooldownError) return cooldownErrorResponse(error);
    if (error instanceof CodexMainProfileDrainingError) return codexMainProfileDrainingResponse();
    const mainCause = error instanceof CodexAuthContextError && error.accountId === MAIN_CODEX_ACCOUNT_ID ? error.cause : error;
    if (mainCause instanceof MainAccountTokenRefreshError || mainCause instanceof MainAuthJsonChangedDuringRefreshError
      || (mainCause instanceof NativeProfileError && mainCause.retryable)) return nativeMainRefreshFailureResponse(mainCause);
    return formatErrorResponse(401, "authentication_error", "Audio account authentication unavailable; reconnect the selected OpenAI account");
  }
}
