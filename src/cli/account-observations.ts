import { isValidProviderName } from "../config/provider-name";
import { z } from "zod";
import { MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import { remainingPercentFromUsed } from "../providers/quota-unified/types";
import { accountId, parseDto } from "./account-policy-dto";
import { formatColumns, isoTime } from "./account-table";
import { runAccountAction } from "./account-usage";
import { runCatalogAction } from "./catalog-command-result";
import { CliUsageError, runtimeRequest, takeFlag, takeOptionWithSyntax, type RuntimeApiDeps } from "./runtime-api";

const usage = "Usage: ocx account low-quota-events [--limit N] [--json]";
const time = z.number().positive().max(8.64e15);
const event = z.object({
  accountId, timestamp: time, window: z.enum(["short", "weekly"]),
  percentUsed: z.number().min(0).max(100), resetAt: time.nullable(),
  delivery: z.enum(["notice", "pause-save"]),
  status: z.enum(["pending", "logged", "delivered", "succeeded", "failed", "cancelled"]),
});

export function cmdAccountObservation(command: "quota" | "diagnostics" | "low-quota-events", args: string[], deps: RuntimeApiDeps): Promise<number> {
  return runAccountAction(command, args, async () => {
    const rest = [...args];
    const json = takeFlag(rest, "--json");
    if (command !== "low-quota-events") {
      const refresh = command === "quota" && takeFlag(rest, "--refresh");
      const provider = rest.shift();
      if (rest.length || (provider !== undefined && !isValidProviderName(provider)) || (command === "diagnostics" && !provider)) {
        throw new CliUsageError("Expected one provider id.", command === "quota"
          ? "Usage: ocx account quota [provider] [--refresh] [--json]" : "Usage: ocx account diagnostics <provider> [--json]");
      }
      if (command === "diagnostics") return (await import("./inspect-accounts")).showAccountDiagnostics(provider!, json, deps);
      return (await import("./quota")).showQuota(provider, refresh, json, deps, true);
    }
    const limit = takeOptionWithSyntax(rest, "--limit")?.value;
    if (rest.length || (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit))))) {
      throw new CliUsageError("Expected an optional non-negative integer limit.", usage);
    }
    const query = limit === undefined ? "" : `?limit=${Number(limit)}`;
    const response = await runtimeRequest(`/api/codex-auth/low-quota-events${query}`, { redirect: "error" }, deps);
    const { events } = parseDto(z.object({ events: z.array(event).max(Math.min(100, Number(limit ?? 20))) }), response);
    if (json) console.log(JSON.stringify({ events }, null, 2));
    else if (!events.length) console.log("openai: no low-quota events returned");
    else console.log(formatColumns(["TIME", "ACCOUNT", "WINDOW", "LEFT", "RESET", "DELIVERY", "STATUS"],
      events.map(e => [isoTime(e.timestamp), e.accountId === MAIN_CODEX_ACCOUNT_ID ? "main" : e.accountId,
        e.window, `${remainingPercentFromUsed(e.percentUsed) ?? 0}%`, isoTime(e.resetAt), e.delivery, e.status])));
  }, runCatalogAction);
}
