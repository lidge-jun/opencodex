import { usageSessionSnapshot } from "./api";
import { readUsageMetadata, type UsageReadMetadata } from "./usage-summary-resource";
import type { ManagementHealth } from "./lib/proxy-health";
import {
  clearSessionListCache,
  readSessionListCache,
  readSessionListCacheEntry,
  writeSessionListCacheEntry,
  type SessionListEntry,
} from "./session-list-cache";
import type { StartupChecklistBody } from "./startup-health-ui";
import { parseProfileRank, parseProfileStatus, type ProfileRank, type ProfileStatus } from "./telemetry-profile-api";

export const HOME_DAY_MS = 24 * 60 * 60 * 1000;

export interface HomeConfigSummary {
  providerCount: number;
}

export interface HomeUsageSummary extends UsageReadMetadata {
  summary: {
    requests: number;
    totalTokens: number;
  };
}

export interface SetupUsageSummary {
  summary: {
    requests: number;
  };
}

export interface HomeFailureRowSummary {
  timestamp: number;
  status?: number;
  provider?: string;
  model?: string;
}

const STARTUP_CHECKLIST_PREFIX = "ocx.startup-checklist.v1:";
const STARTUP_PAGE_PREFIX = "ocx.startup.page.v1:";
const STARTUP_CHECKLIST_INVALIDATED = { invalidated: true } as const;
const HOME_CONFIG_PREFIX = "ocx.home.config-summary.v1:";
const HOME_HEALTH_PREFIX = "ocx.home.health.v1:";
const HOME_USAGE_PREFIX = "ocx.home.usage7d.v1:";
const SETUP_USAGE_PREFIX = "ocx.setup.usageAll.v1:";
const HOME_FAILURES_PREFIX = "ocx.home.failures.v1:";
const TELEMETRY_PROFILE_STATUS_PREFIX = "ocx.telemetry-profile.status.v1:";
const TELEMETRY_PROFILE_RANK_PREFIX = "ocx.telemetry-profile.rank.v1:";

const unloadingWindows = new WeakSet<EventTarget>();
const watchedWindows = new WeakSet<EventTarget>();

function ensureUnloadWatch(): EventTarget | null {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return null;
  const target: EventTarget = window;
  if (!watchedWindows.has(target)) {
    watchedWindows.add(target);
    target.addEventListener("pagehide", () => {
      unloadingWindows.add(target);
    });
    target.addEventListener("pageshow", () => {
      unloadingWindows.delete(target);
    });
  }
  return target;
}

function isPageUnloading(): boolean {
  const target = ensureUnloadWatch();
  return target !== null && unloadingWindows.has(target);
}

function readCache<T>(key: string): T | null {
  ensureUnloadWatch();
  if (usageSessionSnapshot().blocked) return null;
  return readSessionListCache<T>(key);
}

function readCacheEntry<T>(key: string): SessionListEntry<T> | null {
  ensureUnloadWatch();
  if (usageSessionSnapshot().blocked) return null;
  return readSessionListCacheEntry<T>(key);
}

function writeCache<T>(key: string, data: T): void {
  if (usageSessionSnapshot().blocked || isPageUnloading()) return;
  writeSessionListCacheEntry(key, data);
}

function clearCache(key: string): void {
  if (usageSessionSnapshot().blocked || isPageUnloading()) return;
  clearSessionListCache(key);
}

export function isResourceColdPending<T>(snapshot: {
  data: T | undefined;
  error: unknown;
  hasSucceeded: boolean;
}): boolean {
  return snapshot.data === undefined && snapshot.error === undefined && !snapshot.hasSucceeded;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function isStartupStatus(value: unknown): value is "native" | "protected" | "at-risk" {
  return value === "native" || value === "protected" || value === "at-risk";
}

function isCacheableStartupChecklistBody(value: unknown): value is StartupChecklistBody {
  if (!isPlainRecord(value) || value.diagnosticStale === true) return false;
  return isStartupStatus(value.status)
    || typeof value.protection === "string"
    || typeof value.serviceInstalled === "boolean"
    || typeof value.shimInstalled === "boolean"
    || isPlainRecord(value.desktop);
}

function sanitizeDesktopPresentation(value: unknown): StartupChecklistBody["desktop"] | undefined {
  if (!isPlainRecord(value)) return undefined;
  const desktop: NonNullable<StartupChecklistBody["desktop"]> = {};
  if (typeof value.owned === "boolean") desktop.owned = value.owned;
  if (typeof value.loginState === "string") desktop.loginState = value.loginState;
  if (typeof value.running === "boolean") desktop.running = value.running;
  if (typeof value.viable === "boolean") desktop.viable = value.viable;
  if (typeof value.supervisionUnknown === "boolean") desktop.supervisionUnknown = value.supervisionUnknown;
  if (isPlainRecord(value.supervisor)) {
    const sup = value.supervisor;
    if (
      typeof sup.supervisorPid === "number"
      && Number.isSafeInteger(sup.supervisorPid)
      && sup.supervisorPid > 0
      && typeof sup.runtimePid === "number"
      && Number.isSafeInteger(sup.runtimePid)
      && sup.runtimePid > 0
      && typeof sup.app === "string"
      && sup.app.length > 0
    ) {
      desktop.supervisor = {
        supervisorPid: sup.supervisorPid,
        runtimePid: sup.runtimePid,
        app: sup.app,
      };
    }
  }
  return desktop;
}

function sanitizeStartupChecklistBody(value: StartupChecklistBody): StartupChecklistBody {
  const sanitized: StartupChecklistBody = {};
  if (isStartupStatus(value.status)) sanitized.status = value.status;
  if (typeof value.routingKind === "string") sanitized.routingKind = value.routingKind;
  if (typeof value.diagnosticStale === "boolean") sanitized.diagnosticStale = value.diagnosticStale;
  if (typeof value.protection === "string") sanitized.protection = value.protection;
  if (typeof value.serviceInstalled === "boolean") sanitized.serviceInstalled = value.serviceInstalled;
  if (typeof value.shimInstalled === "boolean") sanitized.shimInstalled = value.shimInstalled;
  if (typeof value.platform === "string") sanitized.platform = value.platform;
  const desktop = sanitizeDesktopPresentation(value.desktop);
  if (desktop) sanitized.desktop = desktop;
  return sanitized;
}

export function readStartupChecklistCache(apiBase: string): StartupChecklistBody | null {
  const direct = readCache<unknown>(`${STARTUP_CHECKLIST_PREFIX}${apiBase}`);
  if (isPlainRecord(direct) && direct.invalidated === true) {
    return null;
  }
  if (isCacheableStartupChecklistBody(direct)) {
    return sanitizeStartupChecklistBody(direct);
  }
  const page = readCache<unknown>(`${STARTUP_PAGE_PREFIX}${apiBase}`);
  const pageData = isPlainRecord(page) ? page.data : undefined;
  if (isCacheableStartupChecklistBody(pageData)) {
    return sanitizeStartupChecklistBody(pageData);
  }
  return null;
}

export function writeStartupChecklistCache(apiBase: string, value: unknown): void {
  if (!isCacheableStartupChecklistBody(value)) return;
  writeCache(`${STARTUP_CHECKLIST_PREFIX}${apiBase}`, sanitizeStartupChecklistBody(value));
}

export function clearStartupChecklistCache(apiBase: string): void {
  // Keep Startup.tsx's page cache intact while blocking the fallback read until
  // a fresh non-stale /api/startup-health response overwrites this marker.
  writeCache(`${STARTUP_CHECKLIST_PREFIX}${apiBase}`, STARTUP_CHECKLIST_INVALIDATED);
}

export function readHomeConfigSummaryCache(apiBase: string): HomeConfigSummary | null {
  const raw = readCache<unknown>(`${HOME_CONFIG_PREFIX}${apiBase}`);
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.providerCount !== "number" || !Number.isSafeInteger(raw.providerCount) || raw.providerCount < 0) {
    return null;
  }
  return { providerCount: raw.providerCount };
}

export function writeHomeConfigSummaryCache(apiBase: string, value: HomeConfigSummary): void {
  if (!Number.isSafeInteger(value.providerCount) || value.providerCount < 0) return;
  writeCache(`${HOME_CONFIG_PREFIX}${apiBase}`, { providerCount: value.providerCount });
}

export function clearHomeConfigSummaryCache(apiBase: string): void {
  clearCache(`${HOME_CONFIG_PREFIX}${apiBase}`);
}

function parseHomeHealth(value: unknown): ManagementHealth | null {
  if (!isPlainRecord(value)) return null;
  const version = value.version === null
    ? null
    : typeof value.version === "string" && value.version.length > 0
      ? value.version
      : undefined;
  if (version === undefined) return null;
  const uptime = value.uptime === null ? null : finiteNonNegative(value.uptime);
  if (uptime === null && value.uptime !== null) return null;
  // Ignore empty `{}` mocks and auth-refused `{ version: null, uptime: null }` shells.
  if (version === null && uptime === null) return null;
  return { version, uptime };
}

export function readHomeHealthCache(apiBase: string): ManagementHealth | null {
  return parseHomeHealth(readCache<unknown>(`${HOME_HEALTH_PREFIX}${apiBase}`));
}

export function writeHomeHealthCache(apiBase: string, value: ManagementHealth): void {
  const parsed = parseHomeHealth(value);
  if (!parsed) return;
  writeCache(`${HOME_HEALTH_PREFIX}${apiBase}`, parsed);
}

export function clearHomeHealthCache(apiBase: string): void {
  clearCache(`${HOME_HEALTH_PREFIX}${apiBase}`);
}

function parseHomeUsage(value: unknown): HomeUsageSummary | null {
  if (!isPlainRecord(value) || !isPlainRecord(value.summary)) return null;
  const requests = finiteNonNegative(value.summary.requests);
  const totalTokens = finiteNonNegative(value.summary.totalTokens);
  if (requests === null && totalTokens === null) return null;
  return {
    ...readUsageMetadata(value),
    summary: {
      requests: requests ?? 0,
      totalTokens: totalTokens ?? 0,
    },
  };
}

export function readHomeUsageCache(apiBase: string): HomeUsageSummary | null {
  return parseHomeUsage(readCache<unknown>(`${HOME_USAGE_PREFIX}${apiBase}`));
}

export function writeHomeUsageCache(apiBase: string, value: unknown): void {
  const parsed = parseHomeUsage(value);
  if (!parsed) return;
  writeCache(`${HOME_USAGE_PREFIX}${apiBase}`, parsed);
}

export function clearHomeUsageCache(apiBase: string): void {
  clearCache(`${HOME_USAGE_PREFIX}${apiBase}`);
}

function parseSetupUsage(value: unknown): SetupUsageSummary | null {
  if (!isPlainRecord(value) || !isPlainRecord(value.summary)) return null;
  const requests = finiteNonNegative(value.summary.requests);
  if (requests === null) return null;
  return { summary: { requests } };
}

export function readSetupUsageCache(apiBase: string): SetupUsageSummary | null {
  const directEntry = readCacheEntry<unknown>(`${SETUP_USAGE_PREFIX}${apiBase}`);
  const direct = directEntry ? parseSetupUsage(directEntry.data) : null;
  const homeEntry = readCacheEntry<unknown>(`${HOME_USAGE_PREFIX}${apiBase}`);
  const homeUsage = homeEntry ? parseHomeUsage(homeEntry.data) : null;
  if (direct) {
    // Newer positive 7d usage proves all-time usage is positive even if an older all-time cache recorded 0.
    const homeIsNewer = homeEntry?.cachedAt != null
      && (directEntry?.cachedAt == null || homeEntry.cachedAt > directEntry.cachedAt);
    if (direct.summary.requests === 0 && homeUsage && homeUsage.summary.requests > 0 && homeIsNewer) {
      return { summary: { requests: homeUsage.summary.requests } };
    }
    return direct;
  }
  // Non-zero 7d requests mathematically imply non-zero all-time requests; never cross-seed 0.
  if (homeUsage && homeUsage.summary.requests > 0) {
    return { summary: { requests: homeUsage.summary.requests } };
  }
  return null;
}

export function writeSetupUsageCache(apiBase: string, value: unknown): void {
  const parsed = parseSetupUsage(value);
  if (!parsed) return;
  writeCache(`${SETUP_USAGE_PREFIX}${apiBase}`, parsed);
}

export function clearSetupUsageCache(apiBase: string): void {
  clearCache(`${SETUP_USAGE_PREFIX}${apiBase}`);
}

function sanitizeFailureRow(value: unknown): HomeFailureRowSummary | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp) || value.timestamp <= 0) {
    return null;
  }
  const row: HomeFailureRowSummary = { timestamp: value.timestamp };
  if (typeof value.status === "number" && Number.isFinite(value.status)) row.status = value.status;
  if (typeof value.provider === "string" && value.provider.length > 0) row.provider = value.provider;
  if (typeof value.model === "string" && value.model.length > 0) row.model = value.model;
  return row;
}

export function toHomeFailureSummaries(rows: readonly unknown[]): HomeFailureRowSummary[] {
  const result: HomeFailureRowSummary[] = [];
  for (const row of rows) {
    const sanitized = sanitizeFailureRow(row);
    if (sanitized) result.push(sanitized);
  }
  return result;
}

export function readHomeFailuresCache(apiBase: string): HomeFailureRowSummary[] | null {
  const raw = readCache<unknown>(`${HOME_FAILURES_PREFIX}${apiBase}`);
  if (!Array.isArray(raw)) return null;
  const parsed: HomeFailureRowSummary[] = [];
  const cutoff = Date.now() - HOME_DAY_MS;
  for (const item of raw) {
    const row = sanitizeFailureRow(item);
    if (!row) return null;
    if (row.timestamp >= cutoff) parsed.push(row);
  }
  return parsed;
}

export function writeHomeFailuresCache(apiBase: string, rows: readonly HomeFailureRowSummary[]): void {
  writeCache(`${HOME_FAILURES_PREFIX}${apiBase}`, toHomeFailureSummaries(rows));
}

export function clearHomeFailuresCache(apiBase: string): void {
  clearCache(`${HOME_FAILURES_PREFIX}${apiBase}`);
}

export function readTelemetryProfileStatusCache(apiBase: string): ProfileStatus | null {
  return parseProfileStatus(readCache<unknown>(`${TELEMETRY_PROFILE_STATUS_PREFIX}${apiBase}`));
}

export function writeTelemetryProfileStatusCache(apiBase: string, value: unknown): void {
  const parsed = parseProfileStatus(value);
  if (!parsed) return;
  writeCache(`${TELEMETRY_PROFILE_STATUS_PREFIX}${apiBase}`, parsed);
}

export function clearTelemetryProfileStatusCache(apiBase: string): void {
  clearCache(`${TELEMETRY_PROFILE_STATUS_PREFIX}${apiBase}`);
}

export function readTelemetryProfileRankCache(apiBase: string, handle: string): ProfileRank | null {
  if (!handle) return null;
  return parseProfileRank(readCache<unknown>(`${TELEMETRY_PROFILE_RANK_PREFIX}${apiBase}:${handle}`));
}

export function writeTelemetryProfileRankCache(apiBase: string, handle: string, value: unknown): void {
  if (!handle) return;
  const parsed = parseProfileRank(value);
  if (!parsed) return;
  writeCache(`${TELEMETRY_PROFILE_RANK_PREFIX}${apiBase}:${handle}`, parsed);
}

export function clearTelemetryProfileRankCache(apiBase: string, handle: string): void {
  if (!handle) return;
  clearCache(`${TELEMETRY_PROFILE_RANK_PREFIX}${apiBase}:${handle}`);
}

/** Bind asynchronous cache mutations to the session that started the request. */
export function homeSessionCurrent(generation: number): boolean {
  const session = usageSessionSnapshot();
  return !session.blocked && session.generation === generation;
}
