import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { CodexHistoryIntegrityError } from "./history-rollout-file";
import { atomicWriteFile, getConfigDir } from "../config";
import {
  codexHistoryBackupId,
  legacyCodexHistoryBackupId,
  validateCodexHistoryBackupManifest,
  type CodexHistoryBackupManifest,
} from "./history-manifest";

// Resolve at call time so the Worker and caller address the same manifest.
export function historyBackupPathFor(stateDbPath: string): string {
  return join(getConfigDir(), `codex-history-backup-${codexHistoryBackupId(stateDbPath)}.json`);
}

// Older names include the Win32 extended-length prefix.
export function legacyHistoryBackupPathFor(stateDbPath: string): string {
  return join(getConfigDir(), `codex-history-backup-${legacyCodexHistoryBackupId(stateDbPath)}.json`);
}

// Prefer the canonical manifest on conflict and leave the legacy file untouched.
export function resolveExistingHistoryBackupPath(
  stateDbPath: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const canonical = historyBackupPathFor(stateDbPath);
  if (exists(canonical)) return canonical;
  const legacy = legacyHistoryBackupPathFor(stateDbPath);
  return legacy !== canonical && exists(legacy) ? legacy : canonical;
}

export type CodexHistoryFailureReason = "busy" | "permission" | "integrity";

export function classifyRecoverableHistoryError(error: unknown): CodexHistoryFailureReason | null {
  const code = typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code) : "";
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (code === "SQLITE_BUSY"
    || code === "SQLITE_LOCKED"
    || code === "EBUSY"
    || message.includes("database is locked")
    || message.includes("database is busy")
    || message.includes("resource busy")) return "busy";
  if (code === "EPERM"
    || code === "EACCES"
    || message.includes("operation not permitted")
    || message.includes("permission denied")) return "permission";
  return null;
}

export interface ThreadRow {
  id: string;
  rollout_path: string;
  model_provider: string;
  source: string;
  has_user_event: number;
}

export interface HistoryRowSnapshot extends ThreadRow {
  first_user_message: string | null;
}

export function hasFirstUserMessage(value: string | null): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

type StrictBackupInspection =
  | { readonly kind: "known"; readonly present: boolean; readonly entries: number; readonly fingerprint: string }
  | { readonly kind: "unknown"; readonly present: boolean; readonly reason: "manifest-read" | "manifest-schema" | "manifest-foreign";
      readonly failureReason?: "busy" | "permission" };

type StrictBackupRead =
  | {
      readonly kind: "known";
      readonly present: boolean;
      readonly manifest: CodexHistoryBackupManifest;
      readonly fingerprint: string;
    }
  | {
      readonly kind: "unknown";
      readonly present: true;
      readonly reason: "manifest-read" | "manifest-schema" | "manifest-foreign";
      readonly failureReason?: "busy" | "permission";
    };

export function readBackupStrict(path: string, stateDbPath: string): StrictBackupRead {
  let pathStat: ReturnType<typeof lstatSync>;
  try {
    pathStat = lstatSync(path);
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code !== "ENOENT") {
      const failureReason = classifyRecoverableHistoryError(error);
      return {
        kind: "unknown",
        present: true,
        reason: "manifest-read",
        ...(failureReason === "busy" || failureReason === "permission" ? { failureReason } : {}),
      };
    }
    return {
      kind: "known",
      present: false,
      // New manifests carry the snapshot and relabel fields, so they are v2. v1 stays
      // readable: an entry written before those fields existed falls back to the
      // current-row reading, which is the behaviour it was written under.
      manifest: { version: 2, stateDbPath, entries: {} },
      fingerprint: "absent",
    };
  }
  if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
    return { kind: "unknown", present: true, reason: "manifest-read" };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const failureReason = classifyRecoverableHistoryError(error);
    return {
      kind: "unknown",
      present: true,
      reason: "manifest-read",
      ...(failureReason === "busy" || failureReason === "permission" ? { failureReason } : {}),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "unknown", present: true, reason: "manifest-read" };
  }
  const validated = validateCodexHistoryBackupManifest(parsed, stateDbPath);
  if (!validated.ok) {
    return {
      kind: "unknown",
      present: true,
      reason: validated.reason === "foreign-database" ? "manifest-foreign" : "manifest-schema",
    };
  }
  return {
    kind: "known",
    present: true,
    manifest: validated.manifest,
    fingerprint: createHash("sha256").update(raw).digest("hex"),
  };
}

export function inspectBackupForNoop(path: string, stateDbPath: string): StrictBackupInspection {
  const read = readBackupStrict(path, stateDbPath);
  return read.kind === "unknown"
    ? read
    : {
        kind: "known",
        present: read.present,
        entries: Object.keys(read.manifest.entries).length,
        fingerprint: read.fingerprint,
      };
}

export function readBackup(path: string, stateDbPath: string): Extract<StrictBackupRead, { kind: "known" }> {
  const read = readBackupStrict(path, stateDbPath);
  if (read.kind === "unknown") {
    if (read.failureReason) {
      throw Object.assign(
        new Error(read.failureReason === "busy" ? "history backup is busy" : "history backup permission denied"),
        { code: read.failureReason === "busy" ? "EBUSY" : "EACCES" },
      );
    }
    throw new CodexHistoryIntegrityError(`history_backup_${read.reason.replaceAll("-", "_")}`);
  }
  return read;
}

export function consumeBackupIfUnchanged(path: string, stateDbPath: string, expectedFingerprint: string): void {
  const current = readBackupStrict(path, stateDbPath);
  if (current.kind !== "known"
    || !current.present
    || current.fingerprint !== expectedFingerprint) {
    throw new CodexHistoryIntegrityError("history_backup_changed_during_restore");
  }
  unlinkSync(path);
}

export function writeBackup(path: string, manifest: CodexHistoryBackupManifest, stateDbPath?: string): void {
  if (Object.keys(manifest.entries).length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFile(path, JSON.stringify({ ...manifest, stateDbPath: manifest.stateDbPath ?? stateDbPath }, null, 2) + "\n");
}

export function rememberOriginal(manifest: CodexHistoryBackupManifest, row: HistoryRowSnapshot): void {
  const existing = manifest.entries[row.id];
  if (existing) {
    // A surviving entry means a previous route/restore cycle did not consume its manifest.
    const previousRelabel = existing.relabel;
    const previousHadFirstUserMessage = existing.hadFirstUserMessage;
    existing.relabel = "pending";
    existing.hadFirstUserMessage = hasFirstUserMessage(row.first_user_message);
    // Legacy recovery can recreate the original tuple while keeping our event flag.
    // Only refresh that baseline when the previous relabel cannot explain the change.
    const atOriginalTuple = row.model_provider === existing.modelProvider
      && row.source === existing.source;
    const observedEvent: 0 | 1 = Number(row.has_user_event) === 1 ? 1 : 0;
    if (observedEvent !== existing.hasUserEvent) {
      const reverseDrift = observedEvent === 0;
      const execOrigin = existing.modelProvider !== "openai";
      const priorRouteWroteZero = previousHadFirstUserMessage === false;
      const decidable = !reverseDrift
        && atOriginalTuple
        && (execOrigin || previousRelabel === "none" || priorRouteWroteZero);
      if (!decidable) {
        throw new CodexHistoryIntegrityError("history_apply_ambiguous_reroute");
      }
      existing.hasUserEvent = observedEvent;
    }
    manifest.version = 2;
    return;
  }
  manifest.version = 2;
  manifest.entries[row.id] = {
    id: row.id,
    rolloutPath: row.rollout_path,
    modelProvider: row.model_provider,
    source: row.source,
    hasUserEvent: Number(row.has_user_event) === 1 ? 1 : 0,
    // Emptiness only, never the text: the manifest is a file on disk and the message is
    // user content. Routing derives the post-image event flag from the message as it was
    // HERE, so a restore that re-reads the current message would mistake later user
    // activity for OpenCodex's own write.
    hadFirstUserMessage: hasFirstUserMessage(row.first_user_message),
    // The routing write has not happened yet. Resolved to "committed" after it lands, or
    // left pending if the process dies between the two - in which case the observed row
    // is what decides.
    relabel: "pending",
  };
}
