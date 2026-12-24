import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES,
  configureAppOwnedMemoryBudget,
  enforceAppOwnedMemoryBudget,
  registerRetainedStore,
  resetAppOwnedMemoryForTests,
} from "../../src/lib/app-owned-memory";
import { APP_OWNED_RETAINED_STORE_REGISTRATIONS } from "../../src/lib/app-owned-memory-stores";
import {
  getFilteredUsageAggregate,
  getJevStatsAggregate,
  getUsageAggregate,
  MAX_RETAINED_FILTERED_AGGREGATES,
  resetUsageAggregateCacheForTests,
  usageAggregateRetainedStats,
  type UsageAggregateResult,
} from "../../src/server/management/usage-aggregate-cache";
import type { OcxConfig } from "../../src/types/config";
import { resetUsageReadCacheForTests, usageLogRevisionKey, type PersistedUsageEntry, type UsageLogRevision } from "../../src/usage/log";
import * as usageLedgerScannerModule from "../../src/usage/ledger-scanner";
import * as usageFilterIndex from "../../src/usage/filter-index";
import { runPassiveRead } from "../../src/lib/passive-read";
import { trackHomeUsageFilterIndexWork } from "../../src/usage/filter-index-home-work";
import * as usageSummaryModule from "../../src/usage/summary";
import { getUsageSourceFacets, SourceFacetsBusyError } from "../../src/server/management/usage-source-facets";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import { buildRouteDecisionTrace } from "../../src/routing/trace";
import { createAnthropicAdapter } from "../../src/adapters/anthropic";
import { buildResponseJSON } from "../../src/bridge";
import { formatUsageReport } from "../../src/cli/usage-report";
import { addFinalRequestLog, clearRequestLogsForTests, type RequestLogContext } from "../../src/server/request-log";
import type { AdapterEvent } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const NOW = Date.parse("2026-09-01T10:00:00.000Z");

let testDir = "";
let previousHome: string | undefined;

function entry(requestId: string): PersistedUsageEntry {
  return {
    requestId,
    timestamp: NOW - 1_000,
    provider: "openai",
    model: "gpt-5.5",
    status: 200,
    durationMs: 1,
    usageStatus: "reported",
    usage: { inputTokens: 1, outputTokens: 1 },
    totalTokens: 2,
  };
}

function line(requestId: string): string {
  return `${JSON.stringify(entry(requestId))}\n`;
}

function requests(result: UsageAggregateResult): number {
  return result.accumulator.summarize("all", NOW).summary.requests;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-aggregate-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
});

afterEach(() => {
  clearRequestLogsForTests();
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("retained usage aggregate cache", () => {
  test("stage flights and retained appends stay isolated with indexed and streaming candidates", async () => {
    const path = join(testDir, "usage.jsonl");
    const marked = (id: string, classifierStage?: "stage1" | "stage2") => ({ ...entry(id), classifierStage });
    writeFileSync(path, [marked("ordinary"), marked("one", "stage1"), marked("two", "stage2")]
      .map(value => JSON.stringify(value)).join("\n") + "\n");
    const filters = [{}, { classifierStage: "all" as const }, { classifierStage: "stage1" as const }, { classifierStage: "stage2" as const }];
    const first = await Promise.all(filters.map(filter => getFilteredUsageAggregate(filter)));
    expect(first.map(requests)).toEqual([3, 2, 1, 1]);
    expect(first.map(result => result.accumulator.summarize("7d", NOW).summary.breakdownRequests)).toEqual([3, 2, 1, 1]);
    expect((await getFilteredUsageAggregate({ classifierStage: "stage1" })).update).toBe("unchanged");
    appendFileSync(path, [marked("next-ordinary"), marked("next-two", "stage2")]
      .map(value => JSON.stringify(value)).join("\n") + "\n");
    const appended = await Promise.all(filters.map(filter => getFilteredUsageAggregate(filter)));
    expect(appended.map(requests)).toEqual([5, 3, 1, 2]);
    expect(appended.every(result => result.update === "append")).toBe(true);
    const summaries = appended.map(result => result.accumulator.summarize("7d", NOW));
    expect(summaries.map(report => report.summary.breakdownRequests)).toEqual([5, 3, 1, 2]);
    resetUsageAggregateCacheForTests();
    const fallback = spyOn(usageFilterIndex, "readUsageFilterCandidates").mockResolvedValue(null);
    try {
      const rebuilt = await Promise.all(filters.map(filter => getFilteredUsageAggregate(filter)));
      expect(rebuilt.map(result => result.accumulator.summarize("7d", NOW))).toEqual(summaries);
    } finally { fallback.mockRestore(); }
  });

  test("costly accumulator work yields within one indexed candidate page", async () => {
    const count = 40;
    writeFileSync(join(testDir, "usage.jsonl"), Array.from({ length: count }, (_, index) => line(`costly-${index}`)).join(""));
    // Build the shared index with another filter so ingestion cannot supply the observed yield.
    const warm = await getFilteredUsageAggregate({ provider: "anthropic" });
    expect(warm.filterIndex).toMatchObject({ totalRows: count, candidateRows: 0 });
    let elapsed = 0;
    let visited = 0;
    let visitedAtTimer = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const original = usageSummaryModule.createUsageSummaryAccumulator;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const create = spyOn(usageSummaryModule, "createUsageSummaryAccumulator").mockImplementation(options => {
      const accumulator = original(options);
      const add = accumulator.add.bind(accumulator);
      accumulator.add = value => {
        add(value);
        visited += 1;
        elapsed += 10;
        if (timer === undefined) timer = setTimeout(() => { visitedAtTimer = visited; }, 0);
      };
      return accumulator;
    });
    try {
      const result = await getFilteredUsageAggregate({ provider: "openai" });
      expect(result.filterIndex).toMatchObject({ totalRows: count, candidateRows: count });
      expect(visited).toBe(count);
      expect(visitedAtTimer).toBeGreaterThan(0);
      expect(visitedAtTimer).toBeLessThan(count);
      expect(result.accumulator.summarize("all", NOW).summary).toMatchObject({ requests: count, totalTokens: count * 2 });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      create.mockRestore();
      clock.mockRestore();
    }
  });

  test("app breakdowns survive filtered cache appends and match fresh scans", async () => {
    const path = join(testDir, "usage.jsonl");
    const row = (id: string, client: "codex_cli" | "claude_code", apiKeyId: string) => ({ ...entry(id), client, apiKeyId });
    writeFileSync(path, `${JSON.stringify(row("first", "codex_cli", "A"))}\n`);
    const all = { sourceFilter: { client: "all" as const, device: { kind: "all" as const } } };
    const keyed = { sourceFilter: { client: "all" as const, device: { kind: "key" as const, id: "A" } } };
    await Promise.all([getFilteredUsageAggregate(all), getFilteredUsageAggregate(keyed)]);
    appendFileSync(path, [row("second", "claude_code", "A"), row("other-key", "codex_cli", "B")].map(value => JSON.stringify(value)).join("\n") + "\n");
    const [appendedAll, appendedKey] = await Promise.all([getFilteredUsageAggregate(all), getFilteredUsageAggregate(keyed)]);
    expect(appendedAll.update).toBe("append");
    expect(appendedKey.update).toBe("append");
    const summarize = (result: UsageAggregateResult) => result.accumulator.summarize("all", NOW).apps;
    const actual = [summarize(appendedAll), summarize(appendedKey)];
    resetUsageAggregateCacheForTests();
    const rebuilt = await Promise.all([getFilteredUsageAggregate(all), getFilteredUsageAggregate(keyed)]);
    expect(actual).toEqual(rebuilt.map(summarize));
    expect(actual[1]).toMatchObject([{ client: "codex", requests: 1 }, { client: "claude_code", requests: 1 }]);
  });
  test("unconfigured reports retain invalid-row diagnostics across incremental scans", async () => {
    const path = join(testDir, "usage.jsonl");
    writeFileSync(path, line("valid"));
    const filter = { sourceFilter: { client: "all" as const, device: { kind: "unconfigured" as const } }, configuredApiKeyIds: [] };
    expect((await getFilteredUsageAggregate(filter)).usageInvalidRows).toBe(false);
    appendFileSync(path, "{invalid}\n");
    const next = await getFilteredUsageAggregate(filter);
    expect(next.update).toBe("append");
    expect(next.usageInvalidRows).toBe(true);
    appendFileSync(path, line("another"));
    expect((await getFilteredUsageAggregate(filter)).usageInvalidRows).toBe(true);
  });

  test("facet scans share identical work and reject excess distinct concurrent scans", async () => {
    const original = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let scans = 0;
    const spy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively").mockImplementation(async options => {
      scans += 1;
      await gate;
      return original(options);
    });
    const source = (client: "all" | "codex" | "claude_code" | "grok" | "aside") => ({ client, device: { kind: "all" as const } });
    writeFileSync(join(testDir, "usage.jsonl"), line("facet"));
    try {
      const flights = [getUsageSourceFacets(source("all"), []), getUsageSourceFacets(source("all"), []),
        getUsageSourceFacets(source("codex"), []), getUsageSourceFacets(source("claude_code"), []),
        getUsageSourceFacets(source("grok"), [])];
      await expect(getUsageSourceFacets(source("aside"), [])).rejects.toBeInstanceOf(SourceFacetsBusyError);
      // Distinct facet flights still count against the bound, but they share one index ingest.
      expect(scans).toBe(1);
      release();
      await Promise.all(flights);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  test("unconfigured-key aggregates change identity when configured keys change", async () => {
    const row = { ...entry("former"), apiKeyId: "former", admissionKind: "configured" };
    writeFileSync(join(testDir, "usage.jsonl"), `${JSON.stringify(row)}\n`);
    const sourceFilter = { client: "all" as const, device: { kind: "unconfigured" as const } };
    const absent = await getFilteredUsageAggregate({ sourceFilter, configuredApiKeyIds: [] });
    expect(requests(absent)).toBe(1);
    const reused = await getFilteredUsageAggregate({ sourceFilter, configuredApiKeyIds: ["former"] });
    expect(requests(reused)).toBe(0);
    appendFileSync(join(testDir, "usage.jsonl"), `${JSON.stringify({ ...row, requestId: "second" })}\n`);
    expect(requests(await getFilteredUsageAggregate({ sourceFilter, configuredApiKeyIds: [] }))).toBe(2);
    expect(requests(await getFilteredUsageAggregate({ sourceFilter, configuredApiKeyIds: ["former"] }))).toBe(0);
  });

  test("client and device filters retain separate caches across incremental appends", async () => {
    const path = join(testDir, "usage.jsonl");
    const row = (id: string, client: "codex_cli" | "claude_code", apiKeyId?: string) => ({
      ...entry(id), client, ...(apiKeyId ? { apiKeyId } : {}),
    });
    writeFileSync(path, [row("codex-local", "codex_cli"), row("codex-key", "codex_cli", "Key-A"),
      row("claude", "claude_code")].map(value => JSON.stringify(value)).join("\n") + "\n");
    const local = { sourceFilter: { client: "codex" as const, device: { kind: "no-key" as const } } };
    const keyed = { sourceFilter: { client: "codex" as const, device: { kind: "key" as const, id: "Key-A" } } };
    const claude = { sourceFilter: { client: "claude_code" as const, device: { kind: "all" as const } } };
    const [localFirst, keyFirst, claudeFirst] = await Promise.all([
      getFilteredUsageAggregate(local), getFilteredUsageAggregate(keyed), getFilteredUsageAggregate(claude),
    ]);
    expect([requests(localFirst), requests(keyFirst), requests(claudeFirst)]).toEqual([1, 1, 1]);
    appendFileSync(path, `${JSON.stringify(row("codex-new", "codex_cli"))}\n`);
    const [localNext, keyNext, claudeNext] = await Promise.all([
      getFilteredUsageAggregate(local), getFilteredUsageAggregate(keyed), getFilteredUsageAggregate(claude),
    ]);
    expect([requests(localNext), requests(keyNext), requests(claudeNext)]).toEqual([2, 1, 1]);
    expect(localNext.update).toBe("append");
  });

  test("JEV projections share a cold scan and read only a verified append suffix", async () => {
    const path = join(testDir, "usage.jsonl");
    const jevEntry = (requestId: string, model: string): PersistedUsageEntry => ({
      requestId,
      timestamp: NOW,
      provider: "combo",
      model: "jev-auto",
      status: 200,
      durationMs: 2,
      usageStatus: "reported",
      jevDecision: {
        version: 1,
        comboId: "jev-auto",
        selected: { provider: "openai", model, effort: "high" },
        gate: "apply",
        latencyMs: 1,
      },
      attempts: [{
        ordinal: 1,
        provider: "openai",
        model,
        adapter: "openai-responses",
        status: 200,
        durationMs: 1,
        sendCount: 1,
        recoveryKinds: [],
        usageStatus: "reported",
        usage: { inputTokens: 1, outputTokens: 1 },
        totalTokens: 2,
      }],
    });
    writeFileSync(path, `${JSON.stringify(jevEntry("one", "gpt-6-astra"))}\n`);
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scanStarts.push(options.startAtBytes ?? 0);
        return originalScan(options);
      });
    try {
      const [first, shared] = await Promise.all([
        getJevStatsAggregate({ comboId: "jev-auto" }),
        getJevStatsAggregate({ comboId: "jev-auto" }),
      ]);
      expect(first.accumulator).toBe(shared.accumulator);
      expect(first.accumulator.summarize("all", NOW).summary.decisions).toBe(1);
      expect((await getJevStatsAggregate({ comboId: "jev-auto" })).update).toBe("unchanged");
      expect(scanStarts).toEqual([0]);

      appendFileSync(path, `${JSON.stringify(jevEntry("two", "gpt-5.6-sol"))}\n`);
      const appended = await getJevStatsAggregate({ comboId: "jev-auto" });
      expect(appended.update).toBe("append");
      expect(appended.accumulator.summarize("all", NOW).summary.decisions).toBe(2);
      expect(scanStarts).toHaveLength(2);
      expect(scanStarts[1]).toBeGreaterThan(0);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("JEV cold rebuild and suffix append saturate persisted numeric totals", async () => {
    const path = join(testDir, "usage.jsonl");
    const maximum = Number.MAX_SAFE_INTEGER;
    const hugePersistedValue = 1e308;
    const jevEntry = (requestId: string): PersistedUsageEntry => ({
      requestId,
      timestamp: NOW,
      provider: "combo",
      model: "jev-auto",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      jevDecision: {
        version: 1,
        comboId: "jev-auto",
        selected: { provider: "openai", model: "gpt-6-astra", effort: "high" },
        gate: "apply",
        latencyMs: hugePersistedValue,
        usage: {
          inputTokens: hugePersistedValue,
          outputTokens: hugePersistedValue,
          totalTokens: hugePersistedValue,
        },
      },
      attempts: [{
        ordinal: 1,
        provider: "openai",
        model: "gpt-6-astra",
        adapter: "openai-responses",
        status: 200,
        durationMs: 1,
        sendCount: hugePersistedValue,
        recoveryKinds: [],
        usageStatus: "reported",
        usage: {
          inputTokens: hugePersistedValue,
          outputTokens: hugePersistedValue,
          reasoningOutputTokens: hugePersistedValue,
          cacheReadInputTokens: hugePersistedValue,
          cacheCreationInputTokens: hugePersistedValue,
        },
        totalTokens: hugePersistedValue,
      }],
    });
    const assertSaturated = (summary: ReturnType<Awaited<ReturnType<typeof getJevStatsAggregate>>["accumulator"]["summarize"]>) => {
      expect(summary.summary).toMatchObject({
        modelAttempts: maximum,
        modelInputTokens: maximum,
        modelOutputTokens: maximum,
        modelReasoningTokens: maximum,
        modelCacheReadTokens: maximum,
        modelCacheWriteTokens: maximum,
        modelTotalTokens: maximum,
        decisionInputTokens: maximum,
        decisionOutputTokens: maximum,
        decisionTotalTokens: maximum,
        averageLatencyMs: maximum,
      });
      expect(summary.models[0]).toMatchObject({
        attempts: maximum,
        inputTokens: maximum,
        outputTokens: maximum,
        reasoningTokens: maximum,
        cacheReadTokens: maximum,
        cacheWriteTokens: maximum,
        totalTokens: maximum,
      });
    };

    writeFileSync(path, `${JSON.stringify(jevEntry("one"))}\n${JSON.stringify(jevEntry("two"))}\n`);
    const rebuilt = await getJevStatsAggregate({ comboId: "jev-auto" });
    assertSaturated(rebuilt.accumulator.summarize("all", NOW));

    appendFileSync(path, `${JSON.stringify(jevEntry("three"))}\n`);
    const appended = await getJevStatsAggregate({ comboId: "jev-auto" });
    expect(appended.update).toBe("append");
    assertSaturated(appended.accumulator.summarize("all", NOW));
  });

  test("a JEV rebuild retry discards the partially mutated accumulator", async () => {
    const row: PersistedUsageEntry = {
      requestId: "one",
      timestamp: NOW,
      provider: "combo",
      model: "jev-auto",
      status: 200,
      durationMs: 1,
      usageStatus: "unreported",
      jevDecision: {
        version: 1,
        comboId: "jev-auto",
        selected: { provider: "openai", model: "gpt-6-astra", effort: "high" },
        gate: "apply",
        latencyMs: 1,
      },
    };
    writeFileSync(join(testDir, "usage.jsonl"), `${JSON.stringify(row)}\n`);
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let calls = 0;
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        calls += 1;
        if (calls === 1) {
          options.onEntry(row);
          throw new usageLedgerScannerModule.UsageLedgerRebuildRequiredError("content_changed");
        }
        return originalScan(options);
      });
    try {
      const result = await getJevStatsAggregate({ comboId: "jev-auto" });
      expect(calls).toBe(2);
      expect(result.accumulator.summarize("all", NOW).summary.decisions).toBe(1);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test.each(["message_start", "message_delta"].flatMap(phase =>
    ["bad", [], null, false, 7, { output_tokens: "bad" }].map(usage => ({ phase, usage })),
  ))("malformed streamed usage at $phase stays unreported after a valid update: $usage", async ({ phase, usage }) => {
    const adapter = withTestTranslatorBudget(createAnthropicAdapter({
      adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "test-key",
    }));
    const frames = [
      { type: "message_start", message: { usage: phase === "message_start" ? usage : { input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      ...(phase === "message_delta" ? [{ type: "message_delta", delta: {}, usage }] : []),
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ].map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
    const events: AdapterEvent[] = [];
    for await (const event of adapter.parseStream(new Response(frames))) events.push(event);
    const logCtx: RequestLogContext = { provider: "anthropic", model: "claude-test" };
    const result = buildResponseJSON(events, "anthropic/claude-test", { onUsage: observed => { logCtx.usage = observed; } });
    expect(result.status).toBe("completed");
    expect(JSON.stringify(result.output)).toContain("ok");
    addFinalRequestLog("malformed-stream-usage", Date.now(), logCtx, 200, { closeReason: "non_stream" });
    const persisted = JSON.parse(readFileSync(join(testDir, "usage.jsonl"), "utf8").trim());
    expect(persisted.usageStatus).toBe("unreported");
    expect(persisted.usage).toBeUndefined();
    const report = (await getUsageAggregate()).accumulator.summarize("all", Date.now());
    expect(report.summary.requests).toBe(1);
    expect(report.summary.unmeteredRequests).toBe(1);
  });

  test("malformed Anthropic usage stays unmetered through the real ledger and human report", async () => {
    const adapter = withTestTranslatorBudget(createAnthropicAdapter({
      adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "test-key",
    }));
    const response = Response.json({
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: "\x1b[2J" },
    });
    const events = await adapter.parseResponse!(response) as AdapterEvent[];
    const logCtx: RequestLogContext = { provider: "anthropic", model: "claude-test" };
    buildResponseJSON(events, "anthropic/claude-test", { onUsage: usage => { logCtx.usage = usage; } });
    addFinalRequestLog("malformed-usage", Date.now(), logCtx, 200, { closeReason: "non_stream" });
    const persisted = JSON.parse(readFileSync(join(testDir, "usage.jsonl"), "utf8").trim());
    const report = (await getUsageAggregate()).accumulator.summarize("all", Date.now());
    expect(report.summary.requests).toBe(1);
    expect(formatUsageReport(report).every(line => !/[\x00-\x1f\x7f-\x9f]/.test(line))).toBe(true);
    expect(persisted.usageStatus).toBe("unreported");
    expect(persisted.usage).toBeUndefined();
    expect(report.summary.unmeteredRequests).toBe(1);
  });

  test.each(["base", "filtered"])("an oversized unfinished suffix stays incomplete without duplicating rows: %s", async scope => {
    const path = join(testDir, "usage.jsonl");
    const read = () => scope === "filtered" ? getFilteredUsageAggregate({ provider: "openai" }) : getUsageAggregate({ now: NOW });
    writeFileSync(path, line("one"));
    expect(requests(await read())).toBe(1);
    appendFileSync(path, JSON.stringify({
      ...entry("oversized"), padding: "x".repeat(usageLedgerScannerModule.USAGE_LEDGER_MAX_LINE_BYTES),
    }));
    const unfinished = await read();
    expect(unfinished).toMatchObject({ usageIncomplete: true });
    expect(requests(unfinished)).toBe(1);
    appendFileSync(path, "\n" + line("two"));
    const completed = await read();
    expect(completed).toMatchObject({ usageIncomplete: true });
    expect(requests(completed)).toBe(2);
    expect(await read()).toMatchObject({ update: "unchanged", usageIncomplete: true });
    writeFileSync(path, line("replacement"));
    const rebuilt = await read();
    expect(rebuilt).toMatchObject({ update: "rebuild", usageIncomplete: false });
    expect(requests(rebuilt)).toBe(1);
  });

  test("custom cache keys isolate both endpoints and never poison preset aggregates", async () => {
    const path = join(testDir, "usage.jsonl");
    const rows = [NOW - 2_000, NOW - 1_000, NOW].map((timestamp, index) => ({ ...entry(String(index)), timestamp }));
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const base = await getUsageAggregate();
    const firstWindow = { since: NOW - 2_000, until: NOW - 1_000 };
    const first = await getFilteredUsageAggregate({}, firstWindow);
    const same = await getFilteredUsageAggregate({}, { ...firstWindow });
    const differentStart = await getFilteredUsageAggregate({}, { since: NOW - 1_000, until: NOW - 1_000 });
    const differentEnd = await getFilteredUsageAggregate({}, { since: NOW - 2_000, until: NOW });
    expect(same.accumulator).toBe(first.accumulator);
    expect(same.update).toBe("unchanged");
    expect(requests(first)).toBe(2);
    expect(requests(differentStart)).toBe(1);
    expect(requests(differentEnd)).toBe(3);
    expect((await getUsageAggregate()).accumulator).toBe(base.accumulator);
    expect(requests(base)).toBe(3);
    expect(base.accumulator.summarize("all", NOW).customWindow).toBeUndefined();
    for (let index = 1; index <= 7; index++) {
      await getFilteredUsageAggregate({}, { since: NOW, until: NOW + index });
    }
    expect(usageAggregateRetainedStats().count).toBe(1 + Math.min(10, MAX_RETAINED_FILTERED_AGGREGATES));
  });

  test("custom incremental clones filter appended rows and rebuild with changed prices", async () => {
    const path = join(testDir, "usage.jsonl");
    const window = { since: NOW - 1_000, until: NOW };
    writeFileSync(path, line("one"));
    const original = await getFilteredUsageAggregate({}, window);
    appendFileSync(path, [
      { ...entry("inside"), timestamp: NOW },
      { ...entry("outside"), timestamp: NOW + 1 },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const appended = await getFilteredUsageAggregate({}, window);
    expect(appended.update).toBe("append");
    expect(requests(original)).toBe(1);
    expect(requests(appended)).toBe(2);
    expect(appended.accumulator.snapshotWindow.end).toBe(NOW + 1);
    refreshUserCostOverlays({ providers: { openai: { modelCosts: {
      "gpt-5.5": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    } } } } as unknown as OcxConfig);
    const rebuilt = await getFilteredUsageAggregate({}, window);
    expect(rebuilt.update).toBe("rebuild");
    expect(rebuilt.accumulator.summarize("today", NOW)).toMatchObject({
      customWindow: true, ...window, summary: { requests: 2 },
    });
    expect(rebuilt.accumulator.summarize("all", NOW).summary.estimatedCostUsd).toBeCloseTo(0.000006, 10);
  });

  test("append and rebuild preserve unresolved attribution and restricted pricing without ledger changes", async () => {
    const path = join(testDir, "usage.jsonl");
    writeFileSync(path, line("ordinary"));
    await getUsageAggregate();
    const model = "anthropic/claude-3-haiku-20240307";
    const fallback = { ...entry("fallback"), provider: "kimi", model,
      routeDecision: buildRouteDecisionTrace({ requestedModel: model, routeKind: "default-provider", selected: { provider: "kimi", model, reason: "default-provider" } }),
    };
    appendFileSync(path, `${JSON.stringify(fallback)}\n`);
    const before = readFileSync(path, "utf8");
    const appended = await getUsageAggregate();
    expect(appended.update).toBe("append");
    const summary = appended.accumulator.summarize("all", NOW);
    expect(summary.summary).toMatchObject({ requests: 2, totalTokens: 4 });
    expect(summary.models.find(row => row.provider === "kimi")).toMatchObject({ model, hasUnresolvedRequestedModel: true, unpricedRequests: 1 });
    expect(summary.models.find(row => row.provider === "kimi")?.estimatedCostUsd).toBeUndefined();
    const filtered = (await getFilteredUsageAggregate({ provider: "kimi" })).accumulator.summarize("all", NOW);
    expect(filtered.models[0]).toMatchObject({ hasUnresolvedRequestedModel: true, totalTokens: 2 });
    resetUsageAggregateCacheForTests();
    const rebuilt = (await getUsageAggregate()).accumulator.summarize("all", NOW);
    expect(rebuilt).toEqual(summary);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
  test("settled filtered callers reuse a bounded retained aggregate", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), `${line("one")}${line("two")}`);
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let scans = 0;
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scans += 1;
        return originalScan(options);
      });
    try {
      const [first, concurrent] = await Promise.all([
        getFilteredUsageAggregate({ provider: " OpenAI " }),
        getFilteredUsageAggregate({ provider: "openai" }),
      ]);
      const retained = await getFilteredUsageAggregate({ provider: "OPENAI" });
      const different = await getFilteredUsageAggregate({ provider: "anthropic" });

      // One shared ingest serves every filter; a distinct filter reads its candidates
      // instead of scanning the ledger again.
      expect(scans).toBe(1);
      expect(requests(first)).toBe(2);
      expect(first.accumulator).toBe(concurrent.accumulator);
      expect(retained.update).toBe("unchanged");
      expect(retained.accumulator).toBe(first.accumulator);
      expect(requests(different)).toBe(0);
      expect(different.filterIndex).toMatchObject({ totalRows: 2, candidateRows: 0, ingestPasses: 1 });
      expect(usageAggregateRetainedStats().count).toBe(2);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("distinct filtered reads have bounded concurrency while identical callers share a flight", async () => {
    // One matching row per filter, so every flight reaches the per-filter ledger read.
    writeFileSync(join(testDir, "usage.jsonl"), [0, 1, 2, 3]
      .map(index => `${JSON.stringify({ ...entry(`row-${index}`), provider: `provider-${index}` })}\n`)
      .join(""));
    const originalRead = usageLedgerScannerModule.readUsageLedgerRowsAtOffsets;
    let releaseScans!: () => void;
    const scansBlocked = new Promise<void>(resolve => { releaseScans = resolve; });
    const scanSpy = spyOn(usageLedgerScannerModule, "readUsageLedgerRowsAtOffsets")
      .mockImplementation(async options => {
        await scansBlocked;
        return originalRead(options);
      });
    try {
      const flights = Array.from({ length: 4 }, (_, index) =>
        getFilteredUsageAggregate({ provider: `provider-${index}` }));
      await Bun.sleep(0);
      expect(scanSpy).toHaveBeenCalledTimes(4);

      const shared = getFilteredUsageAggregate({ provider: "provider-0" });
      await expect(getFilteredUsageAggregate({ provider: "provider-4" }))
        .rejects.toThrow("too many concurrent filtered usage aggregates");
      expect(scanSpy).toHaveBeenCalledTimes(4);

      releaseScans();
      const results = await Promise.all([...flights, shared]);
      expect(results[4]!.accumulator).toBe(results[0]!.accumulator);
    } finally {
      releaseScans();
      scanSpy.mockRestore();
    }
  });

  const passive = (provider: string, signal?: AbortSignal) =>
    runPassiveRead(() => getFilteredUsageAggregate({ provider }, undefined, signal));
  const busy = "too many concurrent filtered usage aggregates";

  async function withOccupiedFilteredSlots(check: (release: () => void) => Promise<void>) {
    writeFileSync(join(testDir, "usage.jsonl"), [0, 1, 2, 3]
      .map(index => JSON.stringify({ ...entry(`row-${index}`), provider: `active-${index}` }) + "\n")
      .join(""));
    let release!: () => void;
    let ready!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const occupied = new Promise<void>(resolve => { ready = resolve; });
    const originalRead = usageLedgerScannerModule.readUsageLedgerRowsAtOffsets;
    let started = 0;
    const scans = spyOn(usageLedgerScannerModule, "readUsageLedgerRowsAtOffsets")
      .mockImplementation(async options => {
        if (++started === 4) ready();
        await blocked;
        return originalRead(options);
      });
    const active = Array.from({ length: 4 }, (_, i) => getFilteredUsageAggregate({ provider: `active-${i}` }));
    try {
      await occupied;
      await check(release);
    } finally {
      release();
      await Promise.allSettled(active);
      scans.mockRestore();
    }
  }

  test("passive readers released by Home share bounded slots and reclaim expired waits", async () => {
    await withOccupiedFilteredSlots(async release => {
      const timers = spyOn(globalThis, "setTimeout");
      const reads = spyOn(usageFilterIndex, "readUsageFilterCandidatesPassive");
      try {
        trackHomeUsageFilterIndexWork(null, Promise.resolve());
        const queued = Array.from({ length: 29 }, (_, i) => passive(`queued-${i}`));
        const shared = passive("queued-1");
        const controller = new AbortController();
        const duplicate = passive("queued-1", controller.signal);
        const sole = passive("withdrawn", controller.signal);
        await expect(passive("queued-1")).rejects.toThrow(busy);
        const waits = timers.mock.calls.filter(([, delay]) => delay === 2_000);
        expect(waits).toHaveLength(32);
        const cancelled = Promise.allSettled([duplicate, sole]);
        controller.abort(new Error("disconnected"));
        expect((await cancelled).map(result => result.status === "rejected" && result.reason))
          .toEqual([controller.signal.reason, controller.signal.reason]);
        const expired = expect(queued[0]).rejects.toThrow(busy);
        const expire: unknown = waits[0]![0];
        if (typeof expire !== "function") throw new Error("missing slot expiry");
        expire();
        await expired;

        trackHomeUsageFilterIndexWork(null, Promise.resolve());
        const preCancelled = passive("already-gone", controller.signal);
        const replacements = Array.from({ length: 3 }, (_, i) => passive(`replacement-${i}`));
        await Promise.all([
          expect(preCancelled).rejects.toThrow("disconnected"),
          expect(passive("overflow")).rejects.toThrow(busy),
        ]);
        release();
        const results = await Promise.all([...queued.slice(1), ...replacements, shared]);
        expect(results.at(-1)).toBe(results[0]);
        expect(reads).toHaveBeenCalledTimes(31);
      } finally {
        reads.mockRestore();
        timers.mockRestore();
      }
    });
  });

  test("a slot handoff skips expired readers before their timers fire", async () => {
    await withOccupiedFilteredSlots(async release => {
      const clock = spyOn(performance, "now").mockReturnValue(1);
      const reads = spyOn(usageFilterIndex, "readUsageFilterCandidatesPassive");
      try {
        trackHomeUsageFilterIndexWork(null, Promise.resolve());
        const late = Promise.allSettled([passive("expired"), passive("shared")]);
        await Bun.sleep(0);
        clock.mockReturnValue(2_000);
        trackHomeUsageFilterIndexWork(null, Promise.resolve());
        const fresh = Promise.all([passive("shared"), passive("shared")]);
        await Bun.sleep(0);
        clock.mockReturnValue(2_001);
        release();
        const [first, second] = await fresh;
        expect(first).toBe(second);
        expect((await late).map(result => result.status === "rejected" && result.reason.message))
          .toEqual([busy, busy]);
        expect(reads).toHaveBeenCalledTimes(1);
      } finally {
        reads.mockRestore();
        clock.mockRestore();
      }
    });
  });

  test("filtered retention invalidates when pricing inputs change", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), line("one"));
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let scans = 0;
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scans += 1;
        return originalScan(options);
      });
    try {
      const first = await getFilteredUsageAggregate({ provider: "openai" });
      refreshUserCostOverlays({
        providers: {
          openai: {
            modelCosts: {
              "gpt-5.5": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
            },
          },
        },
      } as unknown as OcxConfig);
      const refreshed = await getFilteredUsageAggregate({ provider: "openai" });

      // Repricing rebuilds the accumulator from the same index; it does not re-ingest.
      expect(scans).toBe(1);
      expect(refreshed.update).toBe("rebuild");
      expect(refreshed.filterIndex?.ingestPasses).toBe(1);
      expect(refreshed.accumulator).not.toBe(first.accumulator);
      expect(usageAggregateRetainedStats().count).toBe(1);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("filtered retention incrementally folds an ordinary append", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), line("one"));
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scanStarts.push(options.startAtBytes ?? 0);
        return originalScan(options);
      });
    try {
      const first = await getFilteredUsageAggregate({ provider: "openai" });
      appendFileSync(join(testDir, "usage.jsonl"), line("two"));
      const appended = await getFilteredUsageAggregate({ provider: "openai" });

      expect(requests(first)).toBe(1);
      expect(appended.update).toBe("append");
      expect(requests(appended)).toBe(2);
      expect(scanStarts).toHaveLength(2);
      expect(scanStarts[0]).toBe(0);
      expect(scanStarts[1]).toBeGreaterThan(0);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("a missing ledger is retained as an unchanged empty aggregate", async () => {
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let scans = 0;
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scans += 1;
        return originalScan(options);
      });
    try {
      const first = await getUsageAggregate({ now: NOW });
      const second = await getUsageAggregate({ now: NOW });
      expect(scans).toBe(1);
      expect(requests(first)).toBe(0);
      expect(second.update).toBe("unchanged");
      expect(second.accumulator).toBe(first.accumulator);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("a ChangeTime-only move of the ledger is a content change on POSIX and not on win32", async () => {
    const base: UsageLogRevision = { path: "usage.jsonl", dev: "1", ino: "2", birthtimeMs: 3, size: 4, mtimeMs: 5, ctimeMs: 6 };
    const moved = { ...base, ctimeMs: 7 };
    expect(usageLogRevisionKey(moved, "linux")).not.toBe(usageLogRevisionKey(base, "linux"));
    expect(usageLogRevisionKey(moved, "darwin")).not.toBe(usageLogRevisionKey(base, "darwin"));
    expect(usageLogRevisionKey(moved, "win32")).toBe(usageLogRevisionKey(base, "win32"));
    for (const field of ["path", "dev", "ino", "birthtimeMs", "size", "mtimeMs"] as const) {
      const changed = { ...base, [field]: typeof base[field] === "number" ? 99 : "99" };
      expect(usageLogRevisionKey(changed, "win32"), field).not.toBe(usageLogRevisionKey(base, "win32"));
    }
  });

  test.skipIf(process.platform === "win32")("win32 reuses every retained aggregate after a ChangeTime-only move", async () => {
    const ledgerPath = join(testDir, "usage.jsonl");
    writeFileSync(ledgerPath, `${line("one")}${line("two")}`);
    const mode = statSync(ledgerPath).mode & 0o777;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const moveChangeTimeOnly = async () => {
      const before = statSync(ledgerPath);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        chmodSync(ledgerPath, (statSync(ledgerPath).mode & 0o777) === mode ? 0o640 : mode);
        if (statSync(ledgerPath).ctimeMs !== before.ctimeMs) break;
        await Bun.sleep(5);
      }
      const after = statSync(ledgerPath);
      expect(after.ctimeMs).not.toBe(before.ctimeMs);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.size).toBe(before.size);
    };
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      const base = await getUsageAggregate({ now: NOW });
      const filtered = await getFilteredUsageAggregate({ provider: "openai" });
      await moveChangeTimeOnly();
      const baseAgain = await getUsageAggregate({ now: NOW });
      const filteredAgain = await getFilteredUsageAggregate({ provider: "openai" });
      expect(baseAgain.update).toBe("unchanged");
      expect(baseAgain.accumulator).toBe(base.accumulator);
      expect(filteredAgain.update).toBe("unchanged");
      expect(filteredAgain.accumulator).toBe(filtered.accumulator);
      // The moved ChangeTime must not hide a real append on the same retained state.
      appendFileSync(ledgerPath, line("three"));
      expect(requests(await getUsageAggregate({ now: NOW }))).toBe(3);
      expect((await getFilteredUsageAggregate({ provider: "openai" })).update).toBe("append");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }

    // The same move on this platform's own rules is still a rewrite signal.
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
    await getFilteredUsageAggregate({ provider: "openai" });
    await moveChangeTimeOnly();
    expect((await getFilteredUsageAggregate({ provider: "openai" })).update).toBe("rebuild");
  });

  test("concurrent cold callers share one full base scan", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), `${line("one")}${line("two")}`);
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scanStarts.push(options.startAtBytes ?? 0);
        return originalScan(options);
      });
    try {
      const [first, second] = await Promise.all([
        getUsageAggregate({ now: NOW }),
        getUsageAggregate({ now: NOW }),
      ]);
      expect(scanStarts).toEqual([0]);
      expect(requests(first)).toBe(2);
      expect(requests(second)).toBe(2);
      expect(first.accumulator).toBe(second.accumulator);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("a shrink discards the checkpoint and performs a full rebuild", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), `${line("one")}${line("two")}${line("three")}`);
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scanStarts.push(options.startAtBytes ?? 0);
        return originalScan(options);
      });
    try {
      const rebuilt = await getUsageAggregate({ now: NOW });
      expect(requests(rebuilt)).toBe(3);

      appendFileSync(join(testDir, "usage.jsonl"), line("four"));
      const appended = await getUsageAggregate({ now: NOW });
      expect(appended.update).toBe("append");
      expect(requests(appended)).toBe(4);

      writeFileSync(join(testDir, "usage.jsonl"), line("new"));
      const afterShrink = await getUsageAggregate({ now: NOW });
      expect(afterShrink.update).toBe("rebuild");
      expect(requests(afterShrink)).toBe(1);
      expect(scanStarts).toHaveLength(3);
      expect(scanStarts[0]).toBe(0);
      expect(scanStarts[1]).toBeGreaterThan(0);
      expect(scanStarts[2]).toBe(0);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("app-owned eviction makes the next caller perform a full rebuild", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), line("one"));
    const usageStore = APP_OWNED_RETAINED_STORE_REGISTRATIONS
      .find(registration => registration.id === "usage_snapshot");
    if (!usageStore) throw new Error("usage_snapshot retained-store registration is missing");
    registerRetainedStore(usageStore);

    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        scanStarts.push(options.startAtBytes ?? 0);
        return originalScan(options);
      });
    try {
      await getUsageAggregate({ now: NOW });
      expect(usageAggregateRetainedStats().count).toBe(1);

      configureAppOwnedMemoryBudget(0);
      enforceAppOwnedMemoryBudget();
      expect(usageAggregateRetainedStats().count).toBe(0);

      configureAppOwnedMemoryBudget(DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES);
      const rebuilt = await getUsageAggregate({ now: NOW });
      expect(rebuilt.update).toBe("rebuild");
      expect(requests(rebuilt)).toBe(1);
      expect(scanStarts).toEqual([0, 0]);
    } finally {
      scanSpy.mockRestore();
    }
  });

  test("an oversized append retains normal rows and its incomplete marker until rebuild", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), line("one"));
    const originalScan = usageLedgerScannerModule.scanUsageLedgerCooperatively;
    let forceOversizedAppend = false;
    const scanStarts: number[] = [];
    const scanSpy = spyOn(usageLedgerScannerModule, "scanUsageLedgerCooperatively")
      .mockImplementation(async options => {
        const start = options.startAtBytes ?? 0;
        scanStarts.push(start);
        const result = await originalScan(options);
        return forceOversizedAppend && start > 0
          ? { ...result, oversizedRows: result.oversizedRows + 1 }
          : result;
      });
    try {
      const original = await getUsageAggregate({ now: NOW });
      expect(requests(original)).toBe(1);

      appendFileSync(join(testDir, "usage.jsonl"), line("two"));
      forceOversizedAppend = true;
      const partial = await getUsageAggregate({ now: NOW });
      expect(partial).toMatchObject({ update: "append", usageIncomplete: true });
      expect(requests(partial)).toBe(2);
      expect(requests(original)).toBe(1);
      expect(original).toMatchObject({ usageIncomplete: false });
      expect(usageAggregateRetainedStats().count).toBe(1);

      forceOversizedAppend = false;
      const unchanged = await getUsageAggregate({ now: NOW });
      expect(unchanged).toMatchObject({ update: "unchanged", usageIncomplete: true });
      expect(requests(unchanged)).toBe(2);
      writeFileSync(join(testDir, "usage.jsonl"), line("replaced"));
      const rebuilt = await getUsageAggregate({ now: NOW });
      expect(rebuilt).toMatchObject({ update: "rebuild", usageIncomplete: false });
      expect(requests(rebuilt)).toBe(1);
      expect(scanStarts).toHaveLength(3);
      expect(scanStarts[0]).toBe(0);
      expect(scanStarts[1]).toBeGreaterThan(0);
      expect(scanStarts[2]).toBe(0);
    } finally {
      scanSpy.mockRestore();
    }
  });
});
