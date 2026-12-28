import type { Cost4 } from "./expected-prices";
import type { MatchedPrice } from "./cost";
import { COST4_RATE_KEYS, isValidCost4Rate } from "./user-cost-validation";

/**
 * Frozen ingestion-time outcome of an explicit `providers.<name>.modelPriceReferences` rule.
 *
 * Stored on persisted usage rows and attempts so historical totals keep their original
 * API-equivalent estimate and pricing source even when references or referenced catalog
 * prices change later, and so rows written under an invalid reference stay unpriced.
 */
export type PersistedPriceReferenceSnapshot =
  | {
    kind: "resolved";
    provider: string;
    modelId: string;
    cost4: Cost4;
    source: "jawcode" | "expected";
    sourceRef?: string;
    verifiedAt?: string;
    multiplier?: number;
    apiEquivalent?: true;
  }
  | {
    kind: "unresolved";
    provider: string;
    modelId: string;
  };

const MAX_REF_STRING_LEN = 256;

function boundedNonBlankString(value: unknown, maxLen = MAX_REF_STRING_LEN): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

export function normalizePriceReferenceSnapshot(raw: unknown): PersistedPriceReferenceSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const provider = boundedNonBlankString(row.provider);
  const modelId = boundedNonBlankString(row.modelId);
  if (!provider || !modelId) return undefined;
  if (row.kind === "unresolved") {
    return { kind: "unresolved", provider, modelId };
  }
  if (row.kind !== "resolved") return undefined;
  if (row.source !== "jawcode" && row.source !== "expected") return undefined;
  const rawCost = row.cost4;
  if (!rawCost || typeof rawCost !== "object" || Array.isArray(rawCost)) return undefined;
  const costRecord = rawCost as Record<string, unknown>;
  for (const key of COST4_RATE_KEYS) {
    if (!Object.hasOwn(costRecord, key) || !isValidCost4Rate(costRecord[key])) return undefined;
  }
  const cost4: Cost4 = {
    input: costRecord.input as number,
    output: costRecord.output as number,
    cacheRead: costRecord.cacheRead as number,
    cacheWrite: costRecord.cacheWrite as number,
  };
  const sourceRef = boundedNonBlankString(row.sourceRef, 512);
  const verifiedAt = boundedNonBlankString(row.verifiedAt, 128);
  const multiplier = typeof row.multiplier === "number"
    && Number.isFinite(row.multiplier)
    && row.multiplier > 0
    && row.multiplier <= 1000
    ? row.multiplier
    : undefined;
  return {
    kind: "resolved",
    provider,
    modelId,
    cost4,
    source: row.source,
    ...(sourceRef ? { sourceRef } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(multiplier !== undefined ? { multiplier } : {}),
    ...(row.apiEquivalent === true ? { apiEquivalent: true as const } : {}),
  };
}

export function matchedPriceFromSnapshot(
  provider: string,
  modelId: string,
  snapshot: PersistedPriceReferenceSnapshot,
): MatchedPrice | null {
  if (snapshot.kind !== "resolved") return null;
  return {
    provider,
    modelId,
    reference: { provider: snapshot.provider, modelId: snapshot.modelId },
    cost4: snapshot.cost4,
    source: snapshot.source,
    ...(snapshot.sourceRef ? { sourceRef: snapshot.sourceRef } : {}),
    ...(snapshot.verifiedAt ? { verifiedAt: snapshot.verifiedAt } : {}),
    status: "verified-derived",
    ...(snapshot.multiplier !== undefined ? { multiplier: snapshot.multiplier } : {}),
    ...(snapshot.apiEquivalent ? { apiEquivalent: true as const } : {}),
  };
}
