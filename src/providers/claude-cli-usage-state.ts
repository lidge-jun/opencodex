/**
 * The last Claude Code subscription observations, persisted beside the proxy's other state.
 *
 * The read model lives here rather than in `src/adapters/claude-cli/usage-admission.ts` because
 * `/api/provider-quotas` reads it as well, and `src/providers/quota.ts` is statically reachable
 * from `src/server/responses/core.ts`: importing the adapter would drag its token/Keychain and
 * child-process layer into every install. The adapter owns identity resolution and gating; this
 * module owns only the files.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { isWeeklyAllowancePercent, type ProviderQuota } from "./quota-types";

export type ClaudeUsageSnapshot = {
  identity: string;
  checkedAt: number;
  quota?: ProviderQuota;
  refusalUntil?: number;
  /**
   * Resets of limits the CLI reported for one model family, by family. Kept apart from `quota`: a
   * later usage reading replaces the measured windows, and neither that reading nor paid extra usage
   * takes back a refusal.
   */
  modelRefusals?: Record<string, number>;
};

export type ClaudeUsageObservation = Readonly<ClaudeUsageSnapshot>;

export type ClaudeProfileQuotaStatus =
  | "ok"
  | "needs_login"
  | "not_eligible"
  | "quota_exhausted"
  | "unavailable";

export interface ClaudeProfileUsageSnapshot extends ClaudeUsageSnapshot {
  profileName: string;
  status?: ClaudeProfileQuotaStatus;
  detail?: string;
}

export type ClaudeProfileUsageObservation = Readonly<ClaudeProfileUsageSnapshot>;

const VALID_PROFILE_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "needs_login",
  "not_eligible",
  "quota_exhausted",
  "unavailable",
]);

const memory = new Map<string, ClaudeUsageSnapshot>();
const profileMemory = new Map<string, Map<string, ClaudeProfileUsageSnapshot>>();
let signedInIdentity: string | null = null;

/** The adapter records every sign-in read here, so a published report can tell it was superseded. */
export function recordClaudeSignedInIdentity(identity: string | null): void { signedInIdentity = identity; }

/** The hashed key of the last sign-in read, or null when signed out, unreadable or not yet read. */
export function claudeSignedInIdentity(): string | null { return signedInIdentity; }

export function claudeUsageStatePath(statePath?: string): string {
  return statePath ?? join(getConfigDir(), "claude-usage-admission.json");
}

export function claudeProfileUsageStatePath(statePath?: string): string {
  return statePath ?? join(getConfigDir(), "claude-cli-profile-quotas.json");
}

function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }

function isValidProviderQuota(q: unknown): q is ProviderQuota {
  if (!q || typeof q !== "object" || Array.isArray(q)) return false;
  const rec = q as Record<string, unknown>;
  if (!finite(rec.updatedAt)) return false;
  if (rec.claudeExtraUsage !== undefined && !["enabled", "disabled", "exhausted"].includes(String(rec.claudeExtraUsage))) {
    return false;
  }
  for (const field of ["fiveHourPercent", "fiveHourResetAt", "weeklyPercent", "weeklyResetAt"]) {
    if (rec[field] !== undefined && !finite(rec[field])) return false;
  }
  // Display-only rows (an inactive model limit) reach the dashboard too, so they pass the same check.
  for (const field of ["customWindows", "displayWindows"]) {
    const windows: unknown = rec[field];
    if (windows !== undefined && (!Array.isArray(windows) || !windows.every((w: unknown) => {
      if (!w || typeof w !== "object") return false;
      const row = w as Record<string, unknown>;
      return typeof row.label === "string" && finite(row.percent) && (row.resetAt === undefined || finite(row.resetAt))
        && (row.weeklyAllowancePercent === undefined || isWeeklyAllowancePercent(row.weeklyAllowancePercent));
    }))) return false;
  }
  return true;
}

function validateSnapshotRecord(saved: unknown): ClaudeUsageSnapshot | undefined {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
  const rec = saved as Record<string, unknown>;
  if (typeof rec.identity !== "string" || !finite(rec.checkedAt)) return undefined;
  if (rec.refusalUntil !== undefined && !finite(rec.refusalUntil)) return undefined;
  if (rec.quota !== undefined && !isValidProviderQuota(rec.quota)) return undefined;
  const refusals = rec.modelRefusals;
  if (refusals !== undefined && (!refusals || typeof refusals !== "object" || !Object.values(refusals).every(finite))) {
    return undefined;
  }
  return {
    identity: rec.identity,
    checkedAt: rec.checkedAt,
    ...(rec.quota !== undefined ? { quota: rec.quota as ProviderQuota } : {}),
    ...(rec.refusalUntil !== undefined ? { refusalUntil: rec.refusalUntil } : {}),
    ...(refusals !== undefined ? { modelRefusals: refusals as Record<string, number> } : {}),
  };
}

/**
 * The model refusals still in force at `now` across these snapshots of one account, as a field to
 * spread into the next snapshot. The latest reset wins.
 */
export function activeModelRefusals(
  snapshots: readonly (Pick<ClaudeUsageSnapshot, "modelRefusals"> | undefined)[],
  now: number,
): { modelRefusals?: Record<string, number> } {
  const active: Record<string, number> = {};
  for (const snapshot of snapshots) {
    for (const [family, until] of Object.entries(snapshot?.modelRefusals ?? {})) {
      if (until > now) active[family] = Math.max(until, active[family] ?? 0);
    }
  }
  return Object.keys(active).length > 0 ? { modelRefusals: active } : {};
}

/**
 * The admission file, or undefined when it is missing or any field fails validation. A rejected
 * file reads as "never checked", so a corrupt cache can neither admit nor refuse a launch.
 */
export function loadClaudeUsageSnapshot(path: string): ClaudeUsageSnapshot | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
    const saved = JSON.parse(readFileSync(path, "utf8"));
    return validateSnapshotRecord(saved);
  } catch { /* Missing or malformed cache is unknown, never proof of capacity. */ }
  return undefined;
}

/**
 * Records the snapshot in memory first, then atomically on disk (temp file plus rename, mode 0600).
 * A failed disk write is swallowed: the in-memory copy still gates this process's launches.
 */
export function saveClaudeUsageSnapshot(path: string, snapshot: ClaudeUsageSnapshot): void {
  memory.set(path, snapshot);
  try {
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(temp, JSON.stringify(snapshot) + "\n", { mode: 0o600, flag: "wx" });
    try {
      renameSync(temp, path);
    } catch {
      rmSync(temp, { force: true });
    }
  } catch { /* Memory still suppresses launches; no secrets or upstream text are persisted. */ }
}

/** Every snapshot this process can see for the path: the admission file and the in-memory write. */
export function readClaudeUsageSnapshots(path: string): ClaudeUsageSnapshot[] {
  return [loadClaudeUsageSnapshot(path), memory.get(path)]
    .filter((snapshot): snapshot is ClaudeUsageSnapshot => snapshot !== undefined);
}

/**
 * The newest recorded usage snapshot, from memory or the admission file, optionally only for one
 * account. Read-only: it resolves no sign-in (no Keychain read), runs no probe and writes nothing.
 * `identity` is the admission's own SHA-256 account key, never the account uuid itself.
 */
export function peekClaudeUsageObservation(deps: { statePath?: string; identity?: string } = {}): ClaudeUsageObservation | null {
  const rows = readClaudeUsageSnapshots(claudeUsageStatePath(deps.statePath))
    .filter(row => deps.identity === undefined || row.identity === deps.identity);
  return rows.sort((a, b) => b.checkedAt - a.checkedAt)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Multi-profile quota & cooldown state (isolated per CLAUDE_CONFIG_DIR profile)
// ---------------------------------------------------------------------------

function loadProfileQuotaMapFromDisk(path: string): Record<string, ClaudeProfileUsageSnapshot> {
  const out: Record<string, ClaudeProfileUsageSnapshot> = {};
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return out;
    const raw = JSON.parse(readFileSync(path, "utf8")) as { profiles?: unknown };
    if (!raw || typeof raw !== "object" || !raw.profiles || typeof raw.profiles !== "object" || Array.isArray(raw.profiles)) {
      return out;
    }
    for (const [profileName, entry] of Object.entries(raw.profiles as Record<string, unknown>)) {
      const base = validateSnapshotRecord(entry);
      if (!base) continue;
      const rec = entry as Record<string, unknown>;
      const status = typeof rec.status === "string" && VALID_PROFILE_STATUSES.has(rec.status)
        ? (rec.status as ClaudeProfileQuotaStatus)
        : undefined;
      const detail = typeof rec.detail === "string" && rec.detail.trim().length > 0
        ? rec.detail.trim().slice(0, 240)
        : undefined;
      out[profileName] = {
        ...base,
        profileName,
        ...(status ? { status } : {}),
        ...(detail ? { detail } : {}),
      };
    }
  } catch { /* Corrupt or missing profile quota cache fails open. */ }
  return out;
}

function writeProfileQuotaMapToDisk(path: string, profiles: Record<string, ClaudeProfileUsageSnapshot>): void {
  try {
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, profiles }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    try {
      renameSync(temp, path);
    } catch {
      rmSync(temp, { force: true });
    }
  } catch { /* Memory map still retains per-profile cooldowns and quota observations. */ }
}

/**
 * Save a single profile's quota/cooldown snapshot without overwriting any sibling profile's state.
 */
export function saveClaudeProfileUsageSnapshot(
  path: string,
  profileName: string,
  snapshot: Omit<ClaudeProfileUsageSnapshot, "profileName">,
): void {
  const full: ClaudeProfileUsageSnapshot = { ...snapshot, profileName };
  let bucket = profileMemory.get(path);
  if (!bucket) {
    bucket = new Map();
    profileMemory.set(path, bucket);
  }
  bucket.set(profileName, full);
  const disk = loadProfileQuotaMapFromDisk(path);
  disk[profileName] = full;
  writeProfileQuotaMapToDisk(path, disk);
}

/** Read disk + in-memory snapshots for one profile (sorted newest first). */
export function readClaudeProfileUsageSnapshots(
  path: string,
  profileName: string,
): ClaudeProfileUsageSnapshot[] {
  const disk = loadProfileQuotaMapFromDisk(path)[profileName];
  const mem = profileMemory.get(path)?.get(profileName);
  return [disk, mem]
    .filter((entry): entry is ClaudeProfileUsageSnapshot => entry !== undefined)
    .sort((a, b) => b.checkedAt - a.checkedAt || (b.refusalUntil ?? 0) - (a.refusalUntil ?? 0));
}

/** Read-only newest observation for one named or default profile. */
export function peekClaudeProfileUsageObservation(
  profileName: string,
  deps: { statePath?: string; identity?: string } = {},
): ClaudeProfileUsageObservation | null {
  const path = claudeProfileUsageStatePath(deps.statePath);
  const rows = readClaudeProfileUsageSnapshots(path, profileName)
    .filter(row => deps.identity === undefined || row.identity === deps.identity);
  return rows[0] ?? null;
}

/** Read-only newest observation per profile across all profiles stored at `statePath`. */
export function listClaudeProfileUsageObservations(
  deps: { statePath?: string } = {},
): Record<string, ClaudeProfileUsageObservation> {
  const path = claudeProfileUsageStatePath(deps.statePath);
  const merged: Record<string, ClaudeProfileUsageSnapshot> = { ...loadProfileQuotaMapFromDisk(path) };
  const mem = profileMemory.get(path);
  if (mem) {
    for (const [name, entry] of mem) {
      const prev = merged[name];
      if (!prev || entry.checkedAt >= prev.checkedAt) {
        merged[name] = entry;
      }
    }
  }
  return merged;
}

/** Clear one profile's cached quota & cooldown state (e.g. when deleting the profile). */
export function clearClaudeProfileUsageSnapshot(path: string, profileName: string): void {
  profileMemory.get(path)?.delete(profileName);
  const disk = loadProfileQuotaMapFromDisk(path);
  if (Object.prototype.hasOwnProperty.call(disk, profileName)) {
    delete disk[profileName];
    writeProfileQuotaMapToDisk(path, disk);
  }
}

/** Reset in-memory profile quota cache (tests only). */
export function clearClaudeProfileUsageMemoryForTests(): void {
  memory.clear();
  profileMemory.clear();
}
