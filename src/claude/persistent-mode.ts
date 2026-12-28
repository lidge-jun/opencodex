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
import { previewRouteModel } from "../router";
import { resolveWireProtocolOverride } from "../server/adapter-resolve";
import { isKnownId, knownEffortRowIds } from "../server/effort-row";
import { parseFastOnlyRowId } from "../server/fast-row";
import { decodeClaudeFastSelector, resolveInboundModel } from "./inbound-model-options";
import { resolveAlias } from "./alias";
import { resolveDesktop3pAlias } from "./desktop-3p";

type Rec = Record<string, unknown>;

export const PERSISTENT_SELECTOR_SUFFIX = "--persistent";

export function persistentSelectorId(baseId: string): string {
  return `${baseId}${PERSISTENT_SELECTOR_SUFFIX}`;
}

/**
 * True when a decoded route names a real model: a native catalog row, or an id the synthetic
 * terminal-suffix grammars must not claim (`knownEffortRowIds`: provider model lists, routed and
 * provider- or alias-namespaced forms, model aliases, combos and routing policies).
 */
function namesKnownModel(route: string, config: OcxConfig): boolean {
  return UPSTREAM_NATIVE_ENTRIES.has(route) || isKnownId(knownEffortRowIds(config), route);
}

/** The destination the router would pick for `route`, without creating combo selection state. */
function previewDestination(route: string, config: OcxConfig): { provider: OcxProviderConfig; modelId: string } | undefined {
  try {
    const preview = previewRouteModel(config, route);
    // The Messages send path applies the same wire override before it dispatches.
    const provider = resolveWireProtocolOverride(preview.providerName, preview.modelId, preview.provider, "anthropic", preview.staticPolicy);
    return { provider, modelId: preview.modelId };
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
 *
 * The base may itself be a synthetic Fast row (`<selector>--fast--persistent`). Its bare model is
 * judged, and the returned base keeps `--fast` for the ingress Fast parser that runs next.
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
  // Ingress resolves the Fast row's bare model once more, so a model-map entry on it decides the route.
  const fastRow = parseFastOnlyRowId(config, () => decodeClaudeFastSelector(base, cc));
  return routeSupportsPersistent(resolveInboundModel(fastRow?.baseId ?? base, cc), config) ? base : null;
}

/**
 * True when picking `<baseId>--persistent` really selects Persistent on that listed row. A Fast base
 * must also reach the model the row names: a real model can own the `--fast` id, and a model-map
 * entry can send the bare model elsewhere.
 */
export function persistentRowSelectable(baseId: string, config: OcxConfig): boolean {
  if (decodeClaudePersistentSelector(persistentSelectorId(baseId), config) !== baseId) return false;
  if (!baseId.endsWith("--fast")) return true;
  const fastRow = parseFastOnlyRowId(config, () => decodeClaudeFastSelector(baseId, config.claudeCode));
  return fastRow !== null && resolveInboundModel(fastRow.baseId, config.claudeCode) === fastRow.baseId;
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
