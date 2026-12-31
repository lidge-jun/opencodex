export interface CleanupPreview {
  percent: number;
  count: number;
  bytes: number;
  digest: string;
  candidates: Array<{ relPath: string; bytes: number; physicalRelPaths?: string[] }>;
}

export interface CleanupResult {
  ok: boolean;
  mode: "quarantine" | "permanent";
  count: number;
  bytes: number;
  trashDir?: string;
  error?: string;
  message?: string;
  skippedReferencedPaths?: string[];
}

export interface TrashEntry {
  id: string;
  epoch: string;
  fileCount: number;
  bytes: number;
  quarantinedAt?: number;
  mode?: "quarantine" | "permanent";
}

export interface TrashList {
  entries: TrashEntry[];
}

export interface RestoreResult {
  ok: boolean;
  count: number;
  bytes: number;
  trashDir?: string;
  error?: string;
  message?: string;
}

export const GB = 1024 ** 3;

export interface CleanupPolicy {
  enabled: boolean;
  trigger: { archivedBytesOver: number };
  target: { reduceToBytes?: number; removeOldestPercent?: number };
  schedule: "startup" | "daily" | "weekly" | "manual";
  mode: "quarantine" | "permanent";
  lastRun?: { at: number; freedBytes: number; removed: number };
  nextRun?: number;
  job?: {
    status: "idle" | "running";
    reason?: string;
    startedAt?: number;
    finishedAt?: number;
    lastError?: string;
    lastOutcome?: {
      ok: boolean;
      skipped?: string;
      deferred?: string;
      error?: string;
      metadataPersistenceError?: "missing" | "invalid" | "conflict" | "write_failed";
      mode?: string;
      freedBytes?: number;
      removed?: number;
    };
  };
}

export const CLEANUP_PRESETS = [10, 25, 50] as const;

export const localizedCleanupCatch = (e: unknown, fallback: string): string => {
  if (!(e instanceof Error)) return fallback;
  const msg = e.message;
  if (
    msg === "Failed to fetch"
    || msg.includes("NetworkError")
    || msg.includes("network error")
    || msg.includes("JSON")
    || msg.includes("Unexpected end of")
  ) {
    return fallback;
  }
  return msg || fallback;
};

export function policyFieldsFromResponse(json: CleanupPolicy): CleanupPolicy {
  const { job, ...policy } = json;
  void job;
  return policy;
}

export type CachedCleanupPolicy = {
  policy: CleanupPolicy;
  thresholdGb: string;
  targetMode: "percent" | "reduce";
  percent: string;
  reduceGb: string;
};

export function draftsFromPolicyResponse(
  json: CleanupPolicy,
): Omit<CachedCleanupPolicy, "policy"> & { policy: CleanupPolicy } {
  const thresholdGb = String(Math.max(0, Math.round((json.trigger.archivedBytesOver / GB) * 100) / 100));
  if (json.target.reduceToBytes !== undefined) {
    return {
      policy: policyFieldsFromResponse(json),
      thresholdGb,
      targetMode: "reduce",
      percent: "25",
      reduceGb: String(Math.max(0, Math.round((json.target.reduceToBytes / GB) * 100) / 100)),
    };
  }
  return {
    policy: policyFieldsFromResponse(json),
    thresholdGb,
    targetMode: "percent",
    percent: String(Math.min(100, Math.max(1, Math.floor(json.target.removeOldestPercent ?? 25)))),
    reduceGb: "4",
  };
}

export async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => window.setTimeout(resolve, ms));
}
