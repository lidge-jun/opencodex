import { join } from "node:path";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "./connection";
import {
  claimMirrorOutboxOnDb,
  enqueueMirrorWriteOnDb,
  getActiveMirrorOutboxOnDb,
  listActiveMirrorOutboxOnDb,
  markOutboxDoneIfMatchingOnDb,
  type OcxOutboxRow,
} from "./outbox";
import {
  ensurePrivateDir,
  ocxDbConflictsDirForHome,
  readFileSnapshotIfPresent,
  validateStoreRelPath,
  writePrivateAtomicBytes,
} from "./store-fs";
import {
  assertStoreAllowedInOcxDb,
  getStateDocOnDb,
  getStoreFileOnDb,
  getStoreStateOnDb,
  recordStoreConflictOnDb,
  upsertStoreFileOnDb,
} from "./stores";

let conflictBackupSeq = 0;

export type OcxReconcileConflictPolicy = "db_wins_with_backup" | "halt";

export type OcxReconcileAction =
  | "in_sync"
  | "noop_db_only"
  | "observed_legacy"
  | "recovered_self_interrupted_write"
  | "completed_pending_mirror"
  | "flushed_dirty_mirror"
  | "conflict_backed_up_and_reapplied"
  | "conflict_halted"
  | "restored_missing_mirror"
  | "missing_mirror_no_doc"
  | "superseded_by_newer_write";

export interface OcxReconcileStoreOptions {
  readonly homeDir: string;
  readonly storeId: string;
  readonly relPath: string;
  readonly conflictsDir?: string;
  readonly conflictPolicy?: OcxReconcileConflictPolicy;
  readonly engine?: OcxDbEngine;
  readonly nowUnixMs?: number;
  readonly afterAtomicWriteHook?: (targetPath: string) => void;
}

export interface OcxReconcileResult {
  readonly storeId: string;
  readonly relPath: string;
  readonly action: OcxReconcileAction;
  readonly outboxId: number | null;
  readonly conflictId: number | null;
  readonly conflictBackupPath: string | null;
  readonly committedSha256: string | null;
}

interface ActiveOutboxCtx {
  readonly homeDir: string;
  readonly absolutePath: string;
  readonly normalizedRelPath: string;
  readonly conflictsDir: string;
  readonly conflictsRootDir: string | undefined;
  readonly conflictPolicy: OcxReconcileConflictPolicy;
  readonly engine: OcxDbEngine;
  readonly nowUnixMs: number;
  readonly afterAtomicWriteHook?: (targetPath: string) => void;
}

function makeResult(
  storeId: string,
  relPath: string,
  action: OcxReconcileAction,
  extra: Partial<Pick<OcxReconcileResult, "outboxId" | "conflictId" | "conflictBackupPath" | "committedSha256">> = {},
): OcxReconcileResult {
  return {
    storeId,
    relPath,
    action,
    outboxId: extra.outboxId ?? null,
    conflictId: extra.conflictId ?? null,
    conflictBackupPath: extra.conflictBackupPath ?? null,
    committedSha256: extra.committedSha256 ?? null,
  };
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "store").slice(0, 48);
}

function formatConflictStamp(unixMs: number): string {
  const date = new Date(Math.max(0, unixMs));
  const p = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${p(date.getUTCFullYear(), 4)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}T${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}-${p(date.getUTCMilliseconds(), 3)}Z`;
}

function writeConflictBackup(
  conflictsDir: string,
  rootDir: string | undefined,
  storeId: string,
  bytes: Uint8Array,
  nowUnixMs: number,
): string {
  ensurePrivateDir(conflictsDir, rootDir);
  conflictBackupSeq += 1;
  const stem = `${sanitizeSegment(storeId)}.${formatConflictStamp(nowUnixMs)}.${process.pid}.${conflictBackupSeq}`;
  const backupPath = join(conflictsDir, `${stem}.conflict`);
  writePrivateAtomicBytes(backupPath, bytes, { rootDir });
  return backupPath;
}

function commitMirrorReceipt(
  handle: OcxDbHandle,
  input: {
    readonly storeId: string;
    readonly relPath: string;
    readonly sha256: string;
    readonly byteLen: number;
    readonly mtimeMs: number;
    readonly outboxId: number | null;
    readonly expectedPayloadJson: string | null;
    readonly nowUnixMs: number;
    readonly engine: OcxDbEngine;
  },
): boolean {
  return withWriteTransaction(handle, db => {
    if (input.outboxId !== null && input.expectedPayloadJson !== null) {
      if (!markOutboxDoneIfMatchingOnDb(db, input.outboxId, input.expectedPayloadJson, input.nowUnixMs)) {
        return false;
      }
    }
    upsertStoreFileOnDb(db, {
      storeId: input.storeId,
      relPath: input.relPath,
      sha256: input.sha256,
      byteLen: input.byteLen,
      mtimeMs: input.mtimeMs,
      observedAtMs: input.nowUnixMs,
    });
    db.query(
      `UPDATE store_state
       SET legacy_sha256 = ?1, updated_at_ms = ?2, updated_by_engine = ?3
       WHERE store_id = ?4`,
    ).run(input.sha256, input.nowUnixMs, input.engine, input.storeId);
    return true;
  });
}

function isSelfAuthoredDiskDigest(
  diskSha: string,
  baseSha: string | null,
  priorPendingDigests?: readonly string[],
): boolean {
  return (baseSha !== null && diskSha === baseSha) || (priorPendingDigests?.includes(diskSha) ?? false);
}

function writeAndCommitOutbox(
  handle: OcxDbHandle,
  claimed: OcxOutboxRow,
  ctx: ActiveOutboxCtx,
  successAction: OcxReconcileAction,
  extra: { readonly conflictId?: number | null; readonly conflictBackupPath?: string | null } = {},
): OcxReconcileResult {
  const written = writePrivateAtomicBytes(ctx.absolutePath, claimed.payload.pending_body, {
    rootDir: ctx.homeDir,
    afterRenameHook: ctx.afterAtomicWriteHook,
  });
  const committed = commitMirrorReceipt(handle, {
    storeId: claimed.payload.store_id,
    relPath: ctx.normalizedRelPath,
    sha256: written.sha256,
    byteLen: written.byteLen,
    mtimeMs: written.mtimeMs,
    outboxId: claimed.id,
    expectedPayloadJson: claimed.payloadJson,
    nowUnixMs: ctx.nowUnixMs,
    engine: ctx.engine,
  });
  return makeResult(
    claimed.payload.store_id,
    ctx.normalizedRelPath,
    committed ? successAction : "superseded_by_newer_write",
    {
      outboxId: claimed.id,
      conflictId: extra.conflictId ?? null,
      conflictBackupPath: extra.conflictBackupPath ?? null,
      committedSha256: committed ? written.sha256 : null,
    },
  );
}

function reconcileActiveOutbox(
  handle: OcxDbHandle,
  outbox: OcxOutboxRow,
  ctx: ActiveOutboxCtx,
): OcxReconcileResult {
  const claimed = withWriteTransaction(handle, db => claimMirrorOutboxOnDb(db, outbox.id, ctx.nowUnixMs));
  if (!claimed) {
    return makeResult(outbox.payload.store_id, ctx.normalizedRelPath, "superseded_by_newer_write");
  }
  const { payload } = claimed;
  const disk = readFileSnapshotIfPresent(ctx.absolutePath, ctx.homeDir);

  if (payload.dirty) {
    return writeAndCommitOutbox(handle, claimed, ctx, "flushed_dirty_mirror");
  }

  // Self-interrupted mirror write: rename landed before DB commit; finalize without conflict or loop.
  if (disk && disk.sha256 === payload.pending_sha256) {
    const committed = commitMirrorReceipt(handle, {
      storeId: payload.store_id,
      relPath: ctx.normalizedRelPath,
      sha256: disk.sha256,
      byteLen: disk.byteLen,
      mtimeMs: disk.mtimeMs,
      outboxId: claimed.id,
      expectedPayloadJson: claimed.payloadJson,
      nowUnixMs: ctx.nowUnixMs,
      engine: ctx.engine,
    });
    return makeResult(
      payload.store_id,
      ctx.normalizedRelPath,
      committed ? "recovered_self_interrupted_write" : "superseded_by_newer_write",
      { outboxId: claimed.id, committedSha256: committed ? disk.sha256 : null },
    );
  }

  if (!disk || isSelfAuthoredDiskDigest(disk.sha256, payload.base_sha256, payload.prior_pending_sha256s)) {
    return writeAndCommitOutbox(handle, claimed, ctx, "completed_pending_mirror");
  }

  const backupPath = writeConflictBackup(ctx.conflictsDir, ctx.conflictsRootDir, payload.store_id, disk.bytes, ctx.nowUnixMs);
  const conflictId = withWriteTransaction(handle, db =>
    recordStoreConflictOnDb(db, {
      storeId: payload.store_id,
      entityKey: ctx.normalizedRelPath,
      conflictKind: "external_edit_during_mirror",
      expectedGeneration: payload.generation,
      localSha256: payload.pending_sha256,
      remoteSha256: disk.sha256,
      detail: { base_sha256: payload.base_sha256, conflict_backup_path: backupPath, outbox_id: claimed.id },
      detectedAtMs: ctx.nowUnixMs,
    }),
  );

  if (ctx.conflictPolicy === "halt") {
    return makeResult(payload.store_id, ctx.normalizedRelPath, "conflict_halted", {
      outboxId: claimed.id,
      conflictId,
      conflictBackupPath: backupPath,
    });
  }

  return writeAndCommitOutbox(handle, claimed, ctx, "conflict_backed_up_and_reapplied", {
    conflictId,
    conflictBackupPath: backupPath,
  });
}

export function reconcileStore(
  handle: OcxDbHandle,
  options: OcxReconcileStoreOptions,
): OcxReconcileResult {
  assertStoreAllowedInOcxDb(options.storeId);
  const { normalizedRelPath, absolutePath } = validateStoreRelPath(options.homeDir, options.relPath);
  const conflictsDir = options.conflictsDir ?? ocxDbConflictsDirForHome(options.homeDir);
  const ctx: ActiveOutboxCtx = {
    homeDir: options.homeDir,
    absolutePath,
    normalizedRelPath,
    conflictsDir,
    conflictsRootDir: options.conflictsDir === undefined ? options.homeDir : undefined,
    conflictPolicy: options.conflictPolicy ?? "db_wins_with_backup",
    engine: options.engine ?? "ts",
    nowUnixMs: options.nowUnixMs ?? Date.now(),
    afterAtomicWriteHook: options.afterAtomicWriteHook,
  };

  const state = getStoreStateOnDb(handle.db, options.storeId);
  const phase = state?.phase ?? "legacy";
  if (phase === "db_only") {
    return makeResult(options.storeId, normalizedRelPath, "noop_db_only");
  }

  const activeOutbox = getActiveMirrorOutboxOnDb(handle.db, options.storeId, normalizedRelPath);
  if (activeOutbox && phase === "db") {
    return reconcileActiveOutbox(handle, activeOutbox, ctx);
  }

  const disk = readFileSnapshotIfPresent(absolutePath, options.homeDir);
  if (phase === "legacy" || phase === "shadow") {
    if (disk) {
      commitMirrorReceipt(handle, {
        storeId: options.storeId,
        relPath: normalizedRelPath,
        sha256: disk.sha256,
        byteLen: disk.byteLen,
        mtimeMs: disk.mtimeMs,
        outboxId: null,
        expectedPayloadJson: null,
        nowUnixMs: ctx.nowUnixMs,
        engine: ctx.engine,
      });
    }
    return makeResult(options.storeId, normalizedRelPath, "observed_legacy", { committedSha256: disk?.sha256 ?? null });
  }

  const recordedFile = getStoreFileOnDb(handle.db, options.storeId, normalizedRelPath);
  const doc = getStateDocOnDb(handle.db, options.storeId, normalizedRelPath);
  const expectedSha = recordedFile?.sha256 ?? state?.legacySha256 ?? state?.sqliteSha256 ?? null;

  if (disk && expectedSha !== null && disk.sha256 === expectedSha) {
    if (!doc || disk.sha256 === doc.contentSha256) {
      return makeResult(options.storeId, normalizedRelPath, "in_sync", { committedSha256: disk.sha256 });
    }
    const enqueued = withWriteTransaction(handle, db =>
      enqueueMirrorWriteOnDb(db, {
        storeId: options.storeId,
        relPath: normalizedRelPath,
        pendingBody: doc.payloadJson,
        dirty: false,
        reason: "catchup_unmirrored_doc",
        engine: ctx.engine,
        nowUnixMs: ctx.nowUnixMs,
        persistStateDoc: false,
      }),
    );
    return reconcileActiveOutbox(handle, enqueued, ctx);
  }

  if (!disk) {
    if (!doc) return makeResult(options.storeId, normalizedRelPath, "missing_mirror_no_doc");
    const enqueued = withWriteTransaction(handle, db =>
      enqueueMirrorWriteOnDb(db, {
        storeId: options.storeId,
        relPath: normalizedRelPath,
        pendingBody: doc.payloadJson,
        dirty: false,
        reason: "restore_missing_mirror",
        engine: ctx.engine,
        nowUnixMs: ctx.nowUnixMs,
        persistStateDoc: false,
      }),
    );
    const completed = reconcileActiveOutbox(handle, enqueued, ctx);
    return completed.action === "superseded_by_newer_write"
      ? completed
      : { ...completed, action: "restored_missing_mirror" };
  }

  const backupPath = writeConflictBackup(conflictsDir, ctx.conflictsRootDir, options.storeId, disk.bytes, ctx.nowUnixMs);
  const conflictId = withWriteTransaction(handle, db =>
    recordStoreConflictOnDb(db, {
      storeId: options.storeId,
      entityKey: normalizedRelPath,
      conflictKind: "external_edit",
      expectedGeneration: state?.generation ?? null,
      localSha256: doc?.contentSha256 ?? expectedSha,
      remoteSha256: disk.sha256,
      detail: { conflict_backup_path: backupPath, expected_sha256: expectedSha },
      detectedAtMs: ctx.nowUnixMs,
    }),
  );

  if (ctx.conflictPolicy === "halt" || !doc) {
    return makeResult(options.storeId, normalizedRelPath, "conflict_halted", {
      conflictId,
      conflictBackupPath: backupPath,
    });
  }

  const written = writePrivateAtomicBytes(absolutePath, doc.payloadJson, {
    rootDir: options.homeDir,
    afterRenameHook: options.afterAtomicWriteHook,
  });
  commitMirrorReceipt(handle, {
    storeId: options.storeId,
    relPath: normalizedRelPath,
    sha256: written.sha256,
    byteLen: written.byteLen,
    mtimeMs: written.mtimeMs,
    outboxId: null,
    expectedPayloadJson: null,
    nowUnixMs: ctx.nowUnixMs,
    engine: ctx.engine,
  });
  return makeResult(options.storeId, normalizedRelPath, "conflict_backed_up_and_reapplied", {
    conflictId,
    conflictBackupPath: backupPath,
    committedSha256: written.sha256,
  });
}

export function flushMirrorOutbox(
  handle: OcxDbHandle,
  options: {
    readonly homeDir: string;
    readonly storeId?: string;
    readonly conflictsDir?: string;
    readonly conflictPolicy?: OcxReconcileConflictPolicy;
    readonly engine?: OcxDbEngine;
    readonly nowUnixMs?: number;
    readonly afterAtomicWriteHook?: (targetPath: string) => void;
  },
): OcxReconcileResult[] {
  const entries = listActiveMirrorOutboxOnDb(handle.db, options.storeId);
  return entries.map(entry =>
    reconcileStore(handle, {
      homeDir: options.homeDir,
      storeId: entry.payload.store_id,
      relPath: entry.payload.rel_path,
      conflictsDir: options.conflictsDir,
      conflictPolicy: options.conflictPolicy,
      engine: options.engine,
      nowUnixMs: options.nowUnixMs,
      afterAtomicWriteHook: options.afterAtomicWriteHook,
    }),
  );
}
