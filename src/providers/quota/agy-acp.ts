import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../quota-types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Accept only the CLI's local usage command, never a model response. */
export function parseAgyUsage(value: unknown): ProviderQuota | null {
  const root = record(value), command = record(root?.command), data = record(command?.data);
  if (root?.status !== "SUCCESS" || root.num_turns !== 0 || command?.name !== "usage" || !Array.isArray(data?.groups)) return null;
  const windows = new Map<string, ProviderQuotaWindow>();
  for (const item of data.groups) {
    const group = record(item);
    if (!group || !Array.isArray(group.buckets)) continue;
    const name = typeof group.name === "string" ? group.name : "Other";
    for (const item of group.buckets) {
      const bucket = record(item);
      if (!bucket || (bucket.window !== "5h" && bucket.window !== "weekly") || typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) continue;
      const identity = `${typeof bucket.id === "string" ? bucket.id : ""} ${name}`;
      const family = /gemini/i.test(identity) ? "Gem" : /claude|\b3p\b|gpt|opus|sonnet/i.test(identity) ? "Cla" : name.slice(0, 100);
      const label = `${family}${bucket.window === "weekly" ? " (Weekly)" : ""}`;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      if (!windows.has(label)) windows.set(label, { label, percent: (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100, ...(Number.isFinite(reset) && reset > 0 ? { resetAt: reset } : {}) });
    }
  }
  return windows.size ? markDisplayOnlyQuota({ customWindows: [...windows.values()], updatedAt: Date.now() }) : null;
}
