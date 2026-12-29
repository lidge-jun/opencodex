export const DEFAULT_SHADOW_SOURCE_MODELS = ["gpt-6-luna", "gpt-5.6-luna"] as const;

/** How the dashboard explains a selectable shadow source. */
export type ShadowCallSourceRole = "helper" | "memory" | "legacy" | "custom";

export interface ShadowCallSourceOption {
  id: string;
  role: ShadowCallSourceRole;
  defaultIntercepted: boolean;
}

// Every source the dashboard offers as an individual toggle. The runtime owns this list so the GUI
// cannot drift from the prefixes the request path matches.
export const SHADOW_SOURCE_MODEL_OPTIONS: readonly ShadowCallSourceOption[] = [
  { id: "gpt-6-luna", role: "helper", defaultIntercepted: true },
  { id: "gpt-5.6-luna", role: "helper", defaultIntercepted: true },
  { id: "gpt-6.1-terra", role: "memory", defaultIntercepted: false },
  { id: "gpt-5.6-terra", role: "memory", defaultIntercepted: false },
  { id: "gpt-5.4-mini", role: "legacy", defaultIntercepted: false },
];

export function resolveBlockedModelRedirect(
  config: { blockedModelRedirects?: Record<string, string> } | undefined,
  modelId: string,
): string | undefined {
  if (!config?.blockedModelRedirects || typeof config.blockedModelRedirects !== "object"
    || modelId === "__proto__" || modelId === "prototype" || modelId === "constructor") {
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(config.blockedModelRedirects, modelId)
    ? config.blockedModelRedirects[modelId]
    : undefined;
}

export function shadowSourceModels(configured?: unknown): string[] {
  const configuredStrings = Array.isArray(configured)
    ? configured
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .map(v => v.trim())
    : [];
  return configuredStrings.length > 0
    ? [...new Set(configuredStrings)]
    : [...DEFAULT_SHADOW_SOURCE_MODELS];
}

/** True when an override names exactly the built-in prefixes, in any order. */
export function isDefaultShadowSourceModels(models: readonly string[]): boolean {
  const selected = new Set(models);
  return selected.size === DEFAULT_SHADOW_SOURCE_MODELS.length
    && DEFAULT_SHADOW_SOURCE_MODELS.every(id => selected.has(id));
}

/**
 * The dashboard's source inventory: the known runtime prefixes plus any custom
 * prefix the operator persisted. Keeping the known list here avoids a second,
 * drifting model list in the GUI; custom prefixes stay visible so an existing
 * override is never silently dropped by a save.
 */
export function shadowSourceModelOptions(configured?: unknown): ShadowCallSourceOption[] {
  const selected = shadowSourceModels(configured);
  const known = new Set(SHADOW_SOURCE_MODEL_OPTIONS.map(option => option.id));
  const custom = selected
    .filter(id => !known.has(id) && !id.includes("/"))
    .map(id => ({ id, role: "custom" as const, defaultIntercepted: false }));
  return [
    ...SHADOW_SOURCE_MODEL_OPTIONS.map(option => ({ ...option })),
    ...custom,
  ];
}

/**
 * True when `modelId` is one of Codex's helper/shadow source models.
 * Routed ids (`provider/model`) are hard-excluded: a shadow call is always a
 * bare native slug, and an explicit routed selection must never be hijacked.
 */
export function isShadowSourceModel(modelId: string, configured?: unknown): boolean {
  if (modelId.includes("/")) return false;
  return shadowSourceModels(configured).some(prefix => modelId.startsWith(prefix));
}

/** Callers that RECORD the intercepted model must record this rather than the caller's raw `modelId`. */
export function shadowSourceModelPrefix(modelId: string, configured?: unknown): string | undefined {
  if (modelId.includes("/")) return undefined;
  return shadowSourceModels(configured).find(prefix => modelId.startsWith(prefix));
}

export interface ShadowCallModelIdentity {
  providerName: string;
  modelId: string;
}

/** Match a source prefix and replacement as a provider+model pair, never by slug alone. */
export function shadowCallTargetsIntersect(
  source: ShadowCallModelIdentity,
  target: ShadowCallModelIdentity,
): boolean {
  return source.providerName === target.providerName
    && target.modelId.startsWith(source.modelId);
}

/** Preserve explicit user turns and spawned children before either intercept site. */
export function shadowCallPreservesSelectedModel(
  body: unknown,
  headers: Headers,
  transport?: "websocket",
): boolean {
  if (headers.get("x-openai-subagent") === "collab_spawn") return true;
  let metadata: unknown = headers.get("x-codex-turn-metadata");
  if (transport === "websocket") {
    const client = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).client_metadata : undefined;
    metadata = client && typeof client === "object" && !Array.isArray(client)
      && Object.hasOwn(client, "x-codex-turn-metadata")
      ? (client as Record<string, unknown>)["x-codex-turn-metadata"] : undefined;
  }
  if (typeof metadata !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const turn = parsed as Record<string, unknown>;
    return turn.subagent_kind === "thread_spawn"
      || (turn.request_kind === "turn" && turn.thread_source === "user");
  } catch {
    return false;
  }
}

/** Decide whether a matching source model should use the opt-in intercept. */
export function shouldInterceptShadowCall(
  modelId: string,
  configured: unknown,
  source: ShadowCallModelIdentity,
  target: ShadowCallModelIdentity,
): boolean {
  return isShadowSourceModel(modelId, configured)
    && !shadowCallTargetsIntersect(source, target);
}
