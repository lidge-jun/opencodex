import type { TFn, TKey } from "../i18n/translation-context";
import { reasoningLevelLabel, type PersistentBlock } from "../pages/model-options";
import { isRecord } from "./model-price-cost";

export interface PersistentView {
  enabled: boolean;
  effort?: string;
  withheld?: PersistentBlock;
  /** Holds other settings made by hand, which turning the mode off deletes. */
  custom: boolean;
  review: boolean;
  efforts: { effort: string; unavailable?: PersistentBlock }[];
  declareLevels: boolean;
  blocked?: PersistentBlock;
  effortCap: string | null;
  limits: Record<LimitKey, LimitView>;
  destination: { baseUrl: string; auth: PersistentAuth; headers: boolean };
  revision: string;
}

export const LIMIT_KEYS = ["maxContinuations", "budgetSeconds", "maxRequests"] as const;
export type LimitKey = typeof LIMIT_KEYS[number];
interface LimitView { value: number; default: number; min: number; max: number }
/** What is typed in each field. A key that was not touched is absent. */
export type LimitDrafts = Partial<Record<LimitKey, string>>;
/** In the units of the API. `null` returns to the default. */
export type LimitChanges = Partial<Record<LimitKey, number | null>>;

type PersistentAuth = "oauth" | "bearer" | "x-api-key" | "x-goog-api-key" | "none";

/** OpenCodex sends no effort for this one, and no list of levels contains it. */
export const DEFAULT_EFFORT = "default";

const BLOCK_LABELS: Record<PersistentBlock, TKey> = {
  provider_off: "models.persistent.block.providerOff",
  model_hidden: "models.persistent.block.modelHidden",
  custom_model: "models.persistent.block.customModel",
  destination: "models.persistent.block.destination",
  no_tools: "models.persistent.block.noTools",
  levels: "models.persistent.block.levels",
  cap: "models.persistent.block.cap",
  pin: "models.persistent.block.pin",
  unsupported: "models.persistent.block.unsupported",
};

export const PERSISTENT_AUTH_LABELS: Record<PersistentAuth, TKey> = {
  oauth: "models.persistent.auth.oauth",
  bearer: "models.persistent.auth.bearer",
  "x-api-key": "models.persistent.auth.apiKey",
  "x-goog-api-key": "models.persistent.auth.apiKey",
  none: "models.persistent.auth.none",
};

export function persistentBlockText(reason: PersistentBlock, t: TFn): string {
  return t(BLOCK_LABELS[reason], { setting: t("dash.effortCapLabel") });
}

export function persistentLevelLabel(effort: string, t: TFn): string {
  return effort === DEFAULT_EFFORT ? t("models.persistent.defaultEffort") : reasoningLevelLabel(effort, t);
}

export function persistentEffortLabel(effort: string, unavailable: PersistentBlock | undefined, t: TFn): string {
  const level = persistentLevelLabel(effort, t);
  if (!unavailable) return level;
  return t(unavailable === "cap" ? "models.persistent.effortAboveCap" : "models.persistent.effortUnavailable", { level });
}

/** A reason this dashboard does not know still blocks the choice. */
function blockOf(value: unknown): PersistentBlock | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && Object.hasOwn(BLOCK_LABELS, value) ? value as PersistentBlock : "unsupported";
}

/** The time limit is stored in seconds and shown in minutes. */
const LIMIT_UNITS: Record<LimitKey, number> = { maxContinuations: 1, budgetSeconds: 60, maxRequests: 1 };

export function limitText(key: LimitKey, value: number): string {
  return String(Math.round(value / LIMIT_UNITS[key] * 100) / 100);
}

export function limitChanges({ limits }: PersistentView, drafts: LimitDrafts): { changes: LimitChanges; invalid: LimitKey[] } {
  const changes: LimitChanges = {};
  const invalid: LimitKey[] = [];
  for (const key of LIMIT_KEYS) {
    const draft = drafts[key]?.trim();
    const { value, min, max } = limits[key];
    if (draft === undefined || draft === limitText(key, value)) continue;
    const next = draft ? Number(draft) * LIMIT_UNITS[key] : NaN;
    if (!Number.isSafeInteger(next) || next < min || next > max) invalid.push(key);
    else if (next !== value) changes[key] = next;
  }
  return { changes, invalid };
}

function parseLimits(value: unknown): PersistentView["limits"] {
  const limits = isRecord(value) ? value : {};
  const read = (key: LimitKey): LimitView => {
    const limit = limits[key];
    if (!isRecord(limit) || typeof limit.value !== "number" || typeof limit.default !== "number"
      || typeof limit.min !== "number" || typeof limit.max !== "number") throw new Error("invalid provider-persistent limit");
    return { value: limit.value, default: limit.default, min: limit.min, max: limit.max };
  };
  return { maxContinuations: read("maxContinuations"), budgetSeconds: read("budgetSeconds"), maxRequests: read("maxRequests") };
}

function isAuth(value: unknown): value is PersistentAuth {
  return typeof value === "string" && Object.hasOwn(PERSISTENT_AUTH_LABELS, value);
}

export function parsePersistentView(value: unknown, provider: string, model: string): PersistentView {
  if (!isRecord(value) || value.provider !== provider || value.model !== model || typeof value.enabled !== "boolean"
    || typeof value.revision !== "string" || !Array.isArray(value.efforts) || value.efforts.length === 0
    || (value.enabled && typeof value.effort !== "string")
    || !isRecord(value.destination) || typeof value.destination.baseUrl !== "string" || !isAuth(value.destination.auth)) {
    throw new Error("invalid provider-persistent response");
  }
  const efforts: PersistentView["efforts"] = value.efforts.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.effort !== "string") throw new Error("invalid provider-persistent effort");
    return { effort: entry.effort, unavailable: blockOf(entry.unavailable) };
  });
  const effort = value.enabled ? value.effort as string : undefined;
  if (effort !== undefined && !efforts.some(entry => entry.effort === effort)) efforts.unshift({ effort, unavailable: "levels" });
  return {
    enabled: value.enabled,
    effort,
    withheld: effort === undefined ? undefined : blockOf(value.withheld),
    custom: value.enabled && value.custom === true,
    review: !value.enabled || value.review !== false,
    efforts,
    declareLevels: value.declareLevels === true,
    blocked: blockOf(value.blocked),
    effortCap: typeof value.effortCap === "string" ? value.effortCap : null,
    limits: parseLimits(value.limits),
    destination: {
      baseUrl: value.destination.baseUrl, auth: value.destination.auth, headers: value.destination.headers === true,
    },
    revision: value.revision,
  };
}

/** `listed` is the row's own effort list. Codex offers no effort outside it. */
export function withListedEfforts(view: PersistentView, listed?: readonly string[]): PersistentView {
  const unlisted = (effort: string) => effort !== DEFAULT_EFFORT && listed && !listed.includes(effort) ? "unsupported" as const : undefined;
  return {
    ...view,
    withheld: view.effort === undefined ? undefined : view.withheld ?? unlisted(view.effort),
    efforts: view.efforts.map(entry => ({ ...entry, unavailable: entry.unavailable ?? unlisted(entry.effort) })),
  };
}

function defaultPersistentEffort(view: PersistentView): string {
  const free = view.efforts.filter(entry => !entry.unavailable);
  return (free.find(entry => entry.effort === "medium") ?? free[0] ?? view.efforts[0]!).effort;
}

export function persistentChoice(view: PersistentView | null, picked: string | null): { chosen: string; reason?: PersistentBlock } {
  if (!view) return { chosen: "" };
  const chosen = view.efforts.find(entry => entry.effort === picked && !entry.unavailable)?.effort
    ?? view.effort ?? defaultPersistentEffort(view);
  if (view.enabled) return { chosen, reason: view.withheld };
  return { chosen, reason: view.blocked ?? view.efforts.find(entry => entry.effort === chosen)?.unavailable };
}

export function persistentLimitNote(view: PersistentView, t: TFn): string | undefined {
  const only = view.efforts.find(entry => !entry.unavailable)?.effort;
  if (!only) return undefined;
  const limited = view.efforts.find(entry => entry.unavailable === "cap" || entry.unavailable === "pin")?.unavailable;
  if (limited === "cap" && view.effortCap) {
    return t("models.persistent.capNote", { level: reasoningLevelLabel(view.effortCap, t), setting: t("dash.effortCapLabel") });
  }
  return limited === "pin" ? t("models.persistent.pinNote", { level: reasoningLevelLabel(only, t) }) : undefined;
}
