import type { CursorPlanMetadata, ProviderQuota, ProviderQuotaWindow } from "../providers/quota-types";
import type { QuotaPoolWindow } from "../quota-pool/contract";
import { getOcxCoreBrain, isOcxWasmBrainEnabled } from "./ocx-core-brain";
import type {
  ParsedCursorPlanMetadata, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaRequest,
  VendorQuotaResponse, WasmPooledAccountInput,
} from "./ocx-wasm-quota-contract";

function toProviderWindow(win: ParsedQuotaWindow): ProviderQuotaWindow {
  return {
    label: win.label,
    percent: win.percent,
    ...(win.displayLabel !== undefined ? { displayLabel: win.displayLabel } : {}),
    ...(win.resetAtMs !== undefined ? { resetAt: win.resetAtMs } : {}),
    ...(win.modelId !== undefined ? { modelId: win.modelId } : {}),
    ...(win.scope === "model" ? { scope: "model" as const } : {}),
    ...(win.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: win.weeklyAllowancePercent } : {}),
  };
}

function toCursorPlan(meta: ParsedCursorPlanMetadata): CursorPlanMetadata {
  return {
    ...(meta.planName !== undefined ? { planName: meta.planName } : {}),
    ...(meta.price !== undefined ? { price: meta.price } : {}),
    ...(meta.includedUsagePeriod === "weekly" || meta.includedUsagePeriod === "monthly"
      ? { includedUsagePeriod: meta.includedUsagePeriod } : {}),
    ...(meta.includedUsageResetsAtMs !== undefined ? { includedUsageResetsAt: meta.includedUsageResetsAtMs } : {}),
    ...(meta.billingCycleEndMs !== undefined ? { billingCycleEnd: meta.billingCycleEndMs } : {}),
    ...(meta.keptLegacyPlanName !== undefined ? { keptLegacyPlanName: meta.keptLegacyPlanName } : {}),
    ...(meta.isMerged !== undefined ? { isMerged: meta.isMerged } : {}),
    ...(meta.legacySuperGrokPlan !== undefined ? { legacySuperGrokPlan: meta.legacySuperGrokPlan } : {}),
    ...(meta.legacyTeamSeat !== undefined ? { legacyTeamSeat: meta.legacyTeamSeat } : {}),
  };
}

export function parsedVendorQuotaToProviderQuota(parsed: ParsedVendorQuota): ProviderQuota {
  return {
    ...(parsed.fiveHourPercent !== undefined ? { fiveHourPercent: parsed.fiveHourPercent } : {}),
    ...(parsed.fiveHourResetAtMs !== undefined ? { fiveHourResetAt: parsed.fiveHourResetAtMs } : {}),
    ...(parsed.weeklyPercent !== undefined ? { weeklyPercent: parsed.weeklyPercent } : {}),
    ...(parsed.weeklyResetAtMs !== undefined ? { weeklyResetAt: parsed.weeklyResetAtMs } : {}),
    ...(parsed.monthlyPercent !== undefined ? { monthlyPercent: parsed.monthlyPercent } : {}),
    ...(parsed.monthlyResetAtMs !== undefined ? { monthlyResetAt: parsed.monthlyResetAtMs } : {}),
    ...(parsed.customWindows && parsed.customWindows.length > 0
      ? { customWindows: parsed.customWindows.map(toProviderWindow) } : {}),
    ...(parsed.displayWindows && parsed.displayWindows.length > 0
      ? { displayWindows: parsed.displayWindows.map(toProviderWindow) } : {}),
    ...(parsed.unknownBudgetWindows && parsed.unknownBudgetWindows.length > 0
      ? {
          unknownBudgetWindows: parsed.unknownBudgetWindows.map(w => ({
            label: w.label,
            ...(w.resetAtMs !== undefined ? { resetAt: w.resetAtMs } : {}),
          })),
        } : {}),
    ...(parsed.creditsUsd
      ? {
          creditsUsd: {
            used: parsed.creditsUsd.used,
            limit: parsed.creditsUsd.limit,
            remaining: parsed.creditsUsd.remaining,
            percent: parsed.creditsUsd.percent,
            ...(parsed.creditsUsd.expiresAtMs !== undefined ? { expiresAt: parsed.creditsUsd.expiresAtMs } : {}),
            ...(parsed.creditsUsd.unlimited !== undefined ? { unlimited: parsed.creditsUsd.unlimited } : {}),
          },
        } : {}),
    ...(parsed.planLabel !== undefined ? { planLabel: parsed.planLabel } : {}),
    ...(parsed.cursorPlan ? { cursorPlan: toCursorPlan(parsed.cursorPlan) } : {}),
    ...(parsed.claudeExtraUsage === "enabled" || parsed.claudeExtraUsage === "disabled" || parsed.claudeExtraUsage === "exhausted"
      ? { claudeExtraUsage: parsed.claudeExtraUsage } : {}),
    updatedAt: parsed.updatedAtMs,
  };
}

const DOMAIN_PARSE_ERROR_CODES = new Set(["malformed_response", "unrecognized_response", "no_quota_windows"]);

/** Opt-in WASM-backed vendor quota parser. Returns `undefined` when WASM brain is off or hits an ABI fault. */
export function parseVendorQuotaWithBrain(
  request: VendorQuotaRequest,
  env: NodeJS.ProcessEnv = process.env,
): VendorQuotaResponse | null | undefined {
  if (!isOcxWasmBrainEnabled(env)) return undefined;
  if (!Number.isSafeInteger(request.nowMs) || request.nowMs < 0) return undefined;
  try {
    const res = getOcxCoreBrain(env).parseVendorQuota(request);
    if (!res.ok) {
      return res.error && DOMAIN_PARSE_ERROR_CODES.has(res.error.code) ? null : undefined;
    }
    return res.data ?? undefined;
  } catch {
    return undefined;
  }
}

/** Opt-in WASM-backed pooled quota normalizer. Returns `undefined` when WASM brain is off. */
export function normalizePooledQuotaWithBrain(
  accounts: ReadonlyArray<{ eligible: boolean; weight: number; windows: readonly QuotaPoolWindow[] }>,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): QuotaPoolWindow[] | undefined {
  if (!isOcxWasmBrainEnabled(env)) return undefined;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return undefined;
  const wireAccounts: WasmPooledAccountInput[] = [];
  for (const acc of accounts) {
    if (typeof acc.weight !== "number" || !Number.isFinite(acc.weight)) return undefined;
    wireAccounts.push({
      eligible: acc.eligible,
      weight: acc.weight,
      windows: acc.windows.map(w => ({
        id: w.id,
        kind: w.kind,
        label: w.label,
        source: w.source,
        observedAt: w.observedAt,
        ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
        ...(w.used !== undefined ? { used: w.used } : {}),
        ...(w.limit !== undefined ? { limit: w.limit } : {}),
        ...(w.unit !== undefined ? { unit: w.unit } : {}),
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
        ...(w.windowSeconds !== undefined ? { windowSeconds: w.windowSeconds } : {}),
        ...(w.scopeModel !== undefined ? { scopeModel: w.scopeModel } : {}),
        ...(w.exhausted !== undefined ? { exhausted: w.exhausted } : {}),
      })),
    });
  }
  try {
    const res = getOcxCoreBrain(env).normalizePooledQuota({ accounts: wireAccounts, nowMs });
    if (!res.ok || !res.data) return undefined;
    return res.data.windows.map(w => ({
      id: w.id,
      kind: w.kind,
      label: w.label,
      ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
      ...(w.unit !== undefined ? { unit: w.unit } : {}),
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      ...(w.windowSeconds !== undefined ? { windowSeconds: w.windowSeconds } : {}),
      ...(w.scopeModel !== undefined ? { scopeModel: w.scopeModel } : {}),
      source: w.source,
      observedAt: w.observedAt,
      ...(w.exhausted !== undefined ? { exhausted: w.exhausted } : {}),
    }));
  } catch {
    return undefined;
  }
}
