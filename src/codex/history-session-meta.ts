import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import type { FileIdentity } from "../lib/file-identity";
import { parseSessionMetaLine, type ParsedSessionMeta } from "./history-rollout-read";
import {
  assertHistoryDescriptorIdentity,
  assertLegacyHistoryRecord,
  assertLegacyHistoryWritable,
  CodexHistoryIntegrityError,
  hasLegacyRolloutFile,
  noteHistoryAppend,
  patchFirstLineProviderInPlace,
  type FirstLineProviderResult,
} from "./history-rollout-file";

let beforeStrictHistoryRolloutAppendForTests: (() => void) | undefined;
let afterStrictHistoryRolloutAppendForTests: (() => void) | undefined;

/** Test seam: models a same-file append after strict snapshot validation but before our append. */
export function setBeforeStrictHistoryRolloutAppendForTests(hook: (() => void) | undefined): void {
  beforeStrictHistoryRolloutAppendForTests = hook;
}

/** Test seam: models a write/finalization failure after the strict append reached disk. */
export function setAfterStrictHistoryRolloutAppendForTests(hook: (() => void) | undefined): void {
  afterStrictHistoryRolloutAppendForTests = hook;
}

// Append one JSONL line to a rollout using an O_APPEND handle, exactly like the Codex app's own
// metadata writer (`append_rollout_item_to_path` in codex-rs `rollout/src/recorder.rs`).
function appendRolloutLine(path: string, line: string): Buffer {
  assertLegacyHistoryRecord(line);
  // No O_CREAT: a disappeared target is not an invitation to recreate history.
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND);
  const buf = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "utf8");
  try {
    assertLegacyHistoryWritable(path, fd);
    noteHistoryAppend("beforeWrite", path);
    assertHistoryDescriptorIdentity(path, fd);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset, null);
    }
    try { fsyncSync(fd); } catch { /* best-effort durability */ }
    noteHistoryAppend("afterWrite", path);
    assertHistoryDescriptorIdentity(path, fd);
  } finally {
    closeSync(fd);
  }
  return buf;
}

export function normalizedSessionMetaTuple(meta: ParsedSessionMeta): { provider: string; source: string } {
  const payload = meta.record.payload;
  return {
    provider: typeof payload.model_provider === "string" && payload.model_provider
      ? payload.model_provider
      : "openai",
    source: typeof payload.source === "string" && payload.source ? payload.source : "cli",
  };
}

/**
 * Find the LAST `session_meta` line in a rollout, mirroring the app's last-writer-wins fold
 * (codex-rs `apply_session_meta_from_item`). We base our patch on the most recent metadata so we
 * never resurrect a stale provider that a later app-written `session_meta` already changed.
 */
export function readLatestSessionMeta(path: string): ParsedSessionMeta | null {
  const raw = readFileSync(path, "utf8");
  return readLatestSessionMetaFromText(raw);
}

export function readLatestSessionMetaForId(path: string, expectedId: string): ParsedSessionMeta | null {
  const raw = readFileSync(path, "utf8");
  return readLatestSessionMetaForIdFromText(raw, expectedId);
}

function readLatestSessionMetaFromText(raw: string): ParsedSessionMeta | null {
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (!line.includes("\"session_meta\"")) continue;
    const meta = parseSessionMetaLine(line);
    if (meta) return meta;
  }
  return null;
}

function readLatestSessionMetaForIdFromText(raw: string, expectedId: string): ParsedSessionMeta | null {
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes("\"session_meta\"")) continue;
    const meta = parseSessionMetaLine(line);
    if (meta?.record.payload.id === expectedId) return meta;
  }
  return null;
}

function compensateConcurrentSessionMetaAppend(
  path: string,
  expectedId: string,
  appended: Buffer,
  minimumOffset: number,
): void {
  try {
    const raw = readFileSync(path);
    const ownOffset = raw.lastIndexOf(appended);
    if (ownOffset < minimumOffset) return;
    const withoutOwnAppend = Buffer.concat([
      raw.subarray(0, ownOffset),
      raw.subarray(ownOffset + appended.length),
    ]).toString("utf8");
    const prior = readLatestSessionMetaForIdFromText(withoutOwnAppend, expectedId);
    if (prior) appendRolloutLine(path, JSON.stringify(prior.record));
  } catch {
    // The caller reports an integrity conflict and retains the manifest. Compensation is
    // best-effort because a second write failure must not erase the original failure evidence.
  }
}

/**
 * Make a thread's rollout reflect a provider/source change by APPENDING a new `session_meta` line,
 * rather than rewriting line 1. The appended line clones the latest metadata payload (so no field
 * is accidentally reset to empty) and applies only the requested changes. `durableProvider`
 * reports whether line 1 already carried (or was safely patched to) the requested provider.
 */
export interface SessionMetaUpdateResult {
  changed: boolean;
  durableProvider: boolean;
  conflict?: true;
}

function patchProvider(path: string, expectedId: string, provider: string | undefined, identity: FileIdentity): FirstLineProviderResult {
  if (provider === undefined) return "current";
  try {
    return patchFirstLineProviderInPlace(path, expectedId, provider, identity);
  } catch (error) {
    if (error instanceof CodexHistoryIntegrityError) throw error;
    return "unsafe";
  }
}

export function updateSessionMeta(
  path: string,
  expectedId: string,
  patch: { provider?: string; source?: string },
  restore?: {
    fileIdentity: (path: string) => string | null;
    identity: string;
    latestProvider: string;
    latestSource: string;
  },
): SessionMetaUpdateResult {
  if (!hasLegacyRolloutFile(path)) return { changed: false, durableProvider: false };
  const validatedIdentity = lstatSync(path, { bigint: true });
  if (restore && restore.fileIdentity(path) !== restore.identity) {
    return { changed: false, durableProvider: false, conflict: true };
  }

  const latest = readLatestSessionMetaForId(path, expectedId);
  if (!latest) return { changed: false, durableProvider: false };
  const record = latest.record;

  assertLegacyHistoryWritable(path);
  if (Object.hasOwn(record, "ordinal") || record.payload.history_mode === "paginated") {
    throw new CodexHistoryIntegrityError("history_paginated_requires_native_writer");
  }

  const { provider, source } = normalizedSessionMetaTuple(latest);
  if (restore && (provider !== restore.latestProvider || source !== restore.latestSource
    || restore.fileIdentity(path) !== restore.identity)) {
    return { changed: false, durableProvider: false, conflict: true };
  }

  const previousRecord = JSON.stringify(record);
  let changed = false;
  if (patch.provider !== undefined && record.payload.model_provider !== patch.provider) {
    record.payload.model_provider = patch.provider;
    changed = true;
  }
  if (patch.source !== undefined && record.payload.source !== patch.source) {
    record.payload.source = patch.source;
    changed = true;
  }
  if (restore) {
    if (restore.fileIdentity(path) !== restore.identity) {
      return { changed: false, durableProvider: false, conflict: true };
    }

    let appended: Buffer | null = null;
    if (changed) {
      const beforeSize = statSync(path).size;
      beforeStrictHistoryRolloutAppendForTests?.();
      record.timestamp = new Date().toISOString();
      appended = appendRolloutLine(path, JSON.stringify(record));
      afterStrictHistoryRolloutAppendForTests?.();
      let cleanAppend = false;
      try {
        const raw = readFileSync(path);
        cleanAppend = raw.length === beforeSize + appended.length
          && raw.subarray(beforeSize).equals(appended);
      } catch {
        cleanAppend = false;
      }
      if (!cleanAppend) {
        compensateConcurrentSessionMetaAppend(path, expectedId, appended, beforeSize);
        return { changed: true, durableProvider: false, conflict: true };
      }
    }

    const firstLine = patchProvider(path, expectedId, patch.provider, validatedIdentity);
    if (firstLine === "unsafe") {
      // Restore the pre-operation last-writer-wins tuple after an append succeeded but the
      // first-line durability repair failed. The extra lines remain audit evidence; the manifest
      // remains authoritative and the retry cannot mistake this for convergence.
      if (appended) appendRolloutLine(path, previousRecord);
      return {
        changed: changed || restore.fileIdentity(path) !== restore.identity,
        durableProvider: false,
      };
    }
    return {
      changed: changed || firstLine === "patched",
      durableProvider: true,
    };
  }

  // Cover Codex's *other* provider reader: `read_session_meta_line` reads only line 1, and the
  // app clones it when writing later git/memory-mode metadata. Appending alone leaves a stale
  // line-1 provider that the clone would re-append. Exact restore requires this repair before it
  // may update SQLite or consume the only provenance manifest; forward routing remains best-effort.
  const firstLine = patchProvider(path, expectedId, patch.provider, validatedIdentity);

  const firstLineChanged = firstLine === "patched";
  if (!changed) return { changed: firstLineChanged, durableProvider: firstLine !== "unsafe" };

  // Forward/legacy mode remains best-effort. Strict manifest restore uses the CAS-style append
  // branch above so a concurrent same-id provider decision cannot be overwritten.
  record.timestamp = new Date().toISOString();
  appendRolloutLine(path, JSON.stringify(record));
  return { changed: true, durableProvider: firstLine !== "unsafe" };
}
