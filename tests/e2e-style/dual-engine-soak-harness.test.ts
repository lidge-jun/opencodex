import { describe, expect, test } from "bun:test";
import { runSoakNegativeControls } from "../../native/ocx-e2e/soak/controls";
import { computePercentiles } from "../../native/ocx-e2e/soak/metrics";
import { formatSoakJson, formatSoakMarkdown } from "../../native/ocx-e2e/soak/report";
import { parseSoakArgs } from "../../native/ocx-e2e/soak/run";
import { runDualEngineSoak } from "../../native/ocx-e2e/soak/runner";

describe("dual-engine soak and load benchmark harness", () => {
  test("computes exact p50/p95/p99 latency percentiles and parses CLI flags", () => {
    const p = computePercentiles(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(p.samples).toBe(100);
    expect(p.p50Ms).toBe(50);
    expect(p.p95Ms).toBe(95);
    expect(p.p99Ms).toBe(99);
    expect(p.minMs).toBe(1);
    expect(p.maxMs).toBe(100);

    const parsed = parseSoakArgs(["--mode", "ts-vs-ts", "--profile", "smoke", "--allow-open-egress"]);
    expect(parsed.mode).toBe("ts-vs-ts");
    expect(parsed.profile).toBe("smoke");
    expect(parsed.allowOpenEgress).toBe(true);
    expect(() => parseSoakArgs(["--mode", "invalid"])).toThrow();
  });

  test("returns BLOCKED exit 2 for ts-vs-rust when rust binary is absent", async () => {
    const { exitCode, report } = await runDualEngineSoak({
      mode: "ts-vs-rust",
      profile: "smoke",
      rustBin: "/nonexistent/ocx-host-missing",
      allowOpenEgress: true,
    });
    expect(exitCode).toBe(2);
    expect(report.verdict).toBe("BLOCKED");
    expect(report.blockedReason).toContain("rust binary not found");
    const md = formatSoakMarkdown(report);
    expect(md).toContain("BLOCKED");
    expect(JSON.parse(formatSoakJson(report)).verdict).toBe("BLOCKED");
  });

  // Spawns two isolated loopback TS engines and runs idle, steady SSE, and two-wave image flood profiles.
  test("ts-vs-ts smoke soak measures RSS plateau, recovery, TTFT/latency, FDs, orphans, and emits JSON + Markdown reports", async () => {
    const { exitCode, report } = await runDualEngineSoak({
      mode: "ts-vs-ts",
      profile: "smoke",
      workloadOverride: {
        warmupRequests: 2,
        idleSettleMs: 100,
        steadyRequests: 8,
        steadyConcurrency: 2,
        steadyChunksPerResponse: 3,
        imageFloodRequestsPerWave: 4,
        imageFloodConcurrency: 2,
        imagePayloadBytes: 256 * 1024,
        postFloodSettleMs: 250,
      },
      allowOpenEgress: true,
    });

    expect(exitCode).toBe(0);
    expect(report.verdict).toBe("PASS");
    expect(report.failures).toEqual([]);
    expect(report.engineA).not.toBeNull();
    expect(report.engineB).not.toBeNull();
    expect(report.comparison).not.toBeNull();

    for (const metrics of [report.engineA!, report.engineB!]) {
      expect(metrics.failedRequests).toBe(0);
      expect(metrics.succeededRequests).toBe(16);
      expect(metrics.steadyTtft.samples).toBe(8);
      expect(metrics.steadyTtft.p95Ms).toBeGreaterThan(0);
      expect(metrics.steadyLatency.p99Ms).toBeGreaterThanOrEqual(metrics.steadyLatency.p50Ms);
      expect(metrics.memory.baselineRssBytes).toBeGreaterThan(0);
      expect(metrics.memory.peakRssBytes).toBeGreaterThanOrEqual(metrics.memory.baselineRssBytes);
      expect(metrics.resources.openUpstreamSockets).toBe(0);
      expect(metrics.resources.orphanChildCount).toBe(0);
      expect(metrics.resources.finalActiveTurnCount).toBe(0);
    }

    const md = formatSoakMarkdown(report);
    expect(md).toContain("# Dual-Engine Soak Report (ts-vs-ts)");
    expect(md).toContain("Dual-Engine Comparison");
    expect(md).toContain("ts-a");
    expect(md).toContain("ts-b");
    const parsedJson = JSON.parse(formatSoakJson(report));
    expect(parsedJson.schemaVersion).toBe(1);
    expect(parsedJson.verdict).toBe("PASS");
  }, 60_000);

  // Spawns isolated synthetic fault proxy processes under supervisor to prove leak, orphan, and latency detection.
  test("seeded negative controls catch memory leak, orphan child process, and latency regression with non-zero exits", async () => {
    const result = await runSoakNegativeControls(true);
    expect(result.passed).toBe(true);
    expect(result.controls.map((c) => c.id)).toEqual([
      "soak-nc-memory-leak",
      "soak-nc-orphan-child",
      "soak-nc-latency-regression",
    ]);
    for (const control of result.controls) {
      expect(control.detected).toBe(true);
      expect(control.exitCode).not.toBe(0);
    }
  }, 60_000);
});
