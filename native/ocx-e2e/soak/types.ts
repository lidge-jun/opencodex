import type { EngineKind } from "../verifier/types";

export type SoakProfileName = "smoke" | "standard" | "soak";
export type SoakRunMode = "ts-vs-ts" | "ts-vs-rust" | "controls";

export interface SoakWorkloadConfig {
  profile: SoakProfileName;
  warmupRequests: number;
  idleSettleMs: number;
  steadyRequests: number;
  steadyConcurrency: number;
  steadyChunksPerResponse: number;
  imageFloodRequestsPerWave: number;
  imageFloodConcurrency: number;
  imagePayloadBytes: number;
  postFloodSettleMs: number;
  requestTimeoutMs: number;
}

export interface SoakThresholds {
  /** Maximum allowed RSS drift between wave 1 post-settle and wave 2 post-settle. */
  maxPlateauDriftBytes: number;
  /** Maximum allowed post-flood RSS above warm baseline. */
  maxPostFloodDeltaBytes: number;
  /** Maximum allowed ratio of candidate p95 TTFT vs baseline p95 TTFT when comparing two engines. */
  maxP95TtftRatio: number;
  /** Absolute ceiling on p95 TTFT in milliseconds. */
  maxP95TtftMs: number;
  /** Absolute ceiling on p99 end-to-end latency in milliseconds. */
  maxP99LatencyMs: number;
  /** Maximum allowed increase in open file descriptors after idle settle. */
  maxFdDelta: number;
  /** Maximum allowed open upstream sockets after engine SIGTERM teardown. */
  maxOpenUpstreamSockets: number;
  /** Maximum allowed orphan child processes after engine SIGTERM teardown. */
  maxOrphanChildren: number;
  /** Maximum allowed HTTP/transport error count during synthetic soak. */
  maxErrors: number;
}

export interface LatencyPercentiles {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

export interface ProcessSample {
  rssBytes: number | null;
  hwmBytes: number | null;
  fdCount: number | null;
  heapUsedBytes: number | null;
  externalBytes: number | null;
  arrayBuffersBytes: number | null;
  activeTurnCount: number | null;
}

export interface MemoryMetrics {
  baselineRssBytes: number;
  peakRssBytes: number;
  wave1PostRssBytes: number;
  wave2PostRssBytes: number;
  postFloodRssBytes: number;
  plateauDriftBytes: number;
  postFloodDeltaBytes: number;
  recoveryRatio: number;
  heapUsedBaselineBytes: number | null;
  heapUsedPostBytes: number | null;
}

export interface ResourceMetrics {
  baselineFdCount: number | null;
  postIdleFdCount: number | null;
  fdDelta: number | null;
  openUpstreamSockets: number;
  orphanChildCount: number;
  teardownProblems: string[];
  finalActiveTurnCount: number | null;
}

export interface EngineSoakMetrics {
  label: string;
  engine: EngineKind | "synthetic";
  pid: number;
  buildSha: string | null;
  buildDirty: boolean | null;
  totalRequests: number;
  succeededRequests: number;
  failedRequests: number;
  steadyTtft: LatencyPercentiles;
  steadyLatency: LatencyPercentiles;
  imageFloodLatency: LatencyPercentiles;
  memory: MemoryMetrics;
  resources: ResourceMetrics;
  durationMs: number;
}

export interface SoakFailure {
  code:
    | "memory_telemetry_missing"
    | "memory_plateau_drift"
    | "memory_recovery_exceeded"
    | "latency_p95_ttft"
    | "latency_p99_total"
    | "latency_regression_ratio"
    | "fd_leak"
    | "upstream_socket_leak"
    | "orphan_child_process"
    | "teardown_failure"
    | "request_errors"
    | "active_turn_leak";
  engine: string;
  message: string;
}

export interface DualEngineComparison {
  ttftP95Ratio: number;
  latencyP99Ratio: number;
  peakRssDeltaBytes: number;
  postFloodRssDeltaBytes: number;
  plateauDriftDeltaBytes: number;
}

export interface SoakControlResult {
  id: "soak-nc-memory-leak" | "soak-nc-orphan-child" | "soak-nc-latency-regression";
  description: string;
  expectedCode: SoakFailure["code"];
  detected: boolean;
  exitCode: number;
  failureCodes: SoakFailure["code"][];
  detail: string;
}

export interface SoakReport {
  schemaVersion: 1;
  mode: SoakRunMode;
  verdict: "PASS" | "FAIL" | "BLOCKED";
  platform: string;
  commitSha: string | null;
  timestamp: string;
  workload: SoakWorkloadConfig;
  thresholds: SoakThresholds;
  engineA: EngineSoakMetrics | null;
  engineB: EngineSoakMetrics | null;
  comparison: DualEngineComparison | null;
  failures: SoakFailure[];
  controls?: SoakControlResult[];
  blockedReason?: string;
}

export const SOAK_WORKLOAD_PRESETS: Readonly<Record<SoakProfileName, SoakWorkloadConfig>> = {
  smoke: {
    profile: "smoke",
    warmupRequests: 2,
    idleSettleMs: 150,
    steadyRequests: 12,
    steadyConcurrency: 3,
    steadyChunksPerResponse: 4,
    imageFloodRequestsPerWave: 6,
    imageFloodConcurrency: 2,
    imagePayloadBytes: 512 * 1024,
    postFloodSettleMs: 350,
    requestTimeoutMs: 15_000,
  },
  standard: {
    profile: "standard",
    warmupRequests: 4,
    idleSettleMs: 500,
    steadyRequests: 60,
    steadyConcurrency: 6,
    steadyChunksPerResponse: 6,
    imageFloodRequestsPerWave: 16,
    imageFloodConcurrency: 4,
    imagePayloadBytes: 2 * 1024 * 1024,
    postFloodSettleMs: 1_500,
    requestTimeoutMs: 25_000,
  },
  soak: {
    profile: "soak",
    warmupRequests: 8,
    idleSettleMs: 1_000,
    steadyRequests: 400,
    steadyConcurrency: 8,
    steadyChunksPerResponse: 8,
    imageFloodRequestsPerWave: 40,
    imageFloodConcurrency: 4,
    imagePayloadBytes: 4 * 1024 * 1024,
    postFloodSettleMs: 3_000,
    requestTimeoutMs: 30_000,
  },
};

export const DEFAULT_SOAK_THRESHOLDS: Readonly<Record<SoakProfileName, SoakThresholds>> = {
  smoke: {
    maxPlateauDriftBytes: 64 * 1024 * 1024,
    maxPostFloodDeltaBytes: 128 * 1024 * 1024,
    maxP95TtftRatio: 3.0,
    maxP95TtftMs: 2_500,
    maxP99LatencyMs: 5_000,
    maxFdDelta: 24,
    maxOpenUpstreamSockets: 0,
    maxOrphanChildren: 0,
    maxErrors: 0,
  },
  standard: {
    maxPlateauDriftBytes: 64 * 1024 * 1024,
    maxPostFloodDeltaBytes: 160 * 1024 * 1024,
    maxP95TtftRatio: 2.0,
    maxP95TtftMs: 2_000,
    maxP99LatencyMs: 6_000,
    maxFdDelta: 24,
    maxOpenUpstreamSockets: 0,
    maxOrphanChildren: 0,
    maxErrors: 0,
  },
  soak: {
    maxPlateauDriftBytes: 64 * 1024 * 1024,
    maxPostFloodDeltaBytes: 192 * 1024 * 1024,
    maxP95TtftRatio: 1.75,
    maxP95TtftMs: 2_000,
    maxP99LatencyMs: 8_000,
    maxFdDelta: 24,
    maxOpenUpstreamSockets: 0,
    maxOrphanChildren: 0,
    maxErrors: 0,
  },
};
