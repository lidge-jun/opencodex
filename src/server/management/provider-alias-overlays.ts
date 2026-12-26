/**
 * Alias overlays stay owned by the alias routes. Provider create, replace and patch share these checks.
 */
import type { OcxProviderConfig } from "../../types";
import { isPlainRecord } from "./shared";

export const PROVIDER_ALIAS_OVERLAY_FIELDS = ["alias", "modelAliases", "defaultAliases", "aliasTemplate"] as const;
type ProviderAliasOverlayField = typeof PROVIDER_ALIAS_OVERLAY_FIELDS[number];

/**
 * Alias overlays are owned by the dedicated alias management routes. A full provider POST
 * may round-trip an already-persisted value, but it must not create, clear, or change one.
 * PATCH is field-masked and rejects these keys outright below.
 */
export function providerAliasOverlayOwnershipError(
  submitted: Record<string, unknown>,
  existing: OcxProviderConfig | undefined,
): string | null {
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) {
    if (!Object.hasOwn(submitted, field)) continue;
    if (!existing || !Object.hasOwn(existing, field)) {
      return `${field} is managed by the dedicated alias API`;
    }
    const incoming = submitted[field];
    const persisted = existing[field];
    if (field === "modelAliases") {
      if (!isPlainRecord(incoming) || !isPlainRecord(persisted)) {
        return "modelAliases is managed by the dedicated alias API";
      }
      const incomingEntries = Object.entries(incoming);
      const persistedEntries = Object.entries(persisted);
      if (
        incomingEntries.length !== persistedEntries.length
        || incomingEntries.some(([model, alias]) => typeof alias !== "string" || persisted[model] !== alias)
      ) {
        return "modelAliases is managed by the dedicated alias API";
      }
      continue;
    }
    if (incoming !== persisted) return `${field} is managed by the dedicated alias API`;
  }
  return null;
}

/** Remove only alias overlays whose ownership has already been established by the caller. */
export function providerTransportValidationCandidate(provider: Record<string, unknown>): Record<string, unknown> {
  const candidate = { ...provider };
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) delete candidate[field];
  return candidate;
}

/** Preserve the authoritative alias values from the stored provider during a full edit. */
export function restorePersistedAliasOverlays(target: OcxProviderConfig, existing: OcxProviderConfig | undefined): void {
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) {
    delete (target as Record<ProviderAliasOverlayField, unknown>)[field];
    if (!existing || !Object.hasOwn(existing, field)) continue;
    const value = existing[field];
    (target as Record<ProviderAliasOverlayField, unknown>)[field] = field === "modelAliases"
      ? structuredClone(value)
      : value;
  }
}
