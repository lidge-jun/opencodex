/**
 * Codex Persistent mode in the model catalog.
 *
 * Codex 0.177+ lists Persistent as the `persistent` reasoning level of a catalog row and reads two
 * companion fields from that row's `model_messages`: `persistent_instructions` and
 * `persistent_turn_budget`. A row whose ladder lists `persistent` without both fields cannot run a
 * Persistent turn, so every writer that adds the level validates the fields first.
 *
 * Validation is structural. The shipped budget text and numbers change between Codex releases, so
 * comparing them byte for byte would reject a healthy row after every upstream refresh.
 */
import { PERSISTENT_REASONING_EFFORT } from "../../reasoning-effort";
import { UPSTREAM_NATIVE_ENTRIES } from "./metadata";
import type { RawEntry } from "./parsing";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { COMBO_NAMESPACE } from "../../combos";

export interface PersistentModelMessages {
  persistent_instructions: string;
  persistent_turn_budget: Record<string, unknown>;
}

export const PERSISTENT_REASONING_LEVEL = Object.freeze({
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

/**
 * True when `value` has the shape Codex needs to schedule a Persistent turn: non-empty
 * `instructions` and `deadline_template`, a positive `budget_seconds`, and, when present, a
 * positive `refresh_interval_seconds`.
 */
export function isValidPersistentTurnBudget(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (!nonEmptyString(value.instructions) || !nonEmptyString(value.deadline_template)) return false;
  if (!positiveFinite(value.budget_seconds)) return false;
  return value.refresh_interval_seconds === undefined || positiveFinite(value.refresh_interval_seconds);
}

/** The validated Persistent fields of a `model_messages` object, or undefined when either is unusable. */
export function validPersistentModelMessages(modelMessages: unknown): PersistentModelMessages | undefined {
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

/**
 * The shipped native row for `slug` when it offers Persistent with usable metadata. Only bare
 * native slugs are looked up; callers resolve account-bound selectors to their native slug first.
 */
export function persistentNativePin(slug: string): RawEntry | undefined {
  const pin = UPSTREAM_NATIVE_ENTRIES.get(slug);
  if (!pin || !entryReasoningEfforts(pin).includes(PERSISTENT_REASONING_EFFORT)) return undefined;
  return validPersistentModelMessages(pin.model_messages) ? pin : undefined;
}

/**
 * The shipped native row that actually carries Persistent instructions and a turn budget.
 * Third-party slugs have no such row of their own. Routed catalog entries borrow this one so
 * Codex can offer the level without inventing a second budget.
 */
export function shippedPersistentPin(): RawEntry | undefined {
  for (const entry of UPSTREAM_NATIVE_ENTRIES.values()) {
    if (!entryReasoningEfforts(entry).includes(PERSISTENT_REASONING_EFFORT)) continue;
    if (validPersistentModelMessages(entry.model_messages)) return entry;
  }
  return undefined;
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

export function applyRoutedPersistentLevel(entry: RawEntry, modelId: string): void {
  const pin = persistentNativePin(modelId) ?? shippedPersistentPin();
  const messages = validPersistentModelMessages(pin?.model_messages);
  if (!messages || !Array.isArray(entry.supported_reasoning_levels)) return;
  const hasRankedEffort = entry.supported_reasoning_levels.some(level => {
    const effort = level.effort;
    return effort === "low" || effort === "medium" || effort === "high"
      || effort === "xhigh" || effort === "max" || effort === "ultra";
  });
  if (!hasRankedEffort) return;
  if (!entry.supported_reasoning_levels.some(level => level.effort === PERSISTENT_REASONING_EFFORT)) {
    entry.supported_reasoning_levels.push({ ...PERSISTENT_REASONING_LEVEL });
  }
  entry.model_messages = structuredClone(messages);
}
