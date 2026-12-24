import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { imageResponseUsageFromBytes, imageResponseUsageObservationFromBytes, IMAGES_USAGE_MAX_JSON_BYTES } from "../../src/server/images";
import { observeRequestLogsForTests, type RequestLogEntry } from "../../src/server/request-log";
import { readUsageEntries, resetUsageReadCacheForTests } from "../../src/usage/log";
import { USAGE_SUMMARY_SHAPE_VERSION } from "../../src/usage/summary";
import {
  getUsageSummaryCacheEntry,
  resetUsageSummaryCacheForTests,
  setUsageSummaryCacheEntry,
} from "../../src/server/management/usage-summary-cache";
import * as usageAggregateCache from "../../src/server/management/usage-aggregate-cache";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { managementFetch } from "../helpers/management-auth";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { createServerTracker } from "../helpers/leftover-servers";
import { removeTreeWithRetry } from "../helpers/remove-tree";

setDefaultTimeout(20_000);

const { startServer, stopLeftoverServers } = createServerTracker();

const DIRECT_TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-image-usage" });

let home: string;
let codexHome: IsolatedCodexHome;
let previousHome: string | undefined;
let observerStop: (() => void) | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-images-usage-"));
  process.env.OPENCODEX_HOME = home;
  codexHome = installIsolatedCodexHome("ocx-images-usage-codex-");
  resetUsageSummaryCacheForTests();
  usageAggregateCache.resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
});

afterEach(async () => {
  // A case that times out never reaches its own stop, and its server would keep this home open.
  await stopLeftoverServers();
  observerStop?.();
  observerStop = undefined;
  resetUsageSummaryCacheForTests();
  usageAggregateCache.resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  codexHome.restore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function imagesConfig(baseUrl: string): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "custom-images",
    openaiProviderTierVersion: 2,
    providers: {
      "custom-images": {
        adapter: "openai-responses",
        baseUrl: `${baseUrl.replace(/\/$/, "")}/v1`,
        allowPrivateNetwork: true,
        authMode: "key",
        apiKey: "test-images-key",
      },
    },
    images: { provider: "custom-images", timeoutMs: 5_000 },
  } as OcxConfig;
}

function startRawUpstream(response: {
  status?: number;
  body: string | Uint8Array | null;
  headers?: Record<string, string>;
}) {
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      await req.arrayBuffer();
      return new Response(response.body, {
        status: response.status ?? 200,
        headers: response.headers,
      });
    },
  });
  return {
    server,
    paths,
    baseUrl: server.url.toString().replace(/\/$/, ""),
  };
}

async function postImage(
  server: ReturnType<typeof startServer>,
  endpoint: "generations" | "edits",
  body: unknown = { prompt: "a cat", model: "gpt-image-2" },
): Promise<Response> {
  return fetch(new URL(`/v1/images/${endpoint}`, server.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
}

function observeLogs(): RequestLogEntry[] {
  const rows: RequestLogEntry[] = [];
  observerStop = observeRequestLogsForTests(entry => rows.push(entry));
  return rows;
}

async function dailyUsage(server: ReturnType<typeof startServer>, range = "today") {
  const response = await managementFetch(new URL(`/api/usage?range=${range}`, server.url));
  expect(response.status).toBe(200);
  return await response.json() as {
    summary: {
      requests: number;
      measuredRequests: number;
      reportedRequests: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      pricedRequests: number;
      unpricedRequests: number;
      unmeteredRequests: number;
    };
    days: Array<{ date: string; requests: number; measuredRequests: number; reportedRequests: number; totalTokens: number; models: Array<Record<string, unknown>> }>;
    models: Array<Record<string, unknown>>;
    providers: Array<Record<string, unknown>>;
    accounts: Array<Record<string, unknown>>;
  };
}

function todayModelRow(body: Awaited<ReturnType<typeof dailyUsage>>, model = "gpt-image-2") {
  return body.days.find(day => day.requests > 0)?.models.find(row => row.model === model);
}

test("generation relay captures reported usage, preserves bytes/headers, and writes one log row", async () => {
  const raw = new TextEncoder().encode(
    '{"created":1767000000,"data":[{"b64_json":"aGVsbG8="}],"usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30}}',
  );
  const upstream = startRawUpstream({
    body: raw,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-codex-imagegen-request-id": "img-req-generation-1",
    },
  });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  const rows = observeLogs();
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("x-codex-imagegen-request-id")).toBe("img-req-generation-1");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 200,
      provider: "custom-images",
      model: "gpt-image-2",
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      totalTokens: 30,
    });
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      requestId: rows[0]!.requestId,
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      totalTokens: 30,
    });
    const daily = await dailyUsage(server);
    expect(daily.summary).toMatchObject({ requests: 1, totalTokens: 30, inputTokens: 10, outputTokens: 20 });
    expect(todayModelRow(daily)).toMatchObject({
      provider: "custom-images",
      model: "gpt-image-2",
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 30,
    });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("edits share the relay and usage detail fields never double-count", async () => {
  const raw = new TextEncoder().encode(
    '{"created":1767000000,"data":[{"b64_json":"aGVsbG8="}],"usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30,"input_tokens_details":{"text_tokens":7,"image_tokens":3},"output_tokens_details":{"image_tokens":20}}}',
  );
  const upstream = startRawUpstream({
    body: raw,
    headers: { "content-type": "application/json", "x-codex-imagegen-request-id": "img-req-edit-1" },
  });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  const rows = observeLogs();
  try {
    const response = await postImage(server, "edits", {
      prompt: "add gold ink",
      model: "gpt-image-2",
      images: [{ image_url: "data:image/png;base64,aGk=" }],
    });
    expect(response.status).toBe(200);
    expect(upstream.paths).toEqual(["/v1/images/edits"]);
    expect(response.headers.get("x-codex-imagegen-request-id")).toBe("img-req-edit-1");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      totalTokens: 30,
    });
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.totalTokens).toBe(30);
    const daily = await dailyUsage(server);
    expect(daily.summary.totalTokens).toBe(30);
    expect(todayModelRow(daily)?.totalTokens).toBe(30);
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("explicit zero usage is captured as measured zero, not missing", async () => {
  const raw = new TextEncoder().encode(
    '{"created":1767000000,"data":[],"usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0}}',
  );
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      usageStatus: "reported",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      totalTokens: 0,
    });
    const daily = await dailyUsage(server);
    expect(todayModelRow(daily)).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 0,
    });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("missing usage and absent total_tokens stay truthful", async () => {
  const missing = new TextEncoder().encode('{"created":1767000000,"data":[]}');
  const upstream = startRawUpstream({ body: missing, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(missing);
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ usageStatus: "unreported" });
    expect(persisted[0]?.usage).toBeUndefined();
    expect(persisted[0]?.totalTokens).toBeUndefined();
    const daily = await dailyUsage(server);
    expect(todayModelRow(daily)).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 0,
      totalTokens: 0,
    });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("input/output totals without total_tokens are accepted and computed once", async () => {
  const raw = new TextEncoder().encode(
    '{"created":1767000000,"data":[],"usage":{"input_tokens":10,"output_tokens":20}}',
  );
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "edits");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.usageStatus).toBe("reported");
    expect(persisted[0]?.usage).toMatchObject({ inputTokens: 10, outputTokens: 20 });
    expect(persisted[0]?.usage?.totalTokens).toBeUndefined();
    expect(persisted[0]?.totalTokens).toBe(30);
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

// One case per server: ten starts in a single test exceeded its limit on a slow Windows runner.
test.each([
  '{"created":1767000000,"data":[',
  '{"created":1767000000,"data":[],"usage":{"input_tokens":-1,"output_tokens":2}}',
  '{"created":1767000000,"data":[],"usage":{"input_tokens":1.5,"output_tokens":2}}',
  '{"created":1767000000,"data":[],"usage":{"input_tokens":9007199254740992,"output_tokens":2}}',
  '{"created":1767000000,"data":[],"usage":{"input_tokens":"10","output_tokens":2}}',
  '{"created":1767000000,"data":[],"usage":{"total_tokens":-1}}',
  '{"created":1767000000,"data":[],"usage":{"total_tokens":1.5}}',
  '{"created":1767000000,"data":[],"usage":{"total_tokens":"10"}}',
  '{"created":1767000000,"data":[],"usage":{"total_tokens":9007199254740992}}',
  '{"created":1767000000,"data":[],"usage":{"input_tokens":-1,"output_tokens":2,"total_tokens":12}}',
])("malformed JSON and invalid token counts never fail generation or change bytes: %s", async rawText => {
  const raw = new TextEncoder().encode(rawText);
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "generations", { prompt: "a cat" });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    const persisted = readUsageEntries();
    expect(persisted.at(-1)?.usageStatus).toBe("unreported");
    expect(persisted.at(-1)?.usage).toBeUndefined();
    expect(persisted.at(-1)?.totalTokens).toBeUndefined();
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("204 null-body responses remain null-bodied and log one unreported request", async () => {
  const upstream = startRawUpstream({ status: 204, body: null });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  const rows = observeLogs();
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 204, usageStatus: "unreported" });
    expect(rows[0]?.usage).toBeUndefined();
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ status: 204, usageStatus: "unreported" });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("large JSON bodies use the bounded capture parser without changing bytes", async () => {
  const blank = "A".repeat(256 * 1024);
  const rawText = `{"created":1767000000,"data":[{"b64_json":"${blank}"}],"usage":{"input_tokens":4,"output_tokens":6,"total_tokens":10}}`;
  const raw = new TextEncoder().encode(rawText);
  expect(raw.byteLength).toBeLessThan(IMAGES_USAGE_MAX_JSON_BYTES);
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    expect(readUsageEntries()[0]).toMatchObject({
      usageStatus: "reported",
      usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
      totalTokens: 10,
    });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("bounded usage helper rejects malformed, non-safe and over-bound input", () => {
  const valid = new TextEncoder().encode('{"usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0}}');
  expect(imageResponseUsageFromBytes(valid)).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  expect(imageResponseUsageObservationFromBytes(valid)).toEqual({ usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
  expect(imageResponseUsageFromBytes(valid, valid.byteLength - 1)).toBeUndefined();
  expect(imageResponseUsageFromBytes(new TextEncoder().encode("{not json"))).toBeUndefined();
  expect(imageResponseUsageFromBytes(new TextEncoder().encode('{"usage":{"input_tokens":-1,"output_tokens":1}}'))).toBeUndefined();
  expect(imageResponseUsageFromBytes(new TextEncoder().encode('{"usage":{"prompt_tokens":2,"completion_tokens":3}}')))
    .toEqual({ inputTokens: 2, outputTokens: 3 });
  expect(imageResponseUsageFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":12}}'))).toBeUndefined();
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":0}}')))
    .toEqual({ totalTokens: 0 });
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":12}}')))
    .toEqual({ totalTokens: 12 });
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":-1}}'))).toBeUndefined();
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":1.5}}'))).toBeUndefined();
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":"12"}}'))).toBeUndefined();
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"total_tokens":9007199254740992}}'))).toBeUndefined();
  expect(imageResponseUsageObservationFromBytes(new TextEncoder().encode('{"usage":{"input_tokens":10,"total_tokens":12}}'))).toBeUndefined();
});

test("total-only wire usage logs reported total without fabricated input/output or cost and reaches summary", async () => {
  const raw = new TextEncoder().encode('{"created":1767000000,"data":[],"usage":{"total_tokens":12}}');
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  const rows = observeLogs();
  try {
    const response = await postImage(server, "generations");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 200,
      provider: "custom-images",
      model: "gpt-image-2",
      usageStatus: "reported",
      totalTokens: 12,
    });
    expect(rows[0]?.usage).toBeUndefined();

    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      requestId: rows[0]!.requestId,
      provider: "custom-images",
      model: "gpt-image-2",
      usageStatus: "reported",
      totalTokens: 12,
    });
    expect(persisted[0]?.usage).toBeUndefined();

    const daily = await dailyUsage(server);
    expect(daily.summary).toMatchObject({
      requests: 1,
      measuredRequests: 1,
      reportedRequests: 1,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 1,
      unmeteredRequests: 0,
    });
    const today = daily.days.find(day => day.requests > 0);
    expect(today).toMatchObject({
      requests: 1,
      measuredRequests: 1,
      reportedRequests: 1,
      totalTokens: 12,
    });
    expect(todayModelRow(daily)).toMatchObject({
      provider: "custom-images",
      model: "gpt-image-2",
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(todayModelRow(daily)?.estimatedCostUsd).toBeUndefined();
    expect(daily.models.find(row => row.model === "gpt-image-2")).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 12,
      pricedRequests: 0,
      unpricedRequests: 1,
    });
    expect(daily.providers.find(row => row.provider === "custom-images")).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 12,
      pricedRequests: 0,
      unpricedRequests: 1,
    });

    const logsResponse = await managementFetch(new URL("/api/logs", server.url));
    expect(logsResponse.status).toBe(200);
    const logs = await logsResponse.json() as { logs: Array<Record<string, any>> };
    const logRow = logs.logs.find(row => row.requestId === persisted[0]!.requestId);
    expect(logRow).toMatchObject({ usageStatus: "reported", totalTokens: 12 });
    expect(logRow?.usage).toBeUndefined();
    expect(logRow?.displayMetrics?.cost).toEqual({ kind: "unavailable", reason: "pricing_inputs_missing" });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("total-only zero wire usage stays reported measured zero through log and summary", async () => {
  const raw = new TextEncoder().encode('{"created":1767000000,"data":[],"usage":{"total_tokens":0}}');
  const upstream = startRawUpstream({ body: raw, headers: { "content-type": "application/json" } });
  saveConfig(imagesConfig(upstream.baseUrl));
  const server = startServer(0);
  try {
    const response = await postImage(server, "edits");
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
    const persisted = readUsageEntries();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ usageStatus: "reported", totalTokens: 0 });
    expect(persisted[0]?.usage).toBeUndefined();
    const daily = await dailyUsage(server);
    expect(daily.summary).toMatchObject({
      requests: 1,
      measuredRequests: 1,
      reportedRequests: 1,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      pricedRequests: 0,
      unpricedRequests: 1,
      unmeteredRequests: 0,
    });
    expect(todayModelRow(daily)).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(daily.models.find(row => row.model === "gpt-image-2")).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 0,
      pricedRequests: 0,
      unpricedRequests: 1,
    });
  } finally {
    await server.stop(true);
    await upstream.server.stop(true);
  }
});

test("mixed total-only coverage reports 12 with 2 of 3 measured across cache reload and rebuild", async () => {
  const now = Date.now();
  const rows = [
    { requestId: "total-only", timestamp: now - 2, provider: "openai", model: "image_gen", status: 200, durationMs: 2, usageStatus: "reported", totalTokens: 12 },
    { requestId: "unreported", timestamp: now - 1, provider: "openai", model: "image_gen", status: 200, durationMs: 2, usageStatus: "unreported" },
    { requestId: "measured-zero", timestamp: now, provider: "openai", model: "image_gen", status: 200, durationMs: 2, usageStatus: "reported", usage: { inputTokens: 0, outputTokens: 0 }, totalTokens: 0 },
  ];
  writeFileSync(join(home, "usage.jsonl"), `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "forward" },
    },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const first = await dailyUsage(server);
    expect(todayModelRow(first, "image_gen")).toMatchObject({
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      totalTokens: 12,
    });
    expect(first.summary).toMatchObject({
      requests: 3,
      measuredRequests: 2,
      reportedRequests: 2,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
      unmeteredRequests: 1,
    });
    expect(first.summary.unpricedRequests).toBeGreaterThanOrEqual(1);
    expect(first.models.find(row => row.model === "image_gen")).toMatchObject({
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
    });
    const cached = await dailyUsage(server);
    expect(cached.summary).toEqual(first.summary);
    expect(cached.days).toEqual(first.days);
    expect(cached.models).toEqual(first.models);
    resetUsageSummaryCacheForTests();
    usageAggregateCache.resetUsageAggregateCacheForTests();
    const rebuilt = await dailyUsage(server);
    expect(rebuilt.summary).toEqual(first.summary);
    expect(rebuilt.days).toEqual(first.days);
    expect(rebuilt.models).toEqual(first.models);
  } finally {
    await server.stop(true);
  }
});

test("historical unreported rows show unavailable coverage and survive cache reload/rebuild", async () => {
  const now = Date.now();
  writeFileSync(join(home, "usage.jsonl"), `${JSON.stringify({
    requestId: "historical-image",
    timestamp: now,
    provider: "openai",
    model: "image_gen",
    status: 200,
    durationMs: 5,
    usageStatus: "unreported",
  })}\n`);
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "forward",
      },
    },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const first = await dailyUsage(server);
    expect(todayModelRow(first, "image_gen")).toMatchObject({
      provider: "openai",
      model: "image_gen",
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 0,
      totalTokens: 0,
    });
    const cached = getUsageSummaryCacheEntry("today:all");
    expect(cached?.shapeVersion).toBe(USAGE_SUMMARY_SHAPE_VERSION);

    const second = await dailyUsage(server);
    expect(second.days).toEqual(first.days);
    expect(second.models).toEqual(first.models);
    expect(second.summary).toEqual(first.summary);

    // A cache entry written before coverage counts existed must be invalidated, not served.
    const legacyEntry = { ...cached! };
    delete legacyEntry.shapeVersion;
    setUsageSummaryCacheEntry("today:all", legacyEntry);
    const afterInvalidation = await dailyUsage(server);
    expect(afterInvalidation.days).toEqual(first.days);
    expect(afterInvalidation.models).toEqual(first.models);
    expect(getUsageSummaryCacheEntry("today:all")?.shapeVersion).toBe(USAGE_SUMMARY_SHAPE_VERSION);

    resetUsageSummaryCacheForTests();
    usageAggregateCache.resetUsageAggregateCacheForTests();
    const rebuilt = await dailyUsage(server);
    expect(rebuilt.days).toEqual(first.days);
    expect(rebuilt.models).toEqual(first.models);
    expect(rebuilt.summary).toEqual(first.summary);
  } finally {
    await server.stop(true);
  }
});

for (const [contentType, reported] of [
  ["text/plain", false],
  ["application/json; charset=utf-8", true],
  ["Application/Vnd.X+Json; charset=utf-8", true],
] as const) {
  test(`image usage respects upstream content type ${contentType}`, async () => {
    const raw = new TextEncoder().encode('{"usage":{"total_tokens":12}}');
    const upstream = startRawUpstream({ body: raw, headers: { "content-type": contentType } });
    saveConfig(imagesConfig(upstream.baseUrl));
    const server = startServer(0);
    try {
      const response = await postImage(server, "generations");
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
      const entry = readUsageEntries()[0];
      expect(entry?.usageStatus).toBe(reported ? "reported" : "unreported");
      expect(entry?.totalTokens).toBe(reported ? 12 : undefined);
    } finally {
      await server.stop(true);
      await upstream.server.stop(true);
    }
  });
}
