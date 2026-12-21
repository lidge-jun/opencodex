/**
 * Codex Persistent mode for Claude Code ingress.
 *
 * Codex runs a Persistent turn as three parts: `reasoning.effort: "disabled"`, the catalog's
 * `persistent_instructions` in a `<persistent_mode>` developer fragment, and the
 * `persistent_turn_budget` instructions with a rendered deadline. Claude Code can send none of
 * them, so this module supplies the selector that requests Persistent and the instruction text
 * the Codex harness would have added.
 */
import type { OcxConfig } from "../types";
import { persistentNativePin, validPersistentModelMessages } from "../codex/catalog/persistent-reasoning";
import { configuredPersistentReasoning } from "../reasoning-effort";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";
import { resolveInboundModel } from "./inbound-model-options";
import { resolveAlias } from "./alias";
import { resolveDesktop3pAlias } from "./desktop-3p";

type Rec = Record<string, unknown>;

export const PERSISTENT_SELECTOR_SUFFIX = "--persistent";

export function persistentSelectorId(baseId: string): string {
  return `${baseId}${PERSISTENT_SELECTOR_SUFFIX}`;
}

/**
 * The native catalog slug behind a decoded route (a bare native slug or `provider/model`) when
 * it reaches the canonical ChatGPT destination, which is where the catalog Persistent row applies.
 */
function nativePersistentSlug(route: string, config: OcxConfig): string | undefined {
  const slash = route.indexOf("/");
  if (slash < 0) return route;
  const provider = config.providers[route.slice(0, slash)];
  return provider && isCanonicalOpenAiForwardProvider(provider) ? route.slice(slash + 1) : undefined;
}

/** True when the decoded route can run Persistent, by the same rule the effort policy applies. */
export function routeSupportsPersistent(route: string, config: OcxConfig): boolean {
  const slug = nativePersistentSlug(route, config);
  if (slug !== undefined && persistentNativePin(slug) !== undefined) return true;
  const slash = route.indexOf("/");
  if (slash < 0) return false;
  const provider = config.providers[route.slice(0, slash)];
  return provider !== undefined && provider.disabled !== true
    && configuredPersistentReasoning(provider, route.slice(slash + 1));
}

/**
 * The base selector of a synthetic `<selector>--persistent` id, or null when `model` is not one.
 * A selector that names a real model (an exact alias or model-map entry) keeps winning, and only
 * a base whose route can run Persistent is accepted, so the marker never reroutes a model.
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
  const base = model.slice(0, -PERSISTENT_SELECTOR_SUFFIX.length);
  if (!base) return null;
  const exactRoute = resolveAlias(model);
  if (exactRoute !== null && routeSupportsPersistent(exactRoute, config)) return null;
  return routeSupportsPersistent(resolveInboundModel(base, cc), config) ? base : null;
}

function formatDeadline(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * The developer text Codex adds to a Persistent turn on `route`, or null when the route has no
 * catalog instructions. The deadline starts at the current refresh window rather than the
 * request time, so every request inside one window renders the same text and keeps the prompt
 * cache; Codex likewise renews the deadline once per refresh interval.
 */
export function persistentModeInstructions(route: string, config: OcxConfig, nowMs: number): string[] | null {
  const slug = nativePersistentSlug(route, config);
  const pin = slug === undefined ? undefined : persistentNativePin(slug);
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

/** Append the Persistent instructions for `route` to an Anthropic Messages `system`. */
export function applyPersistentModeInstructions(body: Rec, route: string, config: OcxConfig, nowMs: number): boolean {
  const texts = persistentModeInstructions(route, config, nowMs);
  if (!texts) return false;
  const blocks = texts.map(text => ({ type: "text", text }));
  const system = body.system;
  if (typeof system === "string" && system.length > 0) body.system = [{ type: "text", text: system }, ...blocks];
  else if (Array.isArray(system)) body.system = [...system, ...blocks];
  else body.system = blocks;
  return true;
}
