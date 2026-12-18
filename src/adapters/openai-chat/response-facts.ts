import type { AdapterTierMetadata } from "../../providers/fastwire";

/**
 * Feed the response observer with what a chat completion (one SSE chunk or one JSON body) says
 * about how it was served: the echoed `service_tier`, and the `provider` OpenRouter names for the
 * endpoint that answered. Absent fields are not observations, so the observer is left untouched.
 */
export function observeChatResponseFacts(
  observer: AdapterTierMetadata | undefined,
  payload: Record<string, unknown>,
): void {
  if (!observer) return;
  if (Object.hasOwn(payload, "service_tier")) observer.observeResponseServiceTier(payload.service_tier);
  observeChatResponseProvider(observer, payload);
}

/**
 * The provider alone, for a completion a gateway wrapped in an envelope such as `{ data: ... }`.
 * The envelope is observed first, so the unwrapped completion's own value wins when both name one.
 */
export function observeChatResponseProvider(
  observer: AdapterTierMetadata | undefined,
  payload: Record<string, unknown>,
): void {
  if (Object.hasOwn(payload, "provider")) observer?.observeInferenceProvider?.(payload.provider);
}
