/**
 * Codex Persistent mode for Claude Code ingress.
 *
 * Codex runs a Persistent turn as three parts: `reasoning.effort: "disabled"`, the catalog's
 * `persistent_instructions` in a `<persistent_mode>` developer fragment, and the
 * `persistent_turn_budget` instructions with a rendered deadline. Claude Code can send none of
 * them. This module owns the selector that requests Persistent; the canonical wire adds the texts
 * per attempt (`src/adapters/openai-responses/persistent-mode-input.ts`).
 */
import type { OcxConfig, OcxProviderConfig } from "../types";
import { modelInList } from "../types";
import { UPSTREAM_NATIVE_ENTRIES } from "../codex/catalog/metadata";
import { persistentModeTexts, persistentNativePin } from "../codex/catalog/persistent-reasoning";
import { configuredPersistentReasoning } from "../reasoning-effort";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";
import { knownModelIdsForProvider, previewRouteModel } from "../router";
import { resolveInboundModel } from "./inbound-model-options";
import { resolveAlias } from "./alias";
import { resolveDesktop3pAlias } from "./desktop-3p";

type Rec = Record<string, unknown>;

export const PERSISTENT_SELECTOR_SUFFIX = "--persistent";

export function persistentSelectorId(baseId: string): string {
  return `${baseId}${PERSISTENT_SELECTOR_SUFFIX}`;
}

function listsModel(providerName: string, provider: OcxProviderConfig, modelId: string, config: OcxConfig): boolean {
  if (provider.disabled === true) return false;
  const wanted = modelId.toLowerCase();
  return knownModelIdsForProvider(providerName, provider, config).some(id => id.toLowerCase() === wanted);
}

/**
 * True when a decoded route names a model the catalog or a provider lists. A qualified route asks
 * the provider its namespace names (by name or alias); any id, including one whose slash is part
 * of the model name, is also looked up whole across every provider, as the router's model-list
 * lookup does.
 */
function namesKnownModel(route: string, config: OcxConfig): boolean {
  const providers = Object.entries(config.providers);
  const slash = route.indexOf("/");
  if (slash >= 0) {
    const namespace = route.slice(0, slash);
    const modelId = route.slice(slash + 1);
    if (providers.some(([name, provider]) => (name === namespace || provider.alias === namespace)
      && listsModel(name, provider, modelId, config))) return true;
  } else if (UPSTREAM_NATIVE_ENTRIES.has(route)) {
    return true;
  }
  return providers.some(([name, provider]) => listsModel(name, provider, route, config));
}

/** The destination the router would pick for `route`, without creating combo selection state. */
function previewDestination(route: string, config: OcxConfig): { provider: OcxProviderConfig; modelId: string } | undefined {
  try {
    const { provider, modelId } = previewRouteModel(config, route);
    return { provider, modelId };
  } catch {
    return undefined;
  }
}

function destinationSupportsPersistent(destination: { provider: OcxProviderConfig; modelId: string }): boolean {
  const { provider, modelId } = destination;
  if (provider.disabled === true || modelInList(provider.noReasoningModels, modelId)) return false;
  if (isCanonicalOpenAiForwardProvider(provider) && persistentNativePin(modelId) !== undefined) return true;
  return configuredPersistentReasoning(provider, modelId);
}

/**
 * True when the router's destination for a decoded route can run Persistent, by the rule the
 * effort policy applies: a native catalog row on the canonical ChatGPT destination, or a routed
 * model whose own `modelReasoningEfforts` ladder lists `persistent`.
 */
export function routeSupportsPersistent(route: string, config: OcxConfig): boolean {
  const destination = previewDestination(route, config);
  return destination !== undefined && destinationSupportsPersistent(destination);
}

/**
 * The base selector of a synthetic `<selector>--persistent` id, or null when `model` is not one.
 * A selector that names a real model (a model-map entry, a Desktop alias, or a model the catalog
 * or provider lists) keeps winning, and only a base whose route can run Persistent is accepted,
 * so the marker never reroutes a model.
 */
export function decodeClaudePersistentSelector(
  model: string,
  config: OcxConfig,
  cc: OcxConfig["claudeCode"] = config.claudeCode,
): string | null {
  if (!model.endsWith(PERSISTENT_SELECTOR_SUFFIX)) return null;
  const mapped = cc?.modelMap?.[model];
  if (typeof mapped === "string" && mapped.length > 0) return null;
  if (resolveDesktop3pAlias(model)) return null;
  if (namesKnownModel(resolveAlias(model) ?? model, config)) return null;
  const base = model.slice(0, -PERSISTENT_SELECTOR_SUFFIX.length);
  if (!base) return null;
  return routeSupportsPersistent(resolveInboundModel(base, cc), config) ? base : null;
}

/** Append the Persistent texts to an Anthropic `system` so a token count matches the real turn. */
export function applyPersistentModeToSystem(body: Rec, route: string, config: OcxConfig, nowMs: number): boolean {
  const destination = previewDestination(route, config);
  const texts = destination && isCanonicalOpenAiForwardProvider(destination.provider) && destinationSupportsPersistent(destination)
    ? persistentModeTexts(destination.modelId, nowMs)
    : null;
  if (!texts) return false;
  const blocks = texts.map(text => ({ type: "text", text }));
  const system = body.system;
  if (typeof system === "string" && system.length > 0) body.system = [{ type: "text", text: system }, ...blocks];
  else if (Array.isArray(system)) body.system = [...system, ...blocks];
  else body.system = blocks;
  return true;
}
