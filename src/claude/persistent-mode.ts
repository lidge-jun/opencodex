/**
 * Codex Persistent mode for Claude Code ingress.
 *
 * Codex runs a Persistent turn as three parts: `reasoning.effort: "disabled"`, the catalog's
 * `persistent_instructions` in a `<persistent_mode>` developer fragment, and the
 * `persistent_turn_budget` instructions with a rendered deadline. Claude Code can send none of
 * them, so this module supplies the selector that requests Persistent and the instruction text
 * the Codex harness would have added.
 */
import type { OcxConfig, OcxProviderConfig } from "../types";
import { UPSTREAM_NATIVE_ENTRIES } from "../codex/catalog/metadata";
import { persistentNativePin, validPersistentModelMessages } from "../codex/catalog/persistent-reasoning";
import { configuredPersistentReasoning, isPersistentReasoningEffort } from "../reasoning-effort";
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
 * its own provider; a bare id asks every provider, as the router's model-list lookup does.
 */
function namesKnownModel(route: string, config: OcxConfig): boolean {
  const slash = route.indexOf("/");
  if (slash >= 0) {
    const providerName = route.slice(0, slash);
    const provider = config.providers[providerName];
    return provider !== undefined && listsModel(providerName, provider, route.slice(slash + 1), config);
  }
  if (UPSTREAM_NATIVE_ENTRIES.has(route)) return true;
  return Object.entries(config.providers).some(([name, provider]) => listsModel(name, provider, route, config));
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
  if (isCanonicalOpenAiForwardProvider(destination.provider) && persistentNativePin(destination.modelId) !== undefined) return true;
  return destination.provider.disabled !== true && configuredPersistentReasoning(destination.provider, destination.modelId);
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

function formatDeadline(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * The developer texts Codex adds to a Persistent turn on native `slug`, or null when the catalog
 * has none. The deadline starts at the current refresh window rather than the request time, so
 * every request inside one window renders the same text and keeps the prompt cache; Codex likewise
 * renews the deadline once per refresh interval.
 */
export function persistentModeTexts(slug: string, nowMs: number): string[] | null {
  const pin = persistentNativePin(slug);
  const messages = pin ? validPersistentModelMessages(pin.model_messages) : undefined;
  if (!messages) return null;
  const budget = messages.persistent_turn_budget as {
    instructions: string;
    deadline_template: string;
    budget_seconds: number;
    refresh_interval_seconds?: number;
  };
  const refresh = budget.refresh_interval_seconds ?? budget.budget_seconds;
  const nowSeconds = Math.floor(nowMs / 1000);
  const windowStart = nowSeconds - (nowSeconds % refresh);
  const deadline = budget.deadline_template.replace("{{ deadline }}", formatDeadline(windowStart + budget.budget_seconds));
  return [
    `<persistent_mode>\n${messages.persistent_instructions.trim()}\n</persistent_mode>`,
    `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${deadline}`,
  ];
}

/**
 * Add the Persistent developer messages to a translated Responses body once its route is settled.
 * They follow any leading developer messages, which carry the caller's system prompt, so the
 * prefix stays stable. Nothing is added unless the body asks for Persistent and the settled route
 * is a native model on the canonical ChatGPT destination whose catalog row carries the texts.
 */
export function applySettledPersistentMode(
  body: Rec,
  route: { provider: OcxProviderConfig; modelId: string },
  nowMs: number,
): boolean {
  const reasoning = body.reasoning;
  if (!reasoning || typeof reasoning !== "object" || !isPersistentReasoningEffort((reasoning as Rec).effort)) return false;
  if (!isCanonicalOpenAiForwardProvider(route.provider) || !Array.isArray(body.input)) return false;
  const texts = persistentModeTexts(route.modelId, nowMs);
  if (!texts) return false;
  const input = body.input as unknown[];
  let at = 0;
  while (at < input.length && (input[at] as Rec | null)?.role === "developer") at++;
  const items = texts.map(text => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] }));
  body.input = [...input.slice(0, at), ...items, ...input.slice(at)];
  return true;
}

/** Append the Persistent texts to an Anthropic `system` so a token count matches the real turn. */
export function applyPersistentModeToSystem(body: Rec, route: string, config: OcxConfig, nowMs: number): boolean {
  const destination = previewDestination(route, config);
  const texts = destination && isCanonicalOpenAiForwardProvider(destination.provider)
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
