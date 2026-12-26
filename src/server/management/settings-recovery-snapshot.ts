/**
 * Compaction-recovery revision captured per live config object.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { OcxConfig } from "../../types";

// Each server passes its live config object to every management request. A new
// instance starts with a fresh revision, even if its recovery setting is identical.
type RecoverySnapshot = {
  compactionRecovery: NonNullable<OcxConfig["compactionRecovery"]> | null;
  compactionRecoveryRevision: string;
};
const recoverySnapshots = new WeakMap<OcxConfig, RecoverySnapshot>();

export function recoverySnapshot(config: OcxConfig, written = false): RecoverySnapshot {
  const value = config.compactionRecovery ?? null;
  const previous = recoverySnapshots.get(config);
  if (!written && previous && isDeepStrictEqual(previous.compactionRecovery, value)) return previous;
  const snapshot = { compactionRecovery: structuredClone(value), compactionRecoveryRevision: randomUUID() };
  recoverySnapshots.set(config, snapshot);
  return snapshot;
}
