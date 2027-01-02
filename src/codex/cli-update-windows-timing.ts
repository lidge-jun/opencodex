import { AsyncLocalStorage } from "node:async_hooks";
import { appendDebugLogLine } from "../lib/debug-log-buffer";
import { isDebugEnabled } from "../lib/debug-settings";

type WindowsUpdateTimingPhase = "plan" | "apply";

type WindowsUpdateTimingStep =
  | "plan"
  | "inspect_local_node"
  | "inspect_derivation"
  | "inspect_initial"
  | "inspect_backing"
  | "inspect_final"
  | "toolchain_total"
  | "toolchain_walk_hash"
  | "toolchain_acl"
  | "toolchain_node_recheck"
  | "hold_toolchain"
  | "isolation_rm"
  | "prefix_namespace"
  | "prefix_acl"
  | "observe_prefix"
  | "desktop_publish"
  | "verify_installation"
  | "verify_version"
  | "child_pack"
  | "child_installer"
  | "child_version"
  | "guardian_pack"
  | "guardian_installer"
  | "guardian_version"
  | "cleanup"
  | "staging_rm"
  | "toolchain_rel"
  | "authority_rel";

type WindowsUpdateTimingCounter =
  | "toolchain_entries"
  | "staging_rm_retries"
  | "version_retries"
  | "acl_native_entries"
  | "acl_ps_calls";

interface TimingStepStat {
  ms: number;
  count: number;
}

interface TimingScope {
  readonly phase: WindowsUpdateTimingPhase;
  readonly startedAt: number;
  readonly steps: Map<WindowsUpdateTimingStep, TimingStepStat>;
  readonly counters: Map<WindowsUpdateTimingCounter, number>;
}

interface WindowsCodexUpdateTimingRecord {
  readonly phase: WindowsUpdateTimingPhase;
  readonly totalMs: number;
  readonly steps: Readonly<Partial<Record<WindowsUpdateTimingStep, Readonly<TimingStepStat>>>>;
  readonly counters: Readonly<Partial<Record<WindowsUpdateTimingCounter, number>>>;
}

type WindowsCodexUpdateTimingSink = (record: WindowsCodexUpdateTimingRecord, line: string) => void;

const SAFE_TOKEN = /^[a-z0-9_]{1,40}$/;
const TIMING_ENV = "OPENCODEX_CODEX_UPDATE_TIMING";
const timingStorage = new AsyncLocalStorage<TimingScope>();
let timingSinkForTests: WindowsCodexUpdateTimingSink | null = null;

function resolveTimingEmission(): { emit: boolean; recordDebugBuffer: boolean } {
  const debugEnabled = isDebugEnabled();
  const envOptIn = process.env[TIMING_ENV] === "1";
  const emit = envOptIn || (process.platform === "win32" && debugEnabled);
  return { emit, recordDebugBuffer: emit && debugEnabled };
}

function safeToken(value: string): string {
  return SAFE_TOKEN.test(value) ? value : "unknown";
}

function safeNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function addStepDuration(step: WindowsUpdateTimingStep, durationMs: number): void {
  const scope = timingStorage.getStore();
  if (!scope || !Number.isFinite(durationMs)) return;
  const clamped = Math.max(0, durationMs);
  const existing = scope.steps.get(step);
  if (existing) {
    existing.ms += clamped;
    existing.count += 1;
  } else {
    scope.steps.set(step, { ms: clamped, count: 1 });
  }
}

function snapshotScope(scope: TimingScope): WindowsCodexUpdateTimingRecord {
  const steps: Partial<Record<WindowsUpdateTimingStep, Readonly<TimingStepStat>>> = {};
  for (const [key, stat] of scope.steps) {
    steps[key] = Object.freeze({ ms: safeNonNegativeInt(stat.ms), count: safeNonNegativeInt(stat.count) });
  }
  const counters: Partial<Record<WindowsUpdateTimingCounter, number>> = {};
  for (const [key, value] of scope.counters) {
    counters[key] = safeNonNegativeInt(value);
  }
  return Object.freeze({
    phase: scope.phase,
    totalMs: safeNonNegativeInt(performance.now() - scope.startedAt),
    steps: Object.freeze(steps),
    counters: Object.freeze(counters),
  });
}

function formatWindowsCodexUpdateTimingSummary(record: WindowsCodexUpdateTimingRecord): string {
  const phase = safeToken(record.phase);
  const totalMs = safeNonNegativeInt(record.totalMs);
  const parts: string[] = [];
  for (const [key, stat] of Object.entries(record.steps)) {
    if (!stat) continue;
    const count = safeNonNegativeInt(stat.count);
    const suffix = count > 1 ? ` (x${count})` : "";
    parts.push(`${safeToken(key)}=${safeNonNegativeInt(stat.ms)}ms${suffix}`);
  }
  for (const [key, value] of Object.entries(record.counters)) {
    if (value === undefined) continue;
    parts.push(`${safeToken(key)}=${safeNonNegativeInt(value)}`);
  }
  const detail = parts.length > 0 ? parts.join(", ") : "none";
  return `[opencodex] Codex CLI update timing (${phase}, total=${totalMs}ms): ${detail}`;
}

function setWindowsCodexUpdateTimingSinkForTests(sink: WindowsCodexUpdateTimingSink | null): void {
  timingSinkForTests = sink;
}

async function runWithWindowsCodexUpdateTiming<T>(phase: WindowsUpdateTimingPhase, run: () => Promise<T>): Promise<T> {
  const outer = timingStorage.getStore();
  if (outer) {
    return phase === "plan" ? measureWindowsUpdateStepAsync("plan", run) : run();
  }
  const scope: TimingScope = { phase, startedAt: performance.now(), steps: new Map(), counters: new Map() };
  return timingStorage.run(scope, async () => {
    try {
      return await run();
    } finally {
      const sink = timingSinkForTests;
      const { emit, recordDebugBuffer } = resolveTimingEmission();
      if (emit || sink !== null) {
        const record = snapshotScope(scope);
        const line = formatWindowsCodexUpdateTimingSummary(record);
        if (emit) {
          try {
            if (recordDebugBuffer) appendDebugLogLine(line);
            console.error(line);
          } catch {
            /* diagnostics must never affect update handling */
          }
        }
        sink?.(record, line);
      }
    }
  });
}

export const withWindowsCodexUpdateTiming = Object.assign(runWithWindowsCodexUpdateTiming, {
  formatSummary: formatWindowsCodexUpdateTimingSummary,
  setSinkForTests: setWindowsCodexUpdateTimingSinkForTests,
});

export function measureWindowsUpdateStep<T>(step: WindowsUpdateTimingStep, fn: () => T): T {
  if (!timingStorage.getStore()) return fn();
  const startedAt = performance.now();
  try {
    return fn();
  } finally {
    addStepDuration(step, performance.now() - startedAt);
  }
}

export async function measureWindowsUpdateStepAsync<T>(step: WindowsUpdateTimingStep, fn: () => Promise<T>): Promise<T> {
  if (!timingStorage.getStore()) return fn();
  const startedAt = performance.now();
  try {
    return await fn();
  } finally {
    addStepDuration(step, performance.now() - startedAt);
  }
}

export function recordWindowsUpdateDuration(step: WindowsUpdateTimingStep, durationMs: number): void {
  addStepDuration(step, durationMs);
}

export function recordWindowsUpdateCount(counter: WindowsUpdateTimingCounter, delta = 1): void {
  const scope = timingStorage.getStore();
  if (!scope || !Number.isFinite(delta) || delta <= 0) return;
  scope.counters.set(counter, (scope.counters.get(counter) ?? 0) + Math.trunc(delta));
}
