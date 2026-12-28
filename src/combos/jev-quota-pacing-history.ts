/**
 * Per-account quota history for Auto speed.
 *
 * The store is fed by the JEV activation owner (`jev-quota-activation.ts`) from the same advisory
 * publications that feed the decision snapshot, so it covers the native main account as well as
 * Pool accounts. Nothing here runs unless that owner is active: no timer, no disk read, no sample.
 *
 * Isolation: one bucket per provider and account id, bound to a stable account lineage (the Pool
 * record's quota history identity, the main account's quota identity key). A different lineage
 * under the same id drops the bucket, and a sample is accepted only at the credential generation
 * the roster currently lists. Each quota window keeps its own series.
 *
 * Each interval records the slowest tier sent. Only sends with one confirmed wire model and
 * known tiers can establish a model's rate. Usage itself always belongs to the account.
 *
 * A request reads memory only. The file is loaded once at activation and written on a debounce.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";

export type JevPacingProvider = "codex" | "codex-main";
export const JEV_PACING_WINDOWS = ["5h", "weekly", "monthly"] as const;
export type JevPacingWindowName = typeof JEV_PACING_WINDOWS[number];
/** 0 standard, 1 fast, 2 ultrafast. */
export type JevPacingTierRank = 0 | 1 | 2;
export interface JevPacingPoint {
  at: number;
  percent: number;
  resetAt: number;
  /** Slowest tier this proxy sent while the interval ending here accumulated; absent when unknown. */
  tier?: JevPacingTierRank;
  /** Opaque identity of the single wire model seen throughout this interval, if known. */
  modelKey?: string;
}
export type JevPacingSeries = Partial<Record<JevPacingWindowName, readonly JevPacingPoint[]>>;
/** A known period can outlive the samples that once measured its rate. No usage or tier here. */
export type JevPacingPeriods = Partial<Record<JevPacingWindowName, { at: number; resetAt: number }>>;

export const JEV_PACING_HISTORY_FILENAME = "jev-quota-pacing-history.json";
export const JEV_PACING_HISTORY_LIMITS = {
  /** Retained points are at least this far apart, apart from the newest one. */
  resolutionMs: 10 * 60_000,
  ageMs: 8 * 86_400_000,
  /** Allow a calendar month plus clock skew, but never keep a corrupt far-future reset indefinitely. */
  maxPeriodMs: 32 * 86_400_000,
  pointsPerWindow: 1500,
  accounts: 64,
  sends: 2048,
  bytes: 8 * 1024 * 1024,
  /** A send counts against an interval that starts up to this long after it: usage lands late. */
  sendCarryMs: 15 * 60_000,
  /** Two reset instants this close describe the same window period. */
  resetToleranceMs: 5 * 60_000,
  flushDelayMs: 30_000,
} as const;

interface Bucket {
  /** Restored native main is unreadable until its first owned identity observation. */
  awaitingMainIdentity?: true;
  lineage: string;
  series: Partial<Record<JevPacingWindowName, JevPacingPoint[]>>;
  periods: JevPacingPeriods;
  /** Sends in time order; `null` is a send whose tier this proxy cannot name. */
  sends: { at: number; tier: JevPacingTierRank | null; modelKey?: string }[];
  /** Sends at or before this instant were dropped or never recorded (restart). */
  sendsLostBefore: number;
}
interface Registration { lineage: string; generation: string | number }

const registrations = new Map<string, Registration>();
const buckets = new Map<string, Bucket>();
// At most one snapshot per directory waiting for the hardened writer. A rapid
// reactivation must see it before the older file, still subject to normal loading checks.
const pendingSnapshots = new Map<string, { body: string }>();
let root: string | undefined;
let collecting = false;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | undefined;

/** Whether the activation owner is currently collecting pacing windows and physical-send tiers. */
export function jevPacingHistoryActive(): boolean { return collecting; }

const keyOf = (provider: JevPacingProvider, id: string) => `${provider}\0${id}`;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isWindow = (value: unknown): value is JevPacingWindowName => JEV_PACING_WINDOWS.some(name => name === value);
const validLineage = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

/** Whether two reset instants belong to the same window period. */
export function sameJevPacingPeriod(a: number, b: number): boolean {
  return Math.abs(a - b) <= JEV_PACING_HISTORY_LIMITS.resetToleranceMs;
}

/** The store belongs to one config root; a different root starts empty. */
function ownRoot(): void {
  const current = getConfigDir();
  if (root === current) return;
  flushJevPacingHistory();
  registrations.clear();
  buckets.clear();
  dirty = false;
  root = current;
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = undefined; flushJevPacingHistory(); }, JEV_PACING_HISTORY_LIMITS.flushDelayMs);
  (flushTimer as { unref?: () => void }).unref?.();
}

/**
 * Replace one provider's account registrations. An account that left the roster, lost its lineage
 * or changed it loses its bucket; a lineage that is unchanged keeps history across a credential
 * refresh.
 */
export function replaceJevPacingRoster(
  provider: JevPacingProvider,
  rows: readonly { id: string; lineage?: string; generation: string | number }[],
): void {
  ownRoot();
  const live = new Map<string, Registration>();
  for (const row of rows) {
    if (row.id.length <= 1024 && validLineage(row.lineage)) live.set(keyOf(provider, row.id), { lineage: row.lineage, generation: row.generation });
  }
  const prefix = `${provider}\0`;
  for (const key of [...registrations.keys()]) if (key.startsWith(prefix)) registrations.delete(key);
  for (const [key, bucket] of [...buckets]) {
    if (!key.startsWith(prefix)) continue;
    const registration = live.get(key);
    if (!registration && bucket.awaitingMainIdentity) continue;
    delete bucket.awaitingMainIdentity;
    if (registration?.lineage !== bucket.lineage) { buckets.delete(key); scheduleFlush(); }
  }
  for (const [key, registration] of live) registrations.set(key, registration);
}

/** The registered bucket for an account, created on demand; undefined when the account is not registered. */
function bucketFor(key: string, create: boolean, now = 0): Bucket | undefined {
  const registration = registrations.get(key);
  if (!registration) return undefined;
  let bucket = buckets.get(key);
  if (bucket && bucket.lineage !== registration.lineage) { buckets.delete(key); bucket = undefined; }
  if (!bucket && create) {
    if (buckets.size >= JEV_PACING_HISTORY_LIMITS.accounts) {
      const newest = (row: Bucket) => Math.max(0, ...JEV_PACING_WINDOWS.map(name =>
        row.periods[name]?.at ?? row.series[name]?.at(-1)?.at ?? 0));
      const oldest = [...buckets].sort(([, a], [, b]) => newest(a) - newest(b))[0];
      if (oldest) buckets.delete(oldest[0]);
    }
    bucket = { lineage: registration.lineage, series: {}, periods: {}, sends: [], sendsLostBefore: now };
    buckets.set(key, bucket);
  }
  return bucket;
}

/** Keep arbitrary wire strings out of the history file. Only exact model ids compare equal. */
export function jevPacingModelKey(modelId: unknown): string | undefined {
  if (typeof modelId !== "string" || modelId.length > 1024 || !modelId.trim()) return undefined;
  return createHash("sha256").update(modelId).digest("hex").slice(0, 24);
}

/** Include the full carry before the interval, even a send exactly at the cutoff. */
function intervalLabel(bucket: Bucket, from: number, to: number): Pick<JevPacingPoint, "tier" | "modelKey"> {
  const start = from - JEV_PACING_HISTORY_LIMITS.sendCarryMs;
  if (start <= bucket.sendsLostBefore) return {};
  let slowest: JevPacingTierRank | undefined;
  let modelKey: string | undefined;
  for (const send of bucket.sends) {
    if (send.at < start || send.at > to) continue;
    if (send.tier === null) return {};
    if (slowest === undefined) modelKey = send.modelKey;
    else if (send.modelKey !== modelKey) modelKey = undefined;
    if (slowest === undefined || send.tier < slowest) slowest = send.tier;
  }
  return slowest === undefined ? {} : { tier: slowest, ...(modelKey && { modelKey }) };
}

/** A captured lineage survives refresh. Without one, only the exact generation can attest a tier. */
export function noteJevPacingSend(
  provider: JevPacingProvider, id: string, tier: JevPacingTierRank | null, now = Date.now(),
  owner?: { lineage: string } | { generation: number },
  modelId?: string,
): void {
  ownRoot();
  if (!finite(now)) return;
  const key = keyOf(provider, id);
  const registration = registrations.get(key);
  if (!registration) return;
  if (owner && "lineage" in owner && registration.lineage !== owner.lineage) return;
  // An unverified send can overlap confirmed Fast traffic. Keep a timed unknown marker
  // through the normal usage carry, without attributing the stale credential's tier.
  if (owner && "generation" in owner && registration.generation !== owner.generation) tier = null;
  // Sends may warm an unused slot. Only an accepted quota reading may evict a trend.
  const bucket = bucketFor(key, buckets.size < JEV_PACING_HISTORY_LIMITS.accounts, now);
  if (!bucket) return;
  const last = bucket.sends.at(-1);
  // A send older than one already recorded cannot be ordered; make the affected intervals unlabelled.
  if (last && now < last.at) { bucket.sendsLostBefore = Math.max(bucket.sendsLostBefore, last.at); return; }
  bucket.sends.push({ at: now, tier, modelKey: tier === null ? undefined : jevPacingModelKey(modelId) });
  while (bucket.sends.length > JEV_PACING_HISTORY_LIMITS.sends) discardOldestSend(bucket);
}

function discardOldestSend(bucket: Bucket): void {
  // A late observation for a different window can overlap even a normally pruned send.
  bucket.sendsLostBefore = Math.max(bucket.sendsLostBefore, bucket.sends.shift()!.at);
}

/**
 * Append one observation of an account's windows. Rejected unless the account is registered at
 * this credential generation. A resetless drop can invalidate a trend but cannot start one.
 */
export function recordJevPacingWindows(
  provider: JevPacingProvider,
  id: string,
  generation: string | number,
  windows: readonly { window: string; percent: number; observedAt: number; resetAt?: number; family?: string }[],
  now = Date.now(),
): void {
  ownRoot();
  const key = keyOf(provider, id);
  if (registrations.get(key)?.generation !== generation) return;
  let updated: Bucket | undefined;
  for (const row of windows) {
    if (!isWindow(row.window) || row.family !== undefined || !finite(row.percent) || row.percent > 100
      || !finite(row.observedAt) || row.observedAt > now || row.observedAt < now - JEV_PACING_HISTORY_LIMITS.ageMs) continue;
    if (!finite(row.resetAt)) {
      const existing: Bucket | undefined = updated ?? bucketFor(key, false);
      const last = existing?.series[row.window]?.at(-1);
      if (existing && last && row.observedAt >= last.at && row.percent < last.percent) {
        delete existing.series[row.window];
        // Keep the prior reset and the break time, never a fabricated rate sample.
        rememberPeriod(existing.periods, row.window, row.observedAt, last.resetAt, now);
        updated = existing;
      }
      continue;
    }
    if (row.resetAt <= row.observedAt) continue;
    // A period that ended in transit is valid history, but cannot evict a live account.
    const bucket: Bucket | undefined = updated ?? bucketFor(key,
      row.resetAt > now || buckets.size < JEV_PACING_HISTORY_LIMITS.accounts, now);
    if (!bucket) continue;
    const period = bucket.periods[row.window];
    if (period && row.observedAt < period.at) continue;
    const points = bucket.series[row.window] ??= [];
    const last = points.at(-1);
    if (last && row.observedAt < last.at) continue;
    const sameTime = last && row.observedAt === last.at;
    if (sameTime && row.percent === last.percent && sameJevPacingPeriod(last.resetAt, row.resetAt)) continue;
    rememberPeriod(bucket.periods, row.window, row.observedAt, row.resetAt, now);
    const anchor = points.at(-2);
    const point = (from: number | undefined): JevPacingPoint => ({
      at: row.observedAt, percent: row.percent, resetAt: row.resetAt!,
      ...(from !== undefined && intervalLabel(bucket, from, row.observedAt)),
    });
    // A conflict at one instant cannot define a rate. Restart without a measured tier,
    // just as for a same-period drop that thinning would otherwise hide.
    if (sameTime || (last && row.percent < last.percent && sameJevPacingPeriod(last.resetAt, row.resetAt))) {
      points.splice(0, points.length, point(undefined));
    } else if (last && anchor && row.observedAt - anchor.at < JEV_PACING_HISTORY_LIMITS.resolutionMs
      && sameJevPacingPeriod(anchor.resetAt, last.resetAt) && sameJevPacingPeriod(last.resetAt, row.resetAt)) {
      points[points.length - 1] = point(anchor.at);
    } else points.push(point(last?.at));
    while (points.length > JEV_PACING_HISTORY_LIMITS.pointsPerWindow
      || points.length && points[0]!.at < now - JEV_PACING_HISTORY_LIMITS.ageMs) points.shift();
    updated = bucket;
  }
  if (!updated) return;
  // The first reading after a restart already anchors that window's next interval.
  const anchors = Object.values(updated.series).flatMap(points => points.at(-2)?.at ?? points.at(-1)?.at ?? []);
  if (anchors.length) {
    const keepAfter = Math.min(...anchors) - JEV_PACING_HISTORY_LIMITS.sendCarryMs;
    while (updated.sends.length && updated.sends[0]!.at < keepAfter) discardOldestSend(updated);
  }
  scheduleFlush();
}

/** Remember at most one current reset per window, independently of sample retention and thinning. */
function rememberPeriod(periods: JevPacingPeriods, name: JevPacingWindowName, at: number, resetAt: number, now: number): void {
  if (resetAt > now && resetAt - at <= JEV_PACING_HISTORY_LIMITS.maxPeriodMs) periods[name] = { at, resetAt };
  else delete periods[name];
}

/** Both pieces of evidence belong to the same registered account and config root. Memory only. */
export function readJevPacingHistory(provider: JevPacingProvider, id: string):
  { series: JevPacingSeries; periods: Readonly<JevPacingPeriods> } | undefined {
  if (root !== getConfigDir()) return undefined;
  const bucket = bucketFor(keyOf(provider, id), false);
  return bucket && { series: bucket.series, periods: bucket.periods };
}

/** An account's stored samples, or undefined when it is unregistered or has no history. */
export function readJevPacingSeries(provider: JevPacingProvider, id: string): JevPacingSeries | undefined {
  return readJevPacingHistory(provider, id)?.series;
}

function parsePoints(value: unknown, now: number) {
  if (!Array.isArray(value) || value.length > JEV_PACING_HISTORY_LIMITS.pointsPerWindow) return undefined;
  const points: JevPacingPoint[] = [];
  let last: JevPacingPoint | undefined;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const row = item as Record<string, unknown>;
    if (!finite(row.at) || !finite(row.percent) || row.percent > 100 || !finite(row.resetAt)
      || row.at > now || row.resetAt <= row.at || (last && row.at <= last.at)
      || (row.tier !== undefined && row.tier !== 0 && row.tier !== 1 && row.tier !== 2)) return undefined;
    last = { at: row.at, percent: row.percent, resetAt: row.resetAt, ...(row.tier !== undefined ? { tier: row.tier } : {}) };
    // Older v1 histories retain account usage but cannot attest a model.
    if (row.tier !== undefined && typeof row.modelKey === "string" && /^[0-9a-f]{24}$/.test(row.modelKey)) last.modelKey = row.modelKey;
    if (row.at >= now - JEV_PACING_HISTORY_LIMITS.ageMs) points.push(last);
  }
  // A legacy monthly sample can still identify the current period after it ages out.
  return { points, last };
}

function parsePeriods(value: unknown, now: number): JevPacingPeriods {
  const periods: JevPacingPeriods = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return periods;
  for (const name of JEV_PACING_WINDOWS) {
    const period = (value as Record<string, unknown>)[name];
    if (!period || typeof period !== "object" || Array.isArray(period)) continue;
    const { at, resetAt } = period as Record<string, unknown>;
    if (finite(at) && at <= now && finite(resetAt)) rememberPeriod(periods, name, at, resetAt, now);
  }
  return periods;
}

/** Load the persisted history for the current config root. A missing, oversized or malformed file is an empty history. */
export function loadJevPacingHistory(now = Date.now(), waitForMainIdentity = false): void {
  ownRoot();
  collecting = true;
  buckets.clear();
  dirty = false;
  try {
    const dir = getConfigDir();
    const path = join(dir, JEV_PACING_HISTORY_FILENAME);
    const pending = pendingSnapshots.get(dir);
    const body = pending?.body ?? readBoundedRegularFileSync(path, JEV_PACING_HISTORY_LIMITS.bytes).toString("utf8");
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) return;
    const accounts = (parsed as { accounts?: unknown }).accounts;
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) return;
    const entries = Object.entries(accounts as Record<string, unknown>);
    if (entries.length > JEV_PACING_HISTORY_LIMITS.accounts) return;
    for (const [key, raw] of entries) {
      if (!raw || typeof raw !== "object" || !/^codex(-main)?\0.{1,1024}$/s.test(key)) continue;
      const envelope = raw as { lineage?: unknown; series?: unknown; periods?: unknown };
      if (!validLineage(envelope.lineage) || !envelope.series || typeof envelope.series !== "object") continue;
      const series: Bucket["series"] = {};
      const periods = parsePeriods(envelope.periods, now);
      let valid = true;
      for (const [name, value] of Object.entries(envelope.series as Record<string, unknown>)) {
        if (!isWindow(name)) { valid = false; break; }
        const parsed = parsePoints(value, now);
        if (!parsed) { valid = false; break; }
        const { points, last } = parsed;
        if (!last || (periods[name]?.at ?? 0) > last.at) continue;
        if (points.length) series[name] = points;
        rememberPeriod(periods, name, last.at, last.resetAt, now);
      }
      // Sends are not persisted, so the first interval after a restart is unlabelled.
      if (valid) buckets.set(key, { lineage: envelope.lineage, series, periods, sends: [], sendsLostBefore: now,
        ...(waitForMainIdentity && key === keyOf("codex-main", "__main__") ? { awaitingMainIdentity: true as const } : {}) });
    }
  } catch {
    buckets.clear();
  }
}

let persistWrite: Promise<void> = Promise.resolve();
/** Test-only: resolves once the last requested write has finished. */
export function settleJevPacingHistoryPersistenceForTests(): Promise<void> { return persistWrite; }

/** Keep the newest samples of every window on disk without trimming the live forecast. */
function serializeHistory(): string {
  const accounts = Object.fromEntries([...buckets].map(([key, { lineage, series, periods }]) =>
    [key, { lineage, series: { ...series }, periods }]));
  const limit = JEV_PACING_HISTORY_LIMITS.bytes;
  for (;;) {
    const body = JSON.stringify({ version: 1, accounts }) + "\n";
    const size = Buffer.byteLength(body);
    if (size <= limit) return body;
    // Reduce the longest series first. Recheck the actual bytes including escaped IDs and
    // the final newline. The bounded account metadata alone always fits.
    const windows = Object.values(accounts).map(account => account.series);
    const longest = Math.max(...windows.flatMap(series => Object.values(series).map(points => points.length)));
    // Cap each pass even when a single long series would otherwise shed one point at a time.
    const keep = Math.floor(longest * Math.min(0.9, limit / size));
    for (const series of windows) {
      for (const name of JEV_PACING_WINDOWS) {
        const points = series[name];
        if (points && points.length > keep) series[name] = points.slice(points.length - keep);
      }
    }
  }
}

/**
 * Write the history now when it changed, through the same hardened config-directory writer as
 * the other quota caches. Persistence is optional evidence: a failure is dropped.
 */
export function flushJevPacingHistory(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
  // During handoff getConfigDir() already points to the incoming root. Only the
  // directory that owns these buckets may receive their final snapshot.
  const dir = root;
  if (!dirty || dir === undefined) return;
  dirty = false;
  const body = serializeHistory();
  const pending = pendingSnapshots.get(dir);
  if (pending) {
    pending.body = body;
    return;
  }
  const snapshot = { body };
  pendingSnapshots.set(dir, snapshot);
  const write = withConfigDirHardeningSettled(dir, () => {
    // Admission can be delayed, but the write itself is synchronous. A later flush
    // must get a new writer even if this promise has not yet settled.
    pendingSnapshots.delete(dir);
    atomicWriteFile(join(dir, JEV_PACING_HISTORY_FILENAME), snapshot.body);
  }).catch(() => {
    if (pendingSnapshots.get(dir) === snapshot) pendingSnapshots.delete(dir);
  });
  persistWrite = Promise.all([persistWrite, write]).then(() => {});
}

/** Flush and forget everything: called when Auto speed and JEV pacing are turned off. */
export function deactivateJevPacingHistory(): void {
  collecting = false;
  flushJevPacingHistory();
  registrations.clear();
  buckets.clear();
  root = undefined;
}

/** Test-only: forget everything without writing. */
export function resetJevPacingHistoryForTests(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
  collecting = false;
  registrations.clear();
  buckets.clear();
  dirty = false;
  root = undefined;
}
