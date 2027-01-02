import { createHash } from "node:crypto";
import {
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
} from "../../../lib/private-sqlite-path";
import { readSqliteWithoutWriting } from "../../sqlite-version-probe";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  deleteStateDocOnDb,
  isHex64,
  listStateDocsOnDb,
  normalizeDeadlineMs,
  normalizeNonNegativeInt,
  normalizeTimestampMs,
  readStateDoc,
  upsertStateDocOnDb,
} from "./doc-codec";

export const ADVISOR_BUDGET_STORE_ID = "advisor-budget";
export const ADVISOR_BUDGET_WINDOW_MS = 86_400_000;
export const ADVISOR_BUDGET_MAX_TASKS = 512;

const ADVISOR_TASK_PREFIX = "task:";

export interface AdvisorBudgetTaskRow {
  readonly taskDigest: string;
  readonly used: number;
  readonly expiresAtMs: number;
}

export type AdvisorBudgetDaoReservation =
  | { readonly ok: true; readonly used: number; readonly expiresAtMs: number }
  | { readonly ok: false; readonly reason: "exhausted" | "unavailable" };

export function advisorBudgetTaskDigest(task: string): string {
  return createHash("sha256").update(`advisor-budget\0${task}`, "utf8").digest("hex");
}

function advisorDocKey(taskDigest: string): string {
  return `${ADVISOR_TASK_PREFIX}${taskDigest}`;
}

export function reserveAdvisorBudgetDoc(
  handle: OcxDbHandle,
  task: string,
  limit: number,
  nowMs = Date.now(),
  options: { readonly engine?: OcxDbEngine } = {},
): AdvisorBudgetDaoReservation {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    return { ok: false, reason: "unavailable" };
  }
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return { ok: false, reason: "exhausted" };
  }
  const now = normalizeTimestampMs(nowMs, "nowMs");
  const digest = advisorBudgetTaskDigest(task);
  const docKey = advisorDocKey(digest);
  const engine: OcxDbEngine = options.engine ?? "ts";

  try {
    return withWriteTransaction(handle, db => {
      const all = listStateDocsOnDb<AdvisorBudgetTaskRow>(db, ADVISOR_BUDGET_STORE_ID, ADVISOR_TASK_PREFIX);
      let liveCount = 0;
      let existing: AdvisorBudgetTaskRow | undefined;
      for (const doc of all) {
        if (doc.payload.expiresAtMs <= now) {
          deleteStateDocOnDb(db, ADVISOR_BUDGET_STORE_ID, doc.docKey);
          continue;
        }
        liveCount += 1;
        if (doc.docKey === docKey) existing = doc.payload;
      }
      if (existing && existing.used >= limit) {
        return { ok: false, reason: "exhausted" } as const;
      }
      if (!existing && liveCount >= ADVISOR_BUDGET_MAX_TASKS) {
        return { ok: false, reason: "unavailable" } as const;
      }
      // Fixed 24h window from first reservation: incrementing an existing live task never slides expiresAtMs.
      const next: AdvisorBudgetTaskRow = {
        taskDigest: digest,
        used: (existing?.used ?? 0) + 1,
        expiresAtMs: existing ? existing.expiresAtMs : normalizeDeadlineMs(now + ADVISOR_BUDGET_WINDOW_MS, "expiresAtMs"),
      };
      upsertStateDocOnDb(db, {
        storeId: ADVISOR_BUDGET_STORE_ID,
        docKey,
        payload: next,
        updatedAtMs: now,
        engine,
      });
      return { ok: true, used: next.used, expiresAtMs: next.expiresAtMs } as const;
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function isAdvisorBudgetExhaustedDoc(
  handle: OcxDbHandle,
  task: string,
  limit: number,
  nowMs = Date.now(),
): boolean {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) return false;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return true;
  const now = normalizeTimestampMs(nowMs, "nowMs");
  const row = readStateDoc<AdvisorBudgetTaskRow>(handle, ADVISOR_BUDGET_STORE_ID, advisorDocKey(advisorBudgetTaskDigest(task)))?.payload;
  return row !== undefined && row.expiresAtMs > now && row.used >= limit;
}

export function reconcileAdvisorBudgetHighWaterMark(
  handle: OcxDbHandle,
  incomingEntries: readonly AdvisorBudgetTaskRow[],
  nowMs = Date.now(),
  options: { readonly engine?: OcxDbEngine } = {},
): { readonly mergedCount: number; readonly preservedHighWaterMarks: number } {
  const now = normalizeTimestampMs(nowMs, "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    const existingRows = new Map<string, AdvisorBudgetTaskRow>();
    for (const doc of listStateDocsOnDb<AdvisorBudgetTaskRow>(db, ADVISOR_BUDGET_STORE_ID, ADVISOR_TASK_PREFIX)) {
      if (doc.payload.expiresAtMs <= now) {
        deleteStateDocOnDb(db, ADVISOR_BUDGET_STORE_ID, doc.docKey);
      } else {
        existingRows.set(doc.payload.taskDigest, doc.payload);
      }
    }
    let mergedCount = 0;
    let preservedHighWaterMarks = 0;
    for (const entry of incomingEntries) {
      if (!isHex64(entry.taskDigest)) continue;
      const incomingUsed = normalizeNonNegativeInt(entry.used, "entry.used");
      const incomingExpires = normalizeDeadlineMs(entry.expiresAtMs, "entry.expiresAtMs");
      if (incomingUsed <= 0 || incomingExpires <= now) continue;
      const existing = existingRows.get(entry.taskDigest);
      if (!existing && existingRows.size >= ADVISOR_BUDGET_MAX_TASKS) continue;
      const nextUsed = Math.max(existing?.used ?? 0, incomingUsed);
      const nextExpires = Math.max(existing?.expiresAtMs ?? 0, incomingExpires);
      if (existing && (existing.used > incomingUsed || existing.expiresAtMs > incomingExpires)) {
        preservedHighWaterMarks += 1;
      }
      const merged: AdvisorBudgetTaskRow = {
        taskDigest: entry.taskDigest,
        used: nextUsed,
        expiresAtMs: nextExpires,
      };
      existingRows.set(entry.taskDigest, merged);
      upsertStateDocOnDb(db, {
        storeId: ADVISOR_BUDGET_STORE_ID,
        docKey: advisorDocKey(entry.taskDigest),
        payload: merged,
        updatedAtMs: now,
        engine,
      });
      mergedCount += 1;
    }
    return { mergedCount, preservedHighWaterMarks };
  });
}

export function readLegacyAdvisorBudgetSqlite(
  legacySqlitePath: string,
  nowMs = Date.now(),
): AdvisorBudgetTaskRow[] {
  if (!assertPrivateSqliteEntryOrMissing(legacySqlitePath)) return [];
  assertPrivateSqliteSidecars(legacySqlitePath);
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return readSqliteWithoutWriting(legacySqlitePath, db => {
    const hasTasks = db
      .query<{ found: number }, []>("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'tasks' LIMIT 1")
      .get();
    if (!hasTasks) return [];
    return db
      .query<{ task: string; used: number; expires: number }, [number]>(
        "SELECT task, used, expires FROM tasks WHERE expires > ?1",
      )
      .all(cutoff)
      .filter(r => isHex64(r.task) && Number.isSafeInteger(r.used) && r.used > 0 && Number.isFinite(r.expires))
      .map(r => ({
        taskDigest: r.task,
        used: r.used,
        expiresAtMs: normalizeDeadlineMs(r.expires, "expires"),
      }));
  });
}
