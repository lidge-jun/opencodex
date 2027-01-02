import { createRegisteredAdapter } from "../adapters/registry";
import type { ModelCapabilities, OcxProviderConfig } from "../types";
import type { InboundWire } from "../providers/registry";
import type { ResolvedModelPolicy } from "../providers/resolved-model-policy";
import { routedWireAdapter } from "../providers/routed-wire";
import { GCP_CREDENTIAL_MARKER_PREFIX } from "../providers/api-key-resolve";

function selectWire(provider: OcxProviderConfig, adapter: string): OcxProviderConfig {
  const stripMarker = adapter !== "google" && provider.apiKey?.startsWith(GCP_CREDENTIAL_MARKER_PREFIX);
  if (adapter === provider.adapter && !stripMarker) return provider;
  return { ...provider, adapter, ...(stripMarker ? { apiKey: undefined } : {}) };
}

/**
 * Project captured Responses capabilities onto a call-local provider copy. A refreshed transport
 * cannot add a restriction the route did not capture, or remove one it did. Native compact uses
 * the same projection while keeping the provider's own wire and credential.
 */
export function projectCapturedCustomToolPolicy(
  provider: OcxProviderConfig,
  staticPolicy: ResolvedModelPolicy | undefined,
): OcxProviderConfig {
  if (!staticPolicy) return provider;
  const supportsResponsesCustomTools = staticPolicy.model.supportsResponsesCustomTools;
  let projected = provider;
  if (supportsResponsesCustomTools !== provider.supportsResponsesCustomTools) {
    if (supportsResponsesCustomTools === undefined) {
      const { supportsResponsesCustomTools: _discardedLiveCapability, ...captured } = projected;
      projected = captured;
    } else {
      projected = { ...projected, supportsResponsesCustomTools };
    }
  }

  const modelId = staticPolicy.modelId;
  const current = projected.modelCapabilities?.[modelId];
  const next: ModelCapabilities = { ...(current ?? {}) };
  let changed = false;
  for (const field of ["responsesOutputEncryptedContent", "responsesWebSearchContentTypes"] as const) {
    const captured = staticPolicy.model[field];
    if (captured === undefined) {
      if (Object.hasOwn(next, field)) {
        delete next[field];
        changed = true;
      }
    } else if (next[field] !== captured) {
      next[field] = captured;
      changed = true;
    }
  }
  if (!changed) return projected;

  const modelCapabilities = { ...(projected.modelCapabilities ?? {}) };
  if (Object.keys(next).length) modelCapabilities[modelId] = next;
  else delete modelCapabilities[modelId];
  if (Object.keys(modelCapabilities).length) return { ...projected, modelCapabilities };
  const { modelCapabilities: _emptyCapabilities, ...withoutModelCapabilities } = projected;
  return withoutModelCapabilities;
}

// Resolve the wire a single model should use: a hard pin first, then a configured per-model
// override, then a registry default for a mixed-wire provider, then the provider's own adapter.
export function resolveWireProtocolOverride(
  providerName: string,
  modelId: string,
  providerConfig: OcxProviderConfig,
  inbound: InboundWire = "responses",
  staticPolicy?: ResolvedModelPolicy,
): OcxProviderConfig {
  // RouteResult policy is recaptured for the original inbound protocol whenever routing selects
  // or replaces a destination, so every downstream rebuild consumes the same adapter authority.
  if (staticPolicy) {
    return projectCapturedCustomToolPolicy(selectWire(providerConfig, staticPolicy.model.adapter), staticPolicy);
  }
  return selectWire(providerConfig, routedWireAdapter(providerName, modelId, providerConfig, inbound));
}

export function resolveAdapter(
  providerConfig: OcxProviderConfig,
  cacheRetention?: "none" | "short" | "long",
  providerId?: string,
) {
  return createRegisteredAdapter(providerConfig, { cacheRetention, ...(providerId ? { providerId } : {}) });
}
