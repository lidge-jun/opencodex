/**
 * Decides when old usage rows are compressed. The work itself is `src/usage/ledger-compaction.ts`, which
 * runs in a worker.
 *
 * There is a timer only while something is due: after a start with a large or already split ledger,
 * after an append that makes usage.jsonl large enough, and while a renamed file waits for its
 * deletion. The server holds the home's spend-ledger lease, so this is the only process that does it.
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { getConfigDir } from "../config/paths";
import { readCompleteServingRuntimes, seenRuntimesPath, servingRuntimesPath, type ServedRuntimeRecord } from "../config/serving-runtimes";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { hardenSecretDirAsync } from "../lib/windows-secret-acl";
import { spawnWorker } from "../lib/worker-embed";
import { storageWorkerOsJoinSettleMs } from "../storage/worker-lifecycle";
import { LEDGER_ROTATE_BYTES, readCompactionFailure, writeCompactionFailure } from "../usage/ledger-compaction";
import type { CompactionReply, CompactionRequest } from "../usage/ledger-compaction-worker";
import { usageSegmentsDir } from "../usage/ledger-layout";
import { currentUsageLogRevision, usageLogIdentityKey, usageLogPath } from "../usage/log";

const DAY_MS = 86_400_000;
const START_DELAY_MS = 30_000;
const BUSY_RETRY_MS = 10_000;
/** A Home that is never idle still gets its turn; the worker is paced. */
const MAX_IDLE_WAIT_MS = 60 * 60_000;
const IN_USE_RETRY_MS = 60_000;
const MAX_IN_USE_RETRIES = 10;
const FAILURE_RETRY_MS = DAY_MS;
const OLDER_INSTALL_DAYS = 30;
const FORGET_INSTALLS = "Update or remove every other OpenCodex install that uses it. Then delete both files, if they are there, and restart OpenCodex";

export interface UsageLedgerCompactionSettings { enabled: boolean; maxBytes?: number }

export interface UsageLedgerCompactionOptions {
  settings: () => UsageLedgerCompactionSettings;
  isIdle: () => boolean;
  /** Rows were dropped or arrived late, so caches built from the ledger are outdated. */
  onLedgerReplaced: () => void;
  startDelayMs?: number;
  rotateBytes?: number;
  graceMs?: number;
  /** Test hook: runs instead of the worker. */
  run?: (request: CompactionRequest) => Promise<CompactionReply>;
}

export interface UsageLedgerCompaction {
  /** Cheap: one file size. Called after every append. */
  noteAppend(): void;
  stop(): void;
  drain(): Promise<void>;
}

/** One that cannot be looked at may still be there. */
function mayExist(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; }
}

/** An install that served this home lately, is still there and would show only the newest rows. */
export function olderInstallOnHome(records: readonly ServedRuntimeRecord[], now: number): ServedRuntimeRecord | null {
  return records.find(record => record.readsCompressedUsage !== true
    && now - Date.parse(record.servedAt) < OLDER_INSTALL_DAYS * DAY_MS
    && mayExist(record.command.at(-1)!)) ?? null;
}

interface WorkerRun { reply: Promise<CompactionReply>; stop(): void; exited: Promise<void> }

function runInWorker(request: CompactionRequest): WorkerRun {
  const worker = spawnWorker(new URL("../usage/ledger-compaction-worker.ts", import.meta.url).href, "usage-ledger-compaction-worker");
  let markExited!: () => void;
  const exited = new Promise<void>(resolve => { markExited = resolve; });
  const reply = new Promise<CompactionReply>(resolve => {
    worker.addEventListener("message", (event: MessageEvent<CompactionReply>) => resolve(event.data), { once: true });
    worker.addEventListener("error", (event: Event) => resolve({ type: "failed", reason: (event as ErrorEvent).message || "the compression worker failed" }), { once: true });
    worker.addEventListener("close", () => {
      resolve({ type: "failed", reason: "the compression worker stopped" });
      // Bun reports the close before the thread has let go of its files.
      setTimeout(markExited, storageWorkerOsJoinSettleMs());
    }, { once: true });
  });
  worker.postMessage(request);
  return { reply, exited, stop: () => { worker.terminate(); } };
}

export function startUsageLedgerCompaction(options: UsageLedgerCompactionOptions): UsageLedgerCompaction {
  const startDelayMs = options.startDelayMs ?? START_DELAY_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let worker: WorkerRun | null = null;
  let waitingSince: number | null = null;
  let inUse = 0;

  const dueBytes = (): number => {
    const { maxBytes } = options.settings();
    const rotateBytes = options.rotateBytes ?? LEDGER_ROTATE_BYTES;
    return maxBytes === undefined ? rotateBytes : Math.min(rotateBytes, Math.floor(maxBytes / 8));
  };
  const split = (): boolean => existsSync(usageSegmentsDir(usageLogPath()));
  const large = (): boolean => (statSync(usageLogPath(), { throwIfNoEntry: false })?.size ?? 0) >= dueBytes();

  const schedule = (delayMs: number): void => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!options.isIdle() && Date.now() - (waitingSince ??= Date.now()) < MAX_IDLE_WAIT_MS) return schedule(BUSY_RETRY_MS);
      waitingSince = null;
      running = pass().catch(fail).finally(() => { running = null; });
    }, delayMs);
    timer.unref?.();
  };

  /** Logged once per reason, shown by `ocx storage ledger status`, tried again a day later or after a restart. */
  const fail = (error: unknown): void => {
    if (stopped) return;
    const reason = error instanceof Error ? error.message : String(error);
    const path = usageLogPath();
    if (readCompactionFailure(path)?.reason !== reason) {
      console.warn(`[usage] old request history was not compressed, so no space is being saved: ${reason}`);
    }
    try {
      writeCompactionFailure(path, reason, Date.now());
    } catch { /* the log line above already says it */ }
    schedule(FAILURE_RETRY_MS);
  };

  const pass = async (): Promise<void> => {
    const { enabled, maxBytes } = options.settings();
    if (!enabled && !split()) return;
    const path = usageLogPath();
    const home = getConfigDir();
    const served = enabled ? readCompleteServingRuntimes(home) : { runtimes: [] };
    if (!served) {
      throw new Error(`${servingRuntimesPath(home)} or ${seenRuntimesPath(home)} is missing or damaged, so OpenCodex cannot tell whether an older version also uses this folder. ${FORGET_INSTALLS}`);
    }
    if (served.incompleteSince !== undefined && Date.now() - Date.parse(served.incompleteSince) < OLDER_INSTALL_DAYS * DAY_MS) {
      throw new Error(`${servingRuntimesPath(home)} or ${seenRuntimesPath(home)} lost entries (up to ${served.incompleteSince.slice(0, 10)}), because it was damaged or too long. An older version that also uses this folder may be missing in them. Compression waits ${OLDER_INSTALL_DAYS} days from then. To start earlier: ${FORGET_INSTALLS}`);
    }
    const older = olderInstallOnHome(served.runtimes, Date.now());
    if (older) {
      throw new Error(`OpenCodex ${older.version} at ${older.command.at(-1)} also uses this folder and cannot read compressed history. Update it and start it once, or remove it`);
    }
    // Registered for uninstall and closed to other users before the first row is moved there.
    const dir = usageSegmentsDir(path);
    recordOwnedConfigPath(home, dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await hardenSecretDirAsync(dir, { required: true });
    if (stopped) return;

    const before = currentUsageLogRevision();
    const request: CompactionRequest = {
      ledgerPath: path, rotate: enabled,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(options.rotateBytes === undefined ? {} : { rotateBytes: options.rotateBytes }),
      ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    };
    let reply: CompactionReply;
    if (options.run) {
      reply = await options.run(request);
    } else {
      worker = runInWorker(request);
      try {
        reply = await worker.reply;
      } finally {
        worker.stop();
        await worker.exited;
        worker = null;
      }
    }
    if (stopped) return;
    // Also after a failure: it can come after old parts were dropped.
    const after = currentUsageLogRevision();
    if (before && after && usageLogIdentityKey(before) !== usageLogIdentityKey(after)) options.onLedgerReplaced();
    if (reply.type === "failed") throw new Error(reply.reason);
    if (reply.outcome.kind === "in-use") {
      if (++inUse > MAX_IN_USE_RETRIES) {
        // The next try, a day later, gets as many.
        inUse = 0;
        throw new Error("another program keeps usage.jsonl open");
      }
      return schedule(IN_USE_RETRY_MS);
    }
    inUse = 0;
    if (split()) writeCompactionFailure(path, null, Date.now());
    if (reply.outcome.kind === "waiting") return schedule(reply.outcome.delayMs + 1000);
    // One renamed file per pass: go on while usage.jsonl grew past the size meanwhile.
    if (enabled && large()) schedule(startDelayMs);
  };

  if (split() || (options.settings().enabled && large())) schedule(startDelayMs);

  return {
    noteAppend() {
      if (timer || running || stopped) return;
      const { enabled, maxBytes } = options.settings();
      if ((enabled || (maxBytes !== undefined && split())) && large()) schedule(startDelayMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      // Safe at any point: the next run continues from the files that are there.
      worker?.stop();
    },
    async drain() { await running; },
  };
}
