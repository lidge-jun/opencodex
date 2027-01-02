/** Usage totals survive a restart, and only while they are what a scan of the ledger would give. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { provableOwnerScope } from "../../src/lib/process-holder.mjs";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { runPassiveRead } from "../../src/lib/passive-read";
import { clearApiKeyUsageCacheForTests, readApiKeyUsageRollup } from "../../src/server/management/api-key-usage";
import { usageFilterIndexPath } from "../../src/usage/filter-index";
import { getUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import type { OcxConfig } from "../../src/types/config";
import { compactUsageLedger } from "../../src/usage/ledger-compaction";
import * as ledgerScanner from "../../src/usage/ledger-scanner";
import { refreshPriceCatalogs, resetPriceCatalogForTests, setPriceCatalogFetchForTests } from "../../src/usage/price-catalog";
import { readSavedUsageTotals, saveUsageTotals } from "../../src/usage/saved-totals";
import { createUsageSummaryAccumulator, USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION, USAGE_SURFACES, type UsageSummaryAccumulator } from "../../src/usage/summary";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import { installCatalogSandbox, MODELS_DEV_URL, modelsDevFeed } from "../helpers/price-catalog-fixtures";
import { repoRoot } from "../helpers/repo-root";
import { rewriteInPlace } from "../helpers/rewrite-in-place";

const sandbox = installCatalogSandbox();
const originalScan = ledgerScanner.scanUsageLedgerCooperatively;
const NOW = Date.now();
const DAY = 86_400_000;
let rowsRead = 0;
let scanSpy: ReturnType<typeof spyOn>;

const ledger = (): string => join(sandbox.dir, "usage.jsonl");
const saved = (): string => join(sandbox.dir, "usage-totals-cache.json");
const prices = (input: number, creditPriceUsd = 0.01) => ({ providers: { relay: {
  creditPriceUsd, modelCosts: { "own-model": { input, output: 2, cacheRead: 0, cacheWrite: 0 } },
} } }) as unknown as OcxConfig;

/** Rows that reach every breakdown: retries over two models, accounts, surfaces, apps, prices of every source and no price. */
function row(id: number): string {
  const [provider, model] = [["openai", "gpt-5.5"], ["anthropic", "claude-opus-5-6"], ["relay", "own-model"], ["other", "zephyr-flash-2"], ["other", "no-price-é-\u{1F600}"]][id % 5]!;
  const usage = { inputTokens: 1000 + id * 7, outputTokens: 10 + id, cachedInputTokens: id, cacheReadInputTokens: id, reasoningOutputTokens: id % 3,
    ...(id % 10 === 2 ? { providerCredits: id } : {}) };
  const attempt = (ordinal: number, name: string, measured: boolean) => ({
    ordinal, provider, model: name, adapter: "openai-chat", status: measured ? 200 : 503, durationMs: 100 + id, sendCount: 1, recoveryKinds: [],
    usageStatus: measured ? "reported" : "unreported", ...(measured ? { usage, totalTokens: usage.inputTokens + usage.outputTokens } : {}),
  });
  return JSON.stringify({
    requestId: `r${id}`, timestamp: NOW - (id % 45) * DAY, provider, model, status: 200, durationMs: 100 + id,
    usageStatus: id % 11 === 0 ? "estimated" : "reported", usage, totalTokens: usage.inputTokens + usage.outputTokens,
    client: ["codex_cli", "claude_code", undefined][id % 3], ...(id % 4 === 1 ? { surface: "claude" } : id % 4 === 2 ? { surface: "grok" } : {}),
    ...(provider === "openai" ? { accountLogLabel: id % 2 ? "main" : "p1a2b3c" } : {}),
    ...(id % 7 === 0 ? { attempts: [attempt(1, "gpt-5.6-mini", false), attempt(2, model!, true)] } : {}),
    spend: { sends: 1, settled: 1, unresolved: 0, reserved: 1, policyVersion: "v1" }, cacheProvenance: "observed",
  }) + "\n";
}
const rows = (from: number, to: number): string => Array.from({ length: to - from }, (_, index) => row(from + index)).join("");

const summaries = (totals: UsageSummaryAccumulator) => USAGE_RANGES.flatMap(range => USAGE_SURFACES.map(surface => totals.summarize(range, NOW, surface)));

async function fullScan(): Promise<ReturnType<typeof summaries>> {
  const totals = createUsageSummaryAccumulator({ mode: "row-unique" });
  await originalScan({ onEntry: entry => totals.add(entry) });
  return summaries(totals);
}

/** A read in a new process: nothing in memory, the catalog read from disk again. Returns the rows it parsed. */
async function readAfterRestart(): Promise<number> {
  await settleBackgroundWork();
  resetPriceCatalogForTests();
  setPriceCatalogFetchForTests(sandbox.feeds.fetch);
  resetUsageAggregateCacheForTests({ restart: true });
  rowsRead = 0;
  const { accumulator } = await getUsageAggregate();
  const read = rowsRead;
  expect(summaries(accumulator)).toEqual(await fullScan());
  return read;
}

beforeEach(async () => {
  scanSpy = spyOn(ledgerScanner, "scanUsageLedgerCooperatively").mockImplementation(async options => {
    const result = await originalScan(options);
    rowsRead += result.parsedRows;
    return result;
  });
  refreshUserCostOverlays(prices(1));
  await refreshPriceCatalogs();
  writeFileSync(ledger(), rows(0, 200));
});
afterEach(() => {
  scanSpy.mockRestore();
  resetUsageAggregateCacheForTests({ restart: true });
});

describe("usage totals after a restart", () => {
  test("only rows added since are read, and every range and surface equals a full scan", async () => {
    expect(await readAfterRestart()).toBe(200);
    expect(await readAfterRestart()).toBe(0);
    appendFileSync(ledger(), rows(200, 203) + "not a row\n");
    expect(await readAfterRestart()).toBe(3);
    if (process.platform !== "win32") expect(statSync(saved()).mode & 0o777).toBe(0o600);
  });

  test("cache identity depends only on explicit format, shape, and calc versions and invalidates on calc bump", async () => {
    expect(await readAfterRestart()).toBe(200);
    await settleBackgroundWork();
    const expectedCode = createHash("sha256")
      .update(JSON.stringify([1, USAGE_SUMMARY_SHAPE_VERSION, 1]))
      .digest("hex");
    const header = JSON.parse(readFileSync(saved(), "utf8").split("\n")[1]!);
    expect(header.code).toBe(expectedCode);
    expect(await readAfterRestart()).toBe(0);

    const restored = readSavedUsageTotals();
    expect(restored).not.toBeNull();
    expect(readSavedUsageTotals(2)).toBeNull();

    await saveUsageTotals(restored!, 2);
    expect(await readAfterRestart()).toBe(200);
    expect(await readAfterRestart()).toBe(0);
  });

  test.each<[string, () => void]>([
    ["the ledger was replaced", () => { writeFileSync(ledger() + ".new", rows(0, 210)); renameSync(ledger() + ".new", ledger()); }],
    ["the ledger got shorter", () => { writeFileSync(ledger(), rows(0, 150)); }],
    ["a row was edited in place", () => { rewriteInPlace(ledger(), readFileSync(ledger(), "utf8").replace('"outputTokens":10,', '"outputTokens":99,')); }],
    ["the bytes before the saved offset differ and rows were added", () => { writeFileSync(ledger(), rows(1, 230)); }],
    ["an own price changed", () => { refreshUserCostOverlays(prices(5)); }],
    ["a credit price changed", () => { refreshUserCostOverlays(prices(1, 0.02)); }],
    ["the time zone changed", () => { process.env.TZ = "Pacific/Auckland"; }],
    ["the saved file is cut short", () => { writeFileSync(saved(), readFileSync(saved(), "utf8").slice(0, -500)); }],
    ["a number in the saved file changed", () => { writeFileSync(saved(), readFileSync(saved(), "utf8").replace(/"inputTokens":\d/, '"inputTokens":9')); }],
    ["the saved file is from another version", () => {
      const body = readFileSync(saved(), "utf8").split("\n").slice(1).join("\n").replace(/"code":"\w+"/, '"code":"another"');
      writeFileSync(saved(), `${new Bun.CryptoHasher("sha256").update(body).digest("hex")}\n${body}`);
    }],
  ])("the ledger is read in full when %s", async (_name, change) => {
    const timeZone = process.env.TZ;
    try {
      await readAfterRestart();
      await settleBackgroundWork();
      change();
      const read = await readAfterRestart();
      expect(read).toBeGreaterThanOrEqual(150);
      // The replacement is saved in turn.
      expect(await readAfterRestart()).toBe(0);
    } finally {
      if (timeZone === undefined) delete process.env.TZ;
      else process.env.TZ = timeZone;
    }
  });

  test("compressing old rows keeps the totals, and rows added meanwhile are read", async () => {
    await readAfterRestart();
    const compact = () => compactUsageLedger({ ledgerPath: ledger(), rotate: true, rotateBytes: 20_000, partBytes: 16_000, now: () => Date.now() + 2 * 60 * 60_000 });
    await compact();
    expect(readdirSync(join(sandbox.dir, "usage-segments")).filter(name => name.endsWith(".zst")).length).toBeGreaterThan(0);
    appendFileSync(ledger(), rows(200, 205));
    expect(await readAfterRestart()).toBe(5);
  });

  test("restored key counts avoid the index only through the inclusive seven-day cutoff", async () => {
    const ids = ["first-key", "second-key", "dup", "dup"];
    const options = { configuredApiKeyIds: ids, managementUsageMaxReadBytes: 2048 };
    const at = NOW - 7 * DAY + 10_000;
    const keyed = (id: number, timestamp: number) => JSON.stringify({
      ...JSON.parse(row(id)), timestamp, apiKeyId: ids[id], admissionKind: "configured",
    }) + "\n";
    const clock = spyOn(Date, "now").mockReturnValue(NOW);
    try {
      writeFileSync(ledger(), keyed(0, at) + keyed(1, at - 20_000));
      await getUsageAggregate(options);
      await settleBackgroundWork();
      expect(readFileSync(saved(), "utf8")).not.toContain(ids[0]!);
      clearApiKeyUsageCacheForTests();
      resetUsageAggregateCacheForTests({ restart: true });
      clock.mockReturnValue(NOW + 10_000);
      expect((await getUsageAggregate(options)).update).toBe("unchanged");
      const keys = await readApiKeyUsageRollup(ids, 2048);
      expect(keys.attributionSince).toBe(new Date(at - 20_000).toISOString());
      expect(keys.rollup.get(ids[0]!)).toEqual({ totalRequests: 1, requests7d: 1, lastUsedAt: new Date(at).toISOString() });
      expect(keys.rollup.get("dup")).toEqual({ ambiguous: true });
      expect(existsSync(usageFilterIndexPath(sandbox.dir))).toBe(false);
      clock.mockReturnValue(NOW + 10_001);
      expect((await readApiKeyUsageRollup(ids, 2048)).rollup.get(ids[0]!)).toMatchObject({ requests7d: 0 });
      clearApiKeyUsageCacheForTests();
      resetUsageAggregateCacheForTests({ restart: true });
      clock.mockReturnValue(NOW);
      const reversed = [...ids].reverse();
      await getUsageAggregate({ ...options, configuredApiKeyIds: reversed });
      expect((await readApiKeyUsageRollup(reversed, 2048)).rollup.get(ids[0]!)).toMatchObject({ requests7d: 1 });

      clearApiKeyUsageCacheForTests();
      resetUsageAggregateCacheForTests({ restart: true });
      await getUsageAggregate(options);
      clock.mockReturnValue(NOW - 20_000);
      expect((await readApiKeyUsageRollup(ids, 2048)).rollup.get(ids[1]!)).toMatchObject({ requests7d: 1 });

      clearApiKeyUsageCacheForTests();
      resetUsageAggregateCacheForTests({ restart: true });
      clock.mockReturnValue(NOW);
      await getUsageAggregate(options);
      appendFileSync(ledger(), keyed(1, NOW));
      expect((await readApiKeyUsageRollup(ids, 2048)).rollup.get(ids[1]!)).toMatchObject({ totalRequests: 2, requests7d: 1 });
    } finally {
      clearApiKeyUsageCacheForTests();
      clock.mockRestore();
    }
  });

  test.skipIf(!provableOwnerScope())("only an active restart reclaims a dead writer's private temp", async () => {
    await readAfterRestart();
    await settleBackgroundWork();
    const writer = Bun.spawn([process.execPath, "-e", `
      import { atomicWriteFileAsync } from "./src/config/atomic-write";
      await atomicWriteFileAsync(process.env.TOTALS_PATH, "partial", undefined, {
        scopedTemp: true,
        afterTempWrite: async () => { console.log("ready"); await Bun.stdin.text(); process.exit(0); },
      });
    `], { cwd: repoRoot(), env: { ...process.env, TOTALS_PATH: saved() }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let temp: string;
    try {
      const ready = await writer.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe("ready");
      const files = readdirSync(sandbox.dir).filter(name => name.startsWith("usage-totals-cache.json.ocx."));
      expect(files).toHaveLength(1);
      temp = join(sandbox.dir, files[0]!);
      expect(await readAfterRestart()).toBe(0);
      await settleBackgroundWork();
      expect(readFileSync(temp, "utf8")).toBe("partial");
    } finally {
      writer.stdin.end();
      await writer.exited;
    }
    const unknown = saved() + `.ocx.${writer.pid}.999.tmp`;
    const foreign = temp.replace(/\.([a-f0-9]{32})\./, (_, scope: string) => `.${scope[0] === "0" ? "1" : "0"}${scope.slice(1)}.`);
    if (foreign !== temp) writeFileSync(foreign, "foreign");
    writeFileSync(unknown, "unknown");
    await runPassiveRead(() => readAfterRestart());
    await settleBackgroundWork();
    expect(existsSync(temp)).toBe(true);
    await getUsageAggregate();
    await settleBackgroundWork();
    expect(existsSync(temp)).toBe(false);
    expect(readFileSync(unknown, "utf8")).toBe("unknown");
    expect(readFileSync(foreign, "utf8")).toBe("foreign");
    expect(await readAfterRestart()).toBe(0);
  });

  test("a passive read writes nothing, and an active read saves what it built", async () => {
    await runPassiveRead(() => getUsageAggregate());
    await settleBackgroundWork();
    expect(existsSync(saved())).toBe(false);
    rowsRead = 0;
    await getUsageAggregate();
    await settleBackgroundWork();
    expect(rowsRead).toBe(0);
    expect(existsSync(saved())).toBe(true);
  });

  test("totals with an unfinished last row or a row without a valid time are not saved", async () => {
    appendFileSync(ledger(), '{"requestId":"half');
    await readAfterRestart();
    await settleBackgroundWork();
    expect(existsSync(saved())).toBe(false);
    writeFileSync(ledger(), rows(0, 200) + row(200).replace(/"timestamp":\d+/, '"timestamp":"x"'));
    await readAfterRestart();
    await settleBackgroundWork();
    expect(existsSync(saved())).toBe(false);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a home that cannot be written still answers", async () => {
    chmodSync(sandbox.dir, 0o500);
    try {
      expect(await readAfterRestart()).toBe(200);
      await settleBackgroundWork();
      expect(readdirSync(sandbox.dir).filter(name => name.startsWith("usage-totals"))).toEqual([]);
    } finally {
      chmodSync(sandbox.dir, 0o700);
    }
  });
});

describe("usage totals after a price refresh", () => {
  const serve = (models: Record<string, unknown>) => {
    const feed = modelsDevFeed() as Record<string, { models: Record<string, unknown> }>;
    sandbox.feeds.serve(MODELS_DEV_URL, { ...feed, deepseek: { models: { ...feed.deepseek!.models, ...models } } });
  };
  const readAfterRefresh = async (): Promise<number> => {
    await refreshPriceCatalogs({ force: true });
    rowsRead = 0;
    const { accumulator } = await getUsageAggregate();
    const read = rowsRead;
    expect(summaries(accumulator)).toEqual(await fullScan());
    return read;
  };

  test("the ledger is read again only when a price its rows used changed", async () => {
    await getUsageAggregate();
    expect(await readAfterRefresh()).toBe(0);
    serve({ "unused-model": { cost: { input: 1, output: 1 } } });
    expect(await readAfterRefresh()).toBe(0);
    serve({ "zephyr-flash-2": { cost: { input: 0.7, output: 0.4 } } });
    expect(await readAfterRefresh()).toBe(200);
    await settleBackgroundWork();
    serve({ "zephyr-flash-2": { cost: { input: 0.9, output: 0.4 } } });
    await refreshPriceCatalogs({ force: true });
    expect(await readAfterRestart()).toBe(200);
  });
});
