import type { StoredResponseState } from "../state";
import type { ResponseSpillWriteStatus, ResponseSpillWriteFailureCode, ResponseSpillWriteFailureOrigin } from "./spill-failure";

/** Keep the serialized estimate for spill admission. Charge only the individual
 * strings that need two-byte storage, never their ASCII siblings. */
export function residentEntryBytes(value: unknown): { sizeBytes: number; serializedBytes: number } | null {
  try {
    let extra = 0;
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string" && /[^\x00-\xff]/.test(item)) {
        extra += Math.max(0, item.length * 2 - Buffer.byteLength(item, "utf8"));
      }
      return item;
    });
    if (json === undefined) return null;
    const serializedBytes = Buffer.byteLength(json, "utf8");
    return { sizeBytes: serializedBytes + extra, serializedBytes };
  } catch {
    return null;
  }
}

export interface ResponseStateMetrics {
  count: number;
  residentCount: number;
  spillStubCount: number;
  tombstoneCount: number;
  totalBytes: number;
  spillPayloadBytes: number;
  largestBytes: number;
  oldestAgeMs: number;
  spillWrites: number;
  spillWriteFailures: number;
  spillWriteStatus: ResponseSpillWriteStatus;
  spillWriteConsecutiveFailures: number;
  spillLastWriteFailureCode: ResponseSpillWriteFailureCode | null;
  spillLastWriteFailureOrigin: ResponseSpillWriteFailureOrigin | null;
  spillAclRetryReturnedTimeouts: number;
  spillAclTimeoutMemoRefusals: number;
  /** Publications refused because the durable spill cap could not make room (cumulative). */
  spillCapacityRefusals: number;
  /** Spills evicted by admission to make room for a newer publication (cumulative). */
  spillHeadroomEvictions: number;
  spillLastWriteFailureAt: number | null;
  spillLastWriteSuccessAt: number | null;
  spillReadFailures: number;
  replayScopeMismatchDrops: number;
}

export function computeResponseStateMetrics(params: {
  states: Iterable<StoredResponseState>;
  stateCount: number;
  now: number;
  totalBytes: number;
  spillWrites: number;
  spillWriteFailures: number;
  spillWriteConsecutiveFailures: number;
  spillLastFailureCode: ResponseSpillWriteFailureCode | null;
  spillLastFailureOrigin: ResponseSpillWriteFailureOrigin | null;
  spillLastSuccessAt: number | null;
  spillAclRetryReturnedTimeouts: number;
  spillAclTimeoutMemoRefusals: number;
  spillCapacityRefusals: number;
  spillHeadroomEvictions: number;
  spillLastFailureAt: number | null;
  spillReadFailures: number;
  replayScopeMismatchDrops: number;
}): ResponseStateMetrics {
  let largestBytes = 0;
  let oldestCreatedAt = params.now;
  let residentCount = 0;
  let spillStubCount = 0;
  let tombstoneCount = 0;
  let spillPayloadBytes = 0;
  for (const state of params.states) {
    const bytes = state.sizeBytes;
    if (bytes > largestBytes) largestBytes = bytes;
    if (state.createdAt < oldestCreatedAt) oldestCreatedAt = state.createdAt;
    if (state.kind === "resident") {
      residentCount += 1;
    } else if (state.kind === "spill") {
      spillStubCount += 1;
      spillPayloadBytes += state.spill.payloadBytes;
    } else tombstoneCount += 1;
  }
  return {
    count: params.stateCount,
    residentCount,
    spillStubCount,
    tombstoneCount,
    totalBytes: params.totalBytes,
    spillPayloadBytes,
    largestBytes,
    oldestAgeMs: params.stateCount > 0 ? params.now - oldestCreatedAt : 0,
    spillWrites: params.spillWrites,
    spillWriteFailures: params.spillWriteFailures,
    spillWriteStatus: params.spillWriteConsecutiveFailures > 0
      ? "degraded"
      : params.spillLastSuccessAt !== null
        ? "healthy"
        : "initial",
    spillWriteConsecutiveFailures: params.spillWriteConsecutiveFailures,
    spillLastWriteFailureCode: params.spillLastFailureCode,
    spillLastWriteFailureOrigin: params.spillLastFailureOrigin,
    spillAclRetryReturnedTimeouts: params.spillAclRetryReturnedTimeouts,
    spillAclTimeoutMemoRefusals: params.spillAclTimeoutMemoRefusals,
    spillCapacityRefusals: params.spillCapacityRefusals,
    spillHeadroomEvictions: params.spillHeadroomEvictions,
    spillLastWriteFailureAt: params.spillLastFailureAt,
    spillLastWriteSuccessAt: params.spillLastSuccessAt,
    spillReadFailures: params.spillReadFailures,
    replayScopeMismatchDrops: params.replayScopeMismatchDrops,
  };
}
