import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTemporaryFolder, removeTemporaryFolder } from "../drive/guards";
import { evaluateSoakPair, runSingleEngineSoak } from "./runner";
import type { SoakControlResult, SoakThresholds, SoakWorkloadConfig } from "./types";
import { startSoakUpstream } from "./upstream";

const CONTROL_WORKLOAD: SoakWorkloadConfig = {
  profile: "smoke",
  warmupRequests: 1,
  idleSettleMs: 50,
  steadyRequests: 6,
  steadyConcurrency: 2,
  steadyChunksPerResponse: 2,
  imageFloodRequestsPerWave: 6,
  imageFloodConcurrency: 2,
  imagePayloadBytes: 64 * 1024,
  postFloodSettleMs: 80,
  requestTimeoutMs: 10_000,
};

const CONTROL_THRESHOLDS: SoakThresholds = {
  maxPlateauDriftBytes: 4 * 1024 * 1024,
  maxPostFloodDeltaBytes: 12 * 1024 * 1024,
  maxP95TtftRatio: 2.5,
  maxP95TtftMs: 120,
  maxP99LatencyMs: 2_000,
  maxFdDelta: 24,
  maxOpenUpstreamSockets: 0,
  maxOrphanChildren: 0,
  maxErrors: 0,
};

/** Generates a minimal loopback proxy script supporting clean, leak, orphan, and latency fault modes. */
function writeSyntheticFaultProxy(dir: string): string {
  const scriptPath = join(dir, "fault-proxy.ts");
  const source = [
    'import http from "node:http";',
    'import { spawn } from "node:child_process";',
    'const args = process.argv.slice(2);',
    'const portIdx = args.indexOf("--port");',
    'const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;',
    'const fault = process.env.SOAK_FAULT ?? "none";',
    'const leaked: Buffer[] = [];',
    'let orphanSpawned = false;',
    'const srv = http.createServer((req, res) => {',
    '  if (req.url === "/healthz") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok", pid: process.pid })); return; }',
    '  if (req.url === "/readyz") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ready: true })); return; }',
    '  if (req.url === "/api/system/memory") { const m = process.memoryUsage(); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ pid: process.pid, activeTurnCount: 0, isDraining: false, rss: m.rss, heapUsed: m.heapUsed })); return; }',
    '  if (req.method === "POST" && req.url === "/v1/responses") {',
    '    req.resume();',
    '    req.on("end", async () => {',
    '      if (fault === "memory-leak") { const b = Buffer.alloc(3 * 1024 * 1024, 0x5a); leaked.push(b); }',
    '      if (fault === "orphan-child" && !orphanSpawned) {',
    '        orphanSpawned = true;',
    '        const child = spawn("sh", ["-c", "trap \'\' TERM; sleep 15"], { stdio: "ignore" });',
    '        child.unref();',
    '      }',
    '      if (fault === "latency-regression") { await new Promise((r) => setTimeout(r, 180)); }',
    '      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });',
    '      res.write(\'event: response.output_text.delta\\ndata: {"type":"response.output_text.delta","delta":"ok"}\\n\\n\');',
    '      res.write(\'event: response.completed\\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\\n\\n\');',
    '      res.end("data: [DONE]\\n\\n");',
    '    });',
    '    return;',
    '  }',
    '  res.writeHead(404); res.end();',
    '});',
    'srv.listen(port, "127.0.0.1");',
    'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
  ].join("\n");
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

/**
 * Runs seeded negative controls proving the soak harness catches an artificial memory leak,
 * a leaked orphan child process after SIGTERM, and an artificial latency regression.
 */
export async function runSoakNegativeControls(allowOpenEgress = true): Promise<{
  passed: boolean;
  controls: SoakControlResult[];
}> {
  const scratchDir = createTemporaryFolder("ocx-soak-controls");
  const proxyScript = writeSyntheticFaultProxy(scratchDir);
  const upstream = await startSoakUpstream({ chunksPerResponse: 2 });

  try {
    const clean = await runSingleEngineSoak({
      label: "synthetic-clean",
      engine: "synthetic",
      upstreamBaseUrl: upstream.baseUrl,
      customArgv: [process.execPath, proxyScript],
      customEnv: { SOAK_FAULT: "none" },
      workload: CONTROL_WORKLOAD,
      allowOpenEgress,
      graceMs: 1_500,
    }, upstream);
    const cleanEval = evaluateSoakPair(clean, null, CONTROL_THRESHOLDS);
    if (cleanEval.failures.length > 0) {
      throw new Error(`Clean soak control baseline failed: ${cleanEval.failures.map((f) => `${f.code}: ${f.message}`).join("; ")}`);
    }

    const leakMetrics = await runSingleEngineSoak({
      label: "synthetic-memory-leak",
      engine: "synthetic",
      upstreamBaseUrl: upstream.baseUrl,
      customArgv: [process.execPath, proxyScript],
      customEnv: { SOAK_FAULT: "memory-leak" },
      workload: CONTROL_WORKLOAD,
      allowOpenEgress,
      graceMs: 1_500,
    }, upstream);
    const leakEval = evaluateSoakPair(clean, leakMetrics, CONTROL_THRESHOLDS);
    const leakCodes = leakEval.failures.filter((f) => f.engine === leakMetrics.label).map((f) => f.code);
    const leakDetected = leakCodes.includes("memory_plateau_drift") || leakCodes.includes("memory_recovery_exceeded");

    const orphanMetrics = await runSingleEngineSoak({
      label: "synthetic-orphan-child",
      engine: "synthetic",
      upstreamBaseUrl: upstream.baseUrl,
      customArgv: [process.execPath, proxyScript],
      customEnv: { SOAK_FAULT: "orphan-child" },
      workload: CONTROL_WORKLOAD,
      allowOpenEgress,
      graceMs: 600,
    }, upstream);
    const orphanEval = evaluateSoakPair(clean, orphanMetrics, CONTROL_THRESHOLDS);
    const orphanCodes = orphanEval.failures.filter((f) => f.engine === orphanMetrics.label).map((f) => f.code);
    const orphanDetected = orphanCodes.includes("orphan_child_process");

    const latencyMetrics = await runSingleEngineSoak({
      label: "synthetic-latency-regression",
      engine: "synthetic",
      upstreamBaseUrl: upstream.baseUrl,
      customArgv: [process.execPath, proxyScript],
      customEnv: { SOAK_FAULT: "latency-regression" },
      workload: CONTROL_WORKLOAD,
      allowOpenEgress,
      graceMs: 1_500,
    }, upstream);
    const latencyEval = evaluateSoakPair(clean, latencyMetrics, CONTROL_THRESHOLDS);
    const latencyCodes = latencyEval.failures.filter((f) => f.engine === latencyMetrics.label).map((f) => f.code);
    const latencyDetected = latencyCodes.includes("latency_regression_ratio") || latencyCodes.includes("latency_p95_ttft");

    const controls: SoakControlResult[] = [
      {
        id: "soak-nc-memory-leak",
        description: "Artificial 3 MiB/request buffer retention across waves",
        expectedCode: "memory_plateau_drift",
        detected: leakDetected,
        exitCode: leakEval.failures.length > 0 ? 1 : 0,
        failureCodes: leakCodes,
        detail: `plateauDrift=${leakMetrics.memory.plateauDriftBytes}B postFloodDelta=${leakMetrics.memory.postFloodDeltaBytes}B`,
      },
      {
        id: "soak-nc-orphan-child",
        description: "Leaked SIGTERM-ignoring child process after engine shutdown",
        expectedCode: "orphan_child_process",
        detected: orphanDetected,
        exitCode: orphanEval.failures.length > 0 ? 1 : 0,
        failureCodes: orphanCodes,
        detail: `orphanChildCount=${orphanMetrics.resources.orphanChildCount}`,
      },
      {
        id: "soak-nc-latency-regression",
        description: "Artificial 180ms TTFT latency stall on candidate engine",
        expectedCode: "latency_regression_ratio",
        detected: latencyDetected,
        exitCode: latencyEval.failures.length > 0 ? 1 : 0,
        failureCodes: latencyCodes,
        detail: `p95Ttft=${latencyMetrics.steadyTtft.p95Ms}ms ratio=${latencyEval.comparison?.ttftP95Ratio ?? 0}x`,
      },
    ];

    return {
      passed: controls.every((c) => c.detected && c.exitCode !== 0),
      controls,
    };
  } finally {
    await upstream.close();
    removeTemporaryFolder(scratchDir);
  }
}
