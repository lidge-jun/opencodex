import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { usageLogPath } from "../../src/usage/log";
import { protectedHomeForTests } from "../../src/lib/test-home-guard";
import {
  addRequestLog,
  clearRequestLogsForTests,
  evictOldestRequestLogForBudget,
  getRequestLogEntries,
  hydrateRequestLogsFromDisk,
  rehydrateRequestLogsAfterLedgerReplacement,
  type RequestLogEntry,
} from "../../src/server/request-log";
import { mergeLogDelta } from "../../gui/src/pages/log-poll";
import type { OcxConfig } from "../../src/types";
import { markNativeGeminiProtocol, protocolTraceForRequest } from "../../src/protocols/trace";
import { buildRouteDecisionTrace } from "../../src/routing/trace";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { summarizeUsage } from "../../src/usage/summary";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";

interface LogPollEnvelope {
  logs: Array<Record<string, unknown>>;
  cursor: string;
  reset: boolean;
  generatedAt: number;
  timeZone: string;
  total: number;
  classifierStage?: "all" | "stage1" | "stage2";
}

async function readLogPoll(query = "", cursor?: string): Promise<LogPollEnvelope> {
  const url = new URL(`http://localhost/api/logs?${query}`);
  if (cursor) url.searchParams.set("cursor", cursor);
  const before = Date.now();
  const response = await handleManagementAPI(new Request(url), url, config);
  expect(response?.status).toBe(200);
  const body = await response!.json() as LogPollEnvelope;
  expect(body.generatedAt).toBeGreaterThanOrEqual(before);
  expect(body.generatedAt).toBeLessThanOrEqual(Date.now());
  expect(body.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(typeof body.cursor).toBe("string");
  return body;
}

const config = { providers: [] } as unknown as OcxConfig;

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  // The request log is process-wide: start empty so the first case does not read a row an
  // earlier file left behind (a one-process tests/server run handed it a Kiro entry).
  clearRequestLogsForTests();
  // addRequestLog persists to usage.jsonl; without a scratch OPENCODEX_HOME a bare
  // `bun test <file>` run from outside the repo (no bunfig preload) writes these
  // fixture rows into the real ~/.opencodex log and poisons the GUI Usage page.
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-logs-metrics-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  clearRequestLogsForTests();
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

async function readLogs(): Promise<Array<Record<string, any>>> {
  const url = new URL("http://localhost/api/logs");
  const response = await handleManagementAPI(new Request(url), url, config);
  expect(response?.status).toBe(200);
  const body = await response!.json() as { logs?: Array<Record<string, any>>; timeZone?: string };
  expect(typeof body.timeZone).toBe("string");
  expect(body.timeZone!.length).toBeGreaterThan(0);
  return body.logs ?? [];
}

function baseEntry(overrides: Partial<RequestLogEntry>): RequestLogEntry {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    timestamp: Date.now(),
    model: "claude-3-haiku-20240307",
    provider: "anthropic",
    status: 200,
    durationMs: 2000,
    usageStatus: "reported",
    ...overrides,
  };
}

describe("GET /api/logs display metrics", () => {
  test("classifier selectors compose before live pagination and distinguish marked from all traffic", async () => {
    addRequestLog(baseEntry({ requestId: "one", timestamp: 1000, classifierStage: "stage1" }));
    for (let index = 0; index < 130; index += 1) addRequestLog(baseEntry({ requestId: `ordinary-${index}`, timestamp: 1000 }));
    addRequestLog(baseEntry({ requestId: "two", timestamp: 1000, classifierStage: "stage2" }));
    addRequestLog(baseEntry({ requestId: "one-new", timestamp: 1000, classifierStage: "stage1" }));
    addRequestLog(baseEntry({ requestId: "other-provider", timestamp: 1000, provider: "openai", classifierStage: "stage1" }));
    for (const [query, expected, total] of [
      ["classifierStage=all&provider=anthropic&limit=1", ["one-new"], 3],
      ["classifierStage=all&provider=anthropic&limit=1&offset=1", ["two"], 3],
      ["classifierStage=all&provider=anthropic&limit=1&offset=2", ["one"], 3],
      ["classifierStage=stage1&provider=anthropic&tail=1", ["one-new"], 1],
      ["classifierStage=stage2&model=claude-3-haiku-20240307", ["two"], 1],
      ["classifierStage=stage2&status=500", [], 0],
      ["classifierStage=all&provider=missing", [], 0],
      ["limit=1", ["other-provider"], 134],
    ] as const) {
      const body = await readLogPoll(query);
      expect(body.logs.map(row => row.requestId)).toEqual([...expected]);
      expect(body.total).toBe(total);
      const selector = new URLSearchParams(query).get("classifierStage");
      if (selector === null) expect(body).not.toHaveProperty("classifierStage");
      else expect(body.classifierStage).toBe(selector);
    }
    const first = await readLogPoll("classifierStage=stage1");
    const switched = await readLogPoll("classifierStage=stage2", first.cursor);
    expect(switched.reset).toBe(true);
    expect(switched.logs.map(row => row.requestId)).toEqual(["two"]);
    for (const selector of ["all", "stage1", "stage2"] as const) {
      const query = `classifierStage=${selector}`;
      const snapshot = await readLogPoll(query);
      expect(snapshot.classifierStage).toBe(selector);
      const empty = await readLogPoll(query, snapshot.cursor);
      expect(empty.logs).toEqual([]);
      expect(empty.classifierStage).toBe(selector);
      addRequestLog(baseEntry({ requestId: `follow-${selector}`, classifierStage: selector === "all" ? "stage1" : selector }));
      const appended = await readLogPoll(query, empty.cursor);
      expect(appended.logs.map(row => row.requestId)).toEqual([`follow-${selector}`]);
      expect(appended.classifierStage).toBe(selector);
    }
    const unfiltered = await readLogPoll();
    expect(unfiltered).not.toHaveProperty("classifierStage");
    expect(await readLogPoll("", unfiltered.cursor)).not.toHaveProperty("classifierStage");
  });

  test("live API rejects invalid or repeated classifier selectors instead of silently widening", async () => {
    for (const selector of ["", "unknown", "STAGE1", "stage1&classifierStage=stage2", "all&classifierStage=all"]) {
      const url = new URL(`http://localhost/api/logs?classifierStage=${selector}`);
      const response = await handleManagementAPI(new Request(url), url, config);
      expect(response?.status).toBe(400);
      expect(await response!.json()).toMatchObject({ error: { code: "invalid_classifier_stage" } });
    }
  });

  test("native Gemini OAuth replay reports only the subtotal of priced attempts", async () => {
    const provider = "google-antigravity", model = "gemini-4-neon-medium";
    const usage = { inputTokens: 100, outputTokens: 10 };
    const attempt = { provider, model, adapter: "google", durationMs: 100, sendCount: 1, accountLogLabel: "o123abc" as const };
    const row = baseEntry({
      provider, model, usage, usageStatus: "unreported",
      attempts: [
        { ...attempt, ordinal: 1, status: 401, recoveryKinds: [], usageStatus: "unreported" },
        { ...attempt, ordinal: 2, status: 200, recoveryKinds: ["oauth-401"], usageStatus: "reported", usage },
      ],
    });
    markNativeGeminiProtocol(row);
    row.protocolTrace = protocolTraceForRequest(row, undefined);
    addRequestLog(row);
    const ledgerBefore = readFileSync(usageLogPath(), "utf8");
    const [dto] = await readLogs();
    expect(dto!.attempts[0].displayMetrics.cost.kind).toBe("unavailable");
    expect(dto!.attempts[1].displayMetrics.cost.kind).toBe("value");
    const subtotalUsd = dto!.attempts[1].displayMetrics.cost.estimate.cost.total;
    expect(subtotalUsd).toBeGreaterThan(0);
    expect(dto!.displayMetrics.cost).toEqual({ kind: "partial", subtotalUsd, unpricedAttempts: 1 });
    expect(dto!.attempts.map((item: { accountLogLabel: string }) => item.accountLogLabel)).toEqual(["o123abc", "o123abc"]);
    expect(readFileSync(usageLogPath(), "utf8")).toBe(ledgerBefore);
  });

  test("parent, individual attempt DTO and summary agree on unresolved slash cost without rewriting history", async () => {
    const model = "anthropic/claude-3-haiku-20240307";
    const row = baseEntry({
      requestId: "unresolved", provider: "kimi", model,
      usage: { inputTokens: 100, outputTokens: 10 }, totalTokens: 110,
      routeDecision: buildRouteDecisionTrace({ requestedModel: model, routeKind: "default-provider", selected: { provider: "kimi", model, reason: "default-provider" } }),
      attempts: [{
        ordinal: 1, provider: "kimi", model, adapter: "openai-chat", status: 200, durationMs: 1000,
        sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 10 }, totalTokens: 110,
      }],
    });
    addRequestLog(row);
    const ledgerBefore = readFileSync(usageLogPath(), "utf8");
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "combo_attempt_unavailable" });
    expect(dto!.attempts[0].displayMetrics.cost).toEqual({ kind: "unavailable", reason: "price_unmatched" });
    expect(dto!.attempts[0].displayMetrics.tokPerSecond.kind).toBe("value");
    const summary = summarizeUsage([{ ...row, accountLogLabel: undefined }], "all", Date.now());
    expect(summary.models[0]).toMatchObject({ provider: "kimi", model, totalTokens: 110, hasUnresolvedRequestedModel: true, unpricedRequests: 1 });
    expect(summary.models[0]?.estimatedCostUsd).toBeUndefined();
    expect(readFileSync(usageLogPath(), "utf8")).toBe(ledgerBefore);
    expect(getRequestLogEntries()[0]?.attempts?.[0]).not.toHaveProperty("allowModelLevelFallback");
    expect(getRequestLogEntries()[0]?.attempts?.[0]).not.toHaveProperty("displayMetrics");
  });

  test("bare fallback annotation keeps parent and attempt pricing; another attempt is not restricted by parent trace", async () => {
    const model = "claude-3-haiku-20240307";
    const row = baseEntry({
      requestId: "bare-fallback", provider: "kimi", model,
      usage: { inputTokens: 100, outputTokens: 10 },
      routeDecision: buildRouteDecisionTrace({ requestedModel: model, routeKind: "default-provider", selected: { provider: "kimi", model, reason: "default-provider" } }),
      attempts: [{
        ordinal: 1, provider: "kimi", model, adapter: "openai-chat", status: 200, durationMs: 1000,
        sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 10 },
      }],
    });
    addRequestLog(row);
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.attempts[0].displayMetrics.cost.kind).toBe("value");
    expect(summarizeUsage([{ ...row, accountLogLabel: undefined }], "all", Date.now()).models[0]).toMatchObject({ hasUnresolvedRequestedModel: true, pricedRequests: 1 });
    clearRequestLogsForTests();
    const selector = `anthropic/${model}`;
    addRequestLog({ ...row, requestId: "retargeted", routeDecision: buildRouteDecisionTrace({
      requestedModel: selector, routeKind: "default-provider", selected: { provider: "kimi", model: selector, reason: "default-provider" },
    }), attempts: row.attempts!.map(attempt => ({ ...attempt, provider: "fixture-aggregator", model: selector })) });
    const [retargeted] = await readLogs();
    expect(retargeted!.displayMetrics.cost.kind).toBe("value");
    expect(retargeted!.attempts[0].displayMetrics.cost.kind).toBe("value");
  });

  test("parent-only unresolved slash cost agrees with summary", async () => {
    const model = "anthropic/claude-3-haiku-20240307";
    const row = baseEntry({ provider: "kimi", model, usage: { inputTokens: 100, outputTokens: 10 },
      routeDecision: buildRouteDecisionTrace({ requestedModel: model, routeKind: "default-provider", selected: { provider: "kimi", model, reason: "default-provider" } }),
    });
    addRequestLog(row);
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "price_unmatched" });
    expect(summarizeUsage([{ ...row, accountLogLabel: undefined }], "all", Date.now()).summary.unpricedRequests).toBe(1);
  });
  test("reports filtered total before limit pagination", async () => {
    addRequestLog(baseEntry({ requestId: "ok-a", provider: "anthropic", status: 200 }));
    addRequestLog(baseEntry({ requestId: "ok-b", provider: "anthropic", status: 200 }));
    addRequestLog(baseEntry({ requestId: "fail", provider: "openai", status: 500 }));
    const url = new URL("http://localhost/api/logs?provider=anthropic&limit=1");
    const response = await handleManagementAPI(new Request(url), url, config);
    expect(response?.status).toBe(200);
    const body = await response!.json() as { total?: number; logs?: Array<{ requestId?: string }> };
    expect(body.total).toBe(2);
    expect(body.logs?.map(row => row.requestId)).toEqual(["ok-b"]);
  });

  test("adds tok/s and cost without mutating the stored log", async () => {
    addRequestLog(baseEntry({
      usage: { inputTokens: 1000, outputTokens: 240 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.tokPerSecond).toEqual({ kind: "value", value: 120, estimated: false });
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.displayMetrics.cost.estimate.cost.total).toBeGreaterThan(0);
    expect(dto!.displayMetrics.cost.estimate.price.source).toBe("jawcode");
    // stored entry stays clean
    expect(Object.hasOwn(getRequestLogEntries()[0]!, "displayMetrics")).toBe(false);
  });

  test("estimated positive output marks tok/s estimated and keeps cost value", async () => {
    addRequestLog(baseEntry({
      usageStatus: "estimated",
      usage: { inputTokens: 500, outputTokens: 25, estimated: true },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.tokPerSecond).toEqual({ kind: "value", value: 12.5, estimated: true });
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.displayMetrics.cost.estimate.estimated).toBe(true);
    expect(dto!.displayMetrics.cost.estimateReasons).toContain("usage_estimated");
    expect(dto!.displayMetrics.cost.estimateReasons).toContain("cache_detail_missing");
  });

  test("confirmed xAI priority plus long context is exposed as a cost lower bound", async () => {
    addRequestLog(baseEntry({
      provider: "xai",
      model: "grok-4.6",
      usage: {
        inputTokens: 200_000,
        outputTokens: 10_000,
        cacheReadInputTokens: 50_000,
      },
      tierOutcome: {
        canonical: "priority",
        wireKind: "service-tier",
        wireValue: "priority",
        fastOutcome: "applied",
        confirmation: "confirmed",
        responseServiceTier: "priority",
      },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.displayMetrics.cost.estimate.priorityLowerBound).toBe(true);
    expect(dto!.displayMetrics.cost.estimate.cost.total).toBeCloseTo(0.77, 9);
    expect(dto!.displayMetrics.cost.estimateReasons).toContain("priority_lower_bound");
  });

  test("unmatched price is unavailable instead of zero", async () => {
    addRequestLog(baseEntry({
      provider: "no-such-provider",
      model: "no-such-model",
      usage: { inputTokens: 100, outputTokens: 10 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.tokPerSecond.kind).toBe("value");
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "price_unmatched" });
  });

  test("usage-missing rows are unavailable for both metrics", async () => {
    addRequestLog(baseEntry({ usageStatus: "unreported", usage: undefined }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.tokPerSecond).toEqual({ kind: "unavailable", reason: "usage_missing" });
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "usage_missing" });
  });

  test("zero output is output_missing, not 0 tok/s", async () => {
    addRequestLog(baseEntry({ usage: { inputTokens: 100, outputTokens: 0 } }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.tokPerSecond).toEqual({ kind: "unavailable", reason: "output_missing" });
  });

  test("enriches combo attempts and fails top-level cost closed on unmatched attempt", async () => {
    addRequestLog(baseEntry({
      model: "combo/my-combo",
      provider: "combo",
      usage: { inputTokens: 200, outputTokens: 20 },
      attempts: [
        {
          ordinal: 1,
          provider: "anthropic",
          model: "claude-3-haiku-20240307",
          adapter: "anthropic",
          status: 200,
          durationMs: 900,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "reported",
          usage: { inputTokens: 100, outputTokens: 10 },
        },
        {
          ordinal: 2,
          provider: "unpriced-provider",
          model: "unpriced-model",
          adapter: "openai-chat",
          status: 200,
          durationMs: 1100,
          sendCount: 1,
          recoveryKinds: [],
          usageStatus: "reported",
          usage: { inputTokens: 100, outputTokens: 10 },
        },
      ],
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "combo_attempt_unavailable" });
    expect(dto!.attempts).toHaveLength(2);
    expect(dto!.attempts[0].displayMetrics.cost.kind).toBe("value");
    expect(dto!.attempts[0].displayMetrics.tokPerSecond.kind).toBe("value");
    expect(dto!.attempts[1].displayMetrics.cost).toEqual({ kind: "unavailable", reason: "price_unmatched" });
  });

  test("legacy recoverable cache row is priced, not invalid_cache_breakdown", async () => {
    // canonical reading R=60,W=20 contradicts I=70; legacy retry recovers R=40,W=20.
    addRequestLog(baseEntry({
      usage: { inputTokens: 70, outputTokens: 10, cachedInputTokens: 60, cacheCreationInputTokens: 20 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost.kind).toBe("value");
  });

  test("doubly-contradictory cache row is invalid_cache_breakdown", async () => {
    addRequestLog(baseEntry({
      usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 60, cacheCreationInputTokens: 20 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "invalid_cache_breakdown" });
  });

  test("fixture usage rows land in the scratch home, never the default location", () => {
    // Pins the safety property this file's isolation exists for: addRequestLog
    // persists to usage.jsonl, so if the scratch-home hook is ever dropped (or a
    // future test logs before it runs), a bare `bun test <file>` from outside the
    // repo writes fixture rows into the developer's real ~/.opencodex log.
    const requestId = "safety-pin-usage-log-target";
    addRequestLog(baseEntry({ requestId }));

    const resolvedTarget = usageLogPath();
    expect(resolvedTarget).toBe(join(testDir, "usage.jsonl"));
    expect(readFileSync(resolvedTarget, "utf-8")).toContain(requestId);

    // The fixture must stay clear of both the protected home and the sandbox's default.
    const protectedHome = protectedHomeForTests();
    expect(protectedHome).toBeTruthy();
    expect(resolvedTarget).not.toBe(usageLogPath(protectedHome!));
    const sandboxHome = process.env.HOME;
    if (!sandboxHome || sandboxHome === process.env.OCX_REAL_HOME) throw new Error("test HOME was not isolated");
    const defaultTarget = usageLogPath(join(sandboxHome, ".opencodex"));
    expect(defaultTarget).not.toBe(resolvedTarget);
    if (existsSync(defaultTarget)) {
      expect(readFileSync(defaultTarget, "utf-8")).not.toContain(requestId);
    }
  });
});
import { ManagementRequest as Request } from "../helpers/management-auth";


describe("GET /api/logs snapshot polling", () => {
  beforeEach(() => clearRequestLogsForTests());

  test("poll application equals full reads across append, nested live mutation, eviction and clear", async () => {
    let accepted: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    const check = async (reset: boolean, deltaLength: number) => {
      const poll = await readLogPoll("limit=2000", cursor);
      expect(poll.reset).toBe(reset);
      expect(poll.logs).toHaveLength(deltaLength);
      accepted = !cursor || poll.reset ? poll.logs : [...accepted, ...poll.logs];
      const snapshot = await readLogPoll("limit=2000");
      expect(accepted).toEqual(snapshot.logs);
      expect(poll.total).toBe(snapshot.total);
      cursor = poll.cursor;
    };
    await check(false, 0);
    addRequestLog(baseEntry({ requestId: "older", usage: { inputTokens: 10, outputTokens: 5 } }));
    await check(false, 1);
    await check(false, 0);
    addRequestLog(baseEntry({ requestId: "newest", firstOutputMs: 4 }));
    await check(false, 1);
    getRequestLogEntries()[0]!.usage!.outputTokens = 15;
    await check(true, 2);
    getRequestLogEntries()[1]!.status = 500;
    delete getRequestLogEntries()[1]!.firstOutputMs;
    await check(true, 2);
    getRequestLogEntries()[0]!.attempts = [{
      ordinal: 1, provider: "anthropic", model: "claude-3-haiku-20240307", adapter: "anthropic",
      status: 200, durationMs: 50, sendCount: 1, recoveryKinds: [], usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 5 },
    }];
    await check(true, 2);
    getRequestLogEntries()[0]!.attempts![0]!.usage!.outputTokens = 20;
    await check(true, 2);
    // The newest cursor anchor survives this real memory-budget eviction.
    evictOldestRequestLogForBudget();
    await check(true, 1);
    clearRequestLogsForTests();
    await check(true, 0);
    await check(false, 0);
  });

  test("pagination/filter changes and shifted windows reset against the full filtered snapshot", async () => {
    for (const [requestId, provider] of [["a", "anthropic"], ["b", "openai"], ["c", "anthropic"]] as const) {
      addRequestLog(baseEntry({ requestId, provider }));
    }
    let query = "provider=anthropic&limit=1&offset=1";
    const initial = await readLogPoll(query);
    expect(initial.logs.map(row => row.requestId)).toEqual(["a"]);
    expect(initial.total).toBe(2);
    addRequestLog(baseEntry({ requestId: "d", provider: "anthropic" }));
    let poll = await readLogPoll(query, initial.cursor);
    expect(poll.reset).toBe(true);
    expect(poll.logs).toEqual((await readLogPoll(query)).logs);
    expect(poll.logs.map(row => row.requestId)).toEqual(["c"]);
    expect(poll.total).toBe(3);
    for (const changed of ["provider=openai&limit=1", "tail=2&limit=1", "model=absent", "status=5xx", "conversation=absent"]) {
      query = changed;
      poll = await readLogPoll(query, poll.cursor);
      const full = await readLogPoll(query);
      expect(poll.reset).toBe(true);
      expect(poll.logs).toEqual(full.logs);
      expect(poll.total).toBe(full.total);
    }
    const filtered = await readLogPoll("provider=openai");
    addRequestLog(baseEntry({ requestId: "not-in-filter", provider: "anthropic" }));
    expect(await readLogPoll("provider=openai", filtered.cursor))
      .toMatchObject({ logs: [], reset: false, cursor: filtered.cursor, total: 1 });
  });

  test("display-time cost changes reset even when raw entries are unchanged", async () => {
    const priceConfig: OcxConfig = { port: 0, defaultProvider: "fixture", providers: { fixture: {
      adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["fixture-model"],
      modelCosts: { "fixture-model": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
    } } };
    try {
      refreshUserCostOverlays(priceConfig);
      addRequestLog(baseEntry({ provider: "fixture", model: "fixture-model", usage: { inputTokens: 100, outputTokens: 10 } }));
      const initial = await readLogPoll();
      const rawBefore = structuredClone(getRequestLogEntries());
      priceConfig.providers.fixture!.modelCosts!["fixture-model"]!.output = 20;
      refreshUserCostOverlays(priceConfig);
      const changed = await readLogPoll("", initial.cursor);
      expect(changed.reset).toBe(true);
      expect(changed.logs[0]!.displayMetrics).not.toEqual(initial.logs[0]!.displayMetrics);
      expect(changed.logs).toEqual((await readLogPoll()).logs);
      expect(getRequestLogEntries()).toEqual(rawBefore);
    } finally {
      refreshUserCostOverlays(config);
    }
  });

  test("a full ring sends only the rows logged since the cursor and still resets for every other change", async () => {
    const seed = (prefix: string) => () => Array.from({ length: 2000 }, (_, index) =>
      ({ ...baseEntry({ requestId: `${prefix}-${index}`, timestamp: index + 1 }), client: "unknown" as const }));
    const append = (count: number) => { for (let index = 0; index < count; index++) addRequestLog(baseEntry({})); };
    expect(hydrateRequestLogsFromDisk(seed("seed"))).toBe(2000);
    let held = await readLogPoll("limit=2000");
    const check = async (reset: boolean, sent: number) => {
      const poll = await readLogPoll("limit=2000", held.cursor);
      expect({ reset: poll.reset, sent: poll.logs.length }).toEqual({ reset, sent });
      const logs = poll.reset ? poll.logs : mergeLogDelta(held.logs, poll.logs);
      expect(logs).toEqual((await readLogPoll("limit=2000")).logs);
      held = { ...poll, logs };
    };
    append(1);
    await check(false, 1);
    append(3);
    await check(false, 3);
    await check(false, 0);
    append(1);
    getRequestLogEntries()[7]!.status = 500;
    await check(true, 2000);
    // A budget eviction can be hidden by the next append before the client polls.
    evictOldestRequestLogForBudget();
    append(1);
    await check(true, 2000);
    evictOldestRequestLogForBudget();
    await check(true, 1999);
    append(2);
    await check(false, 2);
    rehydrateRequestLogsAfterLedgerReplacement(seed("replacement"));
    await check(true, 2000);
  });

  test("a page of the newest rows follows new ones by the same rule, filtered or not", async () => {
    const append = (...ids: string[]) => {
      for (const requestId of ids) addRequestLog(baseEntry({ requestId, provider: requestId.startsWith("x") ? "openai" : "anthropic" }));
    };
    const ids = (poll: LogPollEnvelope) => poll.logs.map(row => row.requestId);
    append("a", "x1", "b", "c");
    const page = await readLogPoll("limit=3");
    const filtered = await readLogPoll("provider=anthropic&limit=3");
    append("x2", "d");
    const nextPage = await readLogPoll("limit=3", page.cursor);
    expect({ reset: nextPage.reset, ids: ids(nextPage) }).toEqual({ reset: false, ids: ["x2", "d"] });
    const nextFiltered = await readLogPoll("provider=anthropic&limit=3", filtered.cursor);
    expect({ reset: nextFiltered.reset, ids: ids(nextFiltered) }).toEqual({ reset: false, ids: ["d"] });
    // The row that left the filtered page was edited afterwards, so what the client holds is unproven.
    getRequestLogEntries()[0]!.status = 500;
    expect((await readLogPoll("provider=anthropic&limit=3", filtered.cursor)).reset).toBe(true);
    // A burst as large as the page keeps nothing the client already has.
    append("e", "f", "g");
    const burst = await readLogPoll("limit=3", nextPage.cursor);
    expect({ reset: burst.reset, ids: ids(burst) }).toEqual({ reset: true, ids: ["e", "f", "g"] });
  });

  test("a cursor whose count disagrees with its fingerprint resets the window", async () => {
    addRequestLog(baseEntry({ requestId: "first" }));
    addRequestLog(baseEntry({ requestId: "second" }));
    const initial = await readLogPoll("limit=2");
    const payload = JSON.parse(Buffer.from(initial.cursor, "base64url").toString());
    for (const n of [0, 3]) {
      const stale = Buffer.from(JSON.stringify({ ...payload, n })).toString("base64url");
      const poll = await readLogPoll("limit=2", stale);
      expect(poll.reset).toBe(true);
      expect(poll.logs).toEqual(initial.logs);
    }
  });

  test("legacy cursors reset; invalid cursors return generic errors without reflecting input", async () => {
    addRequestLog(baseEntry({ requestId: "private-row" }));
    const legacy = Buffer.from(JSON.stringify({ v: 1, t: 1, id: "private-row" })).toString("base64url");
    const poll = await readLogPoll("provider=anthropic", legacy);
    expect(poll.reset).toBe(true);
    const payload = Buffer.from(poll.cursor, "base64url").toString();
    expect(payload).not.toContain("private-row");
    expect(payload).not.toContain("anthropic");
    for (const cursor of ["", "private-invalid-cursor", "x".repeat(513)]) {
      const url = new URL("http://localhost/api/logs");
      url.searchParams.set("cursor", cursor);
      const response = await handleManagementAPI(new Request(url), url, config);
      expect(response?.status).toBe(400);
      expect(await response!.json()).toEqual({ error: { code: "invalid_cursor", message: "invalid cursor" } });
    }
  });
});

/**
 * #8452 — a credit-billed row was served as `{input:0,output:0,...,total:X}`, which the Logs
 * detail panel rendered as four token component charges of $0.0000 beside a nonzero total.
 * The DTO now names the billing basis so no client has to infer an allocation the proxy never had.
 */
describe("GET /api/logs credit-billed cost", () => {
  const creditConfig = {
    port: 0,
    defaultProvider: "kiro",
    providers: { kiro: { adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth", creditPriceUsd: 0.04 } },
  } as unknown as OcxConfig;
  const kiroUsage = { inputTokens: 600_000, outputTokens: 400, providerCredits: 1.95, estimated: true };

  afterEach(() => refreshUserCostOverlays(config));

  test("a credit row serves credits and price, never a fabricated token split", async () => {
    refreshUserCostOverlays(creditConfig);
    addRequestLog(baseEntry({ provider: "kiro", model: "claude-opus-5.5", usageStatus: "estimated", usage: kiroUsage }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 1.95, creditPriceUsd: 0.04 });
    expect(cost.estimate.cost.total).toBeCloseTo(1.95 * 0.04, 9);
  });

  test.each(["/api/logs", "/api/request-history", "/api/request-history/incomplete-credits", "/api/request-history/incomplete-credits/route-decision"])("%s omits incomplete credit readings", async path => {
    refreshUserCostOverlays(creditConfig);
    const incompleteUsage = { ...kiroUsage, providerCredits: -1 };
    addRequestLog(baseEntry({
      requestId: "incomplete-credits", provider: "kiro", model: "claude-opus-5.5",
      usageStatus: "estimated", usage: incompleteUsage,
      attempts: [
        { ordinal: 1, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: incompleteUsage },
        { ordinal: 2, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: { ...kiroUsage, providerCredits: 0 } },
      ],
    }));
    const url = new URL(path, "http://localhost");
    const response = await handleManagementAPI(new Request(url), url, config);
    expect(response?.status).toBe(200);
    const body = await response!.json();
    if (path.endsWith("/route-decision")) {
      expect(body.attemptSequence[0].usage).not.toHaveProperty("providerCredits");
      expect(body.attemptSequence[1].usage.providerCredits).toBe(0);
      return;
    }
    const dto = (body.logs ?? body.entries)?.find((row: Record<string, unknown>) => row.requestId === "incomplete-credits") ?? body;
    expect(dto.usage.outputTokens).toBe(kiroUsage.outputTokens);
    expect(dto.usage).not.toHaveProperty("providerCredits");
    expect(dto.attempts[0].usage).not.toHaveProperty("providerCredits");
    expect(dto.attempts[1].usage.providerCredits).toBe(0);
    const unavailable = { kind: "unavailable", reason: "credit_cost_unrepresentable" };
    expect(dto.displayMetrics.cost).toEqual(unavailable);
    expect(dto.attempts[0].displayMetrics.cost).toEqual(unavailable);
  });

  test("a mixed combo serves its per-attempt basis and a mixed parent marker", async () => {
    refreshUserCostOverlays(creditConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/mixed", usage: { inputTokens: 601_000, outputTokens: 500 },
      attempts: [
        { ordinal: 1, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: kiroUsage },
        { ordinal: 2, provider: "anthropic", model: "claude-3-haiku-20240307", adapter: "anthropic", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { inputTokens: 1_000, outputTokens: 100 } },
      ],
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.displayMetrics.cost.estimate.billing).toEqual({ source: "mixed" });
    expect(dto!.attempts[0].displayMetrics.cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 1.95, creditPriceUsd: 0.04 });
    expect(dto!.attempts[1].displayMetrics.cost.estimate.billing).toBeUndefined();
  });

  test("an unrepresentable credit charge is unavailable, not a token estimate", async () => {
    refreshUserCostOverlays(creditConfig);
    addRequestLog(baseEntry({
      provider: "kiro", model: "claude-opus-5.5", usageStatus: "estimated",
      usage: { inputTokens: 1_000, outputTokens: 10, providerCredits: Number.MAX_VALUE, estimated: true },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "credit_cost_unrepresentable" });
  });

  test("a corrupt token count on a token-priced row is unavailable, not null-bearing JSON", async () => {
    addRequestLog(baseEntry({
      provider: "anthropic", model: "claude-opus-5-5", usageStatus: "reported",
      usage: { inputTokens: 1e308, outputTokens: 1e308 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "invalid_usage" });
  });

  test("a mixed-price combo names per-attempt credit charges and a mixed parent", async () => {
    refreshUserCostOverlays({
      port: 0,
      defaultProvider: "kiro",
      providers: {
        kiro: { adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth", creditPriceUsd: 0.04 },
        "kiro-alt": { adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth", creditPriceUsd: 0.02 },
      },
    } as unknown as OcxConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/mixed", usage: { inputTokens: 1_200_000, outputTokens: 800 },
      attempts: [
        { ordinal: 1, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: kiroUsage },
        { ordinal: 2, provider: "kiro-alt", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: kiroUsage },
      ],
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.cost.kind).toBe("value");
    expect(dto!.displayMetrics.cost.estimate.billing).toEqual({ source: "mixed" });
    expect(dto!.attempts.map(attempt => attempt.displayMetrics.cost)).toEqual([
      expect.objectContaining({ kind: "value", estimate: expect.objectContaining({ billing: { source: "provider-credits", providerCredits: 1.95, creditPriceUsd: 0.04 } }) }),
      expect.objectContaining({ kind: "value", estimate: expect.objectContaining({ billing: { source: "provider-credits", providerCredits: 1.95, creditPriceUsd: 0.02 } }) }),
    ]);
  });

  test("a combo parent names an unrepresentable credit attempt instead of a generic missing price", async () => {
    refreshUserCostOverlays(creditConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/oversized", usage: { inputTokens: 601_000, outputTokens: 500 },
      attempts: [
        { ordinal: 1, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: kiroUsage },
        { ordinal: 2, provider: "kiro", model: "claude-opus-5.5", adapter: "kiro", status: 200, durationMs: 900, sendCount: 1, recoveryKinds: [], usageStatus: "estimated", usage: { inputTokens: 1_000, outputTokens: 10, providerCredits: Number.MAX_VALUE, estimated: true } },
      ],
    }));
    const [dto] = await readLogs();
    // The combo total is unavailable because one attempt is; the reason must point at the credit
    // price the operator set rather than at an ordinary unmatched price.
    expect(dto!.displayMetrics.cost).toEqual({ kind: "unavailable", reason: "credit_cost_unrepresentable" });
    expect(dto!.attempts[1].displayMetrics.cost).toEqual({ kind: "unavailable", reason: "credit_cost_unrepresentable" });
  });

  test("an oversized configured price is rejected before it can price anything", async () => {
    const { configSchema } = await import("../../src/config/schema/config-schema");
    const provider = { adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth" };
    const withPrice = (creditPriceUsd: number) => ({
      port: 0, defaultProvider: "kiro",
      providers: { kiro: { ...provider, creditPriceUsd } },
    });
    expect(configSchema.safeParse(withPrice(0.04)).success).toBe(true);
    const parsed = configSchema.safeParse(withPrice(1e308));
    expect(parsed.error?.issues.map(issue => issue.path)).toEqual([["providers", "kiro", "creditPriceUsd"]]);
  });
});

/**
 * #4057: the account label was persisted on the row and on every attempt long before anything
 * could read it back. `requestLogDto` carries it only because it spreads the entry — the sibling
 * projection `requestLogEntryFromPersistedUsage` rebuilds field by field and warns in its own
 * comment that a field missing there never reaches usage.jsonl. These assertions pin the served
 * contract so a future field-by-field rewrite of the DTO cannot drop the label silently.
 */
describe("GET /api/logs account identity", () => {
  beforeEach(() => clearRequestLogsForTests());

  test("serves the account label on the row and on each attempt, and filters on it", async () => {
    addRequestLog(baseEntry({ requestId: "main-row", provider: "openai", accountLogLabel: "main" }));
    addRequestLog(baseEntry({
      requestId: "pool-row",
      provider: "openai",
      accountLogLabel: "p3f9a1",
      attempts: [
        { ordinal: 1, provider: "openai", model: "gpt-test", adapter: "openai-responses", status: 429, durationMs: 4, sendCount: 1, recoveryKinds: [], usageStatus: "unreported", accountLogLabel: "main" },
        { ordinal: 2, provider: "openai", model: "gpt-test", adapter: "openai-responses", status: 200, durationMs: 6, sendCount: 1, recoveryKinds: [], usageStatus: "reported", accountLogLabel: "p3f9a1" },
      ],
    }));
    addRequestLog(baseEntry({ requestId: "unlabelled-row", provider: "xai" }));

    const all = await readLogPoll("limit=2000");
    const pool = all.logs.find(row => row.requestId === "pool-row")!;
    expect(pool.accountLogLabel).toBe("p3f9a1");
    expect((pool.attempts as Array<Record<string, unknown>>).map(attempt => attempt.accountLogLabel))
      .toEqual(["main", "p3f9a1"]);
    expect(all.logs.find(row => row.requestId === "unlabelled-row")!.accountLogLabel).toBeUndefined();

    // The pool row is reachable through the account that REFUSED it as well as the one that
    // served it, which is what makes the filter usable for quota debugging.
    expect((await readLogPoll("account=main")).logs.map(row => row.requestId)).toEqual(["main-row", "pool-row"]);
    expect((await readLogPoll("account=p3f9a1")).logs.map(row => row.requestId)).toEqual(["pool-row"]);
    expect((await readLogPoll("account=p000000")).logs).toEqual([]);
  });
});

/**
 * #4038 — Logs showed one rate that conflates first-token latency with delivery speed.
 * `tokensPerSecond` never subtracted TTFT, and the MetricSource Pick did not even include
 * `firstOutputMs`, so a decode-rate metric could not be computed at all.
 *
 * The history matters more than the arithmetic here. Contributor PR #4040 implemented this exact
 * metric and was closed unmerged as an unreliable estimate: proxy TTFT is not the provider's
 * generation window, and a small post-TTFT remainder makes the number explode. The issue stayed
 * open, so the repository held both an acceptance criterion and a rejection of the same feature.
 *
 * MIN_DECODE_WINDOW_MS is what answers that rejection, and
 * "a decode window under the floor yields no value" is the assertion that proves it. Everything
 * else here is scaffolding around that one case.
 */
describe("estimated decode rate (#4038)", () => {
  test("subtracts TTFT, and leaves the end-to-end rate exactly as it was", async () => {
    addRequestLog(baseEntry({
      durationMs: 10_000,
      firstOutputMs: 2_000,
      usage: { inputTokens: 1000, outputTokens: 240 },
    }));
    const [dto] = await readLogs();
    // 240 tokens over the 8s AFTER the first token.
    expect(dto!.displayMetrics.decodeTokPerSecond).toEqual({ kind: "value", value: 30, estimated: true, timingBasis: "legacy-post-visible-output" });
    // The e2e rate still divides by the whole 10s: 24. This metric is additive, not a correction.
    expect(dto!.displayMetrics.tokPerSecond).toEqual({ kind: "value", value: 24, estimated: false });
    // Derived at response time only, exactly like the metrics beside it.
    expect(Object.hasOwn(getRequestLogEntries()[0]!, "displayMetrics")).toBe(false);
  });

  test("is always marked estimated, even on a long, clean window", async () => {
    // Proxy TTFT is when the first byte reached the PROXY, never the provider's generation
    // start, so no window length makes this an exact measurement.
    addRequestLog(baseEntry({
      durationMs: 60_000,
      firstOutputMs: 1_000,
      usage: { inputTokens: 10, outputTokens: 5900, estimated: false },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.decodeTokPerSecond.kind).toBe("value");
    expect(dto!.displayMetrics.decodeTokPerSecond.estimated).toBe(true);
  });

  test("a decode window under the floor yields no value rather than an absurd rate", async () => {
    // THE #4040 case. 240 tokens over a 50 ms remainder is 4800 tok/s, which is not a fact about
    // the model; it is a fact about clock granularity and proxy buffering. Refusing to print it
    // is the whole point of the guard.
    addRequestLog(baseEntry({
      durationMs: 10_000,
      firstOutputMs: 9_950,
      usage: { inputTokens: 1000, outputTokens: 240 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.decodeTokPerSecond).toEqual({
      kind: "unavailable",
      reason: "decode_window_too_short",
    });
    expect(JSON.stringify(dto!.displayMetrics.decodeTokPerSecond)).not.toContain("4800");
    // The end-to-end rate is unaffected and still reported.
    expect(dto!.displayMetrics.tokPerSecond.kind).toBe("value");
  });

  test("a missing TTFT is its own reason, not a bad duration", async () => {
    addRequestLog(baseEntry({
      durationMs: 10_000,
      usage: { inputTokens: 1000, outputTokens: 240 },
    }));
    const [dto] = await readLogs();
    expect(dto!.displayMetrics.decodeTokPerSecond).toEqual({ kind: "unavailable", reason: "ttft_missing" });
  });

  test("a TTFT at or past the total duration is an invalid duration", async () => {
    for (const firstOutputMs of [10_000, 12_000]) {
      clearRequestLogsForTests();
      addRequestLog(baseEntry({
        durationMs: 10_000,
        firstOutputMs,
        usage: { inputTokens: 1000, outputTokens: 240 },
      }));
      const [dto] = await readLogs();
      expect(dto!.displayMetrics.decodeTokPerSecond).toEqual({ kind: "unavailable", reason: "invalid_duration" });
    }
  });

  test("no output tokens is output_missing, and unsupported usage stays unsupported", async () => {
    clearRequestLogsForTests();
    addRequestLog(baseEntry({
      durationMs: 10_000,
      firstOutputMs: 1_000,
      usage: { inputTokens: 1000, outputTokens: 0 },
    }));
    expect((await readLogs())[0]!.displayMetrics.decodeTokPerSecond)
      .toEqual({ kind: "unavailable", reason: "output_missing" });

    clearRequestLogsForTests();
    addRequestLog(baseEntry({
      durationMs: 10_000,
      firstOutputMs: 1_000,
      usageStatus: "unsupported",
      usage: { inputTokens: 1000, outputTokens: 240 },
    }));
    expect((await readLogs())[0]!.displayMetrics.decodeTokPerSecond)
      .toEqual({ kind: "unavailable", reason: "usage_unsupported" });
  });

  test("each attempt measures its own window; the parent never borrows one", async () => {
    // requestLogDto maps attempts separately on purpose. Copying a child's firstOutputMs onto the
    // parent would report a window the parent never had.
    clearRequestLogsForTests();
    addRequestLog(baseEntry({
      durationMs: 20_000,
      usage: { inputTokens: 10, outputTokens: 400 },
      attempts: [{
        provider: "anthropic",
        model: "claude-3-haiku-20240307",
        durationMs: 10_000,
        firstOutputMs: 2_000,
        usageStatus: "reported",
        usage: { inputTokens: 10, outputTokens: 240 },
      }],
    } as Partial<RequestLogEntry>));
    const [dto] = await readLogs();
    // The parent has no TTFT of its own, so it reports none rather than the attempt's.
    expect(dto!.displayMetrics.decodeTokPerSecond).toEqual({ kind: "unavailable", reason: "ttft_missing" });
    expect(dto!.attempts[0].displayMetrics.decodeTokPerSecond)
      .toEqual({ kind: "value", value: 30, estimated: true, timingBasis: "legacy-post-visible-output" });
  });

  test("request history opts out of the decode rate, parent and attempts alike", async () => {
    // /api/request-history shares this DTO but not its contract. The value would be meaningful
    // there — firstOutputMs does survive into a persisted-usage row — so the exclusion is a
    // scope decision rather than a correctness one, and it has to be asserted or it silently
    // reverses the first time someone touches the DTO.
    const { requestLogDto } = await import("../../src/server/management/shared");
    const entry = baseEntry({
      durationMs: 10_000,
      firstOutputMs: 2_000,
      usage: { inputTokens: 10, outputTokens: 240 },
      attempts: [{
        provider: "anthropic",
        model: "claude-3-haiku-20240307",
        durationMs: 10_000,
        firstOutputMs: 2_000,
        usageStatus: "reported",
        usage: { inputTokens: 10, outputTokens: 240 },
      }],
    } as Partial<RequestLogEntry>);

    const history = requestLogDto(entry, { includeDecodeRate: false }) as Record<string, any>;
    expect(Object.hasOwn(history.displayMetrics, "decodeTokPerSecond")).toBe(false);
    expect(Object.hasOwn(history.attempts[0].displayMetrics, "decodeTokPerSecond")).toBe(false);
    // Everything else the endpoint already returned is untouched.
    expect(history.displayMetrics.tokPerSecond.kind).toBe("value");
    expect(history.displayMetrics.cost).toBeDefined();

    // The default is still to include it, so /api/logs is unaffected by the opt-out existing.
    const logs = requestLogDto(entry) as Record<string, any>;
    expect(logs.displayMetrics.decodeTokPerSecond).toEqual({ kind: "value", value: 30, estimated: true, timingBasis: "legacy-post-visible-output" });
  });

  test("the request-history route actually passes the opt-out", async () => {
    // The DTO assertion above proves the flag works; this proves the endpoint uses it. Without
    // it, a correct flag and a route that never sets it would both look fine.
    const source = await Bun.file("src/server/management/request-history-routes.ts").text();
    const calls = [...source.matchAll(/requestLogDto\(/g)];
    expect(calls.length).toBeGreaterThan(0);
    expect([...source.matchAll(/includeDecodeRate: false/g)]).toHaveLength(calls.length);
  });
});

/**
 * #8452 review — billing basis versus estimate provenance.
 *
 * `costResult` derived its `estimateReasons` from the row and from `estimate.price`, but a credit
 * charge never used that price. The result was a credit total carrying `cache_detail_missing`,
 * `expected_price_overlay` and `priority_lower_bound`, and the Logs detail panel printed
 * `>= credits x price` for an amount that is exact. These cases drive the production DTO with
 * `estimate.price` populated the way the estimator populates it, so the test fails on the reason
 * list the panel actually renders rather than on a hand-built estimate.
 */
describe("GET /api/logs credit billing provenance", () => {
  const xaiCreditConfig = {
    port: 0,
    defaultProvider: "xai",
    providers: { xai: { adapter: "openai", baseUrl: "https://api.x.ai", authMode: "apiKey", creditPriceUsd: 0.04 } },
  } as unknown as OcxConfig;
  const tierOutcome = {
    canonical: "priority", wireKind: "service-tier", wireValue: "priority",
    fastOutcome: "applied", confirmation: "confirmed", responseServiceTier: "priority",
  } as const;
  // Over the 200k long-context threshold, which is what makes the token path a Priority floor.
  const creditUsage = { inputTokens: 300_000, outputTokens: 1_000, providerCredits: 2, estimated: true };
  const tokenUsage = { inputTokens: 300_000, outputTokens: 1_000 };

  afterEach(() => refreshUserCostOverlays(config));

  const attempt = (overrides: Record<string, unknown>) => ({
    ordinal: 1, provider: "xai", model: "grok-4.7", adapter: "openai", status: 200, durationMs: 900,
    sendCount: 1, recoveryKinds: [], usageStatus: "estimated", tierOutcome, ...overrides,
  });

  test("a pure credit row keeps no token-only provenance or lower bound", async () => {
    refreshUserCostOverlays(xaiCreditConfig);
    addRequestLog(baseEntry({
      provider: "xai", model: "grok-4.7", usageStatus: "estimated", usage: creditUsage, tierOutcome,
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 2, creditPriceUsd: 0.04 });
    expect(cost.estimate.cost.total).toBeCloseTo(0.08, 9);
    expect(cost.estimate.priorityLowerBound).toBeUndefined();
    // `usage_estimated` is a statement about the row's own usage reading, and it is still true.
    expect(cost.estimateReasons).toContain("usage_estimated");
    // The rest were derived from a token price the charge never used.
    expect(cost.estimateReasons).not.toContain("cache_detail_missing");
    expect(cost.estimateReasons).not.toContain("expected_price_overlay");
    expect(cost.estimateReasons).not.toContain("priority_lower_bound");
  });

  test("a token row keeps every reason its own price produced", async () => {
    refreshUserCostOverlays(xaiCreditConfig);
    addRequestLog(baseEntry({
      provider: "xai", model: "grok-4.7", usageStatus: "reported", usage: tokenUsage, tierOutcome,
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toBeUndefined();
    expect(cost.estimate.priorityLowerBound).toBe(true);
    expect(cost.estimateReasons).toEqual(expect.arrayContaining([
      "cache_detail_missing", "expected_price_overlay", "priority_lower_bound",
    ]));
  });

  test("a mixed combo keeps the token leg's uncertainty and its floor, not the credit leg's phantom one", async () => {
    refreshUserCostOverlays(xaiCreditConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/mixed", usageStatus: "estimated",
      usage: { inputTokens: 600_000, outputTokens: 2_000 },
      attempts: [
        attempt({ ordinal: 1, usage: creditUsage }),
        attempt({ ordinal: 2, usageStatus: "reported", usage: tokenUsage }),
      ],
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "mixed" });
    // The credit attempt is exact and the token attempt is a floor, so `credits + >=token` is
    // still `>=` the true total. An exact leg must not erase the floor a token leg earned.
    expect(cost.estimate.priorityLowerBound).toBe(true);
    expect(cost.estimateReasons).toContain("priority_lower_bound");
    // Per-attempt provenance survives: the token leg still has its price and lower bound.
    const attempts = dto!.attempts as Array<Record<string, any>>;
    expect(attempts[0].displayMetrics.cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 2, creditPriceUsd: 0.04 });
    expect(attempts[0].displayMetrics.cost.estimate.priorityLowerBound).toBeUndefined();
    expect(attempts[1].displayMetrics.cost.estimate.billing).toBeUndefined();
    expect(attempts[1].displayMetrics.cost.estimate.priorityLowerBound).toBe(true);
    // A token leg's cache reading is genuinely missing, so that reason still applies to the row.
    expect(cost.estimateReasons).toContain("cache_detail_missing");
    expect(cost.estimateReasons).toContain("expected_price_overlay");
  });

  test("a mixed combo whose token leg is exact reports no floor", async () => {
    refreshUserCostOverlays(xaiCreditConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/mixed-exact", usageStatus: "estimated",
      usage: { inputTokens: 700_000, outputTokens: 2_000 },
      attempts: [
        attempt({ ordinal: 1, usage: creditUsage }),
        // Under the long-context band and with no Priority outcome: this leg resolved its
        // standard rate, so nothing in the sum is a floor.
        attempt({ ordinal: 2, usageStatus: "reported", usage: { inputTokens: 100_000, outputTokens: 1_000 } }),
      ],
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "mixed" });
    expect(cost.estimate.priorityLowerBound).toBeUndefined();
    expect(cost.estimateReasons).not.toContain("priority_lower_bound");
  });

  test("a token row under the same overlay does name it", async () => {
    // The mirror of the case below: suppression must be about the billing basis, not about the
    // reason. A token-priced row really was priced by that overlay.
    refreshUserCostOverlays({
      port: 0,
      providers: {
        xai: {
          adapter: "openai", baseUrl: "https://api.x.ai", authMode: "apiKey", creditPriceUsd: 0.04,
          modelCosts: { "grok-4.7": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        },
      },
    } as unknown as OcxConfig);
    addRequestLog(baseEntry({
      provider: "xai", model: "grok-4.7", usageStatus: "reported", usage: tokenUsage, tierOutcome,
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toBeUndefined();
    expect(cost.estimateReasons).toContain("provider_cost_overlay");
    expect(cost.estimateReasons).toContain("priority_lower_bound");
  });

  test("a provider price overlay is token provenance, so a credit charge does not claim it", async () => {
    // `provider_cost_overlay` says the amount came from `providers.<name>.modelCosts`. A credit
    // charge resolved those rates on the way in and then billed `credits x price` instead, so
    // naming the overlay would point an operator at a setting that did not produce the total.
    refreshUserCostOverlays({
      port: 0,
      providers: {
        xai: {
          adapter: "openai", baseUrl: "https://api.x.ai", authMode: "apiKey", creditPriceUsd: 0.04,
          modelCosts: { "grok-4.7": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        },
      },
    } as unknown as OcxConfig);
    addRequestLog(baseEntry({
      provider: "xai", model: "grok-4.7", usageStatus: "estimated", usage: creditUsage, tierOutcome,
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 2, creditPriceUsd: 0.04 });
    expect(cost.estimateReasons).not.toContain("provider_cost_overlay");
  });

  test("an all-credit combo keeps no lower bound even though every attempt was Priority", async () => {
    refreshUserCostOverlays(xaiCreditConfig);
    addRequestLog(baseEntry({
      provider: "combo", model: "combo/credit", usageStatus: "estimated",
      usage: { inputTokens: 600_000, outputTokens: 2_000, providerCredits: 3 },
      attempts: [
        attempt({ ordinal: 1, usage: creditUsage }),
        attempt({ ordinal: 2, usage: { ...creditUsage, providerCredits: 1 } }),
      ],
    }));
    const [dto] = await readLogs();
    const cost = dto!.displayMetrics.cost;
    expect(cost.kind).toBe("value");
    expect(cost.estimate.billing).toEqual({ source: "provider-credits", providerCredits: 3, creditPriceUsd: 0.04 });
    expect(cost.estimate.priorityLowerBound).toBeUndefined();
    expect(cost.estimateReasons).not.toContain("priority_lower_bound");
    expect(cost.estimateReasons).not.toContain("cache_detail_missing");
  });
});
