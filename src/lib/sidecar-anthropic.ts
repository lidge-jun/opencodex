import type { OcxConfig, OcxProviderConfig } from "../types";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { applyUpstreamRecoveryInit, fetchWithResetRetry } from "./upstream-retry";
import { resolveAnthropicHelperSnapshot, fetchAnthropicHelper } from "../sidecar/anthropic-binding";
import { type OAuthAccessSnapshot, publicOAuthAuthenticationErrorMessage } from "../oauth";
import { getAnthropicSidecarAccessToken } from "../oauth/anthropic-routing";
import { ANTHROPIC_OAUTH_BETA } from "../oauth/anthropic";
import { CLAUDE_CLI_USER_AGENT } from "../providers/claude-cli-identity";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { CLAUDE_CODE_HEADERS, claudeCodeSessionId } from "../adapters/client-fingerprint";
import { cancelReaderWithoutWaiting } from "../web-search/parse";

export async function readSidecarError(res: Response, limit: number, prefix = ""): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let seen = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - seen;
      const accepted = value.byteLength <= remaining ? value : value.subarray(0, remaining);
      seen += accepted.byteLength;
      out += decoder.decode(accepted, { stream: true });
      if (seen >= limit) {
        cancelReaderWithoutWaiting(reader, prefix + "sidecar error body byte limit reached");
        break;
      }
    }
    out += decoder.decode();
  } catch {
    /* a failed error-body read must not mask the HTTP status we are about to report */
  }
  return out;
}

export async function anthropicSession(providerName: string, provider: OcxProviderConfig,
  settings: { model: string }, config?: OcxConfig) {
  let token: string;
  let snapshot: OAuthAccessSnapshot | undefined;
  const capturedTarget = provider.baseUrl;
  try {
    if (config && isAnthropicInstanceId(providerName)) {
      snapshot = await resolveAnthropicHelperSnapshot(config, providerName, settings.model);
      token = snapshot.accessToken;
    } else {
      token = await getAnthropicSidecarAccessToken(providerName, settings.model, config);
    }
  } catch (e) {
    return { error: publicOAuthAuthenticationErrorMessage(e) };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    "Accept": "text/event-stream",
    "User-Agent": CLAUDE_CLI_USER_AGENT,
    "Authorization": `Bearer ${token}`,
    "anthropic-beta": ANTHROPIC_OAUTH_BETA,
    ...CLAUDE_CODE_HEADERS,
    "X-Claude-Code-Session-Id": claudeCodeSessionId(token),
    "x-client-request-id": crypto.randomUUID(),
  };
  const providerHeaders = resolveProviderHeaders(provider.headers);
  for (const name of Object.keys(providerHeaders)) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase() && existing !== name) delete headers[existing];
    }
  }
  Object.assign(headers, providerHeaders);

  const dispatch = (target: string, init: RequestInit) => snapshot && config
    ? fetchAnthropicHelper(config, snapshot, settings.model, capturedTarget, target, init)
    : fetch(target, init);
  function post(url: string, body: string, signal: AbortSignal, label: string,
    admit?: (send: () => Promise<Response>) => Promise<Response>) {
    return fetchWithResetRetry(recovery => {
      const send = () => dispatch(url, applyUpstreamRecoveryInit({
        method: "POST", redirect: "manual", headers, body, signal,
      }, recovery));
      return admit ? admit(send) : send();
    }, { replaySafe: true, abortSignal: signal, label });
  }
  return { post, poolId: snapshot?.provider ?? providerName };
}
