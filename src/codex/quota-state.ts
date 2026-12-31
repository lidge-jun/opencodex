import { observeMainAccountUsage, type FreshWindow } from "./main-account-external-usage";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { getMainQuotaCredentialGeneration, isMainQuotaWriterLive, type MainQuotaWriter } from "./main-account-cache";
import { isPoolQuotaWriterLive, poolQuotaHistoryIdentity, poolQuotaHistoryIdentityOf } from "./account-store";
import type { CodexAccountCredentialRecord } from "../types";
import { CodexQuotaHistory } from "./quota-history";
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS, resetAtToMs, type StoredAccountQuota, type PoolQuotaWriter, type WhamUsageResponse } from "./quota-types";
import { stampCodexQuotaUsageObservation } from "./quota-observation-freshness";
import { mergeAccountQuota } from "./quota-merge";
import {
  finitePercent, snapshotHasCustom, snapshotHasMonthly, snapshotHasShort, snapshotHasUsage,
  snapshotHasWeekly, type MainPolicyQuotaObservation,
} from "./quota-parse";
import { whamContradictsShortOnly } from "./quota-wham";

export type MainPolicyQuota = { identityKey: string; quota: StoredAccountQuota };
export type PoolShortWindowEvidence = { identity: string; observedAt: number };

export interface QuotaObservationEvidence {
  writer: PoolQuotaWriter;
  observedAt: number;
  source: "wham" | "response-header";
  raw: Omit<StoredAccountQuota, "updatedAt">;
}

export let mainPolicyQuota: MainPolicyQuota | null = null;
export type PolicyUsageWindow = "shortPercent" | "weeklyPercent" | "monthlyPercent";
export const POLICY_USAGE_WINDOWS: readonly PolicyUsageWindow[] = ["shortPercent", "weeklyPercent", "monthlyPercent"];
export let mainPolicyUsageObservation: { identityKey: string; at: Partial<Record<PolicyUsageWindow, number>> } | undefined;

export const accountQuota = new Map<string, StoredAccountQuota>();
// Bind proof to the credential incarnation, not just the slot ID; never persist it.
type ShortOnlyProof = { observedAt: number; mainWriter?: MainQuotaWriter; poolIdentity?: string };
const shortOnlyProofs = new Map<string, ShortOnlyProof>();
// Dispatch sequence of the newest read whose topology revoked short-only proof. An earlier-dispatched
// read still publishes its measurement but cannot re-establish the proof that newer read withdrew.
const shortOnlyRevokedAtSequence = new Map<string, number>();
function shortOnlyProofIsLive(accountId: string, proof: ShortOnlyProof): boolean {
  return accountId === MAIN_CODEX_ACCOUNT_ID
    ? proof.mainWriter !== undefined && isMainQuotaWriterLive(proof.mainWriter)
    : proof.poolIdentity !== undefined && poolQuotaHistoryIdentity(accountId) === proof.poolIdentity;
}
export const poolShortWindowEvidence = new WeakMap<StoredAccountQuota, PoolShortWindowEvidence>();
const mainShortWindowEvidence = new WeakMap<StoredAccountQuota, { generation: number; observedAt: number }>();
/** When a pool WHAM read last left the topology unknown. Header usage updates must not hide that a read is due. */
export const poolTopologyUnknownAt = new WeakMap<StoredAccountQuota, number>();
export const quotaHistory = new CodexQuotaHistory();

export function replaceMainPolicyQuota(quota: MainPolicyQuota | null): void {
  mainPolicyQuota = quota;
  mainPolicyUsageObservation = undefined;
}

export function clearShortOnlyProofs(accountId?: string): void {
  if (accountId !== undefined) {
    shortOnlyProofs.delete(accountId);
    return;
  }
  shortOnlyProofs.clear();
  shortOnlyRevokedAtSequence.clear();
}

export function liveShortOnlyObservedAt(accountId: string): number | undefined {
  const proof = shortOnlyProofs.get(accountId);
  return proof && shortOnlyProofIsLive(accountId, proof) ? proof.observedAt : undefined;
}

type WhamObservation = { data: WhamUsageResponse; poolWriter?: PoolQuotaWriter; dispatchSequence?: number };

export function revokeShortOnlyProof(
  accountId: string, mainWriter: MainQuotaWriter | undefined, historyEvidence: QuotaObservationEvidence | undefined,
  poolRequest: boolean, wham: WhamObservation | undefined,
) {
  const isMain = accountId === MAIN_CODEX_ACCOUNT_ID;
  const topologyWriter = wham?.poolWriter ?? historyEvidence?.writer;
  const mayRevokeTopology = isMain ? mainWriter !== undefined
    : topologyWriter ? topologyWriter.accountId === accountId && isPoolQuotaWriterLive(topologyWriter) : !poolRequest;
  const acceptedTopology = !!wham && mayRevokeTopology && whamContradictsShortOnly(wham.data);
  if (acceptedTopology) {
    shortOnlyProofs.delete(accountId);
    const sequence = wham.dispatchSequence;
    if (sequence !== undefined && sequence > (shortOnlyRevokedAtSequence.get(accountId) ?? -1)) {
      shortOnlyRevokedAtSequence.set(accountId, sequence);
    }
  }
  const revokedSequence = shortOnlyRevokedAtSequence.get(accountId);
  const predatesRevocation = wham?.dispatchSequence !== undefined && revokedSequence !== undefined
    && wham.dispatchSequence < revokedSequence;
  return { acceptedTopology, mayRevokeTopology, predatesRevocation };
}

export function retractShortWindowAbsence(accountId: string): boolean {
  const previous = accountQuota.get(accountId);
  if (previous?.shortWindowAbsent === true) {
    const { shortWindowAbsent: _absent, ...retained } = previous;
    const unproven = stampCodexQuotaUsageObservation(retained, {}, previous);
    accountQuota.set(accountId, unproven);
    if (accountId !== MAIN_CODEX_ACCOUNT_ID) poolTopologyUnknownAt.set(unproven, Date.now());
    return true;
  }
  if (!previous || !poolTopologyUnknownAt.has(previous)) return false;
  poolTopologyUnknownAt.set(previous, Date.now());
  return true;
}

export function recordShortOnlyProof(
  accountId: string, next: StoredAccountQuota,
  context: {
    mainWriter?: MainQuotaWriter;
    historyEvidence?: QuotaObservationEvidence;
    mayRevokeTopology: boolean;
    mayRetireShort: boolean;
    predatesRevocation: boolean;
    shortOnlyObservation?: boolean;
  },
): void {
  const { mainWriter, historyEvidence, mayRevokeTopology, mayRetireShort, predatesRevocation, shortOnlyObservation } = context;
  const isMain = accountId === MAIN_CODEX_ACCOUNT_ID;
  // Contradictory topology revokes proof even when long-window usage could not be parsed.
  const proof = shortOnlyProofs.get(accountId);
  if (snapshotHasWeekly(next) || snapshotHasMonthly(next) || snapshotHasCustom(next)
    || (shortOnlyObservation === false && (isMain || mayRevokeTopology))) {
    shortOnlyProofs.delete(accountId);
  } else if (mayRetireShort && shortOnlyObservation === true && !predatesRevocation) {
    shortOnlyProofs.set(accountId, { observedAt: next.updatedAt,
      ...(isMain ? { mainWriter } : { poolIdentity: historyEvidence?.writer.historyIdentity ?? poolQuotaHistoryIdentity(accountId) }),
    });
  } else if (proof && !shortOnlyProofIsLive(accountId, proof)) shortOnlyProofs.delete(accountId);
}

export function recordWindowAbsence(
  accountId: string, next: StoredAccountQuota, legacyExisting: StoredAccountQuota | undefined,
  quota: Omit<StoredAccountQuota, "updatedAt">,
  context: {
    mainWriter?: MainQuotaWriter;
    historyEvidence?: QuotaObservationEvidence;
    livePoolEvidence: boolean;
    wham?: WhamObservation;
    mayRevokeTopology: boolean;
  },
): void {
  const { mainWriter, historyEvidence, livePoolEvidence, wham, mayRevokeTopology } = context;
  const isMain = accountId === MAIN_CODEX_ACCOUNT_ID;
  const updatedAt = next.updatedAt;
  if (!isMain && next.shortWindowAbsent === true) {
    const identity = historyEvidence?.writer.historyIdentity ?? poolQuotaHistoryIdentity(accountId);
    if (identity !== undefined) poolShortWindowEvidence.set(next, { identity, observedAt: historyEvidence?.observedAt ?? updatedAt });
  } else if (!isMain && legacyExisting && historyEvidence?.source === "response-header" && livePoolEvidence && !snapshotHasShort(quota)) {
    // A header can update usage without saying anything about absent windows. Keep the original
    // WHAM evidence clock, and never feed this carried display flag back into tuple retirement.
    const evidence = poolShortWindowEvidence.get(legacyExisting);
    if (evidence?.identity === historyEvidence.writer.historyIdentity) {
      next.shortWindowAbsent = true;
      poolShortWindowEvidence.set(next, evidence);
    }
  }
  // Only a WHAM read that reports a window settles an owed topology read. A credits-only one
  // restarts its clock, like an empty one. Headers keep it.
  const topologyUnknownAt = legacyExisting && poolTopologyUnknownAt.get(legacyExisting);
  const whamRead = wham !== undefined && mayRevokeTopology;
  if (topologyUnknownAt !== undefined && !(whamRead && snapshotHasUsage(quota))) {
    poolTopologyUnknownAt.set(next, whamRead ? updatedAt : topologyUnknownAt);
  }
  if (isMain && mainWriter) {
    if (wham && next.shortWindowAbsent === true) {
      mainShortWindowEvidence.set(next, { generation: getMainQuotaCredentialGeneration(), observedAt: updatedAt });
    } else if (!wham && legacyExisting && !snapshotHasShort(quota) && mainShortWindowAbsenceIsCurrent()) {
      // Same rule as the pool branch above: a partial header keeps the original WHAM evidence clock.
      next.shortWindowAbsent = true;
      mainShortWindowEvidence.set(next, mainShortWindowEvidence.get(legacyExisting)!);
    }
  }
}

export function recordMainPolicyQuota(
  mainWriter: MainQuotaWriter | undefined, policyQuota: MainPolicyQuotaObservation | null, updatedAt: number,
): void {
  if (mainWriter && policyQuota && snapshotHasUsage(policyQuota)) {
    const windows: FreshWindow[] = [];
    const add = (kind: FreshWindow["kind"], percent: number | undefined, reset: number | undefined) => {
      if (finitePercent(percent) && percent >= 0 && percent <= 100
        && typeof reset === "number" && Number.isFinite(reset) && reset > 0) {
        windows.push({ kind, percent, resetAtMs: resetAtToMs(reset) });
      }
    };
    add("short", policyQuota.shortPercent, policyQuota.shortResetAt);
    if (policyQuota.monthlyIsPrimaryWindow === true) add("long", policyQuota.monthlyPercent, policyQuota.monthlyResetAt);
    else add("long", policyQuota.weeklyPercent, policyQuota.weeklyResetAt);
    observeMainAccountUsage(mainWriter.identityKey, windows, updatedAt);
  }
  const policyExisting = mainWriter && mainPolicyQuota?.identityKey === mainWriter.identityKey
    ? mainPolicyQuota.quota
    : undefined;
  // Only a measured percentage renews its own window; anything else keeps the earlier time.
  if (mainWriter && policyQuota) {
    const at = mainPolicyUsageObservation?.identityKey === mainWriter.identityKey && policyExisting
      ? { ...mainPolicyUsageObservation.at } : {};
    for (const window of POLICY_USAGE_WINDOWS) if (finitePercent(policyQuota[window])) at[window] = updatedAt;
    mainPolicyUsageObservation = { identityKey: mainWriter.identityKey, at };
  }
  mainPolicyQuota = mainWriter && (policyQuota || policyExisting)
    ? {
      identityKey: mainWriter.identityKey,
      quota: policyQuota
        ? structuredClone(mergeAccountQuota(policyQuota, policyExisting, updatedAt, true))
        : policyExisting!,
    }
    : null;
  if (!mainPolicyQuota) mainPolicyUsageObservation = undefined;
}

export function mainShortWindowAbsenceIsCurrent(): boolean {
  const quota = accountQuota.get(MAIN_CODEX_ACCOUNT_ID);
  const evidence = quota && mainShortWindowEvidence.get(quota);
  return !!evidence && quota.shortWindowAbsent === true
    && evidence.generation === getMainQuotaCredentialGeneration() && isCurrentCapacityEvidence(evidence.observedAt);
}

function isCurrentCapacityEvidence(observedAt: number): boolean {
  const age = Date.now() - observedAt;
  return age >= 0 && age <= CODEX_CAPACITY_MAX_QUOTA_AGE_MS;
}

function poolShortWindowObservedAt(quota: StoredAccountQuota, record: CodexAccountCredentialRecord | null): number | undefined {
  const evidence = poolShortWindowEvidence.get(quota);
  return quota.shortWindowAbsent === true && evidence && evidence.identity === poolQuotaHistoryIdentityOf(record)
    ? evidence.observedAt
    : undefined;
}

export function hasCurrentPoolShortWindowAbsence(quota: StoredAccountQuota, record: CodexAccountCredentialRecord | null): boolean {
  const observedAt = poolShortWindowObservedAt(quota, record);
  return observedAt !== undefined && isCurrentCapacityEvidence(observedAt);
}

/** Partial headers can renew usage, but cannot postpone the next topology read. */
export function poolQuotaRefreshObservedAt(quota: StoredAccountQuota, record: CodexAccountCredentialRecord | null): number {
  const observedAt = poolShortWindowObservedAt(quota, record) ?? poolTopologyUnknownAt.get(quota);
  return observedAt === undefined ? quota.updatedAt : Math.min(quota.updatedAt, observedAt);
}
