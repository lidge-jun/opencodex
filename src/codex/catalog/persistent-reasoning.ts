import { PERSISTENT_REASONING_EFFORT } from "../../reasoning-effort";
import { PERSISTENT_DEFAULT_EFFORT, PROVIDER_PERSISTENT_DEADLINE, providerPersistentMessages } from "../../config/provider-persistent";
import { routedSlug } from "../../providers/slug-codec";
import { UPSTREAM_NATIVE_ENTRIES } from "./metadata";
import type { CatalogModel, RawEntry } from "./parsing";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { COMBO_NAMESPACE } from "../../combos";

interface PersistentModelMessages {
  persistent_instructions: string;
  persistent_turn_budget: Record<string, unknown>;
}

const PERSISTENT_REASONING_LEVEL = Object.freeze({
  effort: PERSISTENT_REASONING_EFFORT,
  description: "Keep working on long-running tasks",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isValidPersistentTurnBudget(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (!nonEmptyString(value.instructions) || !nonEmptyString(value.deadline_template)) return false;
  if (!positiveFinite(value.budget_seconds)) return false;
  return value.refresh_interval_seconds === undefined || positiveFinite(value.refresh_interval_seconds);
}

/** The validated Persistent fields of a `model_messages` object, or undefined when either is unusable. */
function validPersistentModelMessages(modelMessages: unknown): PersistentModelMessages | undefined {
  if (!isRecord(modelMessages)) return undefined;
  const instructions = modelMessages.persistent_instructions;
  const budget = modelMessages.persistent_turn_budget;
  if (!nonEmptyString(instructions) || !isValidPersistentTurnBudget(budget)) return undefined;
  return { persistent_instructions: instructions, persistent_turn_budget: budget };
}

/** Reasoning efforts a catalog row lists, in order. */
export function entryReasoningEfforts(entry: RawEntry | undefined): string[] {
  const levels = Array.isArray(entry?.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
  return levels.flatMap(level => {
    const effort = (level as { effort?: unknown } | null)?.effort;
    return typeof effort === "string" ? [effort] : [];
  });
}

export function persistentNativePin(slug: string): RawEntry | undefined {
  const pin = UPSTREAM_NATIVE_ENTRIES.get(slug);
  if (!pin || !entryReasoningEfforts(pin).includes(PERSISTENT_REASONING_EFFORT)) return undefined;
  return validPersistentModelMessages(pin.model_messages) ? pin : undefined;
}

/** True when the shipped native row for `slug` offers Persistent. */
export function nativeModelSupportsPersistent(slug: string): boolean {
  return persistentNativePin(slug) !== undefined;
}

function formatDeadline(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * The developer texts Codex adds to a Persistent turn on native `slug`: the `<persistent_mode>`
 * instructions and the turn budget with its rendered deadline, or null when the pin has none.
 * The deadline starts at the current refresh window rather than the request time, so every request
 * inside one window renders the same text and keeps the prompt cache; Codex likewise renews the
 * deadline once per refresh interval.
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

export function repairPersistentLevel(entry: RawEntry, supported: ReadonlySet<string>, kept: Array<{ effort?: string }>): void {
  if (!supported.has(PERSISTENT_REASONING_EFFORT) || entry.owned_by === COMBO_NAMESPACE) return;
  const slug = trustedAccountBoundNativeCatalogSlug(entry)
    ?? (!entry.opencodex_catalog_kind && typeof entry.slug === "string" && !entry.slug.includes("/") ? entry.slug : undefined);
  const pin = slug ? persistentNativePin(slug) : undefined;
  if (!pin || !validPersistentModelMessages(entry.model_messages)) return;
  const actual = entryReasoningEfforts(entry);
  if (actual.includes(PERSISTENT_REASONING_EFFORT)) return;
  const expected = entryReasoningEfforts(pin).filter(effort => effort !== PERSISTENT_REASONING_EFFORT);
  if (new Set(actual).size !== new Set(expected).size || !actual.every(effort => expected.includes(effort))) return;
  const levels = Array.isArray(pin.supported_reasoning_levels) ? pin.supported_reasoning_levels : [];
  const level = levels.find(item => item.effort === PERSISTENT_REASONING_EFFORT);
  if (level) kept.push({ ...level });
}

function applyRoutedPersistentLevel(entry: RawEntry, modelId: string): void {
  const pin = persistentNativePin(modelId);
  const messages = validPersistentModelMessages(pin?.model_messages);
  if (!messages || !Array.isArray(entry.supported_reasoning_levels)) return;
  if (!entry.supported_reasoning_levels.some(level => level.effort === PERSISTENT_REASONING_EFFORT)) {
    entry.supported_reasoning_levels.push({ ...PERSISTENT_REASONING_LEVEL });
  }
  entry.model_messages = structuredClone(messages);
}

const PROVIDER_LABEL = "OpenCodex Persistent";

function providerPersistentLabel(effort: string, review = false): string {
  const name = effort === PERSISTENT_DEFAULT_EFFORT ? "model default" : effort;
  return `${PROVIDER_LABEL} (${name} effort${review ? ", independent review" : ""})`;
}

/** Codex selects a model's only level by itself, so a model without levels gets this one beside Persistent. */
const ORDINARY_LEVEL = { effort: "medium", description: "Model default. This model has no selectable effort." };
const isOrdinaryLevel = (level: { effort?: string; description?: string } | undefined) =>
  level?.effort === ORDINARY_LEVEL.effort && level.description === ORDINARY_LEVEL.description;
export const hasOrdinaryLevel = (entry: RawEntry) =>
  Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.some(isOrdinaryLevel);

export function providerPersistentBaseEffort(entry: RawEntry): string | undefined {
  if (!Array.isArray(entry.supported_reasoning_levels) || !validPersistentModelMessages(entry.model_messages)) return undefined;
  const label = entry.supported_reasoning_levels.find(level => level?.effort === PERSISTENT_REASONING_EFFORT)?.description;
  return [...entryReasoningEfforts(entry), PERSISTENT_DEFAULT_EFFORT].find(effort => effort !== PERSISTENT_REASONING_EFFORT && (providerPersistentLabel(effort) === label || providerPersistentLabel(effort, true) === label));
}

export function applyCatalogPersistentLevel(entry: RawEntry, model: CatalogModel): void {
  if (model.provider === COMBO_NAMESPACE || model.codexForwardNativeCapabilityAlias) return;
  if (model.configuredPersistentReasoning) return applyRoutedPersistentLevel(entry, model.id);
  const binding = model.providerPersistent;
  if (!binding || model.alias !== undefined || model.nativeAlias || model.catalogKind
    || binding.slug !== entry.slug || binding.slug !== routedSlug(model.provider, model.id)
    || !Array.isArray(entry.supported_reasoning_levels)) return;
  const byDefault = binding.policy.effort === PERSISTENT_DEFAULT_EFFORT;
  if (!byDefault && !entryReasoningEfforts(entry).includes(binding.policy.effort)) return;
  if (byDefault && !entry.supported_reasoning_levels.length) {
    entry.supported_reasoning_levels.push({ ...ORDINARY_LEVEL });
    entry.default_reasoning_level = ORDINARY_LEVEL.effort;
  }
  const label = providerPersistentLabel(binding.policy.effort, binding.policy.completionReview === "independent");
  entry.description = `${entry.description} · ${label}`;
  entry.supported_reasoning_levels.push({ effort: PERSISTENT_REASONING_EFFORT, description: label });
  entry.model_messages = providerPersistentMessages(binding.policy);
}

/** A damaged row may have lost its OCX budget. The paired generated labels still identify it. */
export function hasProviderPersistentLevel(entry: RawEntry): boolean {
  if (typeof entry?.slug !== "string" || !entry.slug.includes("/")) return false;
  if (isRecord(entry.model_messages) && isRecord(entry.model_messages.persistent_turn_budget)
    && entry.model_messages.persistent_turn_budget.deadline_template === PROVIDER_PERSISTENT_DEADLINE) return true;
  const description = entry.description;
  return typeof description === "string" && description.includes(` · ${PROVIDER_LABEL} (`)
    && Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.some(level =>
      level?.effort === PERSISTENT_REASONING_EFFORT && typeof level.description === "string"
      && level.description.startsWith(`${PROVIDER_LABEL} (`) && description.endsWith(` · ${level.description}`));
}

export function ownReasoningLevels(entry: RawEntry): Array<{ effort?: string; description?: string }> {
  const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
  return hasProviderPersistentLevel(entry)
    ? levels.filter(level => level?.effort !== PERSISTENT_REASONING_EFFORT && !isOrdinaryLevel(level)) : levels;
}

export function clearProviderPersistentLevel(entry: RawEntry): void {
  if (!hasProviderPersistentLevel(entry)) return;
  // Read these first. The instructions can be all that marks the added level.
  const levels = ownReasoningLevels(entry);
  delete entry.model_messages;
  if (Array.isArray(entry.supported_reasoning_levels)) {
    if (!levels.length) delete entry.default_reasoning_level;
    entry.supported_reasoning_levels = levels;
  }
  if (entry.default_reasoning_level === PERSISTENT_REASONING_EFFORT) {
    const ordinary = entryReasoningEfforts(entry);
    if (ordinary.length) entry.default_reasoning_level = ordinary.includes("medium") ? "medium" : ordinary[0];
    else delete entry.default_reasoning_level;
  }
  if (typeof entry.description === "string") {
    const suffix = entry.description.lastIndexOf(` · ${PROVIDER_LABEL} (`);
    if (suffix >= 0) entry.description = entry.description.slice(0, suffix);
  }
}
