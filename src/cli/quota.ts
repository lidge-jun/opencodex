/** `ocx quota`: every provider's and account's remaining quota from `GET /api/unified-quotas`. */
import { z } from "zod";
import type { UnifiedQuotaSnapshot } from "../providers/quota-unified/unified-projection";
import { findLiveProxy } from "../server/proxy-liveness";
import { readLinkChildContext } from "./link-child";
import { quotaLines } from "./quota-table";
import { CliUsageError, printData, rejectArgs, runCliAction, runtimeBaseUrl, runtimeRequest, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";

export const QUOTA_USAGE = "Usage: ocx quota [--provider <id>] [--refresh] [--json]";

// Validate the wire contract before either renderer. Print the original object so
// a newer proxy's additional fields survive the JSON round trip.
const id = z.string().trim().min(1);
const windows = z.array(z.object({
  id, kind: z.enum(["five_hour", "weekly", "monthly", "credits", "model_family", "custom"]), label: z.string(),
  usedPercent: z.number().optional(), remainingPercent: z.number().optional(), resetAt: z.number().optional(),
  creditPair: z.object({ used: z.number(), limit: z.number() }).optional(),
}));
const passiveKeyLimits = z.array(z.object({
  provider: id, keyId: id, model: z.string(),
  windows: z.array(z.object({ dimension: id, observedAt: z.number(), stale: z.boolean() })),
}));
const quotaSnapshot = z.object({
  schema: z.literal("ocx.unified-quotas/1"), generatedAt: z.number(), passiveKeyLimits,
  providers: z.array(z.object({
    provider: id, label: z.string(), adapter: id, observed: z.boolean(), windows, passiveKeyLimits,
    accounts: z.array(z.object({
      accountId: id, label: z.string(), active: z.boolean(), paused: z.boolean(), needsReauth: z.boolean(),
      quotaMode: z.enum(["probe", "passive", "unsupported"]), windows,
      quotaUnavailable: z.boolean().optional(), quotaFailure: z.string().optional(), quotaReadAt: z.number().optional(),
      updatedAt: z.number().optional(), circuitState: z.enum(["open", "half-open", "closed"]).optional(),
    })),
  })),
});

export async function handleQuotaCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const wantsJson = takeFlag(args, "--json");
    const refresh = takeFlag(args, "--refresh");
    const provider = takeOption(args, "--provider")?.trim();
    if (provider === "") throw new CliUsageError("--provider requires a value", QUOTA_USAGE);
    rejectArgs(args, QUOTA_USAGE);

    await showQuota(provider, refresh, wantsJson, deps);
  });
}

export async function showQuota(provider: string | undefined, refresh: boolean, wantsJson: boolean, deps: RuntimeApiDeps,
  requireConfiguredProvider = false): Promise<void> {
  const query = new URLSearchParams();
  if (provider) query.set("provider", provider);
  if (refresh) query.set("refresh", "1");
  const suffix = query.size > 0 ? `?${query}` : "";
  // A client-role listener has no management API, so an answer then came from the Home over the link.
  let fromHome = false;
  let discovery: ReturnType<typeof findLiveProxy> | undefined;
  const observed: RuntimeApiDeps = {
    ...deps,
    findLiveProxy: async io => {
      discovery ??= (deps.findLiveProxy ?? findLiveProxy)(io);
      const live = await discovery;
      fromHome = live?.role === "client";
      return live;
    },
  };
  if (provider && requireConfiguredProvider) {
    // A miss and a configured provider without readings both yield an empty snapshot.
    // Refuse a Child refresh before any relay call and pin both reads to one discovery.
    if (refresh) await runtimeBaseUrl(observed);
    const roster = await runtimeRequest<unknown>("/api/providers", { redirect: "error" }, observed);
    if (!Array.isArray(roster) || roster.some(row => !row || typeof row.name !== "string" || !row.name
      || (row.disabled !== undefined && typeof row.disabled !== "boolean"))) {
      throw new Error("Invalid provider roster");
    }
    if (!roster.some(row => row.name === provider && row.disabled !== true)) {
      throw new CliUsageError("Unknown or disabled quota provider.", "Usage: ocx account quota [provider] [--refresh] [--json]");
    }
  }
  const snapshot = await runtimeRequest<UnifiedQuotaSnapshot>(`/api/unified-quotas${suffix}`, { redirect: "error" }, observed);
  if (!quotaSnapshot.safeParse(snapshot).success
    || snapshot.providers.some(row => (provider && row.provider !== provider)
      || row.passiveKeyLimits.some(limit => limit.provider !== row.provider))
    || (provider && snapshot.passiveKeyLimits.some(row => row.provider !== provider))) throw new Error("Invalid quota snapshot");
  if (wantsJson) return printData(snapshot, true);
  const link = fromHome ? readLinkChildContext() : null;
  printData(snapshot, false, quotaLines(snapshot, {
    now: Date.now(),
    ...(provider ? { provider } : {}),
    ...(link ? { machine: link.homePhrase.replace(/^its /, "") } : {}),
  }));
}
