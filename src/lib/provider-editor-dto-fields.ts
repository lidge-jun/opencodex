export const PROVIDER_CONFIG_DTO_DERIVED_FIELDS = [
  "hasApiKey",
  "hasHeaders",
  "knownSubscriptionOAuth",
  "canonicalOpenAiForward",
  "vertexCredentialKind",
  "vertexCredentialVerified",
  "xaiResponsesOptInState",
  "initialModelSelection",
] as const;

export type ProviderConfigDtoDerivedField = typeof PROVIDER_CONFIG_DTO_DERIVED_FIELDS[number];

const DERIVED_FIELD_SET: ReadonlySet<string> = new Set(PROVIDER_CONFIG_DTO_DERIVED_FIELDS);

export function isProviderConfigDtoDerivedField(field: string): field is ProviderConfigDtoDerivedField {
  return DERIVED_FIELD_SET.has(field);
}

/** A shallow copy of one `GET /api/config` provider row without its display-only fields. */
export function withoutProviderConfigDtoDerivedFields<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const editable: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(row)) {
    if (!DERIVED_FIELD_SET.has(field)) editable[field] = value;
  }
  return editable;
}
