import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileAsync, getConfigDir } from "../config";
import { createAtomicSnapshotWriter, windowsHardeningApplies } from "../config/atomic-write";
import { withConfigDirHardeningSettled } from "../config/paths";
import { trackBackgroundWork } from "../lib/background-work";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { validResetAtToMs, type StoredAccountQuota } from "./quota-types";
import type { CodexQuotaHistory } from "./quota-history";
import { RESET_AT_FIELDS, withoutInvalidResetTimes, withoutRetiredCodexQuota } from "./quota-parse";
import {
  accountQuota, mainPolicyQuota, poolShortWindowEvidence, poolTopologyUnknownAt, quotaHistory,
  replaceMainPolicyQuota, type MainPolicyQuota, type PoolShortWindowEvidence,
} from "./quota-state";

/** Disk snapshot: quota, private non-secret publication UUIDs and policy identity; never token-derived fingerprints. */
const QUOTA_CACHE_FILENAME = "codex-quota-cache.json";
/** Keep last-known bars across restarts; WHAM still refreshes on TTL in live/prime paths. */
const QUOTA_DISK_MAX_AGE_MS = 6 * 60 * 60_000;
const QUOTA_PERSIST_DEBOUNCE_MS = 250;
/** Match the reset ledger's maximum deferral under sustained quota observations. */
const QUOTA_PERSIST_MAX_DEFERRAL_MS = 1_000;
const quotaSnapshot = createAtomicSnapshotWriter(() => {
  console.warn("[codex-quota] A private temporary snapshot may remain beside the quota cache. Verify ownership before removal.");
});

type QuotaDiskFile = {
  version: 1;
  quotas: Record<string, StoredAccountQuota>;
  poolShortWindowEvidence?: Record<string, PoolShortWindowEvidence>;
  /** Only brings a topology read forward, so it needs no credential identity. */
  poolTopologyUnknownAt?: Record<string, number>;
  mainPolicyQuota?: MainPolicyQuota;
  history?: ReturnType<CodexQuotaHistory["serialize"]>;
};

let diskHydrated = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistStartedAt: number | null = null;
/** The chain of snapshot writes, one at a time; settles even when admission times out. */
let persistWrite: Promise<void> = Promise.resolve();
const pendingByHome = new Map<string, Promise<void>>();

export async function drainQuotaPersistence(dir: string): Promise<void> {
  while (pendingByHome.has(dir)) await pendingByHome.get(dir);
}

/** Counts fired callbacks: of the writes waiting behind a slow one, only the newest still runs. */
let persistTurn = 0;
/** Bumped by every clear so a save that still holds the cleared rows writes nothing. */
let persistGeneration = 0;
export function dropRunningQuotaSave(): void { persistGeneration += 1; }
/** Test seam: wait for a fired persistence callback's admitted write. */
export function settleQuotaPersistenceForTests(): Promise<void> { return persistWrite; }

/** Bounded, known policy fields only: disk input cannot extend a DTO or retain credentials. */
function readMainPolicyQuota(value: unknown): MainPolicyQuota | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.identityKey !== "string" || !/^[a-f0-9]{64}$/.test(entry.identityKey)) return null;
  if (!entry.quota || typeof entry.quota !== "object" || Array.isArray(entry.quota)) return null;
  const raw = entry.quota as Record<string, unknown>;
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return null;
  const quota: StoredAccountQuota = { updatedAt: raw.updatedAt };
  for (const field of ["weeklyPercent", "monthlyPercent", "shortPercent"] as const) {
    const number = raw[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= 100) {
      quota[field] = number;
    }
  }
  for (const field of RESET_AT_FIELDS) {
    const number = raw[field];
    if (typeof number === "number" && validResetAtToMs(number) !== undefined) quota[field] = number;
  }
  for (const field of ["shortObservedAt", "shortWindowSeconds", "resetCredits"] as const) {
    const number = raw[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) quota[field] = number;
  }
  if (quota.monthlyPercent !== undefined && raw.monthlyIsPrimaryWindow === true) quota.monthlyIsPrimaryWindow = true;
  // Retain the independent credit timestamp on restart; it still expires at its original deadline.
  if (raw.credits === null) {
    quota.credits = null;
    if (raw.creditObservationUnavailable === true) quota.creditObservationUnavailable = true;
  }
  else if (raw.credits && typeof raw.credits === "object" && !Array.isArray(raw.credits)) {
    const stored = raw.credits as Record<string, unknown>;
    if (typeof stored.observedAt === "number" && Number.isFinite(stored.observedAt) && stored.observedAt >= 0) {
      quota.credits = { observedAt: stored.observedAt };
      for (const key of ["hasCredits", "unlimited", "overageLimitReached", "allowed"] as const) {
        if (typeof stored[key] === "boolean") quota.credits[key] = stored[key];
      }
      if (typeof stored.balance === "number" && Number.isFinite(stored.balance) && stored.balance >= 0) {
        quota.credits.balance = stored.balance;
      }
    }
  }
  return { identityKey: entry.identityKey, quota };
}

export function hydrateAccountQuotasFromDisk(): void {
  if (diskHydrated) return;
  diskHydrated = true;
  try {
    const path = join(getConfigDir(), QUOTA_CACHE_FILENAME);
    if (!existsSync(path)) return;
    const raw = readQuotaCacheBounded(path);
    const parsed = JSON.parse(raw) as QuotaDiskFile;
    if (!parsed || parsed.version !== 1 || !parsed.quotas || typeof parsed.quotas !== "object") return;
    quotaHistory.hydrate(parsed.history);
    // Policy evidence deliberately outlives the legacy six-hour rotation-cache TTL.
    replaceMainPolicyQuota(readMainPolicyQuota(parsed.mainPolicyQuota));
    const now = Date.now();
    for (const [accountId, quota] of Object.entries(parsed.quotas)) {
      if (!quota || typeof quota !== "object" || typeof quota.updatedAt !== "number") continue;
      if (now - quota.updatedAt > QUOTA_DISK_MAX_AGE_MS) continue;
      const retained = withoutInvalidResetTimes(withoutRetiredCodexQuota(quota));
      if (!retained) continue;
      const evidence = parsed.poolShortWindowEvidence?.[accountId];
      if (retained.shortWindowAbsent === true && typeof evidence?.identity === "string" && Number.isFinite(evidence.observedAt)) {
        poolShortWindowEvidence.set(retained, evidence);
      }
      const topologyDebts = parsed.poolTopologyUnknownAt;
      // A time that cannot be right, such as one after a clock correction, means due now.
      if (topologyDebts && Object.hasOwn(topologyDebts, accountId)) {
        const unknownAt: unknown = topologyDebts[accountId];
        poolTopologyUnknownAt.set(retained, typeof unknownAt === "number" && unknownAt >= 0 && unknownAt <= now ? unknownAt : 0);
      }
      if (!accountQuota.has(accountId)) accountQuota.set(accountId, retained);
    }
  } catch {
    // Corrupt/missing cache must never block routing or the dashboard.
  }
}

export function schedulePersistAccountQuotas(): void {
  const now = performance.now();
  persistStartedAt ??= now;
  const delay = Math.max(0, Math.min(QUOTA_PERSIST_DEBOUNCE_MS,
    QUOTA_PERSIST_MAX_DEFERRAL_MS - (now - persistStartedAt)));
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistStartedAt = null;
    // Admitted after an overlapping optional config-root ACL flight (#7815); the snapshot is
    // taken inside the callback, and a timed-out admission skips this best-effort write.
    const dir = getConfigDir();
    const generation = persistGeneration;
    const turn = ++persistTurn;
    const path = join(dir, QUOTA_CACHE_FILENAME);
    const snapshot = () => withConfigDirHardeningSettled(dir, () => {
      if (generation !== persistGeneration) return null;
      const quotas: Record<string, StoredAccountQuota> = {};
      const shortEvidence: Record<string, PoolShortWindowEvidence> = {};
      const topologyUnknownAt: Record<string, number> = {};
      for (const [accountId, quota] of accountQuota.entries()) {
        quotas[accountId] = quota;
        const evidence = poolShortWindowEvidence.get(quota);
        if (evidence !== undefined) shortEvidence[accountId] = evidence;
        const unknownAt = poolTopologyUnknownAt.get(quota);
        if (unknownAt !== undefined) topologyUnknownAt[accountId] = unknownAt;
      }
      const body: QuotaDiskFile = {
        version: 1,
        quotas,
        ...(Object.keys(shortEvidence).length > 0 ? { poolShortWindowEvidence: shortEvidence } : {}),
        ...(Object.keys(topologyUnknownAt).length > 0 ? { poolTopologyUnknownAt: topologyUnknownAt } : {}),
        ...(mainPolicyQuota ? { mainPolicyQuota } : {}),
      };
      const json = `{"history":${quotaHistory.diskJSON()},${JSON.stringify(body).slice(1)}\n`;
      if (!windowsHardeningApplies()) {
        quotaSnapshot.write(path, json);
        return null;
      }
      recordOwnedConfigPath(dir, path); // the asynchronous writer does not do this itself
      return json;
    });
    // icacls must not hold the event loop, so the write is asynchronous and waits for the one before
    // it: an older snapshot can then never replace a newer one. It stays outside the callback above,
    // which has to be synchronous; the writer orders its own icacls runs.
    persistWrite = trackBackgroundWork("codex-quota-cache-save", persistWrite.then(async () => {
      if (turn !== persistTurn) return;
      const content = await snapshot();
      if (content === null) return;
      // A clear during the write has already dropped its rows, or the whole file; do not bring them back.
      await atomicWriteFileAsync(path, content, undefined, { validateBeforeRename: () => {
        if (generation !== persistGeneration) throw new Error("quota cache cleared during its save");
      } });
    }).catch(() => {
      // Best-effort persistence only.
    }));
    const write = persistWrite;
    pendingByHome.set(dir, write);
    void write.then(() => {
      if (pendingByHome.get(dir) === write) pendingByHome.delete(dir);
    });
  }, delay);
}

export function clearQuotaPersistence(): void {
  diskHydrated = false;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistStartedAt = null;
  try {
    quotaSnapshot.reset();
    const path = join(getConfigDir(), QUOTA_CACHE_FILENAME);
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Best-effort; memory is already cleared.
  }
}

/** A cache read is bounded even if a file grows between stat and read. */
function readQuotaCacheBounded(path: string): string {
  const limit = 4 * 1024 * 1024;
  const flags = fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("quota cache exceeds bounds");
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
      const size = readSync(fd, chunk, 0, chunk.length, null);
      if (!size) return Buffer.concat(chunks, total).toString("utf8");
      chunks.push(chunk.subarray(0, size)); total += size;
    }
    throw new Error("quota cache exceeds bounds");
  } finally { closeSync(fd); }
}
