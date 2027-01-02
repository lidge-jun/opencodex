import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { featureDisabled, resetFeatureKillSwitchesForTests } from "../features/kill-switches";
import type { OcxProviderCost, OcxUsage } from "../types/request";
import {
  OCX_CORE_ABI_VERSION,
  createOcxCoreFallbackBridge,
  loadOcxCoreBridge,
  type CircuitBreakerSnapshot,
  type OcxCoreBackend,
  type OcxCoreBridge,
} from "./ocx-wasm-bridge";
import type { WasmCost4, WasmCostBreakdown, WasmCostTokens, WasmUsageTokenCounts } from "./ocx-wasm-contract";

export const OCX_WASM_BRAIN_ENV = "OCX_WASM_BRAIN";
export const OCX_WASM_BRAIN_REQUIRE_ENV = "OCX_WASM_BRAIN_REQUIRE";
export const OCX_CORE_WASM_PATH_ENV = "OCX_CORE_WASM_PATH";

interface OcxCoreBrainDiagnostics {
  readonly backend: OcxCoreBackend;
  readonly abiVersion: number;
  readonly wasmEnabled: boolean;
  readonly fallbackReason: string | null;
}

const DEFAULT_WASM_CANDIDATE_REL_PATHS = [
  "native/target/wasm32-wasip1/release/ocx-core-wasm-wasi.wasm",
  "native/target/wasm32-unknown-unknown/release/ocx_core_wasm.wasm",
] as const;

let cachedKey: string | null = null;
let cachedBridge: OcxCoreBridge | null = null;

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function isOcxWasmBrainEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return offReason(env) === null;
}

/** Why the WASM core is off, or null. The kill switch is only read once the core was asked for. */
function offReason(env: NodeJS.ProcessEnv): "wasm_disabled" | "feature_disabled" | null {
  if (!isTruthyEnvFlag(env[OCX_WASM_BRAIN_ENV])) return "wasm_disabled";
  return featureDisabled("wasm-core") ? "feature_disabled" : null;
}

function defaultBundledWasmPath(): string | undefined {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  for (const rel of DEFAULT_WASM_CANDIDATE_REL_PATHS) {
    const candidate = join(repoRoot, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function cacheKeyForEnv(env: NodeJS.ProcessEnv): string {
  const off = offReason(env);
  if (off) return off;
  const requireWasm = isTruthyEnvFlag(env[OCX_WASM_BRAIN_REQUIRE_ENV]);
  const explicitPath = env[OCX_CORE_WASM_PATH_ENV]?.trim() || "";
  return `enabled:${requireWasm ? "1" : "0"}:${explicitPath}`;
}

export function getOcxCoreBrain(env: NodeJS.ProcessEnv = process.env): OcxCoreBridge {
  const key = cacheKeyForEnv(env);
  if (cachedBridge && cachedKey === key) return cachedBridge;

  const off = offReason(env);
  if (off) {
    const bridge = createOcxCoreFallbackBridge(off);
    cachedKey = key;
    cachedBridge = bridge;
    return bridge;
  }

  const requireWasm = isTruthyEnvFlag(env[OCX_WASM_BRAIN_REQUIRE_ENV]);
  const explicitPath = env[OCX_CORE_WASM_PATH_ENV]?.trim() || undefined;
  const wasmPath = explicitPath ?? defaultBundledWasmPath();
  const bridge = loadOcxCoreBridge({
    wasmPath,
    allowEnvPath: false,
    requireWasm,
  });
  cachedKey = key;
  cachedBridge = bridge;
  return bridge;
}

export function warmOcxCoreBrain(env: NodeJS.ProcessEnv = process.env): OcxCoreBrainDiagnostics {
  const bridge = getOcxCoreBrain(env);
  return {
    backend: bridge.backend,
    abiVersion: bridge.abiVersion,
    wasmEnabled: isOcxWasmBrainEnabled(env),
    fallbackReason: bridge.fallbackReason ?? null,
  };
}

export interface OcxCoreBrainPassiveSnapshot {
  readonly loaded: boolean;
  readonly backend: OcxCoreBackend | "unknown";
  readonly abiVersion: number;
  readonly wasmEnabled: boolean;
  readonly fallbackReason: string | null;
}

/** Pure in-memory snapshot for read-only introspection. Never compiles or probes WASM. */
export function peekOcxCoreBrainDiagnostics(env: NodeJS.ProcessEnv = process.env): OcxCoreBrainPassiveSnapshot {
  const off = offReason(env);
  if (off) {
    return {
      loaded: false,
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: false,
      fallbackReason: off,
    };
  }
  const key = cacheKeyForEnv(env);
  if (cachedBridge && cachedKey === key) {
    return {
      loaded: true,
      backend: cachedBridge.backend,
      abiVersion: cachedBridge.abiVersion,
      wasmEnabled: true,
      fallbackReason: cachedBridge.fallbackReason ?? null,
    };
  }
  return {
    loaded: false,
    backend: "unknown",
    abiVersion: OCX_CORE_ABI_VERSION,
    wasmEnabled: true,
    fallbackReason: "not_loaded",
  };
}

/** Scalar-only health snapshot safe for `GET /api/system/health`. Never leaks paths or throws. */
export function getOcxCoreBrainDiagnostics(env: NodeJS.ProcessEnv = process.env): OcxCoreBrainDiagnostics {
  const off = offReason(env);
  if (off) {
    return {
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: false,
      fallbackReason: off,
    };
  }
  try {
    const bridge = getOcxCoreBrain(env);
    return {
      backend: bridge.backend,
      abiVersion: bridge.abiVersion,
      wasmEnabled: true,
      fallbackReason: bridge.fallbackReason ?? null,
    };
  } catch {
    return {
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: true,
      fallbackReason: "wasm_required_unavailable",
    };
  }
}

export function deriveAccountCircuitStateWithBrain(
  input: {
    cooldownUntilMs?: number | null;
    softAvoidUntilMs?: number | null;
    now?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): "closed" | "open" | "half-open" {
  const now = input.now ?? Date.now();
  const nativeCooldownOpen = typeof input.cooldownUntilMs === "number"
    && Number.isFinite(input.cooldownUntilMs)
    && input.cooldownUntilMs > now;
  const softAvoidActive = typeof input.softAvoidUntilMs === "number"
    && Number.isFinite(input.softAvoidUntilMs)
    && input.softAvoidUntilMs > now;

  if (
    typeof input.cooldownUntilMs === "number"
    && Number.isFinite(input.cooldownUntilMs)
    && input.cooldownUntilMs > 0
  ) {
    // Sub-millisecond remaining cooldowns or values beyond MAX_SAFE_INTEGER cannot be represented
    // accurately as floored u64 ms in the JSON ABI; preserve exact native comparison semantics.
    if (input.cooldownUntilMs > Number.MAX_SAFE_INTEGER || (nativeCooldownOpen && Math.floor(input.cooldownUntilMs) <= Math.floor(now))) {
      return nativeCooldownOpen ? "open" : (softAvoidActive ? "half-open" : "closed");
    }
    const cooldownUntil = Math.floor(input.cooldownUntilMs);
    const safeNow = Math.max(0, Math.floor(now));
    try {
      const snapshot: Partial<CircuitBreakerSnapshot> = {
        state: "open",
        consecutiveFailures: 1,
        halfOpenSuccesses: 0,
        halfOpenInFlight: 0,
        generation: 1,
        openedAtMs: Math.min(safeNow, cooldownUntil),
        openUntilMs: cooldownUntil,
      };
      const response = getOcxCoreBrain(env).circuitPeek(snapshot, undefined, safeNow);
      if (response.ok && response.data) {
        if (response.data.effectiveState === "open") return "open";
        return softAvoidActive ? "half-open" : "closed";
      }
    } catch {
      // Fall through to exact native comparison on bridge errors.
    }
    return nativeCooldownOpen ? "open" : (softAvoidActive ? "half-open" : "closed");
  }

  return softAvoidActive ? "half-open" : "closed";
}

/**
 * Inspect an upstream JSON error/SSE record for an explicit replay veto through the
 * pure-brain `inspectBodyReplayVeto` ABI. Returns `null` if the bridge throws or returns
 * an ABI error so callers always fail-safe to the native envelope walker.
 */
export function inspectBodyReplayVetoWithBrain(
  payload: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean | null {
  try {
    const response = getOcxCoreBrain(env).inspectBodyReplayVeto(payload);
    if (!response.ok || response.data === undefined) return null;
    return response.data.veto;
  } catch {
    return null;
  }
}

function allFiniteNumbers(values: ReadonlyArray<number | undefined>): boolean {
  return values.every(v => v === undefined || (typeof v === "number" && Number.isFinite(v)));
}

export function normalizeCostTokensWithBrain(
  usage: OcxUsage,
  env: NodeJS.ProcessEnv = process.env,
): { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number } | null | undefined {
  if (!isOcxWasmBrainEnabled(env)) return undefined;
  const nums = [
    usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.cacheReadInputTokens,
    usage.cacheCreationInputTokens, usage.cacheCreation1hInputTokens,
  ];
  if (!allFiniteNumbers(nums)) return undefined;
  const wire: WasmUsageTokenCounts = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(typeof usage.cachedInputTokens === "number" ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    ...(typeof usage.cacheReadInputTokens === "number" ? { cacheReadInputTokens: usage.cacheReadInputTokens } : {}),
    ...(typeof usage.cacheCreationInputTokens === "number" ? { cacheCreationInputTokens: usage.cacheCreationInputTokens } : {}),
    ...(typeof usage.cacheCreation1hInputTokens === "number" ? { cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens } : {}),
  };
  try {
    const res = getOcxCoreBrain(env).calculateUsageCost({ usageStatus: "reported", usage: wire });
    if (!res.ok || !res.data) return undefined;
    const t = res.data.tokens;
    if (!t) return null;
    return {
      input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite,
      ...(t.cacheWrite1h !== undefined ? { cacheWrite1h: t.cacheWrite1h } : {}),
    };
  } catch {
    return undefined;
  }
}

export function calculateCostWithBrain(
  tokens: WasmCostTokens,
  cost4: WasmCost4,
  env: NodeJS.ProcessEnv = process.env,
): Pick<WasmCostBreakdown, "input" | "output" | "cacheRead" | "cacheWrite" | "total"> | null {
  if (!isOcxWasmBrainEnabled(env)) return null;
  if (!allFiniteNumbers([
    tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, tokens.cacheWrite1h,
    cost4.input, cost4.output, cost4.cacheRead, cost4.cacheWrite,
  ])) return null;
  try {
    const res = getOcxCoreBrain(env).calculateUsageCost({
      usageStatus: "reported",
      tokens: {
        input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite,
        ...(tokens.cacheWrite1h !== undefined ? { cacheWrite1h: tokens.cacheWrite1h } : {}),
      },
      cost4,
    });
    if (!res.ok || !res.data?.priced || !res.data.cost) return null;
    const { input, output, cacheRead, cacheWrite, total } = res.data.cost;
    return { input, output, cacheRead, cacheWrite, total };
  } catch {
    return null;
  }
}

export function sumProviderCostsWithBrain(
  readings: readonly (OcxProviderCost | undefined)[],
  env: NodeJS.ProcessEnv = process.env,
): OcxProviderCost | null | undefined {
  if (!isOcxWasmBrainEnabled(env)) return undefined;
  const wire: Array<WasmCost4 | null> = [];
  for (const r of readings) {
    if (r === undefined || r === null) { wire.push(null); continue; }
    if (typeof r !== "object" || Array.isArray(r)) return undefined;
    if (!allFiniteNumbers([r.input, r.output, r.cacheRead, r.cacheWrite])) return undefined;
    wire.push({ input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite });
  }
  try {
    const res = getOcxCoreBrain(env).sumProviderCosts({ readings: wire });
    if (!res.ok || !res.data) return undefined;
    return res.data.cost ?? null;
  } catch {
    return undefined;
  }
}

export function calculateCacheHitRateWithBrain(
  cacheObserved: boolean,
  observedInputTokens: number,
  cacheReadTokens: number,
  env: NodeJS.ProcessEnv = process.env,
): number | null | undefined {
  if (!isOcxWasmBrainEnabled(env)) return undefined;
  if (!allFiniteNumbers([observedInputTokens, cacheReadTokens])) return undefined;
  try {
    const res = getOcxCoreBrain(env).calculateUsageCost({
      usageStatus: "unreported",
      cacheObserved,
      observedInputTokens,
      cacheReadTokens,
    });
    if (!res.ok || !res.data) return undefined;
    return res.data.cacheHitRate ?? null;
  } catch {
    return undefined;
  }
}

export function resetOcxCoreBrainForTests(): void {
  cachedKey = null;
  cachedBridge = null;
  resetFeatureKillSwitchesForTests();
}
