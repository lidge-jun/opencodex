/**
 * Live production runtime facade for `src/lib/ocx-wasm-bridge.ts` (D14).
 *
 * Design invariants:
 * - Default-off zero-I/O fast path: when `OCX_WASM_BRAIN` is unset/false, never touches the
 *   filesystem or `WebAssembly.Module` and returns a memoized TypeScript parity bridge
 *   (`backend: "ts-fallback"`, `fallbackReason: "wasm_disabled"`).
 * - Opt-in WASM activation (`OCX_WASM_BRAIN=1` / `"true"`): loads the configured
 *   `OCX_CORE_WASM_PATH` (or bundled repo-relative artifact when present) via
 *   `loadOcxCoreBridge()` and falls back instantly and deterministically to `ts-fallback`
 *   when the `.wasm` artifact is absent or fails ABI probes (unless `OCX_WASM_BRAIN_REQUIRE=1`).
 * - The `wasm-core` kill switch wins over every variable above. It is read once per process.
 * - Scalar-only diagnostics: never exposes filesystem paths in management health payloads.
 * - Zero dependency on `src/lab/` so every protected core file can safely import this module.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { featureDisabled, resetFeatureKillSwitchesForTests } from "../features/kill-switches";
import {
  OCX_CORE_ABI_VERSION,
  createOcxCoreFallbackBridge,
  loadOcxCoreBridge,
  type CircuitBreakerSnapshot,
  type OcxCoreBackend,
  type OcxCoreBridge,
} from "./ocx-wasm-bridge";

export const OCX_WASM_BRAIN_ENV = "OCX_WASM_BRAIN";
export const OCX_WASM_BRAIN_REQUIRE_ENV = "OCX_WASM_BRAIN_REQUIRE";
export const OCX_CORE_WASM_PATH_ENV = "OCX_CORE_WASM_PATH";

export interface OcxCoreBrainDiagnostics {
  readonly backend: OcxCoreBackend;
  readonly abiVersion: number;
  readonly wasmEnabled: boolean;
  readonly fallbackReason: string | null;
}

const DEFAULT_WASM_CANDIDATE_REL_PATHS = [
  "native/ocx-core-wasm/target/wasm32-wasip1/release/ocx-core-wasm-wasi.wasm",
  "native/ocx-core-wasm/target/wasm32-unknown-unknown/release/ocx_core_wasm.wasm",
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

/** Return the process-wide pure-brain bridge, memoized per effective environment configuration. */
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

/**
 * Opt-in startup warmup hook for server lifecycle.
 * Zero-I/O no-op when `OCX_WASM_BRAIN` is unset; compiles and probes the WASM artifact once
 * when `OCX_WASM_BRAIN=1` so the first live request pays no compile latency.
 */
export function warmOcxCoreBrain(env: NodeJS.ProcessEnv = process.env): OcxCoreBrainDiagnostics {
  const bridge = getOcxCoreBrain(env);
  return {
    backend: bridge.backend,
    abiVersion: bridge.abiVersion,
    wasmEnabled: isOcxWasmBrainEnabled(env),
    fallbackReason: bridge.fallbackReason ?? null,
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

/**
 * Pure circuit-breaker state check bridged through `ocx-wasm-bridge` (`circuitPeek`),
 * preserving OpenCodex's `"closed" | "open" | "half-open"` DTO vocabulary (mapping
 * WASM's `"half_open"` to `"half-open"`) and exact fallback parity on edge timestamps
 * (sub-millisecond cooldowns, values above `MAX_SAFE_INTEGER`, or bridge load errors).
 */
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

/** Reset process-wide memoized bridge state (test-only). */
export function resetOcxCoreBrainForTests(): void {
  cachedKey = null;
  cachedBridge = null;
  resetFeatureKillSwitchesForTests();
}
