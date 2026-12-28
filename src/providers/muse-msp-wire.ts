/**
 * Pure Meta Muse (MSP 1.4 / `@muse-code/sdk` 1.4.6) JSON-RPC 2.0 NDJSON wire protocol,
 * subscription usage projection, admission/RPC error classification, and failure classification.
 *
 * Pure module: never spawns a process, reads credentials, or touches the filesystem.
 */
import { ACP_METHOD_NOT_FOUND, type JsonRpcFrame, type JsonRpcId } from "../adapters/acp-core/framing";
import type { ProviderQuota, ProviderQuotaWindow } from "./quota-types";
import { asRecord, toFiniteNumber } from "./quota-wire";

export const MUSE_MSP_SCHEMA_VERSION = 1;
export const MUSE_MSP_MAX_EPOCH_MS = 8.64e15;
export const MUSE_MSP_MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const MUSE_MSP_MAX_RESET_HORIZON_MS = 366 * 24 * 60 * 60_000;
export const MUSE_MSP_FIVE_HOUR_MINS = 300;
export const MUSE_MSP_WEEKLY_MINS = 10_080;

export const MUSE_RPC_OVERLOADED = -32001;
export const MUSE_RPC_BACKPRESSURED = -32031;

const MUSE_ADMISSION_REFUSAL_KINDS = new Set([
  "commandRejected",
  "invalidParams",
  "inputTooLarge",
  "backpressured",
]);

const MAX_FAILURE_SCAN_UNITS = 2_000;

export function buildMuseInitializeFrame(
  id: JsonRpcId,
  clientVersion: string,
  requestedCapabilities: readonly string[] = [],
): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      requestedCapabilities: [...requestedCapabilities],
      clientInfo: {
        name: "opencodex",
        title: "OpenCodex",
        version: clientVersion,
      },
    },
  };
}

export function buildMuseInitializedNotification(): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    method: "initialized",
    params: {},
  };
}

export function buildMuseModelListFrame(id: JsonRpcId): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "model/list",
    params: {},
  };
}

export function buildMuseMethodNotFoundFrame(id: JsonRpcId): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: ACP_METHOD_NOT_FOUND,
      message: "Method not found",
    },
  };
}

export interface MuseInitializeSchemaInfo {
  version: 1;
  fingerprint: string;
}

/**
 * Validate MSP 1.4 `initialize` response: requires `schema.version === 1` and a non-empty string
 * `schema.fingerprint`.
 */
export function validateMuseInitializeResult(result: unknown): MuseInitializeSchemaInfo | null {
  const root = asRecord(result);
  const schema = asRecord(root?.schema);
  if (!schema) return null;
  if (schema.version !== MUSE_MSP_SCHEMA_VERSION) return null;
  if (typeof schema.fingerprint !== "string" || schema.fingerprint.trim().length === 0) {
    return null;
  }
  return {
    version: 1,
    fingerprint: schema.fingerprint.trim(),
  };
}

export interface MuseMspModelEntry {
  id: string;
  label?: string;
}

/** Parse MSP 1.4 `model/list` result into bounded model rows. */
export function parseMuseModelListResult(result: unknown): MuseMspModelEntry[] {
  const root = asRecord(result);
  const rawModels = Array.isArray(root?.models)
    ? root.models
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(result)
        ? result
        : [];
  const seen = new Set<string>();
  const out: MuseMspModelEntry[] = [];
  for (const item of rawModels) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({ id });
      }
      continue;
    }
    const rec = asRecord(item);
    const id = typeof rec?.id === "string"
      ? rec.id.trim()
      : typeof rec?.model === "string"
        ? rec.model.trim()
        : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof rec?.label === "string" && rec.label.trim()
      ? rec.label.trim().slice(0, 128)
      : typeof rec?.name === "string" && rec.name.trim()
        ? rec.name.trim().slice(0, 128)
        : undefined;
    out.push({ id, ...(label ? { label } : {}) });
  }
  return out;
}

export interface MuseMspRpcErrorVerdict {
  code?: number;
  kind?: string;
  /** True for `overloaded` (-32001) and `backpressured` (-32031): nothing admitted, D12 zero-output safe. */
  nothingAdmitted: boolean;
  /** True for admission refusals (`commandRejected`, `invalidParams`, `inputTooLarge`, `backpressured`). */
  admissionRefusal: boolean;
  failureClass: MuseMspFailureClass | null;
}

/**
 * Inspect an MSP 1.4 JSON-RPC error object `{ code, message, data: { kind } }`.
 */
export function classifyMuseMspRpcError(error: {
  code?: unknown;
  message?: unknown;
  data?: unknown;
} | undefined): MuseMspRpcErrorVerdict {
  const code = typeof error?.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
  const data = asRecord(error?.data);
  const kind = typeof data?.kind === "string" && data.kind.trim() ? data.kind.trim() : undefined;

  const isOverloaded = code === MUSE_RPC_OVERLOADED || kind === "overloaded";
  const isBackpressured = code === MUSE_RPC_BACKPRESSURED || kind === "backpressured";
  const nothingAdmitted = isOverloaded || isBackpressured;
  const admissionRefusal = isBackpressured || (kind !== undefined && MUSE_ADMISSION_REFUSAL_KINDS.has(kind));

  const combinedText = [
    kind ?? "",
    typeof error?.message === "string" ? error.message : "",
  ].filter(Boolean).join(" ");
  const failureClass = isOverloaded || isBackpressured
    ? "usage_limit"
    : classifyMuseMspFailure(combinedText);

  return {
    ...(code !== undefined ? { code } : {}),
    ...(kind ? { kind } : {}),
    nothingAdmitted,
    admissionRefusal,
    failureClass,
  };
}

export type MuseMspFailureClass = "auth" | "usage_limit" | "billing" | "model_not_found";

const FAILURE_PATTERNS: ReadonlyArray<{ kind: MuseMspFailureClass; re: RegExp }> = [
  {
    kind: "billing",
    re: /\b(?:billing|payment required|insufficient (?:credits?|balance|funds)|out of credits?|subscription required|upgrade your plan|plan (?:does not include|restriction|required)|billed to a muse code subscription|client_attestation_denied|402)\b/i,
  },
  {
    kind: "auth",
    re: /\b(?:unauthori[sz]ed|unauthenticated|authentication (?:required|failed)|not (?:signed|logged) in|sign[ -]?in required|log[ -]?in required|invalid (?:api[ -]?key|token|credentials?)|token expired|session expired|run `?(?:muse|ocx) login`?|401)\b/i,
  },
  {
    kind: "usage_limit",
    re: /\b(?:rate[ -]?limit(?:ed| exceeded)?|too many requests|usage limit|quota (?:exceeded|exhausted)|limit (?:reached|exceeded)|overloaded|backpressured|try again later|429)\b/i,
  },
  {
    kind: "model_not_found",
    re: /\b(?:model not found|unknown model|unsupported model|model ['"`]?[^\s'"`]+['"`]? (?:not found|does not exist|unavailable)|invalid model)\b/i,
  },
];

/**
 * Classify a Muse CLI / MSP failure message on its first 2,000 UTF-16 code units into a closed
 * failure class. Never echoes raw CLI text or credentials.
 */
export function classifyMuseMspFailure(text: string | undefined): MuseMspFailureClass | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const bounded = text.slice(0, MAX_FAILURE_SCAN_UNITS);
  for (const entry of FAILURE_PATTERNS) {
    if (entry.re.test(bounded)) return entry.kind;
  }
  return null;
}

const FAILURE_MESSAGES: Record<MuseMspFailureClass, string> = {
  auth: "Meta Muse requires sign-in. Run `muse login` or `ocx login meta-muse` and try again.",
  usage_limit: "Meta Muse usage limit or rate limit reached. Wait for reset or switch to another account.",
  billing: "Meta Muse reported a subscription or billing restriction for this account.",
  model_not_found: "The requested Meta Muse model is unavailable for this account.",
};

export function museMspFailureMessage(kind: MuseMspFailureClass): string {
  return FAILURE_MESSAGES[kind];
}

function validMspEpochMs(value: unknown): number | undefined {
  const num = toFiniteNumber(value);
  if (num === undefined || num <= 0 || num > MUSE_MSP_MAX_EPOCH_MS) return undefined;
  return Math.round(num);
}

function validMspResetMs(value: unknown, observedAtMs: number): number | undefined {
  const ms = validMspEpochMs(value);
  if (ms === undefined || ms > observedAtMs + MUSE_MSP_MAX_RESET_HORIZON_MS) return undefined;
  return ms;
}

function validMspUsedPercent(value: unknown): number | undefined {
  const num = toFiniteNumber(value);
  if (num === undefined || num < 0) return undefined;
  return Math.min(100, num);
}

function validMspWindowDurationMins(value: unknown): number | undefined {
  const num = toFiniteNumber(value);
  if (num === undefined || num <= 0) return undefined;
  const rounded = Math.floor(num + 0.5);
  return rounded >= 1 ? rounded : undefined;
}

export interface MuseMspUsageProjection {
  observedAtMs: number;
  quota: ProviderQuota;
  windowDurationMins?: number;
  weeklyDurationMins?: number;
}

/**
 * Parse an MSP 1.4 subscription usage notification payload:
 * `{ observedAtMs, tier, window: { usedPercent, windowDurationMins, resetsAtMs }, weekly: { usedPercent, resetsAtMs } }`.
 *
 * Validates positive finite timestamps (`<= 8.64e15`, rejecting `observedAtMs` beyond a small
 * clock-skew allowance above `nowMs`), rejects negative/NaN percents, clamps to `[0, 100]`,
 * rounds `windowDurationMins = Math.floor(d + 0.5)` (`>= 1`), and maps session/5h + weekly
 * (`10080` mins) into OpenCodex's `ProviderQuota`.
 */
export function parseMuseMspSubscriptionUsage(
  payload: unknown,
  nowMs = Date.now(),
): MuseMspUsageProjection | null {
  const root = asRecord(payload);
  if (!root) return null;
  const source = asRecord(root.subscription) ?? asRecord(root.usage) ?? root;

  const rawObservedAt = source.observedAtMs !== undefined ? source.observedAtMs : root.observedAtMs;
  const observedAtMs = rawObservedAt !== undefined
    ? validMspEpochMs(rawObservedAt)
    : (Number.isFinite(nowMs) && nowMs > 0 && nowMs <= MUSE_MSP_MAX_EPOCH_MS
      ? Math.round(nowMs)
      : undefined);
  if (observedAtMs === undefined) return null;
  if (Number.isFinite(nowMs) && observedAtMs > nowMs + MUSE_MSP_MAX_CLOCK_SKEW_MS) return null;

  const quota: ProviderQuota = { updatedAt: observedAtMs };
  let sawWindow = false;
  let windowDurationMins: number | undefined;
  let weeklyDurationMins: number | undefined;

  const win = asRecord(source.window);
  if (win) {
    const usedPercent = validMspUsedPercent(win.usedPercent);
    const resetsAtMs = validMspResetMs(win.resetsAtMs, observedAtMs);
    const duration = validMspWindowDurationMins(win.windowDurationMins);
    if (usedPercent !== undefined) {
      windowDurationMins = duration;
      if (duration === MUSE_MSP_FIVE_HOUR_MINS) {
        quota.fiveHourPercent = usedPercent;
        if (resetsAtMs !== undefined) quota.fiveHourResetAt = resetsAtMs;
        sawWindow = true;
      } else {
        const custom: ProviderQuotaWindow = {
          label: duration === undefined ? "subscription" : `${duration}m`,
          percent: usedPercent,
          ...(resetsAtMs !== undefined ? { resetAt: resetsAtMs } : {}),
        };
        quota.customWindows = [...(quota.customWindows ?? []), custom];
        sawWindow = true;
      }
    }
  }

  const weekly = asRecord(source.weekly);
  if (weekly) {
    const usedPercent = validMspUsedPercent(weekly.usedPercent);
    const resetsAtMs = validMspResetMs(weekly.resetsAtMs, observedAtMs);
    if (usedPercent !== undefined) {
      quota.weeklyPercent = usedPercent;
      if (resetsAtMs !== undefined) quota.weeklyResetAt = resetsAtMs;
      weeklyDurationMins = MUSE_MSP_WEEKLY_MINS;
      sawWindow = true;
    }
  }

  if (!sawWindow) return null;
  return {
    observedAtMs,
    quota,
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(weeklyDurationMins !== undefined ? { weeklyDurationMins } : {}),
  };
}
