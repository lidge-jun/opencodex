/**
 * Pure API-key policy: lifecycle status, budget periods, budget coverage and management input.
 *
 * Nothing here touches storage. The runtime (`./runtime.ts`) reads consumption and turns
 * exhausted budgets into scope exclusions; admission (`../auth-cors.ts`) reads the status.
 * See structure/api-key-policies.md.
 */
import { randomUUID } from "node:crypto";
import { apiKeyBudgetsSchema, apiKeyEntrySchema } from "../../config/schema/leaf-validators";
import { baseProviderLabel, canonicalUsageProviderLabel } from "../../providers/label";
import { xaiOauthFastLogicalModel } from "../../providers/xai-fast-model";
import type { OcxApiKeyBudget, OcxApiKeyEntry } from "../../types";
import type { ApiKeyBudgetStatus } from "./runtime";

export type ApiKeyStatus = "active" | "disabled" | "expired";

/** Whether a stored key may be admitted right now. An unreadable expiry fails closed. */
export function apiKeyStatus(entry: Pick<OcxApiKeyEntry, "disabled" | "expiresAt">, now = Date.now()): ApiKeyStatus {
  if (entry.disabled === true) return "disabled";
  if (entry.expiresAt !== undefined) {
    const expiresAt = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return "expired";
  }
  return "active";
}

const DAY_MS = 86_400_000;

export interface BudgetPeriodBounds {
  /** First instant counted, or null for a `total` budget. */
  start: number | null;
  /** First instant of the next period, or null for a `total` budget. */
  resetsAt: number | null;
}

/** Calendar period in UTC containing `now`. Weeks start on Monday, as ISO weeks do. */
export function budgetPeriodBounds(period: OcxApiKeyBudget["period"], now = Date.now()): BudgetPeriodBounds {
  const date = new Date(now);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (period === "day") return { start: midnight, resetsAt: midnight + DAY_MS };
  if (period === "week") {
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;
    const start = midnight - daysSinceMonday * DAY_MS;
    return { start, resetsAt: start + 7 * DAY_MS };
  }
  if (period === "month") {
    return {
      start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
      resetsAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
    };
  }
  return { start: null, resetsAt: null };
}

/** The UTC day a consumption bucket belongs to, as `YYYY-MM-DD`. */
export function utcDayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/**
 * The provider name budgets, buckets and routes are compared under. The usage aliases of OpenAI
 * (`chatgpt`, `openai-multi`) are recognized in any case, so `CHATGPT` counts `openai` usage. The
 * account-label suffix is stripped from the name as written, before lowercasing, so a configured
 * provider whose name only looks like one in another case (`work-PABCDEF`) stays its own provider.
 */
export function budgetProviderKey(provider: string): string {
  const name = provider.trim();
  const alias = canonicalUsageProviderLabel(name.toLowerCase());
  return alias !== name.toLowerCase() ? alias : baseProviderLabel(name).toLowerCase();
}

/** The model name budgets, buckets and routes are compared under. */
export function budgetModelKey(model: string): string {
  return model.trim().toLowerCase();
}

/**
 * The model a budget counts. A budget naming a serving lane's wire id (a Fast-only key's
 * `xai/grok-4.7-build-fast`) counts the logical model that lane's usage is bucketed under
 * (`grok-4.7`); every other model counts as named. A bare lane id can only be xAI's.
 */
function budgetAccountingModel(modelKey: string): string {
  const slash = modelKey.indexOf("/");
  const provider = slash > 0 ? modelKey.slice(0, slash) : "xai";
  const logical = xaiOauthFastLogicalModel(provider, slash > 0 ? modelKey.slice(slash + 1) : modelKey);
  if (logical === undefined) return modelKey;
  return slash > 0 ? provider + "/" + logical : logical;
}

/** A destination an exhausted budget closes until its period resets. */
export interface BudgetExclusion {
  readonly budgetId: string;
  /** Provider key; absent covers every provider. */
  readonly provider?: string;
  /** Model key, bare or `provider/model`; absent covers every model. */
  readonly model?: string;
  /** Epoch milliseconds, or null when the budget never resets. */
  readonly resetsAt: number | null;
}

/**
 * Does a budget (or the exclusion it produced) cover this destination?
 *
 * The same grammar as `allowedModels`: a model entry matches the bare model id or the
 * `provider/model` form, so one budget can follow a model everywhere or pin it to one provider.
 */
export function budgetCoversDestination(
  budget: { readonly provider?: string; readonly model?: string },
  provider: string,
  model: string | undefined,
): boolean {
  const providerKey = budgetProviderKey(provider);
  if (budget.provider !== undefined && budgetProviderKey(budget.provider) !== providerKey) return false;
  if (budget.model === undefined) return true;
  // A destination whose model nobody named cannot be shown to fall outside a model budget.
  if (model === undefined) return true;
  const wanted = budgetAccountingModel(budgetModelKey(budget.model));
  const modelKey = budgetModelKey(model);
  return wanted === modelKey || wanted === providerKey + "/" + modelKey;
}

export type ParsedField<T> = { value: T } | { error: string };

/**
 * The read-only fields `GET` adds to a budget. Input ignores them, so a budget read back from a
 * listing can be sent again unchanged. Keyed by every status field, so a new one cannot be missed.
 */
const BUDGET_STATUS_FIELDS: Record<Exclude<keyof ApiKeyBudgetStatus, keyof OcxApiKeyBudget>, true> = {
  used: true,
  unpricedRequests: true,
  periodStart: true,
  resetsAt: true,
  exhausted: true,
  unavailable: true,
};

/**
 * Management input for `budgets`. `null` and `[]` clear the list. A budget without an `id`
 * gets one, so a client can append without inventing identifiers. Status fields are dropped;
 * any other unknown field is refused.
 */
export function parseBudgetsInput(value: unknown): ParsedField<OcxApiKeyBudget[] | undefined> {
  if (value === null) return { value: undefined };
  if (!Array.isArray(value)) return { error: "budgets must be a list" };
  const budgets = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const budget: Record<string, unknown> = { ...item };
    for (const field of Object.keys(BUDGET_STATUS_FIELDS)) delete budget[field];
    if (budget.id === undefined) budget.id = randomUUID().slice(0, 8);
    return budget;
  });
  const parsed = apiKeyBudgetsSchema.safeParse(budgets);
  if (!parsed.success) return { error: "budgets: " + (parsed.error.issues[0]?.message ?? "invalid budget") };
  return { value: parsed.data.length === 0 ? undefined : parsed.data as OcxApiKeyBudget[] };
}

/**
 * Management input for `expiresAt`. `null` clears it; a past instant expires the key now. Only
 * what the config schema stores is accepted: an instant with `Z` or an offset, never a date or a
 * local time the server would have to interpret in its own zone.
 */
export function parseExpiresAtInput(value: unknown): ParsedField<string | undefined> {
  if (value === null) return { value: undefined };
  if (typeof value !== "string" || !apiKeyEntrySchema.shape.expiresAt.safeParse(value).success) {
    return { error: "expiresAt must be an ISO 8601 instant with Z or an offset, or null" };
  }
  return { value: new Date(Date.parse(value)).toISOString() };
}

/** Management input for a boolean policy flag. `null` clears it. */
export function parseFlagInput(field: string, value: unknown): ParsedField<boolean | undefined> {
  if (value === null) return { value: undefined };
  if (typeof value !== "boolean") return { error: field + " must be true, false or null" };
  return { value };
}

/** Policy fields `POST` and `PATCH /api/keys` accept besides the name. */
export const API_KEY_POLICY_FIELDS = [
  "allowedProviders",
  "allowedModels",
  "allowMeteredComboTargets",
  "disabled",
  "expiresAt",
  "budgets",
] as const;

export type ApiKeyPolicyField = typeof API_KEY_POLICY_FIELDS[number];
export type ApiKeyPolicy = Pick<OcxApiKeyEntry, ApiKeyPolicyField>;

/** Management input for a scope list. `null` and `[]` clear it. */
function parseScopeListInput(field: string, value: unknown): ParsedField<string[] | undefined> {
  if (value === null) return { value: undefined };
  // Anything but a list of non-empty strings is refused: a silently ignored malformed scope would
  // read as "allowed everything" to whoever set it.
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim() || item.length > 256)) {
    return { error: field + " must be a list of non-empty names" };
  }
  const normalized = [...new Set((value as string[]).map(item => item.trim()))];
  return { value: normalized.length === 0 ? undefined : normalized };
}

function parsePolicyField(field: ApiKeyPolicyField, value: unknown): ParsedField<unknown> {
  if (field === "allowedProviders" || field === "allowedModels") return parseScopeListInput(field, value);
  if (field === "budgets") return parseBudgetsInput(value);
  if (field === "expiresAt") return parseExpiresAtInput(value);
  return parseFlagInput(field, value);
}

/**
 * Apply the policy fields a management request sent to `entry`, in place. A field the request did
 * not send is left alone, so a budget edit cannot widen a scope and a rename cannot lift a budget.
 * Every field is validated before any is applied.
 */
export function applyApiKeyPolicyInput(
  entry: OcxApiKeyEntry,
  body: Record<string, unknown>,
): { error: string } | { applied: ApiKeyPolicyField[] } {
  const parsed: Array<[ApiKeyPolicyField, unknown]> = [];
  for (const field of API_KEY_POLICY_FIELDS) {
    if (body[field] === undefined) continue;
    const result = parsePolicyField(field, body[field]);
    if ("error" in result) return { error: result.error };
    parsed.push([field, result.value]);
  }
  const target = entry as unknown as Record<string, unknown>;
  for (const [field, value] of parsed) {
    if (value === undefined || value === false) delete target[field];
    else target[field] = value;
  }
  return { applied: parsed.map(([field]) => field) };
}
