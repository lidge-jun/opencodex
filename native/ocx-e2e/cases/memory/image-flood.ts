import { evaluateSoakPair, runSingleEngineSoak } from "../../soak/runner";
import type { EngineSoakMetrics, SoakFailure, SoakThresholds, SoakWorkloadConfig } from "../../soak/types";
import { startSoakUpstream } from "../../soak/upstream";
import type { EngineKind } from "../../verifier/types";

export interface ImageFloodOptions {
  engine: EngineKind;
  rustBin?: string;
  allowOpenEgress: boolean;
  requestsPerWave?: number;
  concurrency?: number;
  imagePayloadBytes?: number;
  postFloodSettleMs?: number;
  maxPlateauDriftBytes?: number;
  maxPostFloodDeltaBytes?: number;
}

export interface ImageFloodResult {
  passed: boolean;
  metrics: EngineSoakMetrics;
  failures: SoakFailure[];
}

/**
 * Drives a two-wave synthetic base64 image-burst flood against an isolated engine
 * and verifies RSS plateau, post-flood idle recovery, FD stability, and clean teardown.
 */
export async function runImageFloodCase(options: ImageFloodOptions): Promise<ImageFloodResult> {
  const workload: SoakWorkloadConfig = {
    profile: "smoke",
    warmupRequests: 2,
    idleSettleMs: 150,
    steadyRequests: 4,
    steadyConcurrency: 2,
    steadyChunksPerResponse: 2,
    imageFloodRequestsPerWave: options.requestsPerWave ?? 8,
    imageFloodConcurrency: options.concurrency ?? 2,
    imagePayloadBytes: options.imagePayloadBytes ?? 1024 * 1024,
    postFloodSettleMs: options.postFloodSettleMs ?? 400,
    requestTimeoutMs: 20_000,
  };
  const thresholds: SoakThresholds = {
    maxPlateauDriftBytes: options.maxPlateauDriftBytes ?? 96 * 1024 * 1024,
    maxPostFloodDeltaBytes: options.maxPostFloodDeltaBytes ?? 192 * 1024 * 1024,
    maxP95TtftRatio: 3.0,
    maxP95TtftMs: 4_000,
    maxP99LatencyMs: 8_000,
    maxFdDelta: 24,
    maxOpenUpstreamSockets: 0,
    maxOrphanChildren: 0,
    maxErrors: 0,
  };

  const upstream = await startSoakUpstream({ chunksPerResponse: 2 });
  try {
    const metrics = await runSingleEngineSoak({
      label: `image-flood-${options.engine}`,
      engine: options.engine,
      rustBin: options.rustBin,
      upstreamBaseUrl: upstream.baseUrl,
      workload,
      allowOpenEgress: options.allowOpenEgress,
    }, upstream);
    const { failures } = evaluateSoakPair(metrics, null, thresholds);
    return { passed: failures.length === 0, metrics, failures };
  } finally {
    await upstream.close();
  }
}
