import { readdirSync, readFileSync } from "node:fs";
import { httpRequestJson } from "../verifier/client";
import type { LatencyPercentiles, ProcessSample } from "./types";

function parseProcStatusKb(text: string, field: "VmRSS" | "VmHWM"): number | null {
  const match = new RegExp(`^${field}:\\s*(\\d+)\\s*kB$`, "m").exec(text);
  if (!match) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

function readLinuxMemory(pid: number): { rssBytes: number | null; hwmBytes: number | null } {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return {
      rssBytes: parseProcStatusKb(status, "VmRSS"),
      hwmBytes: parseProcStatusKb(status, "VmHWM"),
    };
  } catch {
    return { rssBytes: null, hwmBytes: null };
  }
}

function readLinuxFdCount(pid: number): number | null {
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return null;
  }
}

function readPsRssBytes(pid: number): number | null {
  const res = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (res.exitCode !== 0) return null;
  const kb = Number(res.stdout.toString("utf8").trim());
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

function readLsofFdCount(pid: number): number | null {
  const lsofBin = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  const res = Bun.spawnSync([lsofBin, "-nP", "-F", "f", "-p", String(pid)], {
    env: { PATH: "/usr/sbin:/usr/bin:/bin", LC_ALL: "C" },
  });
  if (res.exitCode === 1) return 0;
  if (res.exitCode !== 0) return null;
  const lines = res.stdout.toString("utf8").split("\n").filter((line) => line.startsWith("f"));
  return lines.length;
}

/** Reads external OS RSS and open FD count for any running engine PID across Linux and macOS. */
export function sampleOsProcess(pid: number): { rssBytes: number | null; hwmBytes: number | null; fdCount: number | null } {
  if (process.platform === "linux") {
    const { rssBytes, hwmBytes } = readLinuxMemory(pid);
    return { rssBytes, hwmBytes, fdCount: readLinuxFdCount(pid) };
  }
  return {
    rssBytes: readPsRssBytes(pid),
    hwmBytes: null,
    fdCount: readLsofFdCount(pid),
  };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Combines OS-level PID RSS/FD counters with /api/system/memory telemetry when available. */
export async function sampleEngineMetrics(pid: number, baseUrl: string, adminToken: string): Promise<ProcessSample> {
  const os = sampleOsProcess(pid);
  let heapUsedBytes: number | null = null;
  let externalBytes: number | null = null;
  let arrayBuffersBytes: number | null = null;
  let activeTurnCount: number | null = null;
  let endpointRss: number | null = null;

  try {
    const res = await httpRequestJson(`${baseUrl}/api/system/memory`, {
      headers: { authorization: `Bearer ${adminToken}` },
      timeoutMs: 3_000,
    });
    if (res.status === 200 && res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
      const body = res.json as Record<string, unknown>;
      endpointRss = finiteOrNull(body.rss);
      heapUsedBytes = finiteOrNull(body.heapUsed);
      externalBytes = finiteOrNull(body.external);
      arrayBuffersBytes = finiteOrNull(body.arrayBuffers);
      activeTurnCount = finiteOrNull(body.activeTurnCount);
    }
  } catch {
    /* endpoint probe is supplemental when testing synthetic fault targets */
  }

  return {
    rssBytes: os.rssBytes ?? endpointRss,
    hwmBytes: os.hwmBytes,
    fdCount: os.fdCount,
    heapUsedBytes,
    externalBytes,
    arrayBuffersBytes,
    activeTurnCount,
  };
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function computePercentiles(samples: readonly number[]): LatencyPercentiles {
  if (samples.length === 0) {
    return { samples: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  return {
    samples: sorted.length,
    minMs: roundMs(sorted[0]!),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    p99Ms: roundMs(percentile(sorted, 99)),
    maxMs: roundMs(sorted[sorted.length - 1]!),
    meanMs: roundMs(total / sorted.length),
  };
}
