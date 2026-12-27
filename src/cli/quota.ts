/** `ocx quota`: every provider's and account's remaining quota from `GET /api/unified-quotas`. */
import type { UnifiedQuotaSnapshot } from "../providers/quota-unified/unified-projection";
import { findLiveProxy } from "../server/proxy-liveness";
import { readLinkChildContext } from "./link-child";
import { quotaLines } from "./quota-table";
import { CliUsageError, printData, rejectArgs, runCliAction, runtimeRequest, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";

export const QUOTA_USAGE = "Usage: ocx quota [--provider <id>] [--refresh] [--json]";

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

export async function showQuota(provider: string | undefined, refresh: boolean, wantsJson: boolean, deps: RuntimeApiDeps): Promise<void> {
  const query = new URLSearchParams();
  if (provider) query.set("provider", provider);
  if (refresh) query.set("refresh", "1");
  const suffix = query.size > 0 ? `?${query}` : "";
  // A client-role listener has no management API, so an answer then came from the Home over the link.
  let fromHome = false;
  const observed: RuntimeApiDeps = {
    ...deps,
    findLiveProxy: async io => {
      const live = await (deps.findLiveProxy ?? findLiveProxy)(io);
      fromHome = live?.role === "client";
      return live;
    },
  };
  const snapshot = await runtimeRequest<UnifiedQuotaSnapshot>(`/api/unified-quotas${suffix}`, { redirect: "error" }, observed);
  if (snapshot?.schema !== "ocx.unified-quotas/1" || !Array.isArray(snapshot.providers)
    || !Array.isArray(snapshot.passiveKeyLimits) || (provider && (snapshot.providers.some(row => row.provider !== provider)
      || snapshot.passiveKeyLimits.some(row => row.provider !== provider)))) throw new Error("Invalid quota snapshot");
  if (wantsJson) return printData(snapshot, true);
  const link = fromHome ? readLinkChildContext() : null;
  printData(snapshot, false, quotaLines(snapshot, {
    now: Date.now(),
    ...(provider ? { provider } : {}),
    ...(link ? { machine: link.homePhrase.replace(/^its /, "") } : {}),
  }));
}
