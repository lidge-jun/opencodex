/**
 * Pure view-model helpers for the Combos workspace.
 * No network — transforms GET /api/combos rows into rail groups + attention.
 */

import { normalizeJevQuotaTiers } from "../../src/combos/jev-quota-config";
import { type ComboPolicies, comboPolicyPatch, invalidReprobe, parseComboPolicies } from "./combo-policies";
import { SUPPORTED_NATIVE_OPENAI_SLUGS } from "../../src/codex/catalog/native-models";
import { PROVIDER_QUOTA_MAX_AGE_MS } from "../../src/providers/quota-types";
import { normalizeJevSessionPin, type JevSessionPinConfig } from "../../src/combos/jev-session-pin-config";
import { isComboSpeedTiers, type OcxComboSpeedTier } from "../../src/types/combo-speed-tier";
import { isJevCostTier, type JevCostTier } from "../../src/combos/jev-decision-contract";
import type { TKey } from "./i18n/shared";
import {
  CANONICAL_JEV_DECISION_PROVIDER,
  JEV_DECISION_TIMEOUT_MAX_MS,
  JEV_DECISION_TIMEOUT_MIN_MS,
  type JevDecisionIssue,
  type JevDecisionRow,
  jevDecisionRowIssue,
  jevDecisionMethod,
  jevDecisionModelForbidden,
} from "./jev-decision-service";

export { SUPPORTED_NATIVE_OPENAI_SLUGS };

export type ComboStrategy = "failover" | "round-robin" | "random" | "least-used" | "reset-window" | "jev";
export type ComboEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export const COMBO_EFFORTS: ComboEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];
/** Mirrors OcxComboStrategy in src/types/config.ts. */
export const COMBO_STRATEGIES: readonly ComboStrategy[] = [
  "failover",
  "round-robin",
  "random",
  "least-used",
  "reset-window",
  "jev",
] as const;

export const COMBO_STRATEGY_LABEL_KEYS: Record<ComboStrategy, TKey> = {
  failover: "cws.strategy.failover",
  "round-robin": "cws.strategy.roundRobin",
  random: "cws.strategy.random",
  "least-used": "cws.strategy.leastUsed",
  "reset-window": "cws.strategy.resetWindow",
  jev: "cws.strategy.jev",
};

export const COMBO_STRATEGY_HINT_KEYS: Record<ComboStrategy, TKey> = {
  failover: "cws.strategy.failoverHint",
  "round-robin": "cws.strategy.roundRobinHint",
  random: "cws.strategy.randomHint",
  "least-used": "cws.strategy.leastUsedHint",
  "reset-window": "cws.strategy.resetWindowHint",
  jev: "cws.strategy.jevHint",
};

export const COMBO_TARGETS_HINT_KEYS: Record<ComboStrategy, TKey> = {
  failover: "cws.targets.failoverHint",
  "round-robin": "cws.targets.roundRobinHint",
  random: "cws.targets.randomHint",
  "least-used": "cws.targets.leastUsedHint",
  "reset-window": "cws.targets.resetWindowHint",
  jev: "cws.targets.jevHint",
};

const COMBO_STRATEGY_SET = new Set<string>(COMBO_STRATEGIES);

export const JEV_DECISION_ISSUE_LABEL_KEYS: Record<JevDecisionIssue, TKey> = {
  missing: "cws.jev.decisionIssue.missing",
  notDecision: "cws.jev.decisionIssue.notDecision",
  disabled: "cws.jev.decisionIssue.disabled",
  endpoint: "cws.jev.decisionIssue.endpoint",
  model: "cws.jev.decisionIssue.model",
};


/**
 * Intersection of advertised effort ladders for picker availability.
 * Unknown ladders are wildcards here only; runtime injection remains fail-closed.
 */
export function intersectComboEfforts(
  targets: readonly ComboTarget[],
  modelEfforts: ReadonlyMap<string, readonly string[] | undefined>,
  reasoningEffortMode: "strict" | "adaptive" = "strict",
): ComboEffort[] {
  const complete = targets.filter((t) => t.provider.trim() && t.model.trim());
  if (complete.length === 0) return [...COMBO_EFFORTS];
  const effortSet = new Set<string>(COMBO_EFFORTS);
  let common: string[] | null = null;
  for (const target of complete) {
    const key = `${target.provider.trim()}/${target.model.trim()}`;
    const listed = modelEfforts.get(key);
    if (listed === undefined) continue;
    // Adaptive mirrors the served catalog: a target advertising no effort control is
    // excluded from the intersection rather than collapsing it for every sibling.
    if (reasoningEffortMode === "adaptive" && listed.length === 0) continue;
    const member = listed.filter((effort) => effortSet.has(effort));
    if (common === null) {
      common = member;
    } else {
      const memberSet = new Set(member);
      common = common.filter((effort) => memberSet.has(effort));
    }
  }
  if (common === null) return [...COMBO_EFFORTS];
  const commonSet = new Set(common);
  return COMBO_EFFORTS.filter((effort) => commonSet.has(effort));
}

/** Adaptive union combines the advertised ladders. Strict mode always intersects. */
export function comboDefaultEfforts(
  draft: Pick<ComboItem, "targets" | "reasoningEffortMode" | "capabilityPolicy">,
  modelEfforts: ReadonlyMap<string, readonly string[] | undefined>,
): ComboEffort[] {
  if (draft.capabilityPolicy !== "union" || draft.reasoningEffortMode !== "adaptive") {
    return intersectComboEfforts(draft.targets, modelEfforts, draft.reasoningEffortMode);
  }
  const available = new Set(draft.targets.flatMap(target =>
    modelEfforts.get(`${target.provider.trim()}/${target.model.trim()}`) ?? []));
  return COMBO_EFFORTS.filter(effort => available.has(effort));
}

export interface ComboTarget {
  metered?: boolean;
  lastResort?: boolean;
  costTier?: JevCostTier | null;
  provider: string;
  model: string;
  weight?: number;
  /** Exact efforts JEV may choose; omitted means every currently advertised effort. */
  reasoningEfforts?: ComboEffort[];
  speedTiers?: OcxComboSpeedTier[];
  /** Optional operator note that supplements the built-in JEV profile. */
  modelProfile?: string;
  /** UI-only stable key for React lists; never sent to the API. */
  clientKey?: string;
}

export type ComboQuotaState = "available" | "exhausted" | "unknown";
export type ProviderQuotaStates = Readonly<Record<string, ComboQuotaState>>;

/** Matches the management endpoint's bounded last-good quota lifetime. */
export const COMBO_QUOTA_MAX_AGE_MS = PROVIDER_QUOTA_MAX_AGE_MS;

let comboTargetKeySeq = 0;

export function newComboTarget(partial: Partial<ComboTarget> = {}): ComboTarget {
  return {
    ...(partial.metered !== undefined ? { metered: partial.metered } : {}),
    ...(partial.lastResort !== undefined ? { lastResort: partial.lastResort } : {}),
    ...(partial.costTier !== undefined ? { costTier: partial.costTier } : {}),
    provider: partial.provider ?? "",
    model: partial.model ?? "",
    ...(partial.weight !== undefined ? { weight: partial.weight } : {}),
    ...(partial.reasoningEfforts !== undefined
      ? { reasoningEfforts: [...partial.reasoningEfforts] }
      : {}),
    ...(partial.speedTiers !== undefined ? { speedTiers: [...partial.speedTiers] } : {}),
    ...(partial.modelProfile !== undefined ? { modelProfile: partial.modelProfile } : {}),
    clientKey: partial.clientKey ?? `ct-${++comboTargetKeySeq}`,
  };
}

export function withTargetSpeedRules(targets: readonly ComboTarget[], enabled: boolean): ComboTarget[] {
  return targets.map(({ speedTiers, ...target }) =>
    enabled ? { ...target, speedTiers: speedTiers ?? [] } : target);
}

export function retargetComboTarget(target: ComboTarget, selector: Pick<ComboTarget, "provider" | "model">): ComboTarget {
  if (target.provider === selector.provider && target.model === selector.model) return target;
  const { reasoningEfforts: _reasoningEfforts, speedTiers, modelProfile: _modelProfile, lastResort: _lastResort, costTier: _costTier, ...rest } = target;
  // Speed permission belongs to the old destination. An explicit rule stays in standard-only mode.
  return { ...rest, ...selector, ...(speedTiers !== undefined ? { speedTiers: [] } : {}) };
}


function normalizeImageInput(value: unknown): "auto" | "disabled" {
  return value === "disabled" ? "disabled" : "auto";
}

function normalizeReasoningEffortMode(value: unknown): "strict" | "adaptive" {
  return value === "adaptive" ? "adaptive" : "strict";
}

export interface ComboItem extends ComboPolicies {
  id: string;
  revision?: string;
  /** Wire id shown to clients, e.g. combo/free */
  model: string;
  /** Optional public model name replacing the default combo/<id> slug; null = default. */
  alias: string | null;
  /** Explicit takeover of a bare OpenAI-native alias. */
  nativeAlias: boolean;
  /** Display-only catalog label used by native aliases. */
  displayName: string | null;
  description?: string | null;
  strategy: ComboStrategy;
  stickyLimit: number;
  defaultEffort: ComboEffort | null;
  cooldownMs?: number;
  waitForCooldownMs?: number;
  defaultEffortMode?: "fallback" | "force";
  imageInput?: "auto" | "disabled";
  /**
   * Picker-ladder policy. `adaptive` lets targets that advertise no effort control drop
   * out of the intersection instead of emptying it for the whole group.
   */
  reasoningEffortMode?: "strict" | "adaptive";
  /** `jev` only: self-hosted decision provider id; null/omitted = canonical TypeSafe JEV. */
  decisionProvider?: string | null;
  /** `jev` only: independently routed decision model; mutually exclusive with provider. */
  decisionModel?: string | null;
  /** `jev` only: decision deadline in ms; null/omitted = the server default. */
  decisionTimeoutMs?: number | null;
  /** `jev` only: undefined preserves an omitted setting; null explicitly turns the pin off. */
  sessionPin?: JevSessionPinConfig | null;
  allowMeteredTargets?: boolean;
  quotaOnlyFallback?: boolean;
  preserveFallbackModel?: boolean;
  targets: ComboTarget[];
}

export interface ComboSections {
  failover: ComboItem[];
  roundRobin: ComboItem[];
  other: ComboItem[];
}

export interface ComboAttentionItem {
  id: string;
  model: string;
  reason: "few-targets" | "empty-targets" | "catalog-omitted" | "all-targets-exhausted";
}

export const COMBO_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
/** One optional "/" segment, each segment id-shaped — mirrors src/combos/types.ts. */
export const COMBO_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$/;
const NATIVE_OPENAI_FAMILY_RE = /^(?:gpt-|o1-|o3-|o4-|codex-)/;

export function isValidComboId(id: string): boolean {
  return COMBO_ID_RE.test(id.trim());
}

export function comboModelId(id: string): string {
  return `combo/${id.trim()}`;
}

/** Public model id clients request: the alias when set, else the default combo/<id>. */
export function comboPublicModelId(id: string, alias: string | null | undefined): string {
  const trimmed = typeof alias === "string" ? alias.trim() : "";
  return trimmed || comboModelId(id);
}

/** Apply an alias-field edit and discard hidden native-alias metadata once it becomes ordinary. */
export function updateComboAliasDraft(item: ComboItem, rawAlias: string): ComboItem {
  const trimmed = rawAlias.trim();
  const leavesNativeAliasFamily = item.nativeAlias
    && (!trimmed || trimmed.includes("/") || !NATIVE_OPENAI_FAMILY_RE.test(trimmed));
  return {
    ...item,
    alias: trimmed ? rawAlias : null,
    model: comboPublicModelId(item.id, rawAlias),
    ...(leavesNativeAliasFamily ? { nativeAlias: false, displayName: null } : {}),
  };
}

function normalizeDecisionProvider(raw: unknown): string | null {
  const id = typeof raw === "string" ? raw.trim() : "";
  return id && id !== CANONICAL_JEV_DECISION_PROVIDER ? id : null;
}

function normalizeDecisionTimeoutMs(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) ? raw : null;
}

function normalizeAlias(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function normalizeStrategy(raw: unknown): ComboStrategy {
  return typeof raw === "string" && COMBO_STRATEGY_SET.has(raw)
    ? raw as ComboStrategy
    : "failover";
}

export function normalizeStickyLimit(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 100
    ? raw
    : 1;
}

export function normalizeDefaultEffort(raw: unknown): ComboEffort | null {
  return typeof raw === "string" && (COMBO_EFFORTS as string[]).includes(raw)
    ? (raw as ComboEffort)
    : null;
}

export function normalizeWeight(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 10000
    ? raw
    : undefined;
}

function normalizeTargetReasoningEfforts(raw: unknown): ComboEffort[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const efforts: ComboEffort[] = [];
  const seen = new Set<ComboEffort>();
  for (const value of raw) {
    if (typeof value !== "string" || !(COMBO_EFFORTS as string[]).includes(value)) return undefined;
    const effort = value as ComboEffort;
    if (seen.has(effort)) return undefined;
    seen.add(effort);
    efforts.push(effort);
  }
  return efforts;
}

export function parseComboList(payload: unknown): ComboItem[] {
  if (!payload || typeof payload !== "object") return [];
  const rows = (payload as { combos?: unknown }).combos;
  if (!Array.isArray(rows)) return [];
  const out: ComboItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id) continue;
    const targetsRaw = Array.isArray(r.targets) ? r.targets : [];
    const targets: ComboTarget[] = [];
    for (const t of targetsRaw) {
      if (!t || typeof t !== "object") continue;
      const tr = t as Record<string, unknown>;
      const provider = typeof tr.provider === "string" ? tr.provider.trim() : "";
      const model = typeof tr.model === "string" ? tr.model.trim() : "";
      if (!provider || !model) continue;
      const weight = normalizeWeight(tr.weight);
      const reasoningEfforts = normalizeTargetReasoningEfforts(tr.reasoningEfforts);
      const speedTiers = isComboSpeedTiers(tr.speedTiers) ? tr.speedTiers : undefined;
      targets.push(newComboTarget({
        provider,
        model,
        ...(tr.metered === true ? { metered: true } : {}),
        ...(tr.lastResort === true ? { lastResort: true } : {}),
        ...(isJevCostTier(tr.costTier) ? { costTier: tr.costTier } : {}),
        ...(weight !== undefined ? { weight } : {}),
        ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
        ...(speedTiers !== undefined ? { speedTiers } : {}),
        ...(typeof tr.modelProfile === "string" ? { modelProfile: tr.modelProfile } : {}),
      }));
    }
    const decisionProvider = normalizeDecisionProvider(r.decisionProvider);
    const decisionModel = normalizeAlias(r.decisionModel);
    const decisionTimeoutMs = normalizeDecisionTimeoutMs(r.decisionTimeoutMs);
    const sessionPin = r.sessionPin === null ? null : normalizeJevSessionPin(r.sessionPin);
    out.push({
      id,
      ...(typeof r.revision === "string" ? { revision: r.revision } : {}),
      model: typeof r.model === "string" && r.model.trim()
        ? r.model.trim()
        : comboPublicModelId(id, normalizeAlias(r.alias)),
      alias: normalizeAlias(r.alias),
      nativeAlias: r.nativeAlias === true,
      ...(r.allowMeteredTargets === true ? { allowMeteredTargets: true } : {}),
      ...(r.quotaOnlyFallback === true ? { quotaOnlyFallback: true } : {}),
      ...(r.preserveFallbackModel === true ? { preserveFallbackModel: true } : {}),
      displayName: normalizeAlias(r.displayName),
      description: typeof r.description === "string" ? r.description : null,
      strategy: normalizeStrategy(r.strategy),
      ...parseComboPolicies(r),
      stickyLimit: normalizeStickyLimit(r.stickyLimit),
      defaultEffort: normalizeDefaultEffort(r.defaultEffort),
      ...(typeof r.cooldownMs === "number" && Number.isInteger(r.cooldownMs) && r.cooldownMs >= 1 && r.cooldownMs <= 600_000
        ? { cooldownMs: r.cooldownMs } : {}),
      ...(typeof r.waitForCooldownMs === "number" && Number.isInteger(r.waitForCooldownMs) && r.waitForCooldownMs >= 0 && r.waitForCooldownMs <= 600_000
        ? { waitForCooldownMs: r.waitForCooldownMs } : {}),
      ...(r.defaultEffortMode === "force" ? { defaultEffortMode: "force" as const } : {}),
      imageInput: normalizeImageInput(r.imageInput),
      reasoningEffortMode: normalizeReasoningEffortMode(r.reasoningEffortMode),
      // Sparse like the wire: only a JEV combo that names a service or deadline carries them.
      ...(decisionProvider !== null ? { decisionProvider } : {}),
      ...(decisionModel !== null ? { decisionModel } : {}),
      ...(decisionTimeoutMs !== null ? { decisionTimeoutMs } : {}),
      ...(sessionPin !== undefined ? { sessionPin } : {}),
      targets,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { sensitivity: "base" }));
}

export function groupCombos(items: ComboItem[]): ComboSections {
  const failover: ComboItem[] = [];
  const roundRobin: ComboItem[] = [];
  const other: ComboItem[] = [];
  for (const item of items) {
    if (item.strategy === "failover") failover.push(item);
    else if (item.strategy === "round-robin") roundRobin.push(item);
    else other.push(item);
  }
  return { failover, roundRobin, other };
}

export function filterCombos(items: ComboItem[], query: string): ComboItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => {
    if (item.id.toLowerCase().includes(q)) return true;
    if (item.model.toLowerCase().includes(q)) return true;
    return item.targets.some(
      (t) => t.provider.toLowerCase().includes(q) || t.model.toLowerCase().includes(q),
    );
  });
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function routingQuotaFromReport(raw: Record<string, unknown>, now: number): {
  state: "available" | "exhausted";
  validUntil: number;
} | null {
  const routing = recordFromUnknown(raw.routingQuota);
  if (!routing || (routing.state !== "available" && routing.state !== "exhausted")) return null;
  const updatedAt = finiteNumber(routing.updatedAt);
  const validUntil = finiteNumber(routing.validUntil);
  if (updatedAt === null || updatedAt < 0 || updatedAt > now
    || now - updatedAt >= COMBO_QUOTA_MAX_AGE_MS
    || validUntil === null || validUntil <= now
    || validUntil > updatedAt + COMBO_QUOTA_MAX_AGE_MS) return null;
  return { state: routing.state, validUntil };
}

function quotaStateFromReport(raw: Record<string, unknown>, now: number): ComboQuotaState {
  return routingQuotaFromReport(raw, now)?.state ?? "unknown";
}

/** The next expiry also wakes the page when no poll response has arrived. */
export function nextProviderQuotaStateExpiration(reports: unknown, now = Date.now()): number | undefined {
  if (!Array.isArray(reports)) return undefined;
  let next: number | undefined;
  for (const value of reports) {
    const report = recordFromUnknown(value);
    if (!report || typeof report.provider !== "string" || !report.provider.trim()) continue;
    const routing = routingQuotaFromReport(report, now);
    if (routing && (next === undefined || routing.validUntil < next)) next = routing.validUntil;
  }
  return next;
}

/** Fail-unknown parser for the live `/api/provider-quotas` report array. */
export function providerQuotaStatesFromReports(
  reports: unknown,
  now = Date.now(),
): Record<string, ComboQuotaState> {
  if (!Array.isArray(reports)) return {};
  const states: Record<string, ComboQuotaState> = {};
  for (const value of reports) {
    const report = recordFromUnknown(value);
    const provider = typeof report?.provider === "string" ? report.provider.trim() : "";
    if (!report || !provider) continue;
    const next = quotaStateFromReport(report, now);
    states[provider] = Object.hasOwn(states, provider) && states[provider] !== next
      ? "unknown"
      : next;
  }
  return states;
}

/**
 * A combo is exhausted only when it has at least one configured, enabled,
 * complete target and every such target has known exhausted quota evidence.
 */
export function comboQuotaState(
  targets: readonly ComboTarget[],
  providerQuotaStates: ProviderQuotaStates,
  providers: Readonly<Record<string, { disabled?: boolean }>>,
): ComboQuotaState {
  const usableProviders = targets.flatMap((target) => {
    const provider = target.provider.trim();
    if (!provider || !target.model.trim()) return [];
    if (!Object.hasOwn(providers, provider) || providers[provider]?.disabled === true) return [];
    return [provider];
  });
  if (usableProviders.length === 0) return "unknown";

  let sawUnknown = false;
  for (const provider of usableProviders) {
    const state = providerQuotaStates[provider] ?? "unknown";
    if (state === "available") return "available";
    if (state === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "exhausted";
}

export function buildComboAttention(
  items: ComboItem[],
  options: {
    cataloguedComboIds?: ReadonlySet<string>;
    providerQuotaStates?: ProviderQuotaStates;
    providers?: Readonly<Record<string, { disabled?: boolean }>>;
  } = {},
): ComboAttentionItem[] {
  const out: ComboAttentionItem[] = [];
  const catalogued = options.cataloguedComboIds;
  for (const item of items) {
    if (item.targets.length === 0) {
      out.push({ id: item.id, model: item.model, reason: "empty-targets" });
    } else if (item.targets.length < 2) {
      out.push({ id: item.id, model: item.model, reason: "few-targets" });
    }
    // Configured combos missing from the live catalog (usually incomplete member
    // contextWindow / modality intersection) still route by alias, but never appear
    // in Codex's picker — flag that gap (#484).
    if (catalogued && item.targets.length > 0 && !catalogued.has(item.id)) {
      out.push({ id: item.id, model: item.model, reason: "catalog-omitted" });
    }
    if (
      options.providerQuotaStates
      && options.providers
      && comboQuotaState(item.targets, options.providerQuotaStates, options.providers) === "exhausted"
    ) {
      out.push({ id: item.id, model: item.model, reason: "all-targets-exhausted" });
    }
  }
  return out;
}

function targetReasoningEffortsEqual(a: ComboTarget, b: ComboTarget): boolean {
  if (a.reasoningEfforts === undefined || b.reasoningEfforts === undefined) {
    return a.reasoningEfforts === b.reasoningEfforts;
  }
  return a.reasoningEfforts.length === b.reasoningEfforts.length
    && a.reasoningEfforts.every((effort, index) => effort === b.reasoningEfforts![index]);
}

function targetSpeedTiersEqual(a: ComboTarget, b: ComboTarget): boolean {
  if (a.speedTiers === undefined || b.speedTiers === undefined) return a.speedTiers === b.speedTiers;
  if (a.speedTiers.length !== b.speedTiers.length) return false;
  const savedTiers = new Set(b.speedTiers);
  return a.speedTiers.every(tier => savedTiers.has(tier));
}

export function draftEquals(a: ComboItem, b: ComboItem): boolean {
  if (
    a.id !== b.id
    || a.alias !== b.alias
    || a.nativeAlias !== b.nativeAlias
    || a.displayName !== b.displayName
    || a.description !== b.description
    || a.strategy !== b.strategy
    || Object.keys(comboPolicyPatch(a, b)).length > 0
    || Boolean(a.allowMeteredTargets) !== Boolean(b.allowMeteredTargets)
    || (a.strategy === "failover" && (Boolean(a.quotaOnlyFallback) !== Boolean(b.quotaOnlyFallback)
      || Boolean(a.preserveFallbackModel) !== Boolean(b.preserveFallbackModel)))
    || a.stickyLimit !== b.stickyLimit
    || a.defaultEffort !== b.defaultEffort
    || (a.cooldownMs ?? null) !== (b.cooldownMs ?? null)
    || (a.waitForCooldownMs ?? 0) !== (b.waitForCooldownMs ?? 0)
    || (a.defaultEffortMode ?? "fallback") !== (b.defaultEffortMode ?? "fallback")
    || (a.imageInput ?? "auto") !== (b.imageInput ?? "auto")
    || (a.reasoningEffortMode ?? "strict") !== (b.reasoningEffortMode ?? "strict")
    // Only JEV sends these; another strategy keeps them in the draft for a switch back.
    || (a.strategy === "jev" && (
      (a.decisionProvider ?? null) !== (b.decisionProvider ?? null)
      || (a.decisionModel ?? null) !== (b.decisionModel ?? null)
      || (a.decisionTimeoutMs ?? null) !== (b.decisionTimeoutMs ?? null)
      || (a.sessionPin === undefined) !== (b.sessionPin === undefined)
      || (a.sessionPin?.ttlMs ?? null) !== (b.sessionPin?.ttlMs ?? null)
      || (a.sessionPin?.effort ?? null) !== (b.sessionPin?.effort ?? null)
    ))
  ) return false;
  if (a.targets.length !== b.targets.length) return false;
  return a.targets.every((t, i) => {
    const o = b.targets[i]!;
    return t.provider === o.provider
      && t.model === o.model
      && Boolean(t.metered) === Boolean(o.metered)
      && Boolean(t.lastResort) === Boolean(o.lastResort)
      && (t.costTier ?? null) === (o.costTier ?? null)
      && (t.weight ?? 1) === (o.weight ?? 1)
      && targetReasoningEffortsEqual(t, o)
      && targetSpeedTiersEqual(t, o)
      && (t.modelProfile ?? "") === (o.modelProfile ?? "");
  });
}

export function toPutBody(
  item: ComboItem,
  options: {
    renameFrom?: string;
    visionSidecarTargets?: Array<{ provider: string; model: string }>;
    /**
     * The combo as stored when this edit began, or null for a new combo. The server keeps an
     * omitted target `metered`, `allowMeteredTargets`, `quotaOnlyFallback` or
     * `preserveFallbackModel` and clears an explicit false, so only the settings that differ
     * from `stored` are sent. Without it none are sent, and a stale editor cannot restore a
     * value the CLI or API changed in the meantime.
     */
    stored?: ComboItem | null;
    /** Create only: the server refuses when a combo with this id exists. */
    ifAbsent?: true;
  } = {},
): {
  id: string;
  ifRevision?: string;
  ifAbsent?: true;
  renameFrom?: string;
  visionSidecarTargets?: Array<{ provider: string; model: string }>;
  combo: ComboPolicies & {
    targets: ComboTarget[];
    strategy: ComboStrategy;
    stickyLimit?: number;
    defaultEffort: ComboEffort | null;
    imageInput: "auto" | "disabled";
    reasoningEffortMode: "strict" | "adaptive";
    alias?: string;
    nativeAlias?: true;
    allowMeteredTargets?: boolean;
    quotaOnlyFallback?: boolean;
    preserveFallbackModel?: boolean;
    displayName?: string;
    description?: string;
    cooldownMs?: number;
    waitForCooldownMs?: number;
    defaultEffortMode?: "force";
    decisionProvider?: string | null;
    decisionModel?: string | null;
    decisionTimeoutMs?: number | null;
    sessionPin?: JevSessionPinConfig | null;
  };
} {
  const weighted = item.strategy === "round-robin" || item.strategy === "random";
  const failover = item.strategy === "failover";
  const { stored } = options;
  const changed = (value: boolean | undefined, before: boolean | undefined) =>
    stored !== undefined && Boolean(value) !== Boolean(before);
  // The server carries an omitted flag over per target, matched on trimmed provider+model.
  const storedMetered = new Map(stored?.targets.map(target =>
    [`${target.provider.trim()}/${target.model.trim()}`, target.metered]));
  const storedLastResort = new Map(stored?.targets.map(target =>
    [`${target.provider.trim()}/${target.model.trim()}`, target.lastResort]));
  const storedCostTier = new Map(stored?.targets.map(target =>
    [`${target.provider.trim()}/${target.model.trim()}`, target.costTier]));
  return {
    id: item.id.trim(),
    ...(stored?.revision !== undefined ? { ifRevision: stored.revision } : {}),
    ...(options.ifAbsent ? { ifAbsent: true as const } : {}),
    ...(options.renameFrom ? { renameFrom: options.renameFrom } : {}),
    ...(options.visionSidecarTargets?.length ? { visionSidecarTargets: options.visionSidecarTargets } : {}),
    combo: {
      ...comboPolicyPatch(item, stored),
      targets: item.targets.map((target) => ({
        provider: target.provider.trim(),
        model: target.model.trim(),
        ...(changed(target.metered, storedMetered.get(`${target.provider.trim()}/${target.model.trim()}`))
          ? { metered: Boolean(target.metered) }
          : {}),
        ...(target.lastResort ? { lastResort: true } : storedLastResort.get(`${target.provider.trim()}/${target.model.trim()}`) ? { lastResort: false } : {}),
        ...(target.costTier ? { costTier: target.costTier } : storedCostTier.get(`${target.provider.trim()}/${target.model.trim()}`) !== undefined ? { costTier: null } : {}),
        ...(weighted ? { weight: target.weight ?? 1 } : {}),
        ...(target.reasoningEfforts !== undefined
          ? { reasoningEfforts: [...target.reasoningEfforts] }
          : {}),
        ...(target.speedTiers !== undefined ? { speedTiers: [...target.speedTiers] } : {}),
        ...(target.modelProfile?.trim()
          ? { modelProfile: target.modelProfile.trim() }
          : {}),
      })),
      strategy: item.strategy,
      ...(changed(item.allowMeteredTargets, stored?.allowMeteredTargets)
        ? { allowMeteredTargets: Boolean(item.allowMeteredTargets) }
        : {}),
      ...(failover && changed(item.quotaOnlyFallback, stored?.quotaOnlyFallback)
        ? { quotaOnlyFallback: Boolean(item.quotaOnlyFallback) }
        : {}),
      ...(failover && changed(item.preserveFallbackModel, stored?.preserveFallbackModel)
        ? { preserveFallbackModel: Boolean(item.preserveFallbackModel) }
        : {}),
      defaultEffort: item.defaultEffort,
      // The server preserves an omitted field from the stored combo (#5687), so the dashboard
      // must send both explicitly or switching back to auto/strict would never take effect.
      // Storage stays sparse: the server drops the defaults before persisting.
      imageInput: item.imageInput === "disabled" ? "disabled" : "auto",
      reasoningEffortMode: item.reasoningEffortMode === "adaptive" ? "adaptive" : "strict",
      ...(item.strategy === "round-robin" ? { stickyLimit: item.stickyLimit } : {}),
      ...(item.alias && item.alias.trim() ? { alias: item.alias.trim() } : {}),
      ...(item.nativeAlias ? { nativeAlias: true } : {}),
      ...(item.displayName && item.displayName.trim() ? { displayName: item.displayName.trim() } : {}),
      // The page does not edit these, and the server keeps them on an update that omits them. A new
      // combo has no stored row to keep them from, so recreating a removed one has to send them.
      ...(stored === null ? {
        ...(item.description?.trim() ? { description: item.description.trim() } : {}),
        ...(item.cooldownMs !== undefined ? { cooldownMs: item.cooldownMs } : {}),
        ...(item.waitForCooldownMs ? { waitForCooldownMs: item.waitForCooldownMs } : {}),
        // The server refuses "force" without an effort to force.
        ...(item.defaultEffortMode === "force" && item.defaultEffort !== null ? { defaultEffortMode: "force" as const } : {}),
      } : {}),
      // JEV only: explicit null selects the default, since the server keeps an omitted field.
      // Other strategies omit both; the server drops stored values and rejects sent ones.
      // One normalized model value drives both selectors, so a blank model input cannot send
      // provider null and model null together and silently select TypeSafe.
      ...(item.strategy === "jev"
        ? {
            decisionProvider: item.decisionModel?.trim() ? null : normalizeDecisionProvider(item.decisionProvider),
            decisionModel: item.decisionModel?.trim() || null,
            decisionTimeoutMs: item.decisionTimeoutMs ?? null,
            ...(item.sessionPin !== undefined ? { sessionPin: item.sessionPin } : {}),
          }
        : {}),
    },
  };
}

export type ComboDraftError =
  | "missingId"
  | "invalidId"
  | "duplicateId"
  | "reservedNamespace"
  | "providerCollision"
  | "invalidAlias"
  | "aliasReservedNamespace"
  | "aliasNativeFamily"
  | "unsupportedNativeAlias"
  | "missingNativeAliasDisplayName"
  | "invalidDisplayName"
  | "duplicateAlias"
  | "noTargets"
  | "incompleteTarget"
  | "unknownProvider"
  | "duplicateTarget"
  | "invalidStickyLimit"
  | "invalidWeight"
  | "invalidReasoningEfforts"
  | "invalidModelProfile"
  | "invalidReprobe"
  | "invalidQuotaTiers"
  | "invalidDecisionTimeout"
  | "invalidSessionPin"
  | "invalidDecisionProvider"
  | "invalidDecisionModel"
  | "noEnabledTarget";

export function validateComboDraft(
  item: ComboItem,
  options: {
    existingIds: readonly string[];
    combos?: readonly ComboItem[];
    decisionModels?: readonly string[];
    /** Aliases already taken by OTHER combos (callers exclude the edited combo). */
    existingAliases?: readonly string[];
    isCreate: boolean;
    /** Every configured provider; decision fields let a JEV decision service be checked. */
    providers: Readonly<Record<string, JevDecisionRow>>;
  },
): ComboDraftError | null {
  const id = item.id.trim();
  if (!id) return "missingId";
  if (!isValidComboId(id)) return "invalidId";
  // Callers pass other combos' ids (create: all; edit: all but self), so a rename
  // into an occupied id is caught here too.
  if (options.existingIds.includes(id)) return "duplicateId";
  if (Object.hasOwn(options.providers, "combo")) return "reservedNamespace";
  if (Object.hasOwn(options.providers, id)) return "providerCollision";

  const alias = item.alias?.trim() ?? "";
  const displayName = item.displayName?.trim() ?? "";
  if (alias) {
    if (!COMBO_ALIAS_RE.test(alias)) return "invalidAlias";
    if (alias === "combo" || alias.startsWith("combo/")) return "aliasReservedNamespace";
    if (!alias.includes("/") && NATIVE_OPENAI_FAMILY_RE.test(alias) && !item.nativeAlias) return "aliasNativeFamily";
    if ((options.existingAliases ?? []).includes(alias)) return "duplicateAlias";
  }
  const displayNameHasControlCharacter = [...(item.displayName ?? "")].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (item.displayName !== null
    && (displayName.length > 128 || displayNameHasControlCharacter)) {
    return "invalidDisplayName";
  }
  if (item.nativeAlias && !SUPPORTED_NATIVE_OPENAI_SLUGS.has(alias)) return "unsupportedNativeAlias";
  if (item.nativeAlias && !displayName) return "missingNativeAliasDisplayName";
  if (item.targets.length < 1) return "noTargets";

  for (const t of item.targets) {
    if (!t.provider.trim() || !t.model.trim()) return "incompleteTarget";
    if (!Object.hasOwn(options.providers, t.provider.trim())) return "unknownProvider";
    if (t.reasoningEfforts !== undefined
      && (t.reasoningEfforts.length === 0
        || t.reasoningEfforts.some(effort => !COMBO_EFFORTS.includes(effort))
        || new Set(t.reasoningEfforts).size !== t.reasoningEfforts.length)) {
      return "invalidReasoningEfforts";
    }
    if (t.modelProfile !== undefined
      && (t.modelProfile.length > 512 || [...t.modelProfile].some(char => {
        const code = char.charCodeAt(0);
        return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127;
      }))) {
      return "invalidModelProfile";
    }
  }

  const targets = new Set<string>();
  for (const target of item.targets) {
    const key = `${target.provider.trim()}/${target.model.trim()}`;
    if (targets.has(key)) return "duplicateTarget";
    targets.add(key);
  }

  if (item.strategy === "round-robin") {
    if (!Number.isInteger(item.stickyLimit) || item.stickyLimit < 1 || item.stickyLimit > 100) {
      return "invalidStickyLimit";
    }
  }
  if (item.strategy === "round-robin" || item.strategy === "random") {
    for (const target of item.targets) {
      const weight = target.weight ?? 1;
      if (!Number.isInteger(weight) || weight < 1 || weight > 10000) return "invalidWeight";
    }
  }

  if (invalidReprobe(item.cooldownReprobe)) return "invalidReprobe";
  if (item.strategy === "jev" && item.decisionQuotaTiers != null && !normalizeJevQuotaTiers(item.decisionQuotaTiers)) {
    return "invalidQuotaTiers";
  }
  if (item.strategy === "jev" && item.sessionPin != null && !normalizeJevSessionPin(item.sessionPin)) {
    return "invalidSessionPin";
  }
  if (item.strategy === "jev" && item.decisionTimeoutMs != null
    && (!Number.isInteger(item.decisionTimeoutMs)
      || item.decisionTimeoutMs < JEV_DECISION_TIMEOUT_MIN_MS
      || item.decisionTimeoutMs > JEV_DECISION_TIMEOUT_MAX_MS)) {
    return "invalidDecisionTimeout";
  }
  if (item.strategy === "jev" && jevDecisionMethod(item) === "model") {
    const route = item.decisionModel?.trim() ?? "";
    if (!route || route.length > 512 || item.decisionProvider != null
      || jevDecisionModelForbidden(route, options.combos ?? [], item)
      || options.decisionModels && !options.decisionModels.includes(route)) return "invalidDecisionModel";
  }
  if (item.strategy === "jev" && jevDecisionMethod(item) === "systemone"
    && (!item.decisionProvider?.trim() || jevDecisionProviderIssue(item.decisionProvider, options.providers) !== null)) {
    return "invalidDecisionProvider";
  }

  if (!item.targets.some((target) => options.providers[target.provider.trim()]?.disabled !== true)) {
    return "noEnabledTarget";
  }
  return null;
}

export function emptyDraft(id = ""): ComboItem {
  return {
    id,
    model: id ? comboModelId(id) : "combo/",
    alias: null,
    nativeAlias: false,
    displayName: null,
    description: null,
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    imageInput: "auto",
    reasoningEffortMode: "strict",
    targets: [newComboTarget()],
  };
}

const JEV_AUTO_MODEL_IDS = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-luna"] as const;

/** Build the opt-in JEV Combo template from models that are available right now. */
export function jevAutoDraft(
  models: readonly { provider: string; id: string }[],
  eligibleProviders?: ReadonlySet<string>,
  decisionProvider?: string | null,
): ComboItem {
  const targets = JEV_AUTO_MODEL_IDS.flatMap((id) => {
    const model = models.find((candidate) => candidate.id === id
      && (eligibleProviders === undefined || eligibleProviders.has(candidate.provider)));
    return model ? [newComboTarget({ provider: model.provider, model: model.id })] : [];
  });
  return {
    id: "jev-auto",
    model: "jev-auto",
    alias: "jev-auto",
    nativeAlias: false,
    displayName: null,
    description: null,
    strategy: "jev",
    stickyLimit: 1,
    defaultEffort: null,
    imageInput: "auto",
    reasoningEffortMode: "adaptive",
    decisionProvider: normalizeDecisionProvider(decisionProvider),
    targets: targets.length > 0 ? targets : [newComboTarget()],
  };
}

/** Why a combo's `decisionProvider` is unusable, or null for TypeSafe or a usable row. */
export function jevDecisionProviderIssue(
  decisionProvider: string | null | undefined,
  providers: Readonly<Record<string, JevDecisionRow>>,
): JevDecisionIssue | null {
  const id = normalizeDecisionProvider(decisionProvider);
  if (id === null) return null;
  return jevDecisionRowIssue(Object.hasOwn(providers, id) ? providers[id] : undefined);
}

export interface JevDecisionServiceOption {
  /** Provider id written to `decisionProvider`; null selects canonical TypeSafe JEV. */
  id: string | null;
  baseUrl?: string;
  /** Why the server would reject or the runtime would skip this service; absent when usable. */
  issue?: JevDecisionIssue;
}

/**
 * Decision services a JEV combo may name: canonical TypeSafe first, then every configured
 * `adapter: "jev-decision"` row except `jev` itself, each annotated with any usability issue.
 * A stored id that is not a decision row stays listed so opening the editor never silently
 * rewrites it.
 */
export function jevDecisionServiceOptions(
  providers: readonly (JevDecisionRow & { name: string })[],
  current?: string | null,
): JevDecisionServiceOption[] {
  const rows: JevDecisionServiceOption[] = providers
    .filter(provider => provider.adapter === "jev-decision" && provider.name !== CANONICAL_JEV_DECISION_PROVIDER)
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(provider => {
      const issue = jevDecisionRowIssue(provider);
      return {
        id: provider.name,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(issue ? { issue } : {}),
      };
    });
  const selected = normalizeDecisionProvider(current);
  const stale: JevDecisionServiceOption[] = selected !== null && !rows.some(row => row.id === selected)
    ? [{ id: selected, issue: providers.some(provider => provider.name === selected) ? "notDecision" : "missing" }]
    : [];
  return [{ id: null }, ...rows, ...stale];
}

/** Read-only decision-service facts for a JEV combo, or null for other strategies. */
export function jevDecisionSummary(
  item: Pick<ComboItem, "strategy" | "decisionProvider" | "decisionModel" | "decisionTimeoutMs">,
  providers: readonly { name: string; adapter?: string; baseUrl?: string }[],
): { provider: string | null; model: string | null; baseUrl: string | null; timeoutMs: number | null } | null {
  if (item.strategy !== "jev") return null;
  const provider = normalizeDecisionProvider(item.decisionProvider);
  const row = provider === null ? undefined : providers.find(candidate => candidate.name === provider);
  return {
    provider,
    model: item.decisionModel?.trim() || null,
    baseUrl: row?.baseUrl?.trim() || null,
    timeoutMs: item.decisionTimeoutMs ?? null,
  };
}
