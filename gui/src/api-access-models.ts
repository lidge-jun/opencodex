export interface ExternalModelRow {
  id: string;
  displayName: string;
  provider: string;
  disabled?: boolean;
  native?: boolean;
  custom?: boolean;
  /** The routed `provider/model` of a row published under an alias id (`native_id`). */
  nativeId?: string;
  /** The destination a key policy names for this row (`policy_id`), when its id routes elsewhere. */
  policyId?: string;
}

/** The inbound wires a client can speak to this proxy. */
export type GatewayInboundProtocol = "responses" | "chat" | "messages";

/** Inbound gateway protocols — not inferred from provider type. */
export function gatewayInboundProtocols(claudeCodeEnabled: boolean): GatewayInboundProtocol[] {
  return claudeCodeEnabled
    ? ["responses", "chat", "messages"]
    : ["responses", "chat"];
}

/**
 * Classify a `/v1/models` row. Bare IDs keep their callable id; the explicit
 * combo marker takes precedence over the compatibility-oriented `owned_by`.
 */
export function classifyExternalModel(row: {
  id: string;
  owned_by?: string;
  is_combo?: boolean;
  native_id?: unknown;
  policy_id?: unknown;
}): ExternalModelRow {
  const slashIndex = row.id.indexOf("/");
  const ownedBy = typeof row.owned_by === "string" && row.owned_by.trim()
    ? row.owned_by.trim()
    : undefined;
  const provider = row.is_combo === true
    ? "combo"
    : slashIndex > 0
    ? row.id.slice(0, slashIndex)
    : (ownedBy ?? "openai");
  const native = slashIndex < 0 && provider === "openai";
  const custom = provider !== "openai" && provider !== "combo";
  const nativeId = typeof row.native_id === "string" && row.native_id ? row.native_id : undefined;
  const policyId = typeof row.policy_id === "string" && row.policy_id ? row.policy_id : undefined;
  return {
    id: row.id,
    displayName: row.id,
    provider,
    native,
    custom,
    ...(nativeId ? { nativeId } : {}),
    ...(policyId ? { policyId } : {}),
  };
}

export function externalModelId(model: ExternalModelRow): string {
  return model.id;
}

/** A destination as a key's access lists and budgets name it, with the provider it routes to. */
export interface PolicyDestination {
  id: string;
  provider: string;
}

/**
 * The suffixes the server publishes selector rows under: `--fast` (src/server/fast-row.ts) and
 * `--<effort>` for each declared effort but `none` (src/server/effort-row.ts).
 */
const SELECTOR_ROW_SUFFIXES = new Set(["fast", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/**
 * The destinations a key policy can name, from `/v1/models` rows. The server matches a policy
 * against the routed provider and model, so a row counts as its `policy_id` when it has one (an
 * account-qualified `<selector>/<model>` row), else as its `native_id` when published under an
 * alias, and a `--fast` or `--<effort>` selector counts as the base row it was derived from.
 * Combos are left out: they resolve to their targets.
 */
export function policyDestinations(models: readonly ExternalModelRow[]): PolicyDestination[] {
  const byId = new Map<string, PolicyDestination>();
  for (const model of models) {
    if (model.provider === "combo") continue;
    const id = model.policyId ?? model.nativeId ?? model.id;
    const slashIndex = id.indexOf("/");
    byId.set(id, { id, provider: slashIndex > 0 ? id.slice(0, slashIndex) : model.provider });
  }
  // A selector row is published beside its base under a known suffix; any other `--` id is a model.
  return [...byId.values()].filter(destination => {
    const separator = destination.id.lastIndexOf("--");
    return separator <= 0
      || !SELECTOR_ROW_SUFFIXES.has(destination.id.slice(separator + 2))
      || !byId.has(destination.id.slice(0, separator));
  });
}
