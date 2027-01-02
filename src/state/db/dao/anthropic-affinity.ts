import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  deleteAllStateDocsOnDb,
  deleteStateDocOnDb,
  deleteStateDocsByPrefixOnDb,
  isHex64,
  isPlainObject,
  listStateDocs,
  listStateDocsOnDb,
  normalizeTimestampMs,
  readStateDoc,
  readStateDocOnDb,
  upsertStateDocOnDb,
} from "./doc-codec";

export const ANTHROPIC_AFFINITY_STORE_ID = "anthropic-affinity";
export const ANTHROPIC_AFFINITY_TTL_MS = 24 * 60 * 60_000;
export const ANTHROPIC_AFFINITY_MAX_ENTRIES = 2000;

const ANTHROPIC_INSTANCE_PREFIX = "inst:";

export interface AnthropicAffinityRow {
  readonly sessionDigest: string;
  readonly accountId: string;
  readonly loginFence: string;
  readonly lastUsedAtMs: number;
}

export interface AnthropicAffinityWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

function sha256Domain(domain: string, value: string): string {
  return createHash("sha256").update(`${domain}\0${value}`).digest("hex");
}

export function deriveAnthropicInstanceDigest(instanceId: string): string {
  return sha256Domain("opencodex/anthropic-affinity/instance/v1", instanceId);
}

export function deriveAnthropicSessionDigest(instanceId: string, normalizedKey: string): string {
  return normalizedKey ? sha256Domain(`opencodex/anthropic-affinity/session/v1/${instanceId}`, normalizedKey) : "";
}

export function deriveAnthropicLoginFence(loginId: string): string {
  return sha256Domain("opencodex/anthropic-affinity/login/v1", loginId);
}

function anthropicDocPrefix(instanceId: string): string {
  return `${ANTHROPIC_INSTANCE_PREFIX}${deriveAnthropicInstanceDigest(instanceId)}\0`;
}

function anthropicDocKey(instanceId: string, sessionDigest: string): string {
  return `${anthropicDocPrefix(instanceId)}${sessionDigest}`;
}

function isAnthropicRowValid(
  row: AnthropicAffinityRow,
  activeFences: ReadonlyMap<string, string | undefined>,
  nowMs: number,
): boolean {
  if (!isHex64(row.sessionDigest) || !isHex64(row.loginFence) || !row.accountId || row.accountId.length > 512) {
    return false;
  }
  if (row.lastUsedAtMs > nowMs || nowMs - row.lastUsedAtMs > ANTHROPIC_AFFINITY_TTL_MS) return false;
  const expectedFence = activeFences.get(row.accountId);
  return expectedFence !== undefined && expectedFence === row.loginFence;
}

function trimAnthropicInstanceOnDb(db: Database, instanceId: string): number {
  const docs = listStateDocsOnDb<AnthropicAffinityRow>(db, ANTHROPIC_AFFINITY_STORE_ID, anthropicDocPrefix(instanceId));
  if (docs.length <= ANTHROPIC_AFFINITY_MAX_ENTRIES) return 0;
  docs.sort((a, b) => b.payload.lastUsedAtMs - a.payload.lastUsedAtMs || a.docKey.localeCompare(b.docKey));
  let trimmed = 0;
  for (const victim of docs.slice(ANTHROPIC_AFFINITY_MAX_ENTRIES)) {
    trimmed += deleteStateDocOnDb(db, ANTHROPIC_AFFINITY_STORE_ID, victim.docKey);
  }
  return trimmed;
}

export function setAnthropicAffinityBinding(
  handle: OcxDbHandle,
  instanceId: string,
  entry: AnthropicAffinityRow,
  options: AnthropicAffinityWriteOptions = {},
): boolean {
  if (!instanceId || !isHex64(entry.sessionDigest) || !isHex64(entry.loginFence) || !entry.accountId || entry.accountId.length > 512) {
    return false;
  }
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  const lastUsedAtMs = normalizeTimestampMs(entry.lastUsedAtMs, "lastUsedAtMs");
  if (lastUsedAtMs > nowMs || nowMs - lastUsedAtMs > ANTHROPIC_AFFINITY_TTL_MS) return false;
  const row: AnthropicAffinityRow = {
    sessionDigest: entry.sessionDigest,
    accountId: entry.accountId,
    loginFence: entry.loginFence,
    lastUsedAtMs,
  };
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ANTHROPIC_AFFINITY_STORE_ID,
      docKey: anthropicDocKey(instanceId, row.sessionDigest),
      payload: row,
      updatedAtMs: nowMs,
      engine,
    });
    trimAnthropicInstanceOnDb(db, instanceId);
  });
  return true;
}

export function getAnthropicAffinityBinding(
  handle: OcxDbHandle,
  instanceId: string,
  sessionDigest: string,
  activeFences: ReadonlyMap<string, string | undefined>,
  nowMs = Date.now(),
): AnthropicAffinityRow | null {
  if (!instanceId || !isHex64(sessionDigest)) return null;
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  const docKey = anthropicDocKey(instanceId, sessionDigest);
  const row = readStateDoc<AnthropicAffinityRow>(handle, ANTHROPIC_AFFINITY_STORE_ID, docKey)?.payload;
  if (!row) return null;
  if (!isAnthropicRowValid(row, activeFences, cutoff)) {
    if (!handle.readOnly) {
      withWriteTransaction(handle, db => deleteStateDocOnDb(db, ANTHROPIC_AFFINITY_STORE_ID, docKey));
    }
    return null;
  }
  return row;
}

export function listAnthropicAffinityBindings(
  handle: OcxDbHandle,
  instanceId: string,
  activeFences: ReadonlyMap<string, string | undefined>,
  nowMs = Date.now(),
): AnthropicAffinityRow[] {
  if (!instanceId) return [];
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  return listStateDocs<AnthropicAffinityRow>(handle, ANTHROPIC_AFFINITY_STORE_ID, anthropicDocPrefix(instanceId))
    .map(doc => doc.payload)
    .filter(row => isAnthropicRowValid(row, activeFences, cutoff));
}

export function invalidateAnthropicAffinityInstance(
  handle: OcxDbHandle,
  instanceId: string,
  activeFences: ReadonlyMap<string, string | undefined>,
  options: { readonly nowMs?: number; readonly keepAccount?: (accountId: string) => boolean } = {},
): number {
  if (!instanceId) return 0;
  const cutoff = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const keepAccount = options.keepAccount ?? (() => true);
  return withWriteTransaction(handle, db => {
    const docs = listStateDocsOnDb<AnthropicAffinityRow>(db, ANTHROPIC_AFFINITY_STORE_ID, anthropicDocPrefix(instanceId));
    let removed = 0;
    for (const doc of docs) {
      if (!isAnthropicRowValid(doc.payload, activeFences, cutoff) || !keepAccount(doc.payload.accountId)) {
        removed += deleteStateDocOnDb(db, ANTHROPIC_AFFINITY_STORE_ID, doc.docKey);
      }
    }
    return removed;
  });
}

export function clearAnthropicAffinityInstance(handle: OcxDbHandle, instanceId: string): number {
  if (!instanceId) return 0;
  return withWriteTransaction(handle, db =>
    deleteStateDocsByPrefixOnDb(db, ANTHROPIC_AFFINITY_STORE_ID, anthropicDocPrefix(instanceId)),
  );
}

export function importLegacyAnthropicAffinityJson(
  handle: OcxDbHandle,
  instanceId: string,
  rawJson: string,
  activeFences: ReadonlyMap<string, string | undefined>,
  options: AnthropicAffinityWriteOptions = {},
): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return 0;
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) return 0;
  const entries = parsed.entries as unknown[];
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    let imported = 0;
    for (const item of entries) {
      if (!isPlainObject(item) || typeof item.lastUsedAt !== "number" || !Number.isFinite(item.lastUsedAt)) {
        continue;
      }
      const row: AnthropicAffinityRow = {
        sessionDigest: String(item.sessionDigest ?? ""),
        accountId: String(item.accountId ?? ""),
        loginFence: String(item.loginFence ?? ""),
        lastUsedAtMs: normalizeTimestampMs(item.lastUsedAt, "lastUsedAt"),
      };
      if (!isAnthropicRowValid(row, activeFences, nowMs)) continue;
      const docKey = anthropicDocKey(instanceId, row.sessionDigest);
      const prior = readStateDocOnDb<AnthropicAffinityRow>(db, ANTHROPIC_AFFINITY_STORE_ID, docKey)?.payload;
      if (prior && prior.lastUsedAtMs >= row.lastUsedAtMs) continue;
      upsertStateDocOnDb(db, {
        storeId: ANTHROPIC_AFFINITY_STORE_ID,
        docKey,
        payload: row,
        updatedAtMs: nowMs,
        engine,
      });
      imported += 1;
    }
    trimAnthropicInstanceOnDb(db, instanceId);
    return imported;
  });
}

export function exportLegacyAnthropicAffinityJson(
  handle: OcxDbHandle,
  instanceId: string,
  nowMs = Date.now(),
): string {
  const cutoff = normalizeTimestampMs(nowMs, "nowMs");
  const entries = listStateDocs<AnthropicAffinityRow>(handle, ANTHROPIC_AFFINITY_STORE_ID, anthropicDocPrefix(instanceId))
    .map(doc => doc.payload)
    .filter(row => row.lastUsedAtMs <= cutoff && cutoff - row.lastUsedAtMs <= ANTHROPIC_AFFINITY_TTL_MS)
    .map(row => ({
      sessionDigest: row.sessionDigest,
      accountId: row.accountId,
      lastUsedAt: row.lastUsedAtMs,
      loginFence: row.loginFence,
    }));
  return JSON.stringify({ version: 1, entries });
}

export function deleteAllAnthropicAffinities(handle: OcxDbHandle): number {
  return withWriteTransaction(handle, db => deleteAllStateDocsOnDb(db, ANTHROPIC_AFFINITY_STORE_ID));
}
