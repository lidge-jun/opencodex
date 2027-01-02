/** Last-known per-account provider quota, kept across restarts. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, atomicWriteFileAsync, getConfigDir } from "../config";
import { windowsHardeningApplies } from "../config/atomic-write";
import { withConfigDirHardeningSettled } from "../config/paths";
import { pendingBackgroundWork, trackBackgroundWork } from "../lib/background-work";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import type { ProviderQuota } from "./quota-types";
import type { KiroPersistedQuota, KiroPersistedVerdict } from "./kiro-account-state-disk";
import { ACCOUNT_QUOTA_TTL_MS } from "./quota-wire";

const FILENAME = "provider-account-quota-cache.json";
const SAVE_LABEL = "provider-quota-cache-save";

/** Older than this and the snapshot is discarded on load. */
const DISK_MAX_AGE_MS = 6 * 60 * 60_000;
const PERSIST_DEBOUNCE_MS = 250;
/** Match the reset ledger's maximum deferral under sustained quota observations. */
const MAX_PERSIST_DEFERRAL_MS = 1_000;

type DiskFile = {
  version: 1;
  /** provider\u0000accountId -> quota, the same key the in-memory cache uses. */
  rows: Record<string, ProviderQuota | KiroPersistedQuota>;
  kiroVerdicts?: Record<string, KiroPersistedVerdict>;
  /** Private Anthropic ownership by row key. Older readers project the row itself into DTOs. */
  anthropicCredentialKeys?: Record<string, string>;
};

type PersistedQuotaRow = [key: string, quota: ProviderQuota | KiroPersistedQuota, anthropicCredentialKey?: string];

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistStartedAt: number | null = null;
/** Bumped by cancellation so a fired callback still waiting for ACL admission writes nothing. */
let persistGeneration = 0;
let persistWrite: Promise<void> = Promise.resolve();
/** The newest snapshot waiting for each file; an older one behind a running save writes nothing. */
const queued = new Map<string, symbol>();
export function settleAccountQuotaPersistForTests(): Promise<void> { return persistWrite; }

/**
 * Waits for the newest fired save, which itself waits for the ones before it. True when one was
 * running, so a caller that also drains the other quota writer knows to look at both again.
 */
export async function drainAccountQuotaPersistence(): Promise<boolean> {
  const running = pendingBackgroundWork().includes(SAVE_LABEL);
  await persistWrite;
  return running;
}

/** A save that has not landed holds rows its caller dropped: a waiting one never starts, a running one is refused at its rename. */
function dropUnlandedSaves(): void {
  persistGeneration += 1;
  queued.clear();
}

/** Read the snapshot. Missing, corrupt or stale files supply no quota rows. */
export function readPersistedAccountQuotaSnapshot(now = Date.now()): {
  rows: Map<string, ProviderQuota>;
  anthropicCredentialKeys?: Record<string, unknown>;
} {
  const rows = new Map<string, ProviderQuota>();
  try {
    const path = join(getConfigDir(), FILENAME);
    if (!existsSync(path)) return { rows };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as DiskFile;
    if (!parsed || parsed.version !== 1 || !parsed.rows || typeof parsed.rows !== "object") return { rows };
    for (const [key, quota] of Object.entries(parsed.rows)) {
      if (!quota || typeof quota !== "object" || typeof quota.updatedAt !== "number"
        || !Number.isFinite(quota.updatedAt)) continue;
      if (now - quota.updatedAt > DISK_MAX_AGE_MS) continue;
      if (key.startsWith("kiro\0") && (quota.updatedAt > now
        || typeof (quota as KiroPersistedQuota).identity !== "string"
        || !/^[a-f0-9]{64}$/.test((quota as KiroPersistedQuota).identity))) continue;
      rows.set(key, quota);
    }
    return { rows, anthropicCredentialKeys: parsed.anthropicCredentialKeys };
  } catch {
    // A corrupt cache must never block routing or the dashboard.
  }
  return { rows };
}

export function readPersistedAccountQuotas(now = Date.now()): Map<string, ProviderQuota> {
  return readPersistedAccountQuotaSnapshot(now).rows;
}

export function readPersistedKiroVerdicts(now = Date.now()): Map<string, KiroPersistedVerdict> {
  const result = new Map<string, KiroPersistedVerdict>();
  try {
    const file: unknown = JSON.parse(readFileSync(join(getConfigDir(), FILENAME), "utf8"));
    if (!file || typeof file !== "object" || Array.isArray(file)) return result;
    const parsed = file as Partial<DiskFile>;
    if (parsed.version !== 1 || !parsed.kiroVerdicts || typeof parsed.kiroVerdicts !== "object"
      || Array.isArray(parsed.kiroVerdicts)) return result;
    for (const [key, value] of Object.entries(parsed.kiroVerdicts)) {
      if (!key.startsWith("kiro\0") || !value || typeof value !== "object") continue;
      const row = value as Partial<KiroPersistedVerdict>;
      if (typeof row.exhausted !== "boolean" || typeof row.identity !== "string"
        || !/^[a-f0-9]{64}$/.test(row.identity) || typeof row.observedAt !== "number"
        || !Number.isFinite(row.observedAt) || row.observedAt > now
        || now - row.observedAt >= ACCOUNT_QUOTA_TTL_MS
        || (row.resetAt !== undefined && (typeof row.resetAt !== "number"
          || !Number.isFinite(row.resetAt) || row.resetAt <= now
          || !Number.isFinite(new Date(row.resetAt).getTime())))) continue;
      result.set(key, row as KiroPersistedVerdict);
    }
  } catch { /* Missing or malformed evidence is unknown. */ }
  return result;
}

/** Debounce snapshots without starving writes under load. Failures remain best-effort. */
export function schedulePersistAccountQuotas(
  rows: () => Iterable<PersistedQuotaRow>,
  verdicts: () => Iterable<[string, KiroPersistedVerdict]> = () => [],
  dropUnlanded = false,
): void {
  if (dropUnlanded) dropUnlandedSaves();
  const now = performance.now();
  persistStartedAt ??= now;
  const delay = Math.max(0, Math.min(PERSIST_DEBOUNCE_MS,
    MAX_PERSIST_DEFERRAL_MS - (now - persistStartedAt)));
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistStartedAt = null;
    // Writes under the config root wait out an overlapping optional config-root ACL flight, whose
    // inheritance can drop the fresh file's explicit grant.
    const dir = getConfigDir();
    const path = join(dir, FILENAME);
    const generation = persistGeneration;
    const earlier = persistWrite;
    const ticket = Symbol();
    persistWrite = trackBackgroundWork(SAVE_LABEL, withConfigDirHardeningSettled(dir, () => {
      if (generation !== persistGeneration) return null;
      const out: Record<string, ProviderQuota> = {};
      const anthropicCredentialKeys: Record<string, string> = {};
      for (const [key, quota, anthropicCredentialKey] of rows()) {
        out[key] = quota;
        if (anthropicCredentialKey !== undefined) anthropicCredentialKeys[key] = anthropicCredentialKey;
      }
      const kiroVerdicts: Record<string, KiroPersistedVerdict> = {};
      for (const [key, verdict] of verdicts()) {
        if (key.startsWith("kiro\0") && /^[a-f0-9]{64}$/.test(verdict.identity)) kiroVerdicts[key] = verdict;
      }
      const body: DiskFile = { version: 1, rows: out, kiroVerdicts,
        ...(Object.keys(anthropicCredentialKeys).length ? { anthropicCredentialKeys } : {}),
      };
      const json = `${JSON.stringify(body)}\n`;
      if (!windowsHardeningApplies()) {
        atomicWriteFile(path, json);
        return null;
      }
      // The Windows permission steps are child processes. Run from this callback they hold every
      // request until they exit, which takes seconds where starting a process is slow. Awaited
      // after it, the private temporary file's own step is still ordered against folder work.
      recordOwnedConfigPath(dir, path);
      queued.set(path, ticket);
      return json;
    }).catch(() => null).then(async json => {
      await earlier;
      if (json === null || queued.get(path) !== ticket) return;
      queued.delete(path);
      await atomicWriteFileAsync(path, json, undefined, { validateBeforeRename: () => {
        if (generation !== persistGeneration) throw new Error("provider quota cache cleared during its save");
      } });
    }).catch(() => {
      // Best-effort persistence only.
    }));
  }, delay);
}

/** Test seam: drop any pending write so a suite cannot leak one into the next file. */
export function cancelPendingAccountQuotaPersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  persistStartedAt = null;
  dropUnlandedSaves();
}
