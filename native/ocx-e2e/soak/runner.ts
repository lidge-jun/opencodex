import { existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { assertSafePort, createIsolatedHomes, removeTemporaryFolder } from "../drive/guards";
import { launchIsolated, type IsolatedProcess } from "../drive/launch";
import { allocateLoopbackPort } from "../drive/loopback";
import { assertEgressBlocked } from "../drive/network";
import { teardownProblems, type TeardownReport } from "../drive/protocol";
import { httpRequestJson } from "../verifier/client";
import { buildIsolatedConfig, createEngineAdminToken, REPO_ROOT, TS_CONFIG_ADDITIONS } from "../verifier/engine-runner";
import { createSseSpecParser } from "../verifier/sse-spec-parser";
import type { EngineKind } from "../verifier/types";
import { computePercentiles, sampleEngineMetrics } from "./metrics";
import {
  DEFAULT_SOAK_THRESHOLDS,
  SOAK_WORKLOAD_PRESETS,
  type DualEngineComparison,
  type EngineSoakMetrics,
  type ProcessSample,
  type SoakFailure,
  type SoakProfileName,
  type SoakReport,
  type SoakRunMode,
  type SoakThresholds,
  type SoakWorkloadConfig,
} from "./types";
import { startSoakUpstream, type SoakUpstreamHandle } from "./upstream";

export interface SingleEngineSoakOptions {
  label: string;
  engine: EngineKind | "synthetic";
  upstreamBaseUrl: string;
  rustBin?: string;
  customArgv?: readonly string[];
  customEnv?: Record<string, string>;
  workload: SoakWorkloadConfig;
  allowOpenEgress: boolean;
  startupTimeoutMs?: number;
  graceMs?: number;
}

interface LaunchedSoakEngine {
  pid: number;
  port: number;
  baseUrl: string;
  adminToken: string;
  buildSha: string | null;
  buildDirty: boolean | null;
  stop: () => Promise<TeardownReport>;
}

interface TurnMeasurement {
  ok: boolean;
  ttftMs: number | null;
  totalMs: number;
  error?: string;
}

export function getGitHeadSha(): string | null {
  try {
    const res = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO_ROOT });
    if (res.exitCode === 0) return res.stdout.toString("utf8").trim() || null;
  } catch {
    /* ignore */
  }
  return null;
}

function buildImagePayload(payloadBytes: number, index: number): string {
  const b64Len = Math.max(64, Math.floor((payloadBytes * 4) / 3));
  const encoded = "A".repeat(b64Len);
  return JSON.stringify({
    model: "p1/m1",
    stream: true,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: `soak-image-burst-${index}` },
          { type: "input_image", image_url: `data:image/png;base64,${encoded}` },
        ],
      },
    ],
  });
}

function buildSteadyPayload(index: number): string {
  return JSON.stringify({
    model: "p1/m1",
    stream: true,
    input: [{ role: "user", content: `soak-steady-turn-${index}` }],
  });
}

function sendSseTurn(baseUrl: string, payload: string, timeoutMs: number): Promise<TurnMeasurement> {
  const url = new URL(`${baseUrl}/v1/responses`);
  const started = performance.now();
  return new Promise((resolveTurn) => {
    let settled = false;
    let ttftMs: number | null = null;
    let status = 0;
    const parser = createSseSpecParser();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveTurn({ ok, ttftMs, totalMs: performance.now() - started, error });
    };

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          connection: "close",
          "content-length": String(Buffer.byteLength(payload)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        status = res.statusCode ?? 0;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          parser.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), (ev) => {
            if (ttftMs === null && ev.effectiveType === "response.output_text.delta") {
              ttftMs = performance.now() - started;
            }
          });
        });
        res.on("end", () => {
          const parsed = parser.finish();
          const ok = status === 200 && parsed.terminalCount === 1 && parsed.terminalTuple?.type === "response.completed";
          finish(ok, ok ? undefined : `status=${status} terminals=${parsed.terminalCount}`);
        });
        res.on("error", (err) => finish(false, err.message));
      },
    );

    timer = setTimeout(() => {
      activeRes?.destroy();
      req.destroy();
      finish(false, `timeout after ${timeoutMs}ms`);
    }, timeoutMs);

    req.on("timeout", () => {
      activeRes?.destroy();
      req.destroy();
      finish(false, `socket timeout after ${timeoutMs}ms`);
    });
    req.on("error", (err) => finish(false, err.message));
    req.write(payload);
    req.end();
  });
}

async function runConcurrentBatch<T>(
  count: number,
  concurrency: number,
  worker: (index: number) => Promise<T>,
): Promise<T[]> {
  const results: T[] = new Array(count);
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, count)) }, async () => {
    while (cursor < count) {
      const idx = cursor++;
      results[idx] = await worker(idx);
    }
  });
  await Promise.all(lanes);
  return results;
}

async function launchSoakEngine(options: SingleEngineSoakOptions): Promise<LaunchedSoakEngine> {
  if (!options.allowOpenEgress) await assertEgressBlocked();
  const port = assertSafePort(await allocateLoopbackPort());
  const adminToken = createEngineAdminToken();
  const homes = createIsolatedHomes(`ocx-soak-${options.engine}`);

  let argv: string[];
  if (options.customArgv && options.customArgv.length > 0) {
    argv = [...options.customArgv, "--port", String(port)];
  } else if (options.engine === "ts") {
    argv = [process.execPath, "run", join(REPO_ROOT, "src", "cli", "index.ts"), "start", "--port", String(port)];
  } else {
    if (!options.rustBin || !existsSync(options.rustBin)) {
      removeTemporaryFolder(homes.root);
      throw new Error(`BLOCKED: rust binary not found at ${options.rustBin ?? "<unset>"}`);
    }
    argv = [resolve(options.rustBin), "--port", String(port)];
  }

  let proc: IsolatedProcess;
  try {
    const config = buildIsolatedConfig(port, options.upstreamBaseUrl);
    if (options.engine === "ts") Object.assign(config, TS_CONFIG_ADDITIONS);
    writeFileSync(join(homes.ocxHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    proc = await launchIsolated({
      argv,
      homes,
      env: { OPENCODEX_ADMIN_AUTH_TOKEN: adminToken, ...(options.customEnv ?? {}) },
      listenPort: port,
      allowOpenEgress: options.allowOpenEgress,
      graceMs: options.graceMs,
    });
  } catch (err) {
    removeTemporaryFolder(homes.root);
    throw err;
  }

  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    try {
      while (!(await reader.read()).done) { /* discard */ }
    } catch {
      /* ignore */
    }
  };
  void drain(proc.stdout);
  void drain(proc.stderr);

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (options.startupTimeoutMs ?? 30_000);
  let ready = false;
  let buildSha: string | null = null;
  let buildDirty: boolean | null = null;
  let exitedEarly = false;
  void proc.exited.then(() => { exitedEarly = true; }, () => undefined);

  while (Date.now() < deadline) {
    if (exitedEarly) break;
    try {
      const health = await httpRequestJson(`${baseUrl}/healthz`, { timeoutMs: 1_000 });
      if (health.status === 200) {
        if (health.json && typeof health.json === "object" && !Array.isArray(health.json)) {
          const rec = health.json as Record<string, unknown>;
          buildSha = typeof rec.buildSha === "string" ? rec.buildSha : null;
          buildDirty = typeof rec.buildDirty === "boolean" ? rec.buildDirty : null;
        }
        const readyRes = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: 1_000 });
        if (readyRes.status === 200) {
          ready = true;
          break;
        }
      }
    } catch {
      /* retry until ready */
    }
    await Bun.sleep(60);
  }

  if (!ready) {
    try { await proc.stop(); } finally { removeTemporaryFolder(homes.root); }
    throw new Error(`${options.label} did not become ready on ${baseUrl}`);
  }

  return {
    pid: proc.pid,
    port,
    baseUrl,
    adminToken,
    buildSha,
    buildDirty,
    stop: async () => {
      try {
        return await proc.stop();
      } finally {
        removeTemporaryFolder(homes.root);
      }
    },
  };
}

function orphanCountFromTeardown(report: TeardownReport): number {
  const unique = new Set<string>();
  for (const note of [...report.leftovers, ...report.killed, ...report.survivors]) {
    unique.add(`${note.pid}@${note.startTime}`);
  }
  return unique.size + (report.treeGone ? 0 : 1);
}

function maxRss(current: number, sample: ProcessSample): number {
  return Math.max(current, sample.rssBytes ?? 0, sample.hwmBytes ?? 0);
}

/** Runs idle-baseline, steady-sse, and two-wave image-flood against one isolated engine. */
export async function runSingleEngineSoak(
  options: SingleEngineSoakOptions,
  upstream: SoakUpstreamHandle,
): Promise<EngineSoakMetrics> {
  const started = performance.now();
  const { workload } = options;
  const engine = await launchSoakEngine(options);

  let teardown: TeardownReport;
  let baselineSample: ProcessSample;
  let wave1PostSample: ProcessSample;
  let wave2PostSample: ProcessSample;
  let postFloodSample: ProcessSample;
  let peakRss = 0;

  let steadyResults: TurnMeasurement[] = [];
  let wave1Results: TurnMeasurement[] = [];
  let wave2Results: TurnMeasurement[] = [];

  try {
    upstream.setBehavior({ chunksPerResponse: workload.steadyChunksPerResponse, malformedSseMode: "none" });
    await runConcurrentBatch(workload.warmupRequests, 2, (i) =>
      sendSseTurn(engine.baseUrl, buildSteadyPayload(i), workload.requestTimeoutMs),
    );
    await Bun.sleep(workload.idleSettleMs);
    baselineSample = await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken);
    peakRss = maxRss(peakRss, baselineSample);

    steadyResults = await runConcurrentBatch(workload.steadyRequests, workload.steadyConcurrency, (i) =>
      sendSseTurn(engine.baseUrl, buildSteadyPayload(i), workload.requestTimeoutMs),
    );
    peakRss = maxRss(peakRss, await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken));

    wave1Results = await runConcurrentBatch(workload.imageFloodRequestsPerWave, workload.imageFloodConcurrency, (i) =>
      sendSseTurn(engine.baseUrl, buildImagePayload(workload.imagePayloadBytes, i), workload.requestTimeoutMs),
    );
    peakRss = maxRss(peakRss, await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken));
    await Bun.sleep(workload.postFloodSettleMs);
    wave1PostSample = await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken);
    peakRss = maxRss(peakRss, wave1PostSample);

    wave2Results = await runConcurrentBatch(workload.imageFloodRequestsPerWave, workload.imageFloodConcurrency, (i) =>
      sendSseTurn(engine.baseUrl, buildImagePayload(workload.imagePayloadBytes, 1000 + i), workload.requestTimeoutMs),
    );
    peakRss = maxRss(peakRss, await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken));
    await Bun.sleep(workload.postFloodSettleMs);
    wave2PostSample = await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken);
    peakRss = maxRss(peakRss, wave2PostSample);

    await Bun.sleep(workload.idleSettleMs);
    postFloodSample = await sampleEngineMetrics(engine.pid, engine.baseUrl, engine.adminToken);
    peakRss = maxRss(peakRss, postFloodSample);
  } finally {
    teardown = await engine.stop();
  }

  const openUpstreamSockets = await upstream.drainSockets(1_000);
  const all = [...steadyResults, ...wave1Results, ...wave2Results];
  const succeeded = all.filter((r) => r.ok).length;
  const failed = all.length - succeeded;

  const baselineRss = baselineSample!.rssBytes ?? 0;
  const wave1Rss = wave1PostSample!.rssBytes ?? baselineRss;
  const wave2Rss = wave2PostSample!.rssBytes ?? wave1Rss;
  const postFloodRss = postFloodSample!.rssBytes ?? wave2Rss;
  const peakSurge = Math.max(0, peakRss - baselineRss);
  const recovered = Math.max(0, peakRss - postFloodRss);
  const recoveryRatio = peakSurge > 0 ? Math.round((recovered / peakSurge) * 1000) / 1000 : 1;

  const baselineFd = baselineSample!.fdCount;
  const postFd = postFloodSample!.fdCount;
  const fdDelta = baselineFd !== null && postFd !== null ? postFd - baselineFd : null;

  return {
    label: options.label,
    engine: options.engine,
    pid: engine.pid,
    buildSha: engine.buildSha,
    buildDirty: engine.buildDirty,
    totalRequests: all.length,
    succeededRequests: succeeded,
    failedRequests: failed,
    steadyTtft: computePercentiles(steadyResults.flatMap((r) => (r.ttftMs === null ? [] : [r.ttftMs]))),
    steadyLatency: computePercentiles(steadyResults.map((r) => r.totalMs)),
    imageFloodLatency: computePercentiles([...wave1Results, ...wave2Results].map((r) => r.totalMs)),
    memory: {
      baselineRssBytes: baselineRss,
      peakRssBytes: peakRss,
      wave1PostRssBytes: wave1Rss,
      wave2PostRssBytes: wave2Rss,
      postFloodRssBytes: postFloodRss,
      plateauDriftBytes: wave2Rss - wave1Rss,
      postFloodDeltaBytes: postFloodRss - baselineRss,
      recoveryRatio,
      heapUsedBaselineBytes: baselineSample!.heapUsedBytes,
      heapUsedPostBytes: postFloodSample!.heapUsedBytes,
    },
    resources: {
      baselineFdCount: baselineFd,
      postIdleFdCount: postFd,
      fdDelta,
      openUpstreamSockets,
      orphanChildCount: orphanCountFromTeardown(teardown),
      teardownProblems: teardownProblems(teardown),
      finalActiveTurnCount: postFloodSample!.activeTurnCount,
    },
    durationMs: Math.round(performance.now() - started),
  };
}

function evaluateOneEngine(metrics: EngineSoakMetrics, thresholds: SoakThresholds): SoakFailure[] {
  const failures: SoakFailure[] = [];
  const push = (code: SoakFailure["code"], message: string) => failures.push({ code, engine: metrics.label, message });

  if (metrics.failedRequests > thresholds.maxErrors) {
    push("request_errors", `${metrics.failedRequests} failed requests exceed max ${thresholds.maxErrors}`);
  }
  if (metrics.memory.baselineRssBytes <= 0 || metrics.memory.postFloodRssBytes <= 0) {
    push("memory_telemetry_missing", "RSS telemetry probe returned no valid sample");
  }
  if (metrics.memory.plateauDriftBytes > thresholds.maxPlateauDriftBytes) {
    push("memory_plateau_drift", `wave2-wave1 RSS drift ${metrics.memory.plateauDriftBytes}B exceeds ${thresholds.maxPlateauDriftBytes}B`);
  }
  if (metrics.memory.postFloodDeltaBytes > thresholds.maxPostFloodDeltaBytes) {
    push("memory_recovery_exceeded", `post-flood RSS delta ${metrics.memory.postFloodDeltaBytes}B exceeds ${thresholds.maxPostFloodDeltaBytes}B`);
  }
  if (metrics.steadyTtft.p95Ms > thresholds.maxP95TtftMs) {
    push("latency_p95_ttft", `p95 TTFT ${metrics.steadyTtft.p95Ms}ms exceeds ${thresholds.maxP95TtftMs}ms`);
  }
  if (metrics.steadyLatency.p99Ms > thresholds.maxP99LatencyMs) {
    push("latency_p99_total", `p99 latency ${metrics.steadyLatency.p99Ms}ms exceeds ${thresholds.maxP99LatencyMs}ms`);
  }
  if (metrics.resources.fdDelta !== null && metrics.resources.fdDelta > thresholds.maxFdDelta) {
    push("fd_leak", `post-idle FD delta ${metrics.resources.fdDelta} exceeds ${thresholds.maxFdDelta}`);
  }
  if (metrics.resources.openUpstreamSockets > thresholds.maxOpenUpstreamSockets) {
    push("upstream_socket_leak", `${metrics.resources.openUpstreamSockets} upstream sockets remained open after stop`);
  }
  if (metrics.resources.orphanChildCount > thresholds.maxOrphanChildren) {
    push("orphan_child_process", `${metrics.resources.orphanChildCount} orphan child process(es) survived SIGTERM`);
  }
  if (metrics.resources.teardownProblems.length > 0 && metrics.resources.orphanChildCount === 0) {
    push("teardown_failure", metrics.resources.teardownProblems.join("; "));
  }
  if (metrics.resources.finalActiveTurnCount !== null && metrics.resources.finalActiveTurnCount > 0) {
    push("active_turn_leak", `final activeTurnCount=${metrics.resources.finalActiveTurnCount}`);
  }
  return failures;
}

export function evaluateSoakPair(
  engineA: EngineSoakMetrics,
  engineB: EngineSoakMetrics | null,
  thresholds: SoakThresholds,
): { comparison: DualEngineComparison | null; failures: SoakFailure[] } {
  const failures: SoakFailure[] = [...evaluateOneEngine(engineA, thresholds)];
  if (!engineB) return { comparison: null, failures };
  failures.push(...evaluateOneEngine(engineB, thresholds));

  const denomTtft = Math.max(1, engineA.steadyTtft.p95Ms);
  const denomP99 = Math.max(1, engineA.steadyLatency.p99Ms);
  const ttftP95Ratio = Math.round((engineB.steadyTtft.p95Ms / denomTtft) * 100) / 100;
  const latencyP99Ratio = Math.round((engineB.steadyLatency.p99Ms / denomP99) * 100) / 100;
  const comparison: DualEngineComparison = {
    ttftP95Ratio,
    latencyP99Ratio,
    peakRssDeltaBytes: engineB.memory.peakRssBytes - engineA.memory.peakRssBytes,
    postFloodRssDeltaBytes: engineB.memory.postFloodRssBytes - engineA.memory.postFloodRssBytes,
    plateauDriftDeltaBytes: engineB.memory.plateauDriftBytes - engineA.memory.plateauDriftBytes,
  };
  // Guard small sub-10ms noise floor on loopback by requiring an absolute delta >= 15ms too.
  if (ttftP95Ratio > thresholds.maxP95TtftRatio && engineB.steadyTtft.p95Ms - engineA.steadyTtft.p95Ms >= 15) {
    failures.push({
      code: "latency_regression_ratio",
      engine: engineB.label,
      message: `p95 TTFT ratio ${ttftP95Ratio}x (${engineB.steadyTtft.p95Ms}ms vs ${engineA.steadyTtft.p95Ms}ms) exceeds ${thresholds.maxP95TtftRatio}x`,
    });
  }
  return { comparison, failures };
}

export interface DualSoakOptions {
  mode: Exclude<SoakRunMode, "controls">;
  profile?: SoakProfileName;
  workloadOverride?: Partial<SoakWorkloadConfig>;
  thresholdsOverride?: Partial<SoakThresholds>;
  rustBin?: string;
  allowOpenEgress: boolean;
}

export async function runDualEngineSoak(options: DualSoakOptions): Promise<{ exitCode: number; report: SoakReport }> {
  const profile = options.profile ?? "smoke";
  const workload: SoakWorkloadConfig = { ...SOAK_WORKLOAD_PRESETS[profile], ...(options.workloadOverride ?? {}) };
  const thresholds: SoakThresholds = { ...DEFAULT_SOAK_THRESHOLDS[profile], ...(options.thresholdsOverride ?? {}) };
  const baseMeta = {
    schemaVersion: 1 as const,
    mode: options.mode,
    platform: `${process.platform}/${process.arch}`,
    commitSha: getGitHeadSha(),
    timestamp: new Date().toISOString(),
    workload,
    thresholds,
  };

  if (options.mode === "ts-vs-rust") {
    const resolvedRust = options.rustBin ? resolve(REPO_ROOT, options.rustBin) : null;
    if (!resolvedRust || !existsSync(resolvedRust)) {
      return {
        exitCode: 2,
        report: {
          ...baseMeta,
          verdict: "BLOCKED",
          engineA: null,
          engineB: null,
          comparison: null,
          failures: [],
          blockedReason: resolvedRust
            ? `rust binary not found at ${resolvedRust}`
            : "--rust-bin is required for ts-vs-rust soak mode",
        },
      };
    }
  }

  const upstream = await startSoakUpstream({ chunksPerResponse: workload.steadyChunksPerResponse });
  try {
    const engineA = await runSingleEngineSoak({
      label: options.mode === "ts-vs-ts" ? "ts-a" : "ts",
      engine: "ts",
      upstreamBaseUrl: upstream.baseUrl,
      workload,
      allowOpenEgress: options.allowOpenEgress,
    }, upstream);

    const engineB = await runSingleEngineSoak({
      label: options.mode === "ts-vs-ts" ? "ts-b" : "rust",
      engine: options.mode === "ts-vs-ts" ? "ts" : "rust",
      rustBin: options.rustBin ? resolve(REPO_ROOT, options.rustBin) : undefined,
      upstreamBaseUrl: upstream.baseUrl,
      workload,
      allowOpenEgress: options.allowOpenEgress,
    }, upstream);

    const { comparison, failures } = evaluateSoakPair(engineA, engineB, thresholds);
    const verdict = failures.length === 0 ? "PASS" : "FAIL";
    return {
      exitCode: verdict === "PASS" ? 0 : 1,
      report: { ...baseMeta, verdict, engineA, engineB, comparison, failures },
    };
  } finally {
    await upstream.close();
  }
}
