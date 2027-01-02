import { describe, expect, test } from "bun:test";
import { runImageFloodCase } from "../../native/ocx-e2e/cases/memory/image-flood";
import { loadFuzzCorpus, runMalformedFuzzCase } from "../../native/ocx-e2e/cases/memory/malformed-fuzz";

describe("memory flood recovery and malformed-input fuzz regression", () => {
  test("fuzz corpus covers malformed JSON, SSE, path traversal, and WebSocket framing classes", () => {
    const corpus = loadFuzzCorpus();
    expect(corpus.version).toBe(1);
    expect(corpus.malformedJson.length).toBeGreaterThanOrEqual(10);
    expect(corpus.malformedSse.length).toBeGreaterThanOrEqual(6);
    expect(corpus.malformedPath.length).toBeGreaterThanOrEqual(8);
    expect(corpus.malformedWs.length).toBeGreaterThanOrEqual(6);
  });

  // Runs two-wave base64 image-burst flood against an isolated loopback TS proxy engine.
  test("image-flood burst recovers RSS cleanly with bounded plateau, FDs, and zero orphans", async () => {
    const result = await runImageFloodCase({
      engine: "ts",
      allowOpenEgress: true,
      requestsPerWave: 6,
      concurrency: 2,
      imagePayloadBytes: 512 * 1024,
      postFloodSettleMs: 300,
    });

    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.metrics.failedRequests).toBe(0);
    expect(result.metrics.memory.baselineRssBytes).toBeGreaterThan(0);
    expect(result.metrics.memory.peakRssBytes).toBeGreaterThanOrEqual(result.metrics.memory.baselineRssBytes);
    expect(result.metrics.resources.openUpstreamSockets).toBe(0);
    expect(result.metrics.resources.orphanChildCount).toBe(0);
    expect(result.metrics.resources.finalActiveTurnCount).toBe(0);
  }, 45_000);

  // Drives full malformed JSON, SSE, path, and raw WebSocket fuzz corpus against an isolated TS proxy engine.
  test("malformed SSE/JSON/path/WS fuzz corpus causes zero crashes, keeps PID stable, and preserves bounded RSS", async () => {
    const result = await runMalformedFuzzCase({
      engine: "ts",
      allowOpenEgress: true,
      perCaseTimeoutMs: 4_000,
    });

    expect(result.passed).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.crashed).toBe(false);
    expect(result.pidStable).toBe(true);
    expect(result.postFuzzHealthy).toBe(true);
    expect(result.orphanChildCount).toBe(0);
    expect(result.openUpstreamSockets).toBe(0);
    expect(result.cases.every((c) => !c.hung)).toBe(true);

    const categories = new Set(result.cases.map((c) => c.category));
    expect(categories).toEqual(new Set(["malformed-json", "malformed-sse", "malformed-path", "malformed-ws"]));
  }, 45_000);
});
