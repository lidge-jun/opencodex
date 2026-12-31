import type { OcxProviderConfig } from "../types";

/** Keys a `providers.<name>.modelDiscovery` block may carry. */
const PROVIDER_MODEL_DISCOVERY_KEYS = new Set(["profile", "skipInvalidRows"]);

/** Validate a provider's `modelDiscovery` block at the management write boundary. */
export function providerModelDiscoveryConfigError(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return "modelDiscovery must be an object such as { \"skipInvalidRows\": true }";
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !PROVIDER_MODEL_DISCOVERY_KEYS.has(key))) {
    return "modelDiscovery accepts only profile and skipInvalidRows";
  }
  if (record.profile !== undefined && record.profile !== "codex-catalog") {
    return 'modelDiscovery.profile must be "codex-catalog"';
  }
  if (record.skipInvalidRows !== undefined && typeof record.skipInvalidRows !== "boolean") {
    return "modelDiscovery.skipInvalidRows must be a boolean";
  }
  return null;
}

/** Whether the provider opted into skipping invalid `/models` rows. Anything but `true` is strict. */
export function providerSkipsInvalidModelRows(
  provider: Partial<Pick<OcxProviderConfig, "modelDiscovery">>,
): boolean {
  return provider.modelDiscovery?.skipInvalidRows === true;
}

export function discoveryProfileIdentity(discovery: OcxProviderConfig["modelDiscovery"]): string {
  const profile = discovery?.profile ?? "standard";
  return discovery?.skipInvalidRows === true ? profile + ":skip" : profile;
}
