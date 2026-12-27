import { normalizeCatalogDisposition } from "../codex/catalog-refresh-status";
import { isValidProviderName } from "../config/provider-name";
import { runCatalogAction } from "./catalog-command-result";
import { serializeManagementJson } from "./json-input";
import {
  CliUsageError, printData, runtimeBaseUrl, runtimeRequest, takeFlag, takeOptionWithSyntax, terminalSafeText, type RuntimeApiDeps,
} from "./runtime-api";

const USAGE = "Usage: ocx models acknowledge (<provider/model>... | --provider <name>) [--json]";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Ids still listed as recent arrivals of one provider, or null for a provider the proxy does not know. */
async function arrivalIds(provider: string, deps: RuntimeApiDeps): Promise<string[] | null> {
  const value = await runtimeRequest("/api/model-discovery", { redirect: "error" }, deps);
  if (!record(value) || !record(value.recentArrivals) || !record(value.providers)) throw new Error("Invalid model discovery response");
  const listed = Object.hasOwn(value.recentArrivals, provider);
  if (!listed && !Object.hasOwn(value.providers, provider)) return null;
  const rows = listed ? value.recentArrivals[provider] : [];
  if (!Array.isArray(rows)) throw new Error("Invalid model discovery response");
  return [...new Set(rows.map((row: unknown) => {
    if (!record(row) || typeof row.id !== "string") throw new Error("Invalid model discovery response");
    return row.id;
  }))];
}

/** Selectors are the `provider/model` form that `ocx models new-arrivals` prints. */
function parseTarget(selectors: string[], provider: string | undefined): { provider: string; ids?: string[] } {
  if (provider !== undefined) {
    if (selectors.length) throw new CliUsageError("Name models or use --provider, but do not combine them", USAGE);
    if (!isValidProviderName(provider)) throw new CliUsageError("--provider requires a provider name", USAGE);
    return { provider };
  }
  if (!selectors.length) throw new CliUsageError("Name at least one provider/model, or use --provider", USAGE);
  const parsed = selectors.map(selector => {
    const slash = selector.indexOf("/");
    const name = selector.slice(0, slash), id = selector.slice(slash + 1);
    if (slash < 1 || !id || !isValidProviderName(name)) throw new CliUsageError("Each model must be written as provider/model", USAGE);
    return { name, id };
  });
  if (new Set(parsed.map(row => row.name)).size !== 1) throw new CliUsageError("Acknowledge one provider per command", USAGE);
  return { provider: parsed[0]!.name, ids: [...new Set(parsed.map(row => row.id))] };
}

/** Clear models from one provider's recent arrivals. Visibility and selection stay as they are. */
export async function handleModelsAcknowledgeCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCatalogAction(async () => {
    const args = [...argv];
    const wantsJson = takeFlag(args, "--json");
    const named = takeOptionWithSyntax(args, "--provider")?.value;
    if (args.some(arg => arg.startsWith("-"))) throw new CliUsageError("Unexpected acknowledge option", USAGE);
    const { provider, ids } = parseTarget(args, named);
    const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
    const recent = await arrivalIds(provider, pinned);
    if (recent === null) {
      console.error(terminalSafeText(`Error: No provider is named ${provider}. Nothing was changed.`));
      return 4;
    }
    // The route accepts unknown ids without saying so, which would report a typo as done.
    const unknown = (ids ?? []).filter(id => !recent.includes(id));
    if (unknown.length) {
      console.error(terminalSafeText(`Error: Not in the recent arrivals of ${provider}: ${unknown.join(", ")}. Nothing was changed. List them with: ocx models new-arrivals`));
      return 4;
    }
    const chosen = ids ?? recent;
    if (!chosen.length) {
      printData({ ok: true, provider, acknowledged: [], remaining: 0 }, wantsJson, [`${provider}: no recent arrivals to acknowledge.`]);
      return 0;
    }
    const response = await runtimeRequest("/api/model-discovery/acknowledge", {
      method: "POST", redirect: "error", body: serializeManagementJson({ provider, ids: chosen }),
    }, pinned);
    if (!record(response) || response.ok !== true || response.provider !== provider) throw new Error("Invalid acknowledge response");
    const catalogRefresh = normalizeCatalogDisposition(response.catalogRefresh);
    // The answer repeats the request, so the list itself is the evidence. The write is already saved.
    // A provider removed in the meantime has no arrivals left. Only a failed read leaves the result unknown.
    const after = await arrivalIds(provider, pinned).then(ids => ids ?? [], () => null);
    const acknowledged = after === null ? [] : chosen.filter(id => !after.includes(id));
    const verified = acknowledged.length === chosen.length;
    const refreshFailed = catalogRefresh === null || catalogRefresh.status === "failed";
    const refreshPending = catalogRefresh?.status === "skipped" && catalogRefresh.retryable;
    const refreshDegraded = catalogRefresh?.status === "committed" && catalogRefresh.degraded;
    printData({ ok: true, provider, acknowledged, remaining: after?.length ?? null, catalogRefresh,
      ...(verified ? {} : { verification: "unverified" }) }, wantsJson, [
      verified ? `${provider}: acknowledged ${acknowledged.join(", ")}. ${after!.length} recent arrival(s) left.`
        : `${provider}: the change was accepted, but the list does not confirm it. Read it with: ocx models new-arrivals`,
      ...(refreshFailed ? ["The Codex model catalog refresh did not finish. Run ocx sync after resolving the cause."]
        : refreshPending ? ["The Codex model catalog refresh is pending. Run ocx sync to retry."]
          : refreshDegraded ? ["The Codex model catalog was saved without current data from every provider. Run ocx sync to retry."] : []),
    ]);
    // A skip that cannot be retried means this machine has no managed catalog to refresh.
    return verified && !refreshFailed && !refreshPending && !refreshDegraded ? 0 : 1;
  });
}
