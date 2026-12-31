import { runCatalogAction } from "./catalog-command-result";
import { CliUsageError, printData, runtimeRequest, takeFlag, type RuntimeApiDeps } from "./runtime-api";

const USAGE = "Usage: ocx system diagnostics windows-replace-retries [--json]";

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Print how often the running proxy had to repeat a Windows file replace, by writer and error code. */
export async function handleReplaceRetriesCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCatalogAction(async () => {
    const args = [...argv];
    const wantsJson = takeFlag(args, "--json");
    if (args.length) throw new CliUsageError("Unexpected argument for windows-replace-retries", USAGE);
    const value = await runtimeRequest<{ counters?: unknown } | null>("/api/system/windows-replace-retries", { redirect: "error" }, deps);
    if (!value?.counters || typeof value.counters !== "object" || Array.isArray(value.counters)) throw new Error("Invalid counters");
    const counters = Object.fromEntries(Object.entries(value.counters as Record<string, unknown>).map(([key, row]) => {
      const counts = row as { retried?: unknown; exhausted?: unknown } | null;
      if (!counts || !count(counts.retried) || !count(counts.exhausted)) throw new Error("Invalid counters");
      return [key, { retried: counts.retried, exhausted: counts.exhausted }];
    }));
    const lines = Object.entries(counters).map(([key, row]) => `${key}: ${row.retried} retried, ${row.exhausted} gave up`);
    printData({ counters }, wantsJson, lines.length ? lines
      : ["No Windows file-replace retries since this proxy started. Only a proxy on Windows counts them."]);
  });
}
