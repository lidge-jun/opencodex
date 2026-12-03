/**
 * Display-only fields that `safeConfigDTO` adds to each provider row of `GET /api/config`.
 *
 * They describe derived state (credential presence, OAuth recognition, the canonical ChatGPT
 * forward check, Vertex credential proof, xAI wire state, first model selection), never stored
 * configuration. `PUT /api/providers` parses its baseline and next documents strictly and rejects
 * any field it cannot store, so every editor client must drop exactly these before it sends a row
 * back. The dashboard JSON editor and `ocx provider snapshot` both read this one list; a server
 * test fails when `safeConfigDTO` grows a decoration that is missing here.
 *
 * Dependency-free on purpose: the dashboard bundle imports it directly.
 */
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
