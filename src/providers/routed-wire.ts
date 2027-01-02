import { isWirePinnedModel, MODEL_ADAPTER_OVERRIDE_ALLOWED, pinnedWireAdapter, type OcxProviderConfig } from "../types";
import { isCanonicalOpenAiForwardProvider } from "./openai-tiers";
import { type InboundWire, providerModelWireDefault } from "./registry";

export function routedWireAdapter(
  providerName: string,
  modelId: string,
  provider: OcxProviderConfig,
  inbound: InboundWire = "responses",
): string {
  const pinned = pinnedWireAdapter(providerName, modelId, provider);
  if (pinned && provider.adapter !== pinned) return pinned;
  // A hand-edited file can hold values that the config validator refuses.
  const configured = provider.modelAdapters?.[modelId];
  // An allowed override wins, even when it names the provider-wide adapter.
  const requested = configured && MODEL_ADAPTER_OVERRIDE_ALLOWED.has(configured)
    ? configured
    : providerModelWireDefault(providerName, provider, modelId, MODEL_ADAPTER_OVERRIDE_ALLOWED, inbound);
  return requested
    && MODEL_ADAPTER_OVERRIDE_ALLOWED.has(requested)
    && !isWirePinnedModel(providerName, modelId, provider)
    // The chat adapter would drop the caller's own credential of a forward provider.
    && !isCanonicalOpenAiForwardProvider(provider)
    ? requested : provider.adapter;
}
