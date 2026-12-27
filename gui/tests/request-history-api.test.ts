import { afterEach, expect, test } from "bun:test";
import {
  DEFAULT_REQUEST_HISTORY_FILTERS,
  fetchRequestHistory,
  fetchRequestHistoryEntry,
  fetchRouteDecisionExplanation,
  parseRequestHistoryPage,
  requestHistoryQuery,
} from "../src/request-history-api";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const entry = { requestId: "req/1", timestamp: 1_700_000_000_000, model: "m1", provider: "p1", status: 200, durationMs: 42 };

test("request history query mirrors every management filter and cursor", () => {
  const query = requestHistoryQuery({ ...DEFAULT_REQUEST_HISTORY_FILTERS, classifierStage: "stage1", provider: "p1", model: "m1", requestedModel: "asked", status: "503", conversationId: "c/1", surface: "codex", inboundProtocol: "responses", apiKeyId: "key", profileId: "profile", fallback: "true", from: "1000", to: "2000" }, "cursor/next", 50);
  const params = new URLSearchParams(query);
  expect(Object.fromEntries(params)).toEqual({ classifierStage: "stage1", provider: "p1", model: "m1", requestedModel: "asked", status: "503", conversationId: "c/1", surface: "codex", inboundProtocol: "responses", apiKeyId: "key", profileId: "profile", fallback: "true", from: "1000", to: "2000", limit: "50", cursor: "cursor/next" });
});

test("history distinguishes unfiltered traffic from classifier all", () => {
  expect(new URLSearchParams(requestHistoryQuery(DEFAULT_REQUEST_HISTORY_FILTERS)).has("classifierStage")).toBe(false);
  expect(new URLSearchParams(requestHistoryQuery({ ...DEFAULT_REQUEST_HISTORY_FILTERS, classifierStage: "all" })).get("classifierStage")).toBe("all");
});

test("request history page parser keeps index status and pagination", () => {
  const page = parseRequestHistoryPage({ entries: [entry], nextCursor: "next", hasMore: true, classifierStage: "stage1", index: { schemaVersion: 1, indexedRows: 4, indexedOffset: 10, sourceSize: 20, sourceMtimeMs: 30, builtAtMs: 40, lastError: null } });
  expect(page.entries[0]?.requestId).toBe("req/1");
  expect(page.nextCursor).toBe("next");
  expect(page.index.indexedRows).toBe(4);
});

test("history and explain clients call canonical and route-decision endpoints", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname.endsWith("/route-decision")) return new Response(JSON.stringify({ requestId: "req/1", routeDecision: null, affinity: null, attemptSequence: [], outcome: { status: 200 }, summary: { finalProvider: "p1", finalModel: "m1" } }));
    if (url.pathname.endsWith("/req%2F1")) return new Response(JSON.stringify(entry));
    return new Response(JSON.stringify({ entries: [entry], hasMore: false, index: { schemaVersion: 1, indexedRows: 1, indexedOffset: 1, sourceSize: 1, sourceMtimeMs: 1, builtAtMs: 1, lastError: null } }));
  }) as typeof fetch;
  await fetchRequestHistory("http://fixture", DEFAULT_REQUEST_HISTORY_FILTERS);
  await fetchRequestHistoryEntry("http://fixture", "req/1");
  await fetchRouteDecisionExplanation("http://fixture", "req/1");
  expect(calls[0]).toContain("/api/request-history?");
  expect(calls[1]).toBe("/api/request-history/req%2F1");
  expect(calls[2]).toBe("/api/request-history/req%2F1/route-decision");
});
