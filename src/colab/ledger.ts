import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { atomicWriteFile, isMissingPathError } from "../config/atomic-write";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../config/mutation-lock";
import { getConfigDir } from "../config/paths";
import { colabLedgerPath } from "../lib/colab-ledger-path";
import type { ColabHardware } from "./google-api";
import { ColabSettingsError } from "./state";

const LEDGER_VERSION = 1;
const LOCK_TRIES = 40;
const LOCK_PAUSE_MS = 50;

export interface LedgerRow {
  id: string;
  account: string;
  registrationTag?: string;
  owner: { pid: number; startTime?: string; ownerScope?: unknown };
  hardware: ColabHardware;
  idleMinutes: number;
  createdAt: number;
  confirmed: boolean;
  stopWanted?: true;
  retired?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRow(value: unknown): value is LedgerRow {
  if (!isRecord(value) || !isRecord(value.owner) || !isRecord(value.hardware)) return false;
  const { variant, accelerator, highMemory } = value.hardware;
  return typeof value.id === "string" && /^ocx-[0-9a-f]{12}$/.test(value.id)
    && typeof value.account === "string" && value.account !== ""
    && (value.registrationTag === undefined || (typeof value.registrationTag === "string" && /^[a-f0-9]{64}$/.test(value.registrationTag)))
    && Number.isSafeInteger(value.owner.pid)
    && (variant === "CPU" || variant === "GPU" || variant === "TPU")
    && (accelerator === null || typeof accelerator === "string") && typeof highMemory === "boolean"
    && Number.isSafeInteger(value.idleMinutes) && typeof value.createdAt === "number" && Number.isSafeInteger(value.createdAt)
    && Number.isFinite(new Date(value.createdAt).getTime()) && typeof value.confirmed === "boolean";
}

export function readLedger(): LedgerRow[] {
  let text: string;
  try {
    text = readFileSync(colabLedgerPath(), "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw new ColabSettingsError("ledger_unreadable");
  }
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    throw new ColabSettingsError("ledger_damaged");
  }
  if (!isRecord(stored) || stored.version !== LEDGER_VERSION || !Array.isArray(stored.runtimes)
    || !stored.runtimes.every(row => isRow(row) && row.retired === undefined)) {
    throw new ColabSettingsError("ledger_damaged");
  }
  if (stored.unconfirmed === undefined) return stored.runtimes;
  const pending = stored.unconfirmed;
  if (!Array.isArray(pending) || !pending.every(row => isRow(row) && row.retired === true && row.stopWanted === true)) {
    throw new ColabSettingsError("ledger_damaged");
  }
  const rows: LedgerRow[] = [...stored.runtimes, ...pending];
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new ColabSettingsError("ledger_damaged");
  return rows;
}

function writeLedger(rows: LedgerRow[]): void {
  const path = colabLedgerPath();
  const dir = getConfigDir();
  try {
    if (rows.length === 0) return rmSync(path, { force: true });
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const unconfirmed = rows.filter(row => row.retired);
    const runtimes = rows.filter(row => !row.retired);
    const record = { version: LEDGER_VERSION, runtimes, ...(unconfirmed.length ? { unconfirmed } : {}) };
    atomicWriteFile(path, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    throw new ColabSettingsError("ledger_not_saved");
  }
}

export async function changeLedger(change: (rows: LedgerRow[]) => LedgerRow[] | null): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      return withConfigMutationLockSync(() => {
        const rows = change(readLedger());
        if (rows) writeLedger(rows);
      });
    } catch (error) {
      if (!(error instanceof ConfigMutationLockError)) throw error;
      const busy = (error.cause as { code?: unknown } | undefined)?.code === "SQLITE_BUSY";
      if (!busy) throw new ColabSettingsError("ledger_not_saved");
      if (tries === LOCK_TRIES) throw new ColabSettingsError("settings_busy");
      await Bun.sleep(LOCK_PAUSE_MS);
    }
  }
}

export function sameRuntime(a: LedgerRow, b: LedgerRow): boolean {
  return a.id === b.id && a.account === b.account && a.createdAt === b.createdAt
    && a.owner.pid === b.owner.pid && a.owner.startTime === b.owner.startTime
    && JSON.stringify(a.owner.ownerScope) === JSON.stringify(b.owner.ownerScope)
    && a.registrationTag === b.registrationTag;
}

export function dropLedgerRow(expected: LedgerRow): Promise<void> {
  return changeLedger(rows => {
    const kept = rows.filter(row => !sameRuntime(row, expected));
    return kept.length === rows.length ? null : kept;
  });
}
