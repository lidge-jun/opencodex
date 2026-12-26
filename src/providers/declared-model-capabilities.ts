import type { ModelCapabilities } from "../types";

export const RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS = [
  "responsesOutputEncryptedContent", "responsesWebSearchContentTypes",
] as const;
export type ResponseCompatibilityCapability = typeof RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS[number];

export function hasResponseCompatibilityField(row: ModelCapabilities): boolean {
  return RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS.some(field => Object.hasOwn(row, field));
}

export function hasLegacyCapabilityField(row: ModelCapabilities): boolean {
  return Object.keys(row).some(field =>
    !RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS.includes(field as ResponseCompatibilityCapability));
}

export function isLegacyCapabilityRow(row: ModelCapabilities): boolean {
  return !hasResponseCompatibilityField(row) || hasLegacyCapabilityField(row);
}

export function legacyCapabilities(row: ModelCapabilities): ModelCapabilities {
  const legacy = structuredClone(row);
  for (const field of RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS) delete legacy[field];
  return legacy;
}

/** Match legacy fields case-insensitively while keeping Responses declarations on exact rows. */
export function declaredModelCapabilities(rows: Readonly<Record<string, ModelCapabilities>> | undefined, modelId: string): ModelCapabilities | undefined {
  const exact = rows?.[modelId];
  if (exact) {
    if (hasLegacyCapabilityField(exact) || !hasResponseCompatibilityField(exact)) return exact;
    const folded = Object.entries(rows ?? {}).find(([id, row]) => id !== modelId
      && id.toLowerCase() === modelId.toLowerCase()
      && (hasLegacyCapabilityField(row) || !hasResponseCompatibilityField(row)))?.[1];
    return folded ? { ...legacyCapabilities(folded), ...exact } : exact;
  }
  const folded = Object.entries(rows ?? {}).find(([id, row]) => id.toLowerCase() === modelId.toLowerCase()
    && (hasLegacyCapabilityField(row) || !hasResponseCompatibilityField(row)))?.[1];
  if (!folded || !hasResponseCompatibilityField(folded)) return folded;
  const legacy = legacyCapabilities(folded);
  return hasLegacyCapabilityField(legacy) ? legacy : undefined;
}
