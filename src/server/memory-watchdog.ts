/** Sample scalar counters only. Idle reserve, active pressure and settled requests share one collector. */
export type MemorySampleBase = {
  /** Epoch ms. */
  at: number;
  /** Resident set size in bytes. */
  rss: number;
  /** JS heap used in bytes (process.memoryUsage().heapUsed). */
  heapUsed: number;
  /** JS heap total in bytes. */
  heapTotal: number;
  /** External/native memory tracked by process.memoryUsage(). */
  external: number;
  /** ArrayBuffer memory tracked by process.memoryUsage(). */
  arrayBuffers: number;
};

export type MemorySample = MemorySampleBase & {
  /** Largest observed memory counter used for thresholding. */
  observedBytes: number;
  observedMetric: MemoryMetric;
};

export type MemoryMetric = "rss" | "external" | "arrayBuffers";

export type MemoryWatchdogState = {
  samples: MemorySample[];
  warnThresholdBytes: number;
  lastWarnAt: number | null;
  observedBytes: number;
  observedMetric: MemoryMetric;
  /** GC cycles invoked by this watchdog instance. */
  gcRuns: number;
};

export type JscHeapReserveStats = {
  heapSize: number;
  heapCapacity: number;
};

export type MemoryWatchdog = {
  stop(): void;
  snapshot(): MemoryWatchdogState;
  noteSettledRequestBytes(bytes: number): void;
};

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_WARN_THRESHOLD_BYTES = 4 * 1024 ** 3; // 4 GiB
const DEFAULT_RING_SIZE = 360; // ≈6h at 60s
const WARN_INTERVAL_MS = 30 * 60_000;
const DEFAULT_GC_RESERVE_THRESHOLD_BYTES = 32 * 1024 * 1024; // free JSC reserve that triggers an idle GC
const GC_MIN_INTERVAL_MS = 60_000;
/**
 * Reclaim under overlap (#10279). A turn drops several copies of its request body, and with other
 * turns always running the idle GC never gets a chance to collect them. So once the turns that ended
 * carried this much body, one collection runs whether or not others are active.
 */
const SETTLED_RECLAIM_THRESHOLD_BYTES = 32 * 1024 * 1024;
/** Let the settling turn's own frames unwind first; a collection inside its cleanup would keep them. */
const SETTLED_RECLAIM_DELAY_MS = 100;
/** A full collection stops the event loop, so rest at least this long, and this many times what it took. */
const SETTLED_RECLAIM_MIN_REST_MS = 1_000;
const SETTLED_RECLAIM_REST_FACTOR = 20;
const SETTLED_RECLAIM_MAX_REST_MS = 60_000;
const DOCS_URL = "https://opencodex.me/troubleshooting/windows-memory/";

let active: MemoryWatchdog | null = null;
let cachedHeapStats: (() => JscHeapReserveStats) | null | undefined;
let heapStatsLoadPromise: Promise<(() => JscHeapReserveStats) | null> | null = null;

function loadDefaultHeapStats(): Promise<(() => JscHeapReserveStats) | null> {
  if (cachedHeapStats !== undefined) return Promise.resolve(cachedHeapStats);
  if (!heapStatsLoadPromise) {
    heapStatsLoadPromise = import("bun:jsc")
      .then((mod) => {
        cachedHeapStats = typeof mod.heapStats === "function"
          ? mod.heapStats as () => JscHeapReserveStats
          : null;
        return cachedHeapStats;
      })
      .catch(() => {
        cachedHeapStats = null;
        return null;
      });
  }
  return heapStatsLoadPromise;
}

export function observedMemoryCounter(sample: Pick<MemorySampleBase, "rss" | "external" | "arrayBuffers">): {
  observedBytes: number;
  observedMetric: MemoryMetric;
} {
  const values: Array<{ metric: MemoryMetric; bytes: number }> = [
    { metric: "rss", bytes: sample.rss },
    { metric: "external", bytes: sample.external },
    { metric: "arrayBuffers", bytes: sample.arrayBuffers },
  ];
  const best = values.reduce((current, next) => next.bytes > current.bytes ? next : current, values[0]);
  return { observedBytes: best.bytes, observedMetric: best.metric };
}

/** The running watchdog, if any — read by /api/system/memory. */
export function getActiveMemoryWatchdog(): MemoryWatchdog | null {
  return active;
}

export function noteSettledRequestBytes(bytes: number): void {
  active?.noteSettledRequestBytes(bytes);
}

function defaultSample(now: () => number): MemorySample {
  const usage = process.memoryUsage();
  const base = {
    at: now(),
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  };
  return { ...base, ...observedMemoryCounter(base) };
}

function normalizeSample(sample: MemorySampleBase): MemorySample {
  return { ...sample, ...observedMemoryCounter(sample) };
}

/**
 * Start (or replace) the process-wide memory watchdog. Idempotent: a previous
 * active instance is stopped first, so repeated startServer() calls in tests
 * never accumulate intervals. The timer is unref'd; stop() is exposed for
 * tests and clears the singleton.
 */
export function startMemoryWatchdog(opts?: {
  intervalMs?: number;
  warnThresholdBytes?: number;
  ringSize?: number;
  now?: () => number;
  sample?: () => MemorySampleBase;
  warn?: (msg: string) => void;
  gcReserveThresholdBytes?: number;
  getActiveTurnCount?: () => number;
  heapStats?: () => JscHeapReserveStats;
  forceGc?: () => void;
}): MemoryWatchdog {
  active?.stop();
  const intervalMs = opts?.intervalMs ?? DEFAULT_INTERVAL_MS;
  const warnThresholdBytes = opts?.warnThresholdBytes ?? DEFAULT_WARN_THRESHOLD_BYTES;
  const ringSize = opts?.ringSize ?? DEFAULT_RING_SIZE;
  const now = opts?.now ?? Date.now;
  const sample = opts?.sample ?? (() => defaultSample(now));
  const warn = opts?.warn ?? ((msg: string) => console.warn(msg));
  const gcReserveThresholdBytes = opts?.gcReserveThresholdBytes ?? DEFAULT_GC_RESERVE_THRESHOLD_BYTES;

  const samples: MemorySample[] = [];
  let lastWarnAt: number | null = null;
  let observedBytes = 0;
  let observedMetric: MemoryMetric = "rss";
  let lastGcAt: number | null = null;
  let gcRuns = 0;
  let stopped = false;
  let heapStatsPending = false;
  let settledRequestBytes = 0;
  let reclaimTimer: ReturnType<typeof setTimeout> | undefined;
  let reclaimRestUntil = 0;

  const resolveGcRunner = (): (() => void) | null => {
    if (opts?.forceGc) return opts.forceGc;
    const bunGc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc;
    return typeof bunGc === "function" ? () => bunGc(true) : null;
  };

  const collect = (runGc: () => void): void => {
    clearTimeout(reclaimTimer);
    reclaimTimer = undefined;
    settledRequestBytes = 0;
    const startedAt = now();
    lastGcAt = startedAt;
    try {
      runGc();
      gcRuns += 1;
    } finally {
      const endedAt = now();
      reclaimRestUntil = endedAt + Math.min(SETTLED_RECLAIM_MAX_REST_MS,
        Math.max(SETTLED_RECLAIM_MIN_REST_MS, (endedAt - startedAt) * SETTLED_RECLAIM_REST_FACTOR));
    }
  };

  const idleReserveReady = (): boolean => {
    const statsFn = opts?.heapStats ?? cachedHeapStats;
    if (statsFn) {
      const { heapCapacity, heapSize } = statsFn();
      return Number.isFinite(heapCapacity) && Number.isFinite(heapSize)
        && Math.max(0, heapCapacity - heapSize) >= gcReserveThresholdBytes;
    }
    if (cachedHeapStats === undefined && !heapStatsPending) {
      heapStatsPending = true;
      void loadDefaultHeapStats().then(fn => {
        heapStatsPending = false;
        if (fn) maybeCollect();
      });
    }
    return false;
  };

  const maybeCollect = (): void => {
    if (stopped || !opts?.getActiveTurnCount) return;
    try {
      const turns = opts.getActiveTurnCount();
      const eligible = turns === 0 ? idleReserveReady() : turns > 0 && observedBytes >= warnThresholdBytes;
      if (!eligible) return;
      const tnow = now();
      if (lastGcAt !== null && tnow - lastGcAt < GC_MIN_INTERVAL_MS) return;
      // A slow collection rests from its end, which can outlast the interval counted from its start.
      if (tnow < reclaimRestUntil) return;
      const runGc = resolveGcRunner();
      if (!runGc) return;
      collect(runGc);
    } catch {
      // GC must never break the server
    }
  };

  const tick = () => {
    let s: MemorySample;
    try {
      s = normalizeSample(sample());
    } catch {
      return; // sampling must never break the server
    }
    samples.push(s);
    if (samples.length > ringSize) samples.splice(0, samples.length - ringSize);
    observedBytes = s.observedBytes;
    observedMetric = s.observedMetric;
    if (s.observedBytes >= warnThresholdBytes && (lastWarnAt === null || now() - lastWarnAt >= WARN_INTERVAL_MS)) {
      lastWarnAt = now();
      const observedMb = Math.round(s.observedBytes / (1024 * 1024));
      const thresholdMb = Math.round(warnThresholdBytes / (1024 * 1024));
      warn(`⚠️  opencodex observed memory ${observedMb}MB (${s.observedMetric}) exceeds the ${thresholdMb}MB watch threshold. On Windows this is usually the upstream Bun runtime memory issue — see ${DOCS_URL}`);
    }
    maybeCollect();
  };

  const timer = setInterval(tick, intervalMs);
  (timer as { unref?: () => void }).unref?.();

  const reclaimSettledRequests = (): void => {
    reclaimTimer = undefined;
    try {
      const runGc = resolveGcRunner();
      if (!runGc) return;
      collect(runGc);
    } catch {
      // GC must never break the server
    }
  };

  const instance: MemoryWatchdog = {
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(reclaimTimer);
      reclaimTimer = undefined;
      if (active === instance) active = null;
    },
    snapshot() {
      return { samples: [...samples], warnThresholdBytes, lastWarnAt, observedBytes, observedMetric, gcRuns };
    },
    noteSettledRequestBytes(bytes) {
      if (stopped || !Number.isFinite(bytes) || bytes <= 0) return;
      settledRequestBytes += bytes;
      if (settledRequestBytes < SETTLED_RECLAIM_THRESHOLD_BYTES || reclaimTimer !== undefined) return;
      // The clock can step back, so the wait is capped too.
      const rest = Math.min(SETTLED_RECLAIM_MAX_REST_MS, reclaimRestUntil - now());
      reclaimTimer = setTimeout(reclaimSettledRequests, Math.max(SETTLED_RECLAIM_DELAY_MS, rest));
      (reclaimTimer as { unref?: () => void }).unref?.();
    },
  };
  active = instance;
  return instance;
}
