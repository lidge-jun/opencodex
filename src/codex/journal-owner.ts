import { holderPidMayBeAlive, observeRecordedHolder, type ProcessHolderIo } from "../lib/process-holder.mjs";

export type JournalOwner =
  /** `startTime` and `ownerScope`: the owner's identity (src/lib/process-holder.mjs); absent in older journals. */
  | { kind: "process"; pid: number; startTime?: string; ownerScope?: object }
  | { kind: "client"; apiKeyId: string };

/**
 * Only an invalid or unused PID or a confirmed identity mismatch rules out a live owner.
 * Treat EPERM and other probe failures as potentially live.
 */
export function journalProcessOwnerMayBeLive(owner: Extract<JournalOwner, { kind: "process" }>, holderIo?: ProcessHolderIo): boolean {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.ownerScope === undefined) return holderPidMayBeAlive(owner.pid, holderIo);
  return observeRecordedHolder(owner, holderIo) !== "gone";
}

/** A journal's process owner with its identity fields, when they are well formed. */
export function journalProcessOwner(owner: unknown): Extract<JournalOwner, { kind: "process" }> | null {
  if (!owner || typeof owner !== "object") return null;
  const view = owner as Record<string, unknown>;
  if (view.kind !== "process" || typeof view.pid !== "number" || !Number.isSafeInteger(view.pid) || view.pid <= 0) return null;
  const startTime = typeof view.startTime === "string" && view.startTime.length <= 80 ? view.startTime : undefined;
  const scope = view.ownerScope;
  const ownerScope = scope && typeof scope === "object" && !Array.isArray(scope) ? scope : undefined;
  return { kind: "process", pid: view.pid, ...(startTime ? { startTime } : {}), ...(ownerScope ? { ownerScope } : {}) };
}
