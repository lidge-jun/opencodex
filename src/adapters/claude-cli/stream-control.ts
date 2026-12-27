import { randomBytes } from "node:crypto";
import type { OcxUsage } from "../../types";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { StreamMessage } from "../coding-agent/protocol";

/** Allowed normalized prompt-cache miss causes (GOAT2 `usage.rs` allowlist). */
export const ALLOWED_CLAUDE_CACHE_MISS_CAUSES: ReadonlySet<string> = new Set([
  "messages_changed",
  "tools_changed",
  "system_prompt_changed",
  "model_changed",
  "cache_expired",
  "cold_start",
  "prompt_changed",
  "cache_evicted",
]);

const MAX_CACHE_MISS_HISTORY = 64;
const MIN_AUTO_COMPACT_WINDOW = 100_000;
const MAX_AUTO_COMPACT_WINDOW = 1_000_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function parseEpochOrIsoMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function hasParentToolUseId(message: StreamMessage): boolean {
  const parent = asString(message.parent_tool_use_id);
  return parent !== undefined && parent.length > 0;
}

/**
 * Validate `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (GOAT2 `launch/parse.rs` parity):
 * base-10 integer optionally with a `k`/`K` or `m`/`M` suffix, no sign or leading zeros,
 * within `100_000..=1_000_000`.
 */
export function parseValidAutoCompactWindow(raw: string | undefined): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0")) return undefined;
  const match = /^([1-9][0-9]*)([kKmM])?$/.exec(trimmed);
  if (!match) return undefined;
  const base = Number(match[1]);
  if (!Number.isSafeInteger(base)) return undefined;
  const suffix = match[2]?.toLowerCase();
  const mult = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  const value = base * mult;
  if (!Number.isSafeInteger(value) || value < MIN_AUTO_COMPACT_WINDOW || value > MAX_AUTO_COMPACT_WINDOW) {
    return undefined;
  }
  return value;
}

/** Classified inbound NDJSON frame on Claude Code's stream-json stdout (R9, R13, R30). */
export type ClaudeInboundFrame =
  | { kind: "control_response"; requestId: string; ok: true; response: unknown }
  | { kind: "control_response"; requestId: string; ok: false; error: string }
  | { kind: "control_request"; requestId: string; request: Record<string, unknown> }
  | { kind: "control_cancel_request"; requestId: string }
  | { kind: "keep_alive" }
  | { kind: "message"; message: StreamMessage };

/** Classify a parsed stream-json object. Unknown message types remain `{ kind: "message" }` (R31). */
export function classifyClaudeInboundFrame(frame: StreamMessage): ClaudeInboundFrame {
  const type = asString(frame.type);
  if (type === "control_response") {
    const response = asRecord(frame.response);
    const requestId = asString(response?.request_id) ?? "";
    if (asString(response?.subtype) === "success") {
      return { kind: "control_response", requestId, ok: true, response: response?.response ?? null };
    }
    return {
      kind: "control_response",
      requestId,
      ok: false,
      error: asString(response?.error) ?? "control request failed",
    };
  }
  if (type === "control_request") {
    return {
      kind: "control_request",
      requestId: asString(frame.request_id) ?? "",
      request: asRecord(frame.request) ?? {},
    };
  }
  if (type === "control_cancel_request") {
    return { kind: "control_cancel_request", requestId: asString(frame.request_id) ?? "" };
  }
  if (type === "keep_alive") {
    return { kind: "keep_alive" };
  }
  return { kind: "message", message: frame };
}

/** Generate a unique control request ID (`req_<n>_<8 hex>`, R10). */
export function makeControlRequestId(ordinal: number): string {
  return `req_${ordinal}_${randomBytes(4).toString("hex")}`;
}

export function buildControlRequest(
  requestId: string,
  request: Record<string, unknown>,
): Record<string, unknown> {
  return { type: "control_request", request_id: requestId, request };
}

export function buildControlSuccess(
  requestId: string,
  response: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  };
}

export function buildControlError(requestId: string, error: string): Record<string, unknown> {
  return {
    type: "control_response",
    response: { subtype: "error", request_id: requestId, error },
  };
}

export function buildControlCancel(requestId: string): Record<string, unknown> {
  return { type: "control_cancel_request", request_id: requestId };
}

export function buildInitializeControlRequest(): Record<string, unknown> {
  return { subtype: "initialize" };
}

export function buildInterruptControlRequest(cancelQueued?: boolean): Record<string, unknown> {
  return cancelQueued === undefined
    ? { subtype: "interrupt" }
    : { subtype: "interrupt", cancel_queued: cancelQueued };
}

export interface InboundControlOptions {
  /** True only while a proxy turn is actively running on this process. */
  activeTurn: boolean;
  /** Exact isolated MCP tool names (`mcp__opencodex__*`) allowed on the active turn. */
  allowedToolNames?: ReadonlySet<string>;
}

/**
 * Handle a CLI-to-host `control_request` fail-closed (GOAT2 `inner_control.rs`, R18-R23, R41).
 *
 * Built-in tools and undeclared MCP tools are always denied so tool execution ownership never
 * leaks into the nested Claude CLI. Only exact isolated capture-MCP names may pass during an
 * active tool-bridge turn (and the capture server itself never executes a tool).
 */
export function handleInboundControlRequest(
  requestId: string,
  request: Record<string, unknown>,
  options: InboundControlOptions,
): Record<string, unknown> {
  const subtype = asString(request.subtype) ?? "";
  switch (subtype) {
    case "can_use_tool": {
      const toolName = asString(request.tool_name) ?? "";
      const toolUseId = asString(request.tool_use_id) ?? "";
      const input = asRecord(request.input) ?? {};
      if (!options.activeTurn) {
        return buildControlSuccess(requestId, {
          behavior: "deny",
          message: "OpenCodex Claude adapter has no active turn for this tool request.",
          toolUseID: toolUseId,
        });
      }
      if (toolName && options.allowedToolNames?.has(toolName)) {
        return buildControlSuccess(requestId, {
          behavior: "allow",
          updatedInput: input,
          toolUseID: toolUseId,
        });
      }
      return buildControlSuccess(requestId, {
        behavior: "deny",
        message: "Built-in and undeclared tools are disabled in OpenCodex proxy sessions.",
        toolUseID: toolUseId,
      });
    }
    case "hook_callback": {
      const id = asString(request.callback_id) ?? "";
      return buildControlError(requestId, `No hook callback found for ID: ${id}`);
    }
    case "mcp_message": {
      const serverName = asString(request.server_name) ?? "";
      return buildControlError(requestId, `SDK MCP server not found: ${serverName}`);
    }
    case "ui_push":
      return buildControlSuccess(requestId, {});
    case "ui_request":
    case "elicitation":
      return buildControlSuccess(requestId, { action: "cancel" });
    default:
      return buildControlError(requestId, `Unsupported control request subtype: ${subtype}`);
  }
}

/** Prompt-cache miss telemetry reported by Claude 2.1.346+ in `message.diagnostics`. */
export interface ClaudeCacheMissTelemetry {
  messageId?: string;
  reasonType: string;
  cacheMissedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  ephemeral5mInputTokens?: number;
  ephemeral1hInputTokens?: number;
}

/**
 * Parse `message.diagnostics` cache-miss reason (nested object or flat string, snake_case or
 * camelCase) and sanitize against the strict allowlist so arbitrary provider strings never leak.
 */
export function parseClaudeCacheMissTelemetry(
  body: Record<string, unknown> | undefined,
): ClaudeCacheMissTelemetry | undefined {
  if (!body || asString(body.model) === "<synthetic>") return undefined;
  const diagnostics = asRecord(body.diagnostics);
  if (!diagnostics) return undefined;

  const rawReason = diagnostics.cache_miss_cause
    ?? diagnostics.cacheMissCause
    ?? diagnostics.cache_miss_reason
    ?? diagnostics.cacheMissReason;
  if (rawReason === undefined || rawReason === null) return undefined;

  let rawReasonType: string | undefined;
  let cacheMissedInputTokens: number | undefined;
  if (typeof rawReason === "string") {
    rawReasonType = asNonEmptyString(rawReason)?.slice(0, 128);
    cacheMissedInputTokens = asTokenCount(
      diagnostics.cache_missed_input_tokens ?? diagnostics.cacheMissedInputTokens,
    );
  } else {
    const obj = asRecord(rawReason);
    if (!obj) return undefined;
    rawReasonType = asNonEmptyString(obj.type ?? obj.reason)?.slice(0, 128);
    cacheMissedInputTokens = asTokenCount(
      obj.cache_missed_input_tokens ?? obj.cacheMissedInputTokens,
    ) ?? asTokenCount(
      diagnostics.cache_missed_input_tokens ?? diagnostics.cacheMissedInputTokens,
    );
  }
  if (!rawReasonType) return undefined;

  const reasonType = ALLOWED_CLAUDE_CACHE_MISS_CAUSES.has(rawReasonType) ? rawReasonType : "unknown";
  const usage = asRecord(body.usage);
  const cacheCreation = asRecord(usage?.cache_creation);
  return {
    messageId: asNonEmptyString(body.id),
    reasonType,
    cacheMissedInputTokens,
    cacheCreationInputTokens: asTokenCount(usage?.cache_creation_input_tokens),
    cacheReadInputTokens: asTokenCount(usage?.cache_read_input_tokens),
    ephemeral5mInputTokens: asTokenCount(cacheCreation?.ephemeral_5m_input_tokens),
    ephemeral1hInputTokens: asTokenCount(cacheCreation?.ephemeral_1h_input_tokens),
  };
}

export interface ClaudeSystemInitInfo {
  sessionId?: string;
  model?: string;
  effort?: string;
  claudeCodeVersion?: string;
  capabilities: Set<string>;
  supportsInterruptCancelQueued: boolean;
}

export interface ClaudeApiRetryInfo {
  attempt?: number;
  maxRetries?: number;
  delayMs?: number;
  status?: number;
  error?: string;
  resetAtMs?: number;
}

/** Per-turn diagnostics state mirroring GOAT2 message-scoped cache-miss and system-frame rules. */
export interface ClaudeTurnDiagnosticsState {
  activeMessageId?: string;
  compactedMessageId?: string;
  measuredMessageIds: Set<string>;
  cacheMissCause?: string;
  cacheMissEvents: ClaudeCacheMissTelemetry[];
  seenCacheMissIds: string[];
  compactionCount: number;
  compactionPreTokens?: number;
  compactionPostTokens?: number;
  compactedUsageActive: boolean;
  lastStatus?: string;
  lastCompactError?: string;
  apiRetryCount: number;
  lastApiRetry?: ClaudeApiRetryInfo;
  rateLimitRejected: boolean;
  rateLimitResetAt?: number;
  init?: ClaudeSystemInitInfo;
}

export function createClaudeTurnDiagnosticsState(): ClaudeTurnDiagnosticsState {
  return {
    measuredMessageIds: new Set<string>(),
    cacheMissEvents: [],
    seenCacheMissIds: [],
    compactionCount: 0,
    compactedUsageActive: false,
    apiRetryCount: 0,
    rateLimitRejected: false,
  };
}

function recordCacheMissEvent(
  state: ClaudeTurnDiagnosticsState,
  telemetry: ClaudeCacheMissTelemetry,
): void {
  if (telemetry.messageId) {
    if (state.seenCacheMissIds.includes(telemetry.messageId)) return;
    if (state.seenCacheMissIds.length >= MAX_CACHE_MISS_HISTORY) {
      state.seenCacheMissIds.shift();
    }
    state.seenCacheMissIds.push(telemetry.messageId);
  }
  if (state.cacheMissEvents.length >= MAX_CACHE_MISS_HISTORY) {
    state.cacheMissEvents.shift();
  }
  state.cacheMissEvents.push(telemetry);
  debugProviderDiagnostic("claude-cli", "cache_miss", {
    reasonType: telemetry.reasonType,
    ...(telemetry.cacheMissedInputTokens !== undefined ? { cacheMissedInputTokens: telemetry.cacheMissedInputTokens } : {}),
    ...(telemetry.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: telemetry.cacheCreationInputTokens } : {}),
    ...(telemetry.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: telemetry.cacheReadInputTokens } : {}),
    ...(telemetry.ephemeral5mInputTokens !== undefined ? { ephemeral5mInputTokens: telemetry.ephemeral5mInputTokens } : {}),
    ...(telemetry.ephemeral1hInputTokens !== undefined ? { ephemeral1hInputTokens: telemetry.ephemeral1hInputTokens } : {}),
  });
}

export interface ClaudeDiagnosticsObservation {
  emitHeartbeat?: boolean;
  sessionId?: string;
  compactedPostTokens?: number;
}

/**
 * Observe one SDK message frame for system capabilities, compaction boundaries, API retries,
 * rate-limit rejections, and message-scoped prompt-cache miss diagnostics (GOAT2 parity).
 */
export function observeClaudeDiagnosticsFrame(
  message: StreamMessage,
  state: ClaudeTurnDiagnosticsState,
): ClaudeDiagnosticsObservation {
  const type = asString(message.type);

  if (type === "system") {
    const subtype = asString(message.subtype) ?? "";
    if (subtype === "init") {
      const capabilities = new Set<string>();
      if (Array.isArray(message.capabilities)) {
        for (const entry of message.capabilities) {
          if (typeof entry === "string" && entry.length > 0) capabilities.add(entry);
        }
      }
      const sessionId = asNonEmptyString(message.session_id);
      const supportsInterruptCancelQueued = capabilities.has("interrupt_cancel_queued")
        || capabilities.has("cancel_queued")
        || capabilities.has("interrupt_receipt");
      state.init = {
        sessionId,
        model: asNonEmptyString(message.model),
        effort: asNonEmptyString(message.effort),
        claudeCodeVersion: asNonEmptyString(message.claude_code_version),
        capabilities,
        supportsInterruptCancelQueued,
      };
      return { ...(sessionId ? { sessionId } : {}) };
    }
    if (subtype === "compact_boundary") {
      const metadata = asRecord(message.compact_metadata);
      const preTokens = asTokenCount(metadata?.pre_tokens);
      const postTokens = asTokenCount(metadata?.post_tokens);
      state.compactionCount += 1;
      if (preTokens !== undefined) state.compactionPreTokens = preTokens;
      if (postTokens !== undefined && postTokens > 0) {
        state.compactionPostTokens = postTokens;
        state.compactedUsageActive = true;
      } else {
        state.compactionPostTokens = undefined;
        state.compactedUsageActive = false;
      }
      if (state.activeMessageId) {
        state.compactedMessageId = state.activeMessageId;
      }
      state.cacheMissCause = undefined;
      return {
        emitHeartbeat: true,
        ...(postTokens !== undefined && postTokens > 0 ? { compactedPostTokens: postTokens } : {}),
      };
    }
    if (subtype === "status") {
      const status = asNonEmptyString(message.status);
      if (status) state.lastStatus = status;
      const compactError = asNonEmptyString(message.compact_error);
      if (compactError) state.lastCompactError = compactError;
      return { emitHeartbeat: true };
    }
    if (subtype === "api_retry") {
      state.apiRetryCount += 1;
      const status = typeof message.error_status === "number" && Number.isFinite(message.error_status)
        ? message.error_status
        : typeof message.status === "number" && Number.isFinite(message.status)
          ? message.status
          : undefined;
      const attempt = typeof message.attempt === "number" && Number.isFinite(message.attempt)
        ? message.attempt
        : undefined;
      const maxRetries = typeof message.max_retries === "number" && Number.isFinite(message.max_retries)
        ? message.max_retries
        : undefined;
      const delayMs = typeof message.retry_delay_ms === "number" && Number.isFinite(message.retry_delay_ms)
        ? message.retry_delay_ms
        : undefined;
      const error = asNonEmptyString(message.error);
      const resetAtMs = parseEpochOrIsoMs(message.resetsAt ?? message.resets_at);
      state.lastApiRetry = { attempt, maxRetries, delayMs, status, error, resetAtMs };
      if (status === 429 && resetAtMs !== undefined) {
        state.rateLimitResetAt = state.rateLimitResetAt !== undefined
          ? Math.max(state.rateLimitResetAt, resetAtMs)
          : resetAtMs;
      }
      return { emitHeartbeat: true };
    }
    return {};
  }

  if (type === "rate_limit_event") {
    const info = asRecord(message.rate_limit_info);
    if (info) {
      const status = asString(info.status);
      // Only `status === "rejected"` indicates a rate-limit rejection; `overageStatus: "rejected"`
      // alongside `status: "allowed"` merely means paid overage is disabled on a healthy account.
      if (status === "rejected") {
        state.rateLimitRejected = true;
        const primaryReset = parseEpochOrIsoMs(info.resetsAt ?? info.resets_at);
        const overageReset = parseEpochOrIsoMs(info.overageResetsAt ?? info.overage_resets_at);
        const resetAt = primaryReset !== undefined && overageReset !== undefined
          ? Math.min(primaryReset, overageReset)
          : (primaryReset ?? overageReset);
        if (resetAt !== undefined) {
          state.rateLimitResetAt = state.rateLimitResetAt !== undefined
            ? Math.max(state.rateLimitResetAt, resetAt)
            : resetAt;
        }
      }
    }
    return {};
  }

  if (type === "stream_event") {
    if (hasParentToolUseId(message)) return {};
    const event = asRecord(message.event);
    const eventType = asString(event?.type);
    if (eventType === "message_start") {
      const body = asRecord(event?.message);
      if (!body || asString(body.model) === "<synthetic>") return {};
      const messageId = asNonEmptyString(body.id);
      const telemetry = parseClaudeCacheMissTelemetry(body);
      if (telemetry) recordCacheMissEvent(state, telemetry);
      if (messageId) {
        state.measuredMessageIds.add(messageId);
        if (messageId !== state.compactedMessageId) {
          state.compactedMessageId = undefined;
        }
        state.activeMessageId = messageId;
      } else {
        state.activeMessageId = undefined;
      }
      state.compactedUsageActive = false;
      state.cacheMissCause = telemetry?.reasonType;
    }
    return {};
  }

  if (type === "assistant") {
    if (hasParentToolUseId(message)) return {};
    const body = asRecord(message.message);
    if (!body || asString(body.model) === "<synthetic>") return {};
    const telemetry = parseClaudeCacheMissTelemetry(body);
    if (telemetry) recordCacheMissEvent(state, telemetry);
    const messageId = asNonEmptyString(body.id);
    const sameActive = Boolean(messageId && state.activeMessageId && messageId === state.activeMessageId);
    if (messageId && messageId === state.compactedMessageId) {
      // Compaction invalidated this message; late diagnostics cannot recover a stale cache miss.
      return {};
    }
    if (sameActive) {
      if (telemetry?.reasonType && telemetry.reasonType !== state.cacheMissCause) {
        state.cacheMissCause = telemetry.reasonType;
      }
      return {};
    }
    if (messageId && state.measuredMessageIds.has(messageId)) {
      // Late duplicate snapshot for an earlier message must not overwrite current message diagnostics.
      return {};
    }
    if (messageId) {
      state.measuredMessageIds.add(messageId);
      state.activeMessageId = messageId;
    } else {
      state.activeMessageId = undefined;
    }
    state.compactedUsageActive = false;
    state.cacheMissCause = telemetry?.reasonType;
    return {};
  }

  if (type === "result") {
    const sessionId = asNonEmptyString(message.session_id);
    return { ...(sessionId ? { sessionId } : {}) };
  }

  return {};
}

/**
 * Attach message-scoped `cache_miss_cause` and post-compaction context checkpoint to terminal
 * `OcxUsage` without mutating existing usage shapes when no diagnostics were emitted.
 */
export function attachClaudeUsageDiagnostics(
  usage: OcxUsage | undefined,
  state: ClaudeTurnDiagnosticsState,
): OcxUsage | undefined {
  let out = usage;
  if (!out && state.compactedUsageActive && state.compactionPostTokens !== undefined) {
    out = {
      inputTokens: state.compactionPostTokens,
      outputTokens: 0,
      totalTokens: state.compactionPostTokens,
      contextTotalTokens: state.compactionPostTokens,
    };
  } else if (out && state.compactedUsageActive && state.compactionPostTokens !== undefined) {
    out = {
      ...out,
      contextTotalTokens: state.compactionPostTokens,
    };
  }
  if (!out || !state.cacheMissCause) return out;
  return {
    ...out,
    rawUsage: {
      ...(out.rawUsage ?? {}),
      cache_miss_cause: state.cacheMissCause,
    },
  };
}
