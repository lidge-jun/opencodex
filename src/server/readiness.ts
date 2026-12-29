/** Sanitized readiness state. Exactly these three values, nothing else. */
export type ReadinessStatus = "pending" | "ready" | "failed";

export interface ReadinessGate {
  /** Current sanitized status. */
  getStatus(): ReadinessStatus;
  markReady(): void;
  markFailed(): void;
}

export function createReadinessGate(): ReadinessGate {
  let status: ReadinessStatus = "pending";
  return {
    getStatus: () => status,
    markReady: () => {
      if (status === "pending") status = "ready";
    },
    markFailed: () => {
      if (status === "pending") status = "failed";
    },
  };
}

/** Minimal shape of the post-startup sync outcome the gate cares about. */
export interface SyncOutcomeLike {
  ok?: boolean;
  warning?: string;
  catalogWritten?: boolean;
  cacheSynced?: boolean;
}

/** Drive the gate from the post-startup sync. */
export async function runStartupReadinessSync(
  gate: ReadinessGate,
  syncFn: () => Promise<SyncOutcomeLike | null>,
): Promise<SyncOutcomeLike | null> {
  let result: SyncOutcomeLike | null;
  try {
    result = await syncFn();
  } catch {
    gate.markFailed();
    return null;
  }
  if (result === null) {
    gate.markFailed();
    return null;
  }
  if (result.ok !== true) {
    gate.markFailed();
    return result;
  }
  gate.markReady();
  return result;
}
