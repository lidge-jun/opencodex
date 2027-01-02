import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CrossProcessLockStatus } from "./lock";

export interface CrossProcessLockEntry {
  id: string;
  pid: number;
  startedAt: number;
  workspacePath: string;
  status: CrossProcessLockStatus;
  idle?: true;
}

export interface CrossProcessLockState {
  resetEpoch: number;
  entries: CrossProcessLockEntry[];
}

export function withLockMutex<T>(configDir: string, fn: (statePath: string) => T): T {
  const lockDir = join(configDir, "agy-delegation-locks");
  mkdirSync(lockDir, { recursive: true });
  const mutexDbPath = join(lockDir, "lock.sqlite");
  const statePath = join(lockDir, "active.json");
  const db = new Database(mutexDbPath, { create: true });
  let txOpen = false;
  try {
    db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE");
    txOpen = true;
    return fn(statePath);
  } finally {
    if (txOpen) {
      try { db.exec("ROLLBACK"); } catch { /* close below releases the OS lock */ }
      txOpen = false;
    }
    try { db.close(); } catch { /* ignore */ }
  }
}

function isValidLockStatus(value: unknown): value is CrossProcessLockStatus {
  return value === "admitted" || value === "child_launched" || value === "unconfirmed_cleanup";
}

function isValidRawLockEntry(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const candidate = item as {
    id?: unknown;
    pid?: unknown;
    workspacePath?: unknown;
    status?: unknown;
    unconfirmedCleanup?: unknown;
  };
  return (
    typeof candidate.id === "string"
    && typeof candidate.pid === "number"
    && typeof candidate.workspacePath === "string"
    && (candidate.status === undefined || isValidLockStatus(candidate.status))
    && (candidate.unconfirmedCleanup === undefined || typeof candidate.unconfirmedCleanup === "boolean")
  );
}

function normalizeLockEntry(item: unknown): CrossProcessLockEntry {
  const raw = item as {
    id: string;
    pid: number;
    startedAt?: unknown;
    workspacePath: string;
    status?: CrossProcessLockStatus;
    idle?: unknown;
    unconfirmedCleanup?: boolean;
  };
  return {
    id: raw.id,
    pid: raw.pid,
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    workspacePath: raw.workspacePath,
    status: raw.status ?? (raw.unconfirmedCleanup === true ? "unconfirmed_cleanup" : "admitted"),
    ...(raw.status === "child_launched" && raw.idle === true ? { idle: true as const } : {}),
  };
}

export function readLockStateStrict(statePath: string): CrossProcessLockState {
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { resetEpoch: 0, entries: [] };
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) {
    if (!parsed.every(isValidRawLockEntry)) {
      throw new Error("Invalid lock state entries.");
    }
    return { resetEpoch: 0, entries: parsed.map(normalizeLockEntry) };
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid lock state object.");
  }
  const obj = parsed as { resetEpoch?: unknown; entries?: unknown };
  if (
    typeof obj.resetEpoch !== "number"
    || !Number.isSafeInteger(obj.resetEpoch)
    || obj.resetEpoch < 0
    || !Array.isArray(obj.entries)
    || !obj.entries.every(isValidRawLockEntry)
  ) {
    throw new Error("Invalid lock state schema.");
  }
  return { resetEpoch: obj.resetEpoch, entries: obj.entries.map(normalizeLockEntry) };
}

export function writeLockStateAtomic(statePath: string, state: CrossProcessLockState): void {
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state), "utf8");
    renameSync(tmpPath, statePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore temp cleanup failure */ }
    throw error;
  }
}
