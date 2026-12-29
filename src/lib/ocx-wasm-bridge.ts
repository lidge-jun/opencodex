/**
 * TypeScript bridge for the zero-I/O Rust core (`native/ocx-core-wasm`) with deterministic TS fallback.
 */

import {
  CORE_WASM_ID, NativeIntegrityError, readNativeArtifact, readNativeFile, runningNativeSet,
  verifyNativeArtifactBytes, warnNativeIntegrity, type NativeIntegrityCode, type NativeIntegrityFailure,
} from "./native-set";
import {
  MAX_WASM_IO_BYTES, OCX_CORE_ABI_VERSION, QUOTA_SOURCES, WASI_EBADF, WASI_EFAULT, WASI_ENOSPC,
  decodeOptU64, errEnvelope, errFrom, isPlainObject, okEnvelope, requireObj, utf8Decoder, utf8Encoder,
  type AbiResponse, type CircuitAdmissionDecision, type CircuitAvailability, type CircuitBreakerConfig,
  type CircuitBreakerSnapshot, type CircuitOutcome, type CircuitTransitionResult, type LoadOcxCoreBridgeOptions,
  type OcxCoreBackend, type OcxCoreBridge, type PoolSelectionRequest, type ProtocolDecodeSseRequest,
  type ProtocolEvaluateTurnRequest, type ProtocolEvaluateTurnResponse, type QuotaGroup, type QuotaSource,
  type QuotaStatus,
} from "./ocx-wasm-contract";
import { classifyAntigravityUsageFailure as classifyUsageFailureImpl, parseAntigravityUsageOutput as parseQuotaImpl } from "./ocx-wasm-quota";
import {
  admitCircuitRequest as admitCircuitImpl, peekCircuitAvailability as peekCircuitImpl,
  recordCircuitOutcome as recordCircuitImpl,
} from "./ocx-wasm-circuit";
import { decodePoolRequest, failOverPoolAfter429, selectNormalizedPoolAccount } from "./ocx-wasm-pool";
import {
  decodeEvaluateTurnRequest, decodeSseChunksFallback, evaluateTurnSequenceImpl, inspectBodyReplayVetoFallback,
} from "./ocx-wasm-protocol";

export {
  DEFAULT_FAILURE_THRESHOLD, DEFAULT_HALF_OPEN_MAX_PROBES, DEFAULT_MAX_BUFFERED_CHUNKS, DEFAULT_MAX_FAILOVERS,
  DEFAULT_MAX_SSE_EVENT_BYTES, DEFAULT_MAX_SSE_FRAME_BYTES, DEFAULT_OPEN_TIMEOUT_MS, DEFAULT_SUCCESS_THRESHOLD,
  MAX_SAFE_JS_INTEGER, OCX_CORE_ABI_VERSION, SIGN_IN_VERDICT_TTL_MS, createDefaultCircuitConfig, createDefaultCircuitSnapshot,
  type AbiError, type AbiResponse, type CircuitAdmissionDecision, type CircuitAdmissionReason, type CircuitAvailability,
  type CircuitBreakerConfig, type CircuitBreakerSnapshot, type CircuitOutcome, type CircuitState, type CircuitTransitionResult,
  type FailOverAfter429Result, type LoadOcxCoreBridgeOptions, type ModelFamily, type OcxCoreBackend, type OcxCoreBridge,
  type PersistedCircuitBreakerSnapshot, type PoolAccount, type PoolSelectionDecision, type PoolSelectionRequest,
  type ProtocolCommitDecision, type ProtocolCommitReason, type ProtocolDecodeSseRequest, type ProtocolDecodeSseResponse,
  type ProtocolEvaluateTurnRequest, type ProtocolEvaluateTurnResponse, type ProtocolSealReason, type ProtocolSseRecord,
  type ProtocolTerminalKind, type ProtocolTurnEventInput, type QuotaBucket, type QuotaGroup, type QuotaSource,
  type QuotaStatus, type QuotaTarget, type QuotaWindow, type SelectionReason, type SelectionStrategy, type SkipReason,
  type SkippedAccount, type UnifiedAccountQuota,
} from "./ocx-wasm-contract";
export { classifyModelFamily, parseStrictUtcMs } from "./ocx-wasm-quota";
export { restoreCircuitSnapshot, toPersistedCircuitSnapshot } from "./ocx-wasm-circuit";
export { failOverPoolAfter429, selectPoolAccount } from "./ocx-wasm-pool";
export { decodeSseChunksFallback, inspectBodyReplayVetoFallback } from "./ocx-wasm-protocol";

export function parseAntigravityUsageOutput(stdout: string, source: QuotaSource): AbiResponse<{ groups: QuotaGroup[] }> {
  return parseQuotaImpl(stdout, source);
}
export function classifyAntigravityUsageFailure(stdout: string, stderr: string): QuotaStatus {
  return classifyUsageFailureImpl(stdout, stderr);
}
export function peekCircuitAvailability(snap: Partial<CircuitBreakerSnapshot> | undefined, cfg: Partial<CircuitBreakerConfig> | undefined, nowMs: number): AbiResponse<CircuitAvailability> {
  return peekCircuitImpl(snap, cfg, nowMs);
}
export function admitCircuitRequest(snap: Partial<CircuitBreakerSnapshot> | undefined, cfg: Partial<CircuitBreakerConfig> | undefined, nowMs: number): AbiResponse<CircuitAdmissionDecision> {
  return admitCircuitImpl(snap, cfg, nowMs);
}
export function recordCircuitOutcome(snap: Partial<CircuitBreakerSnapshot> | undefined, cfg: Partial<CircuitBreakerConfig> | undefined, outcome: CircuitOutcome, nowMs: number, generation?: number): AbiResponse<CircuitTransitionResult> {
  return recordCircuitImpl(snap, cfg, outcome, nowMs, generation);
}
export function evaluateTurnSequenceFallback(request: ProtocolEvaluateTurnRequest): ProtocolEvaluateTurnResponse {
  return evaluateTurnSequenceImpl(request);
}

const ENVELOPE_KEYS = new Set(["op", "payload"]);
const PARSE_QUOTA_KEYS = new Set(["stdout", "source"]);
const CLASSIFY_FAILURE_KEYS = new Set(["stdout", "stderr"]);
const FAILOVER_KEYS = new Set(["request", "failedAccountId", "cooldownUntilMs"]);
const CIRCUIT_PEEK_KEYS = new Set(["snapshot", "config", "nowMs"]);
const CIRCUIT_RECORD_KEYS = new Set(["snapshot", "config", "outcome", "nowMs", "generation"]);
const BODY_VETO_KEYS = new Set(["payload"]);
/** serde_json reads at most this many nested lists and objects. */
const MAX_JSON_DEPTH = 127;

/** Whether the Rust parser reads a document JSON.parse accepted: no overflowed number, half surrogate pair or deep nesting. */
function rustCanRead(value: unknown, depth = 1): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.isWellFormed();
  if (value === null || typeof value !== "object") return true;
  return depth <= MAX_JSON_DEPTH
    && Object.entries(value).every(([key, field]) => key.isWellFormed() && rustCanRead(field, depth + 1));
}

function dispatchCoreOp(op: string, payload: unknown): AbiResponse<unknown> {
  switch (op) {
    case "parse_quota": {
      const p = requireObj(payload, PARSE_QUOTA_KEYS);
      if (!p.ok) return errFrom(p.error);
      if (typeof p.value.stdout !== "string" || typeof p.value.source !== "string" || !QUOTA_SOURCES.has(p.value.source as QuotaSource)) {
        return errEnvelope("invalid_json", "parse_quota requires stdout and valid source");
      }
      return parseQuotaImpl(p.value.stdout, p.value.source as QuotaSource);
    }
    case "classify_usage_failure": {
      const p = requireObj(payload, CLASSIFY_FAILURE_KEYS);
      if (!p.ok) return errFrom(p.error);
      if (typeof p.value.stdout !== "string" || typeof p.value.stderr !== "string") {
        return errEnvelope("invalid_json", "classify_usage_failure requires stdout and stderr");
      }
      return okEnvelope({ status: classifyUsageFailureImpl(p.value.stdout, p.value.stderr) });
    }
    case "select_account": {
      const dec = decodePoolRequest(payload);
      return dec.ok ? selectNormalizedPoolAccount(dec.value) : errFrom(dec.error);
    }
    case "fail_over_after_429": {
      const p = requireObj(payload, FAILOVER_KEYS);
      return p.ok ? failOverPoolAfter429(p.value.request as PoolSelectionRequest, p.value.failedAccountId as string, p.value.cooldownUntilMs as number) : errFrom(p.error);
    }
    case "circuit_peek":
    case "circuit_admit": {
      const p = requireObj(payload, CIRCUIT_PEEK_KEYS);
      if (!p.ok) return errFrom(p.error);
      const snap = p.value.snapshot as Partial<CircuitBreakerSnapshot> | undefined;
      const cfg = p.value.config as Partial<CircuitBreakerConfig> | undefined;
      const nowMs = p.value.nowMs as number;
      return op === "circuit_peek" ? peekCircuitImpl(snap, cfg, nowMs) : admitCircuitImpl(snap, cfg, nowMs);
    }
    case "circuit_record": {
      const p = requireObj(payload, CIRCUIT_RECORD_KEYS);
      if (!p.ok) return errFrom(p.error);
      const gen = decodeOptU64(p.value, "generation");
      if (!gen.ok) return errFrom(gen.error);
      return recordCircuitImpl(
        p.value.snapshot as Partial<CircuitBreakerSnapshot> | undefined,
        p.value.config as Partial<CircuitBreakerConfig> | undefined,
        p.value.outcome as CircuitOutcome,
        p.value.nowMs as number,
        gen.value,
      );
    }
    case "protocol_decode_sse":
      return decodeSseChunksFallback(payload as ProtocolDecodeSseRequest);
    case "protocol_inspect_body_veto": {
      const p = requireObj(payload, BODY_VETO_KEYS);
      if (!p.ok) return errFrom(p.error);
      if (typeof p.value.payload !== "string") return errEnvelope("invalid_json", "protocol_inspect_body_veto requires string payload");
      return okEnvelope({ veto: inspectBodyReplayVetoFallback(p.value.payload) });
    }
    case "protocol_evaluate_turn": {
      const dec = decodeEvaluateTurnRequest(payload);
      return dec.ok ? okEnvelope(evaluateTurnSequenceImpl(dec.value)) : errFrom(dec.error);
    }
    default:
      return errEnvelope("unknown_op", "unsupported ABI operation");
  }
}

export function dispatchCoreJsonFallback(rawJson: string): string {
  try {
    let parsed: unknown;
    try { parsed = JSON.parse(rawJson); } catch { return JSON.stringify(errEnvelope("invalid_json", "invalid JSON input")); }
    if (!rustCanRead(parsed)) return JSON.stringify(errEnvelope("invalid_json", "JSON input the core cannot read"));
    const env = requireObj(parsed, ENVELOPE_KEYS);
    if (!env.ok) return JSON.stringify(errFrom(env.error));
    const { op, payload } = env.value;
    if (typeof op !== "string" || payload === undefined) return JSON.stringify(errEnvelope("invalid_json", "envelope requires string op and payload"));
    return JSON.stringify(dispatchCoreOp(op, payload));
  } catch {
    return JSON.stringify(errEnvelope("invalid_json", "malformed JSON request"));
  }
}

class WasiExitSignal { constructor(readonly code: number) {} }
const inMemoryBounds = (memLen: number, ptr: number, len: number): boolean => ptr >= 0 && len >= 0 && ptr + len <= memLen;

interface WasiMemView { dv: DataView; bytes: Uint8Array; len: number; }
interface WasiState { inputBytes: Uint8Array; stdinOffset: number; stdoutChunks: Uint8Array[]; stdoutTotal: number; memory?: WebAssembly.Memory; }

function readWasiMem(state: WasiState): WasiMemView {
  if (!state.memory) throw new Error("WASI module did not export memory");
  const buf = state.memory.buffer;
  return { dv: new DataView(buf), bytes: new Uint8Array(buf), len: buf.byteLength };
}

function writeZeroPair(mem: WasiMemView, aPtrRaw: number, bPtrRaw: number): number {
  const aPtr = aPtrRaw >>> 0;
  const bPtr = bPtrRaw >>> 0;
  if (!inMemoryBounds(mem.len, aPtr, 4) || !inMemoryBounds(mem.len, bPtr, 4)) return WASI_EFAULT;
  mem.dv.setUint32(aPtr, 0, true);
  mem.dv.setUint32(bPtr, 0, true);
  return 0;
}

function readWasiIovs(
  mem: WasiMemView,
  iovsPtrRaw: number,
  iovsLenRaw: number,
  countPtrRaw: number,
  maxBytes?: number,
): { ok: true; countPtr: number; slices: Array<{ ptr: number; bufLen: number }> } | { ok: false; errno: number } {
  const iovsPtr = iovsPtrRaw >>> 0;
  const iovsLen = iovsLenRaw >>> 0;
  const countPtr = countPtrRaw >>> 0;
  if (!inMemoryBounds(mem.len, iovsPtr, iovsLen * 8) || !inMemoryBounds(mem.len, countPtr, 4)) {
    return { ok: false, errno: WASI_EFAULT };
  }
  const slices: Array<{ ptr: number; bufLen: number }> = [];
  let pending = 0;
  for (let i = 0; i < iovsLen; i++) {
    const ptr = mem.dv.getUint32(iovsPtr + i * 8, true);
    const bufLen = mem.dv.getUint32(iovsPtr + i * 8 + 4, true);
    if (!inMemoryBounds(mem.len, ptr, bufLen)) return { ok: false, errno: WASI_EFAULT };
    if (maxBytes !== undefined) {
      pending += bufLen;
      if (pending > maxBytes) return { ok: false, errno: WASI_ENOSPC };
    }
    slices.push({ ptr, bufLen });
  }
  return { ok: true, countPtr, slices };
}

function createWasiImports(state: WasiState): WebAssembly.Imports {
  return {
    wasi_snapshot_preview1: {
      args_sizes_get: (a: number, b: number) => writeZeroPair(readWasiMem(state), a, b),
      args_get: () => 0,
      environ_sizes_get: (a: number, b: number) => writeZeroPair(readWasiMem(state), a, b),
      environ_get: () => 0,
      clock_time_get(_clockId: number, _precision: bigint, timePtrRaw: number): number {
        const mem = readWasiMem(state);
        const ptr = timePtrRaw >>> 0;
        if (!inMemoryBounds(mem.len, ptr, 8)) return WASI_EFAULT;
        mem.dv.setBigUint64(ptr, 0n, true);
        return 0;
      },
      fd_prestat_get: () => WASI_EBADF,
      fd_prestat_dir_name: () => WASI_EBADF,
      fd_fdstat_get(fd: number, statPtrRaw: number): number {
        if (fd !== 0 && fd !== 1 && fd !== 2) return WASI_EBADF;
        const mem = readWasiMem(state);
        const ptr = statPtrRaw >>> 0;
        if (!inMemoryBounds(mem.len, ptr, 24)) return WASI_EFAULT;
        mem.bytes.fill(0, ptr, ptr + 24);
        mem.bytes[ptr] = 2;
        return 0;
      },
      fd_close: () => 0,
      fd_read(fd: number, iovsPtrRaw: number, iovsLenRaw: number, nreadPtrRaw: number): number {
        if (fd !== 0) return WASI_EBADF;
        const mem = readWasiMem(state);
        const parsed = readWasiIovs(mem, iovsPtrRaw, iovsLenRaw, nreadPtrRaw);
        if (!parsed.ok) return parsed.errno;
        let totalRead = 0;
        for (const { ptr, bufLen } of parsed.slices) {
          if (state.stdinOffset >= state.inputBytes.length) break;
          const toCopy = Math.min(bufLen, state.inputBytes.length - state.stdinOffset);
          mem.bytes.set(state.inputBytes.subarray(state.stdinOffset, state.stdinOffset + toCopy), ptr);
          state.stdinOffset += toCopy;
          totalRead += toCopy;
        }
        mem.dv.setUint32(parsed.countPtr, totalRead, true);
        return 0;
      },
      fd_write(fd: number, iovsPtrRaw: number, iovsLenRaw: number, nwrittenPtrRaw: number): number {
        if (fd !== 1 && fd !== 2) return WASI_EBADF;
        const mem = readWasiMem(state);
        const parsed = readWasiIovs(mem, iovsPtrRaw, iovsLenRaw, nwrittenPtrRaw, fd === 1 ? MAX_WASM_IO_BYTES - state.stdoutTotal : undefined);
        if (!parsed.ok) return parsed.errno;
        let totalWritten = 0;
        for (const { ptr, bufLen } of parsed.slices) {
          if (fd === 1 && bufLen > 0) {
            state.stdoutChunks.push(mem.bytes.slice(ptr, ptr + bufLen));
            state.stdoutTotal += bufLen;
          }
          totalWritten += bufLen;
        }
        mem.dv.setUint32(parsed.countPtr, totalWritten, true);
        return 0;
      },
      proc_exit(code: number): never { throw new WasiExitSignal(code >>> 0); },
      // Deterministic zero-byte fill so Rust HashMap seeding never traps in wasm32-wasip1.
      random_get(bufPtrRaw: number, bufLenRaw: number): number {
        const mem = readWasiMem(state);
        const ptr = bufPtrRaw >>> 0;
        const len = bufLenRaw >>> 0;
        if (!inMemoryBounds(mem.len, ptr, len)) return WASI_EFAULT;
        mem.bytes.fill(0, ptr, ptr + len);
        return 0;
      },
    },
  };
}

function invokeWasiModule(module: WebAssembly.Module, rawJson: string): string {
  const inputBytes = utf8Encoder.encode(rawJson);
  if (inputBytes.byteLength > MAX_WASM_IO_BYTES) return JSON.stringify(errEnvelope("payload_too_large", "request exceeded WASM I/O cap"));
  const state: WasiState = { inputBytes, stdinOffset: 0, stdoutChunks: [], stdoutTotal: 0 };
  const instance = new WebAssembly.Instance(module, createWasiImports(state));
  const exportsObj = instance.exports as { memory?: WebAssembly.Memory; _start?: () => void };
  if (!(exportsObj.memory instanceof WebAssembly.Memory) || typeof exportsObj._start !== "function") {
    throw new Error("WASI module must export memory and _start");
  }
  state.memory = exportsObj.memory;
  let exitCode = 0;
  try { exportsObj._start(); } catch (err) { if (err instanceof WasiExitSignal) exitCode = err.code; else throw err; }
  const combined = new Uint8Array(state.stdoutTotal);
  let offset = 0;
  for (const chunk of state.stdoutChunks) { combined.set(chunk, offset); offset += chunk.length; }
  const text = utf8Decoder.decode(combined).trim();
  if (!text) return JSON.stringify(errEnvelope("wasm_empty_output", `WASI module exited (${exitCode}) without stdout JSON`));
  if (exitCode !== 0) {
    try {
      const parsed = JSON.parse(text) as { ok?: unknown };
      if (isPlainObject(parsed) && parsed.ok === false) return text;
    } catch { /* fall through to nonzero exit rejection */ }
    return JSON.stringify(errEnvelope("wasm_nonzero_exit", `WASI module exited with status ${exitCode}`));
  }
  return text;
}

interface LinearMemoryExports {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  ocx_dispatch_json: (ptr: number, len: number) => bigint;
}

function invokeLinearModule(exportsObj: LinearMemoryExports, rawJson: string): string {
  const inputBytes = utf8Encoder.encode(rawJson);
  if (inputBytes.byteLength > MAX_WASM_IO_BYTES) return JSON.stringify(errEnvelope("payload_too_large", "request exceeded WASM I/O cap"));
  const inPtr = exportsObj.alloc(inputBytes.byteLength) >>> 0;
  if ((inputBytes.byteLength > 0 && inPtr === 0) || !inMemoryBounds(exportsObj.memory.buffer.byteLength, inPtr, inputBytes.byteLength)) {
    return JSON.stringify(errEnvelope("wasm_trap", "linear WASM alloc returned null or out-of-bounds pointer"));
  }
  let outPtr = 0;
  let outLen = 0;
  try {
    new Uint8Array(exportsObj.memory.buffer, inPtr, inputBytes.byteLength).set(inputBytes);
    const packed = exportsObj.ocx_dispatch_json(inPtr, inputBytes.byteLength);
    outPtr = Number((packed >> 32n) & 0xffff_ffffn);
    outLen = Number(packed & 0xffff_ffffn);
    if (outLen > MAX_WASM_IO_BYTES) return JSON.stringify(errEnvelope("payload_too_large", "WASM response exceeded I/O cap"));
    if ((outLen > 0 && outPtr === 0) || !inMemoryBounds(exportsObj.memory.buffer.byteLength, outPtr, outLen)) {
      return JSON.stringify(errEnvelope("wasm_trap", "linear WASM returned null or out-of-bounds response slice"));
    }
    return utf8Decoder.decode(new Uint8Array(exportsObj.memory.buffer, outPtr, outLen));
  } finally {
    try { exportsObj.dealloc(inPtr, inputBytes.byteLength); } catch { /* never mask primary error */ }
    if (outPtr !== 0 && outLen > 0) try { exportsObj.dealloc(outPtr, outLen); } catch { /* never mask primary error */ }
  }
}

function buildBridge(backend: OcxCoreBackend, rawDispatch: (rawJson: string) => string, fallbackReason?: string): OcxCoreBridge {
  const dispatchRawJson = (rawJson: string): string => {
    try { return rawDispatch(rawJson); } catch (err) {
      return backend === "ts-fallback"
        ? JSON.stringify(errEnvelope("invalid_json", "fallback dispatch failed"))
        : JSON.stringify(errEnvelope("wasm_trap", err instanceof Error ? err.message : "WASM guest trapped"));
    }
  };
  const callOp = <T>(op: string, payload: unknown): AbiResponse<T> => {
    try {
      const parsed = JSON.parse(dispatchRawJson(JSON.stringify({ op, payload }))) as AbiResponse<T>;
      return isPlainObject(parsed) && typeof parsed.ok === "boolean"
        ? parsed : errEnvelope("invalid_abi_response", "core bridge returned malformed ABI envelope");
    } catch { return errEnvelope("invalid_abi_response", "core bridge returned non-JSON output"); }
  };
  return {
    backend, abiVersion: OCX_CORE_ABI_VERSION, ...(fallbackReason !== undefined ? { fallbackReason } : {}), dispatchRawJson,
    parseQuota: (stdout, source) => callOp("parse_quota", { stdout, source }),
    classifyUsageFailure: (stdout, stderr) => callOp("classify_usage_failure", { stdout, stderr }),
    selectAccount: request => callOp("select_account", request),
    failOverAfter429: (request, failedAccountId, cooldownUntilMs) => callOp("fail_over_after_429", { request, failedAccountId, cooldownUntilMs }),
    circuitPeek: (snapshot, config, nowMs) => callOp("circuit_peek", { ...(snapshot ? { snapshot } : {}), ...(config ? { config } : {}), nowMs }),
    circuitAdmit: (snapshot, config, nowMs) => callOp("circuit_admit", { ...(snapshot ? { snapshot } : {}), ...(config ? { config } : {}), nowMs }),
    circuitRecord: (snapshot, config, outcome, nowMs, generation) => callOp("circuit_record", {
      ...(snapshot ? { snapshot } : {}), ...(config ? { config } : {}), outcome, nowMs, ...(generation !== undefined ? { generation } : {}),
    }),
    decodeSse: request => callOp("protocol_decode_sse", request),
    inspectBodyReplayVeto: payload => callOp("protocol_inspect_body_veto", { payload }),
    evaluateTurn: request => callOp("protocol_evaluate_turn", request),
  };
}

function probeLoadedBridge(bridge: OcxCoreBridge): boolean {
  const peek = bridge.circuitPeek(undefined, undefined, 0);
  if (!peek.ok || peek.abiVersion !== OCX_CORE_ABI_VERSION) return false;
  const turn = bridge.evaluateTurn({ events: [] });
  return turn.ok && turn.abiVersion === OCX_CORE_ABI_VERSION;
}

export function createOcxCoreFallbackBridge(fallbackReason = "ts_fallback_requested"): OcxCoreBridge {
  return buildBridge("ts-fallback", dispatchCoreJsonFallback, fallbackReason);
}

export function loadOcxCoreBridge(options: LoadOcxCoreBridgeOptions = {}): OcxCoreBridge {
  const failOrFallback = (reason: string, failure?: NativeIntegrityFailure): OcxCoreBridge => {
    const message = `ocx-core-wasm required but unavailable: ${reason}`;
    if (options.requireWasm) throw failure ? new NativeIntegrityError(failure, message) : new Error(message);
    if (failure) warnNativeIntegrity(failure);
    return buildBridge("ts-fallback", dispatchCoreJsonFallback, reason);
  };
  const fileFailure = (code: NativeIntegrityCode): NativeIntegrityFailure => ({ code, id: CORE_WASM_ID, need: "required" });

  const nativeSet = options.nativeSet ?? runningNativeSet();
  let candidate: Uint8Array | undefined;
  if (options.wasmBytes) {
    candidate = options.wasmBytes instanceof Uint8Array ? options.wasmBytes : new Uint8Array(options.wasmBytes);
  } else {
    const candidatePath = options.wasmPath ?? (options.allowEnvPath ? process.env.OCX_CORE_WASM_PATH : undefined);
    if (candidatePath) {
      const file = readNativeFile(candidatePath, nativeSet);
      if (!file.ok) {
        return file.missing
          ? failOrFallback("wasm_artifact_missing", fileFailure("artifact_missing"))
          : failOrFallback("wasm_artifact_unreadable", fileFailure("artifact_unreadable"));
      }
      candidate = file.bytes;
    }
  }
  const checked = candidate
    ? verifyNativeArtifactBytes(CORE_WASM_ID, OCX_CORE_ABI_VERSION, candidate, nativeSet)
    : readNativeArtifact(CORE_WASM_ID, OCX_CORE_ABI_VERSION, nativeSet);
  if (!checked.ok) {
    if (!candidate && nativeSet.build.commit === null && checked.failure.code === "manifest_missing") return failOrFallback("wasm_path_not_configured");
    return failOrFallback(`native_set_${checked.failure.code}`, checked.failure);
  }
  let module: WebAssembly.Module;
  try { module = new WebAssembly.Module(checked.bytes as BufferSource); } catch { return failOrFallback("wasm_compile_failed"); }
  const exportNames = new Set(WebAssembly.Module.exports(module).map(e => e.name));
  const importsList = WebAssembly.Module.imports(module);
  if (exportNames.has("_start") && exportNames.has("memory")) {
    const unsupportedImport = importsList.find(imp => imp.module !== "wasi_snapshot_preview1");
    if (unsupportedImport) return failOrFallback(`wasm_unsupported_import:${unsupportedImport.module}`);
    const bridge = buildBridge("wasm-wasi", rawJson => invokeWasiModule(module, rawJson));
    return probeLoadedBridge(bridge) ? bridge : failOrFallback("wasm_abi_probe_failed");
  }
  if (exportNames.has("memory") && exportNames.has("alloc") && exportNames.has("dealloc") && exportNames.has("ocx_dispatch_json")) {
    if (importsList.length > 0) return failOrFallback("wasm_linear_imports_not_permitted");
    try {
      const exportsObj = new WebAssembly.Instance(module, {}).exports as unknown as LinearMemoryExports;
      const bridge = buildBridge("wasm-linear", rawJson => invokeLinearModule(exportsObj, rawJson));
      return probeLoadedBridge(bridge) ? bridge : failOrFallback("wasm_abi_probe_failed");
    } catch { return failOrFallback("wasm_instantiate_failed"); }
  }
  return failOrFallback("wasm_abi_exports_missing");
}
