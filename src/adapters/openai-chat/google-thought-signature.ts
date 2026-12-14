/**
 * Gemini thought-signature preservation on the translated `openai-chat` wire.
 *
 * Google's OpenAI-compatible Gemini endpoints (`generativelanguage.googleapis.com` and
 * `aiplatform.googleapis.com`) attach `extra_content.google.thought_signature` on assistant
 * `tool_calls[]` items and require that signature echoed back on subsequent multi-turn tool
 * calls. Scoped strictly to Google OpenAI-compatible hosts so opaque Gemini signatures never
 * leak to non-Google Chat Completions vendors.
 */

import { normalizedClientExtraContent } from "../../responses/provider-opaque-metadata";
import { lookupReplayThoughtSignature } from "../../responses/thought-signature-replay";
import type { OcxProviderConfig, OcxReasoningReplayScopeRef, OcxToolCall } from "../../types";
import { isLikelyRealThoughtSignature } from "../google-antigravity-wire";

export function isGoogleOpenAICompatBaseUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "generativelanguage.googleapis.com"
    || host === "aiplatform.googleapis.com"
    || host.endsWith("-aiplatform.googleapis.com")
    || /^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/.test(host);
}

/** Extract bounded Google thought-signature metadata from a Chat tool_call item (Google hosts only). */
export function chatToolCallGoogleMetadata(
  rawToolCall: Record<string, unknown>,
  baseUrl: string | undefined,
): { google: { thoughtSignature: string } } | undefined {
  if (!isGoogleOpenAICompatBaseUrl(baseUrl)) return undefined;
  const sig = normalizedClientExtraContent(rawToolCall.extra_content)?.extra_content.google.thought_signature;
  if (!isLikelyRealThoughtSignature(sig)) return undefined;
  return { google: { thoughtSignature: sig! } };
}

/** Build `extra_content.google.thought_signature` for outbound Chat tool_calls on Google hosts only. */
export function googleThoughtSignatureExtraContent(
  tc: OcxToolCall,
  provider: Pick<OcxProviderConfig, "baseUrl">,
  replayScope?: OcxReasoningReplayScopeRef,
): { extra_content: { google: { thought_signature: string } } } | undefined {
  if (!isGoogleOpenAICompatBaseUrl(provider.baseUrl)) return undefined;
  const signature = tc.providerMetadata?.google?.thoughtSignature
    ?? tc.thoughtSignature
    ?? (tc.id ? lookupReplayThoughtSignature(tc.id, replayScope) : undefined);
  if (!isLikelyRealThoughtSignature(signature)) return undefined;
  return { extra_content: { google: { thought_signature: signature! } } };
}
