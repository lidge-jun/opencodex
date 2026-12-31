import {
  CIRCUIT_OUTCOMES, CIRCUIT_STATES, DEFAULT_FAILURE_THRESHOLD, DEFAULT_HALF_OPEN_MAX_PROBES,
  DEFAULT_OPEN_TIMEOUT_MS, DEFAULT_SUCCESS_THRESHOLD, MAX_SAFE_JS_INTEGER, createDefaultCircuitConfig,
  createDefaultCircuitSnapshot, decErr, decOk, decodeEnum, decodeOptU64, errEnvelope, errFrom,
  invalidJson, isNonNegInt, isPlainObject, isSafeU64, isU32, okEnvelope, requireObj,
  type AbiError, type AbiResponse, type CircuitAdmissionDecision, type CircuitAvailability,
  type CircuitBreakerConfig, type CircuitBreakerSnapshot, type CircuitOutcome,
  type CircuitTransitionResult, type DecodeResult, type PersistedCircuitBreakerSnapshot,
} from "./ocx-wasm-contract";

const CIRCUIT_CFG_KEYS = new Set(["failureThreshold", "successThreshold", "openTimeoutMs", "halfOpenMaxProbes"]);
const UNSAFE_INT_MSG = "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER";

export function decodeCircuitConfig(raw: unknown): DecodeResult<CircuitBreakerConfig> {
  if (raw === undefined) return decOk(createDefaultCircuitConfig());
  const checked = requireObj(raw, CIRCUIT_CFG_KEYS, "config must be a JSON object");
  if (!checked.ok) return checked;
  const obj = checked.value;
  const failureThreshold = obj.failureThreshold === undefined ? DEFAULT_FAILURE_THRESHOLD : obj.failureThreshold;
  const successThreshold = obj.successThreshold === undefined ? DEFAULT_SUCCESS_THRESHOLD : obj.successThreshold;
  const openTimeoutMs = obj.openTimeoutMs === undefined ? DEFAULT_OPEN_TIMEOUT_MS : obj.openTimeoutMs;
  const halfOpenMaxProbes = obj.halfOpenMaxProbes === undefined ? DEFAULT_HALF_OPEN_MAX_PROBES : obj.halfOpenMaxProbes;
  if (!isU32(failureThreshold) || !isU32(successThreshold) || !isNonNegInt(openTimeoutMs) || !isU32(halfOpenMaxProbes)) {
    return invalidJson("circuitConfig contains invalid integer fields");
  }
  return decOk({ failureThreshold, successThreshold, openTimeoutMs, halfOpenMaxProbes });
}

export function validateCircuitConfig(cfg: CircuitBreakerConfig): AbiError | null {
  if (!isU32(cfg.failureThreshold) || cfg.failureThreshold === 0) {
    return { code: "invalid_failure_threshold", message: "failureThreshold must be >= 1" };
  }
  if (!isU32(cfg.successThreshold) || cfg.successThreshold === 0) {
    return { code: "invalid_success_threshold", message: "successThreshold must be >= 1" };
  }
  if (!isSafeU64(cfg.openTimeoutMs) || cfg.openTimeoutMs === 0) {
    return { code: "invalid_open_timeout_ms", message: "openTimeoutMs must be in 1..=MAX_SAFE_INTEGER" };
  }
  if (!isU32(cfg.halfOpenMaxProbes) || cfg.halfOpenMaxProbes === 0) {
    return { code: "invalid_half_open_max_probes", message: "halfOpenMaxProbes must be >= 1" };
  }
  return null;
}

/** Unknown fields are ignored so a snapshot from a newer build still loads; known ones stay strict. */
export function decodeCircuitSnapshot(raw: unknown): DecodeResult<CircuitBreakerSnapshot> {
  if (raw === undefined) return decOk(createDefaultCircuitSnapshot());
  if (!isPlainObject(raw)) return invalidJson("snapshot must be a JSON object");
  const state = decodeEnum(raw.state === undefined ? "closed" : raw.state, CIRCUIT_STATES, "invalid circuit state");
  if (!state.ok) return state;
  const consecutiveFailures = raw.consecutiveFailures === undefined ? 0 : raw.consecutiveFailures;
  const halfOpenSuccesses = raw.halfOpenSuccesses === undefined ? 0 : raw.halfOpenSuccesses;
  const halfOpenInFlight = raw.halfOpenInFlight === undefined ? 0 : raw.halfOpenInFlight;
  const generation = raw.generation === undefined ? 1 : raw.generation;
  if (!isU32(consecutiveFailures) || !isU32(halfOpenSuccesses) || !isU32(halfOpenInFlight) || !isNonNegInt(generation)) {
    return invalidJson("snapshot contains invalid numeric fields");
  }
  const openedAtMs = decodeOptU64(raw, "openedAtMs");
  if (!openedAtMs.ok) return openedAtMs;
  const openUntilMs = decodeOptU64(raw, "openUntilMs");
  if (!openUntilMs.ok) return openUntilMs;
  const lastTransitionAtMs = decodeOptU64(raw, "lastTransitionAtMs");
  if (!lastTransitionAtMs.ok) return lastTransitionAtMs;
  return decOk({
    state: state.value,
    consecutiveFailures,
    halfOpenSuccesses,
    halfOpenInFlight,
    generation,
    ...(openedAtMs.value !== undefined ? { openedAtMs: openedAtMs.value } : {}),
    ...(openUntilMs.value !== undefined ? { openUntilMs: openUntilMs.value } : {}),
    ...(lastTransitionAtMs.value !== undefined ? { lastTransitionAtMs: lastTransitionAtMs.value } : {}),
  });
}

export function validateCircuitSnapshot(snap: CircuitBreakerSnapshot): AbiError | null {
  if (!isSafeU64(snap.generation) || snap.generation === 0) {
    return { code: "unsafe_integer", message: UNSAFE_INT_MSG };
  }
  for (const ts of [snap.openedAtMs, snap.openUntilMs, snap.lastTransitionAtMs]) {
    if (ts !== undefined && !isSafeU64(ts)) return { code: "unsafe_integer", message: UNSAFE_INT_MSG };
  }
  return null;
}

/** Drop the transient probe count before a snapshot is written anywhere durable. */
export function toPersistedCircuitSnapshot(snapshot: CircuitBreakerSnapshot): PersistedCircuitBreakerSnapshot {
  const { halfOpenInFlight: _transient, ...durable } = snapshot;
  return durable;
}

/** Load a stored snapshot with no probe in flight so dead probes never hold a half-open slot forever. */
export function restoreCircuitSnapshot(stored: unknown): AbiResponse<CircuitBreakerSnapshot> {
  const decoded = decodeCircuitSnapshot(isPlainObject(stored) ? { ...stored, halfOpenInFlight: 0 } : stored ?? null);
  if (!decoded.ok) return errFrom(decoded.error);
  const invalid = validateCircuitSnapshot(decoded.value);
  return invalid ? errFrom(invalid) : okEnvelope(decoded.value);
}

const nextGeneration = (current: number): number => (current >= MAX_SAFE_JS_INTEGER ? 1 : current + 1);
const boundedAddMs = (nowMs: number, deltaMs: number): number => Math.min(MAX_SAFE_JS_INTEGER, nowMs + deltaMs);

function openCircuitSnapshot(next: CircuitBreakerSnapshot, cfg: CircuitBreakerConfig, nowMs: number): void {
  next.state = "open";
  next.generation = nextGeneration(next.generation);
  next.halfOpenSuccesses = 0;
  next.halfOpenInFlight = 0;
  next.openedAtMs = nowMs;
  next.openUntilMs = boundedAddMs(nowMs, cfg.openTimeoutMs);
  next.lastTransitionAtMs = nowMs;
}

function validateCircuitInputs(
  rawSnapshot: unknown,
  rawConfig: unknown,
  nowMs: unknown,
): DecodeResult<{ snap: CircuitBreakerSnapshot; cfg: CircuitBreakerConfig; nowMs: number }> {
  const cfgDec = decodeCircuitConfig(rawConfig);
  if (!cfgDec.ok) return cfgDec;
  const snapDec = decodeCircuitSnapshot(rawSnapshot);
  if (!snapDec.ok) return snapDec;
  if (!isNonNegInt(nowMs)) return invalidJson("nowMs must be a non-negative integer");
  const cfgErr = validateCircuitConfig(cfgDec.value);
  if (cfgErr) return { ok: false, error: cfgErr };
  const snapErr = validateCircuitSnapshot(snapDec.value);
  if (snapErr) return { ok: false, error: snapErr };
  if (!isSafeU64(nowMs)) return decErr("unsafe_integer", UNSAFE_INT_MSG);
  return decOk({ snap: snapDec.value, cfg: cfgDec.value, nowMs });
}

export function peekCircuitAvailability(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  nowMs: number,
): AbiResponse<CircuitAvailability> {
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errFrom(v.error);
  const { snap, cfg } = v.value;
  if (snap.state === "closed") return okEnvelope({ available: true, effectiveState: "closed" });
  if (snap.state === "open") {
    return snap.openUntilMs === undefined || v.value.nowMs >= snap.openUntilMs
      ? okEnvelope({ available: true, effectiveState: "half_open" })
      : okEnvelope({ available: false, effectiveState: "open", retryAtMs: snap.openUntilMs });
  }
  return okEnvelope({ available: snap.halfOpenInFlight < cfg.halfOpenMaxProbes, effectiveState: "half_open" });
}

export function admitCircuitRequest(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  nowMs: number,
): AbiResponse<CircuitAdmissionDecision> {
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errFrom(v.error);
  const { snap, cfg } = v.value;
  const next: CircuitBreakerSnapshot = { ...snap };
  if (snap.state === "closed") {
    return okEnvelope({ allowed: true, probe: false, reason: "closed", generation: next.generation, snapshot: next });
  }
  if (snap.state === "open") {
    if (snap.openUntilMs === undefined || v.value.nowMs >= snap.openUntilMs) {
      next.state = "half_open";
      next.generation = nextGeneration(next.generation);
      next.halfOpenSuccesses = 0;
      next.halfOpenInFlight = 1;
      next.lastTransitionAtMs = v.value.nowMs;
      return okEnvelope({ allowed: true, probe: true, reason: "half_open_probe", generation: next.generation, snapshot: next });
    }
    return okEnvelope({
      allowed: false, probe: false, reason: "open_cooldown",
      generation: next.generation, retryAtMs: snap.openUntilMs, snapshot: next,
    });
  }
  if (next.halfOpenInFlight < cfg.halfOpenMaxProbes) {
    next.halfOpenInFlight += 1;
    return okEnvelope({ allowed: true, probe: true, reason: "half_open_probe", generation: next.generation, snapshot: next });
  }
  return okEnvelope({ allowed: false, probe: false, reason: "half_open_probe_limit", generation: next.generation, snapshot: next });
}

export function recordCircuitOutcome(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  outcome: CircuitOutcome,
  nowMs: number,
  generation?: number,
): AbiResponse<CircuitTransitionResult> {
  if (typeof outcome !== "string" || !CIRCUIT_OUTCOMES.has(outcome)) {
    return errEnvelope("invalid_json", "invalid circuit outcome");
  }
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errFrom(v.error);
  const { snap, cfg } = v.value;
  if (generation !== undefined && generation !== null) {
    if (!isNonNegInt(generation)) return errEnvelope("invalid_json", "generation must be a non-negative integer");
    if (!isSafeU64(generation) || generation === 0) return errEnvelope("unsafe_integer", UNSAFE_INT_MSG);
    if (generation !== snap.generation) {
      return okEnvelope({
        transitioned: false, stale: true, previousState: snap.state, currentState: snap.state, snapshot: { ...snap },
      });
    }
  }
  const previousState = snap.state;
  if (previousState === "half_open" && snap.halfOpenInFlight === 0) {
    return okEnvelope({
      transitioned: false, stale: true, previousState, currentState: previousState, snapshot: { ...snap },
    });
  }
  const next: CircuitBreakerSnapshot = { ...snap };
  if (previousState === "closed") {
    if (outcome === "success") next.consecutiveFailures = 0;
    else if (outcome === "failure") {
      next.consecutiveFailures = Math.min(0xffff_ffff, next.consecutiveFailures + 1);
      if (next.consecutiveFailures >= cfg.failureThreshold) openCircuitSnapshot(next, cfg, v.value.nowMs);
    }
  } else if (previousState === "half_open") {
    next.halfOpenInFlight = Math.max(0, next.halfOpenInFlight - 1);
    if (outcome === "success") {
      next.halfOpenSuccesses = Math.min(0xffff_ffff, next.halfOpenSuccesses + 1);
      if (next.halfOpenSuccesses >= cfg.successThreshold) {
        next.state = "closed";
        next.generation = nextGeneration(next.generation);
        next.consecutiveFailures = 0;
        next.halfOpenSuccesses = 0;
        next.halfOpenInFlight = 0;
        delete next.openedAtMs;
        delete next.openUntilMs;
        next.lastTransitionAtMs = v.value.nowMs;
      }
    } else if (outcome === "failure") {
      openCircuitSnapshot(next, cfg, v.value.nowMs);
    }
  }
  return okEnvelope({
    transitioned: next.state !== previousState, stale: false, previousState, currentState: next.state, snapshot: next,
  });
}
