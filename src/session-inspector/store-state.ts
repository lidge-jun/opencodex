import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { hardenSecretDir, windowsSecretAclApplies } from "../lib/windows-secret-acl";
import { MEMORY_LIMIT_DEFAULTS } from "./retained-size";
import { abandonMove, EvictedMoveReceipts, safeSessionStem, type MoveProtection } from "./snapshot-reconcile";
import {
  DEFAULT_SESSION_INSPECTOR_SETTINGS,
  type CapturedTurn,
  type SessionInspectorSettings,
} from "./types";

export const SESSION_INSPECTOR_ENV = "OPENCODEX_SESSION_INSPECTOR";
export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
export const MAX_RAW_BODY_JSON_CHARS = 512 * 1024;
export const MAX_RAW_BODY_TURNS_PER_SESSION = 3;
export const DISK_PRESSURE_MIN_TURNS_PER_SESSION = 20;

export const LOAD_LIMIT_DEFAULTS = {
  maxDecompressedBytes: MEMORY_LIMIT_DEFAULTS.maxSessionBytes,
  maxTotalDecompressedBytes: MEMORY_LIMIT_DEFAULTS.maxTotalBytes,
};

export interface StoredSession {
  id: string;
  conversationId?: string;
  parentSessionId?: string;
  subagentThreadId?: string;
  title: string;
  client?: string;
  startedAt: number;
  lastActivityAt: number;
  turns: CapturedTurn[];
  /** New captures are classified at ingress, before outbound headers can change. */
  lineageResolved?: boolean;
}

export interface PendingTurnCapture {
  requestId: string;
  sessionId: string;
  turnId: string;
}

export type ReadBudget = { remaining: number };

const defaultDirHardener = (path: string): void => {
  if (windowsSecretAclApplies()) hardenSecretDir(path, { required: true });
};

// Per-OPENCODEX_HOME state container so switching OPENCODEX_HOME in tests stays isolated.
export const storeState = {
  loadedConfigDir: null as string | null,
  cachedSettings: { ...DEFAULT_SESSION_INSPECTOR_SETTINGS } as SessionInspectorSettings,
  sessions: new Map<string, StoredSession>(),
  pendingByRequestId: new Map<string, PendingTurnCapture>(),
  turnSessionIndex: new Map<string, string>(),
  // null protects independent memory loss; deferred moves hold one release per source generation.
  memoryDivergedDiskSessions: new Map<string, MoveProtection | null>(),
  newSnapshots: new Set<string>(),
  sessionsLoaded: false,
  memoryLimits: { ...MEMORY_LIMIT_DEFAULTS },
  loadLimits: { ...LOAD_LIMIT_DEFAULTS },
  beforeRetentionUnlink: undefined as ((path: string) => void) | undefined,
  hardenInspectorDir: defaultDirHardener as (path: string) => void,
  retainedTurnBytes: new WeakMap<CapturedTurn, number>(),
  retainedSessionBytes: new WeakMap<StoredSession, number>(),
  evictedReceipts: null as unknown as EvictedMoveReceipts,
};

storeState.evictedReceipts = new EvictedMoveReceipts(move =>
  abandonMove(move, storeState.memoryDivergedDiskSessions, storeState.cachedSettings.maxTurnsPerSession),
);

export function resetMemoryAccountingCaches(): void {
  storeState.retainedTurnBytes = new WeakMap();
  storeState.retainedSessionBytes = new WeakMap();
}

export function clearInMemoryStoreState(resetReceipts = true): void {
  storeState.sessions.clear();
  storeState.pendingByRequestId.clear();
  storeState.turnSessionIndex.clear();
  storeState.memoryDivergedDiskSessions.clear();
  storeState.newSnapshots.clear();
  if (resetReceipts) storeState.evictedReceipts.reset();
  resetMemoryAccountingCaches();
}

/** Test seam for exercising production memory-admission behavior with small fixtures. */
export function setSessionInspectorMemoryLimitsForTests(
  limits: Partial<typeof MEMORY_LIMIT_DEFAULTS> | null,
): void {
  storeState.memoryLimits = { ...MEMORY_LIMIT_DEFAULTS, ...(limits ?? {}) };
}

/** Test seam for the Windows directory hardening. */
export function setSessionInspectorDirHardenerForTests(hardener: ((path: string) => void) | null): void {
  storeState.hardenInspectorDir = hardener ?? defaultDirHardener;
}

/** Test seam for the decompression ceilings. */
export function setSessionInspectorLoadLimitsForTests(limits: Partial<typeof LOAD_LIMIT_DEFAULTS> | null): void {
  storeState.loadLimits = { ...LOAD_LIMIT_DEFAULTS, ...(limits ?? {}) };
}

export function setSessionInspectorRetentionHookForTests(hook?: (path: string) => void): void {
  storeState.beforeRetentionUnlink = hook;
}

export const inspectorDir = (): string => join(getConfigDir(), "session-inspector");
export const settingsPath = (): string => join(inspectorDir(), "settings.json");
export const sessionsDir = (): string => join(inspectorDir(), "sessions");
export const sessionGzPath = (id: string): string => join(sessionsDir(), `${safeSessionStem(id)}.json.gz`);
export const legacySessionJsonPath = (id: string): string => join(sessionsDir(), `${safeSessionStem(id)}.json`);
export const sessionFilePaths = (id: string): [string, string] => [sessionGzPath(id), legacySessionJsonPath(id)];
export const hasSavedFiles = (id: string): boolean => existsSync(sessionGzPath(id)) || existsSync(legacySessionJsonPath(id));
export const newReadBudget = (): ReadBudget => ({ remaining: storeState.loadLimits.maxTotalDecompressedBytes });

export function bestEffortChmod(path: string, mode: number): void {
  try { chmodSync(path, mode); } catch { /* best-effort */ }
}

export function bestEffortUnlink(path: string): void {
  try { unlinkSync(path); } catch { /* best-effort */ }
}

/** Directories get owner-only permissions (0o700 + Windows secret ACL); hardening failure aborts writes. */
export function ensureDirs(): void {
  const cfgDir = getConfigDir();
  const root = inspectorDir();
  const sessDir = sessionsDir();
  recordOwnedConfigPath(cfgDir, root);
  mkdirSync(sessDir, { recursive: true, mode: 0o700 });
  for (const dir of [root, sessDir]) {
    const metadata = lstatSync(dir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("session inspector storage must be a real directory");
    }
    bestEffortChmod(dir, 0o700);
    storeState.hardenInspectorDir(dir);
  }
}

export function atomicWritePrivateFile(filePath: string, data: string | Uint8Array): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  if (typeof data === "string") writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
  else writeFileSync(tmpPath, data, { mode: 0o600 });
  bestEffortChmod(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  bestEffortChmod(filePath, 0o600);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeSessionInspectorSettings(
  raw: unknown,
  base: SessionInspectorSettings = DEFAULT_SESSION_INSPECTOR_SETTINGS,
): SessionInspectorSettings {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : base.enabled,
    persistToDisk: typeof rec.persistToDisk === "boolean" ? rec.persistToDisk : base.persistToDisk,
    maxSessions: clampInt(rec.maxSessions, base.maxSessions, 5, 500),
    maxTurnsPerSession: clampInt(rec.maxTurnsPerSession, base.maxTurnsPerSession, 10, 1000),
    maxDiskMb: clampInt(rec.maxDiskMb, base.maxDiskMb, 4, 4096),
    redactSecrets: typeof rec.redactSecrets === "boolean" ? rec.redactSecrets : base.redactSecrets,
  };
}

export function loadSettingsIfNeeded(): void {
  const currentDir = getConfigDir();
  if (storeState.loadedConfigDir === currentDir) return;
  storeState.loadedConfigDir = currentDir;
  clearInMemoryStoreState();
  storeState.sessionsLoaded = false;
  storeState.cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };

  try {
    const sPath = settingsPath();
    if (existsSync(sPath)) {
      const parsed = JSON.parse(readFileSync(sPath, "utf8")) as unknown;
      storeState.cachedSettings = normalizeSessionInspectorSettings(parsed, DEFAULT_SESSION_INSPECTOR_SETTINGS);
    }
  } catch {
    storeState.cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
  }
}

export function isSessionInspectorEnvForced(): boolean {
  return process.env[SESSION_INSPECTOR_ENV] === "1";
}

export function isSessionInspectorEnabled(): boolean {
  loadSettingsIfNeeded();
  return isSessionInspectorEnvForced() || storeState.cachedSettings.enabled;
}

export function getSessionInspectorSettings(): SessionInspectorSettings {
  loadSettingsIfNeeded();
  return { ...storeState.cachedSettings };
}

export function shouldRedactSessionInspectorSecrets(): boolean {
  loadSettingsIfNeeded();
  return storeState.cachedSettings.redactSecrets;
}

export function hasRemainingSession(id: string): boolean {
  return storeState.sessions.has(id) || hasSavedFiles(id);
}
