// Shared Agent Client Protocol (ACP v1) JSON-RPC 2.0 framing, incremental NDJSON decoding,
// event/usage translation, and stop-reason mapping. Re-exports config-options and prompt modules.
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { AdapterEvent, OcxUsage } from "../../types";
import { MAX_ACP_LINE_BYTES, type AcpPromptBlock } from "./prompt";

export * from "./config-options";
export * from "./prompt";
export { buildAcpPromptBlocks } from "./blocks";

/** Hard ceiling on total stdout bytes consumed for one turn (64 MiB). */
export const MAX_ACP_TOTAL_BYTES = 64 * 1024 * 1024;
/** ACP v1 "Authentication required" JSON-RPC error code. */
export const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC 2.0 "Method not found" error code. */
export const ACP_METHOD_NOT_FOUND = -32601;

export type JsonRpcId = number | string;
export type JsonRpcFrame = Record<string, unknown>;

interface AcpJsonRpcError {
  code?: unknown;
  message?: string;
  data?: unknown;
}

export type ClassifiedAcpFrame =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: AcpJsonRpcError }
  | { kind: "invalid" };

/** Strip an optional `provider/` namespace prefix from a model ID. */
export function wireModelId(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
}

export function buildInitializeFrame(
  id: JsonRpcId,
  clientVersion: string,
  clientCapabilities: Record<string, unknown> = {},
): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities,
      clientInfo: { name: "opencodex", version: clientVersion },
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function detectAcpSystemPromptSupport(agentCapabilities: unknown): boolean {
  if (!isRecord(agentCapabilities)) return false;
  const sessionCaps = agentCapabilities.sessionCapabilities;
  return isRecord(sessionCaps) && isRecord(sessionCaps.systemPrompt);
}

export function buildSessionNewFrame(
  id: JsonRpcId,
  cwd: string,
  options: {
    systemPrompt?: string;
    mcpServers?: readonly object[];
    meta?: Record<string, unknown>;
  } = {},
): JsonRpcFrame {
  const params: JsonRpcFrame = {
    cwd,
    mcpServers: options.mcpServers ?? [],
  };
  if (options.systemPrompt) {
    params.systemPrompt = { mode: "append", content: [{ type: "text", text: options.systemPrompt }] };
  }
  if (options.meta && Object.keys(options.meta).length > 0) {
    params._meta = options.meta;
  }
  return { jsonrpc: "2.0", id, method: "session/new", params };
}

export function buildSessionResumeFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  options: { mcpServers?: readonly object[]; meta?: Record<string, unknown> } = {},
): JsonRpcFrame {
  const params: JsonRpcFrame = {
    sessionId,
    cwd,
    mcpServers: options.mcpServers ?? [],
  };
  if (options.meta && Object.keys(options.meta).length > 0) {
    params._meta = options.meta;
  }
  return { jsonrpc: "2.0", id, method: "session/resume", params };
}

export function buildSessionLoadFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/load", params: { sessionId, cwd, mcpServers } };
}

export function buildSessionSetModeFrame(id: JsonRpcId, sessionId: string, modeId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/set_mode", params: { sessionId, modeId } };
}

export function buildSetConfigOptionFrame(
  id: JsonRpcId,
  sessionId: string,
  configId: string,
  value: string,
): JsonRpcFrame {
  return { jsonrpc: "2.0", id, method: "session/set_config_option", params: { sessionId, configId, value } };
}

export function buildSessionPromptFrame(
  id: JsonRpcId,
  sessionId: string,
  prompt: string | AcpPromptBlock[],
): JsonRpcFrame {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
    },
  };
}

export function buildSessionCancelFrame(sessionId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };
}

export function buildPermissionCancelledFrame(id: JsonRpcId): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } };
}

export function buildPermissionSelectedFrame(id: JsonRpcId, optionId: string): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } };
}

export function buildJsonRpcResultFrame(id: JsonRpcId, result: Record<string, unknown>): JsonRpcFrame {
  return { jsonrpc: "2.0", id, result };
}

export function buildMethodNotFoundFrame(id: JsonRpcId): JsonRpcFrame {
  return { jsonrpc: "2.0", id, error: { code: ACP_METHOD_NOT_FOUND, message: "Method not found" } };
}

interface AcpAgentCapabilities {
  allowsImage: boolean | undefined;
  allowsAudio?: boolean;
  allowsEmbeddedContext?: boolean;
  supportsResume: boolean;
  supportsLoad: boolean;
}

/** Extract lowercase agent identity strings from an ACP `initialize` result (`agentInfo` + flat fields). */
export function extractAcpAgentIdentityFields(initResult: unknown): string[] {
  if (!initResult || typeof initResult !== "object" || Array.isArray(initResult)) return [];
  const r = initResult as Record<string, unknown>;
  const info = r.agentInfo && typeof r.agentInfo === "object" && !Array.isArray(r.agentInfo)
    ? r.agentInfo as Record<string, unknown>
    : undefined;
  return [info?.name, info?.title, info?.version, r.agentName, r.agentTitle, r.agentVersion]
    .filter((field): field is string => typeof field === "string");
}

/** Format an optional safe-integer JSON-RPC error code suffix (e.g. `", code -32603"`). */
export function formatJsonRpcErrorCodeSuffix(code: unknown): string {
  return typeof code === "number" && Number.isSafeInteger(code) ? `, code ${code}` : "";
}

/** Extract standardized prompt-image, session-resume, and session-load flags from `initialize.agentCapabilities`. */
export function parseAcpAgentCapabilities(agentCapabilities: unknown): AcpAgentCapabilities {
  if (!agentCapabilities || typeof agentCapabilities !== "object" || Array.isArray(agentCapabilities)) {
    return { allowsImage: undefined, supportsResume: false, supportsLoad: false };
  }
  const caps = agentCapabilities as {
    loadSession?: unknown;
    promptCapabilities?: { image?: unknown; audio?: unknown; embeddedContext?: unknown };
    sessionCapabilities?: { resume?: unknown };
  };
  const img = caps.promptCapabilities?.image;
  const resumeCap = caps.sessionCapabilities?.resume;
  return {
    ...(caps.promptCapabilities?.audio === true ? { allowsAudio: true } : {}),
    ...(caps.promptCapabilities?.embeddedContext === true ? { allowsEmbeddedContext: true } : {}),
    allowsImage: typeof img === "boolean" ? img : undefined,
    supportsResume: resumeCap === true || (Boolean(resumeCap) && typeof resumeCap === "object" && !Array.isArray(resumeCap)),
    supportsLoad: caps.loadSession === true,
  };
}

export const isValidJsonRpcId = (value: unknown): value is JsonRpcId =>
  (typeof value === "number" && Number.isSafeInteger(value))
  || (typeof value === "string" && value.length > 0 && value.length <= 128);

/** Mint a 37-character `call_<32hex>` ID compatible with clients enforcing a 40-char ID cap. */
export function mintAcpToolCallId(): string {
  return `call_${randomBytes(16).toString("hex")}`;
}

/** Classify a parsed JSON-RPC 2.0 frame by shape. */
export function classifyAcpFrame(value: unknown): ClassifiedAcpFrame {
  if (!isRecord(value)) return { kind: "invalid" };
  if (value.jsonrpc !== undefined && value.jsonrpc !== "2.0") return { kind: "invalid" };
  if (typeof value.method === "string") {
    if (value.id === undefined) return { kind: "notification", method: value.method, params: value.params };
    return isValidJsonRpcId(value.id)
      ? { kind: "request", id: value.id, method: value.method, params: value.params }
      : { kind: "invalid" };
  }
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  if (!isValidJsonRpcId(value.id) || hasResult === hasError) return { kind: "invalid" };
  if (!hasError) return { kind: "response", id: value.id, result: value.result };
  if (!isRecord(value.error)) return { kind: "invalid" };
  const rawError = value.error as { code?: unknown; message?: unknown; data?: unknown };
  const error: AcpJsonRpcError = {
    code: rawError.code,
    ...(typeof rawError.message === "string" ? { message: rawError.message } : {}),
    ...(rawError.data !== undefined ? { data: rawError.data } : {}),
  };
  return { kind: "response", id: value.id, error };
}

interface NdjsonDecodeBatch {
  frames: ClassifiedAcpFrame[];
  invalidLines: number;
  /** Number of valid frames before the first malformed line, in wire order. */
  firstInvalidAt?: number;
  overflow?: "line" | "total";
}

interface NdjsonLineDecoderOptions {
  maxLineBytes?: number;
  maxTotalBytes?: number;
  /** Tolerate non-JSON startup banner lines before the first valid JSON-RPC frame. */
  allowLeadingBanners?: boolean;
  /** Carry an unparsed tail from a parked live child handoff. */
  initialTail?: string;
  /** Carry an existing streaming UTF-8 decoder across parked live child handoffs. */
  utf8Decoder?: StringDecoder;
}

/** Bounded incremental newline-delimited JSON-RPC decoder for ACP stdout streams. */
export class NdjsonLineDecoder {
  private buffer: string;
  private totalBytes = 0;
  private sawFrame = false;
  private sawAnyLine = false;
  private readonly maxLineBytes: number;
  private readonly maxTotalBytes: number;
  private readonly allowLeadingBanners: boolean;
  private readonly decoder: StringDecoder;

  constructor(options: NdjsonLineDecoderOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? MAX_ACP_LINE_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_ACP_TOTAL_BYTES;
    this.allowLeadingBanners = options.allowLeadingBanners ?? true;
    this.buffer = options.initialTail ?? "";
    this.decoder = options.utf8Decoder ?? new StringDecoder("utf8");
  }

  hasSeenFrame(): boolean { return this.sawFrame; }
  consumedBytes(): number { return this.totalBytes; }
  tail(): string { return this.buffer; }
  utf8Decoder(): StringDecoder { return this.decoder; }

  resetTurnBudget(initialTail = this.buffer): void {
    this.buffer = initialTail;
    this.totalBytes = 0;
  }

  push(chunk: string | Buffer): NdjsonDecodeBatch {
    const frames: ClassifiedAcpFrame[] = [];
    let invalidLines = 0;
    let firstInvalidAt: number | undefined;
    const byteLen = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
    this.totalBytes += byteLen;
    if (this.totalBytes > this.maxTotalBytes) return { frames, invalidLines, overflow: "total" };

    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    for (let nl = this.buffer.indexOf("\n"); nl >= 0; nl = this.buffer.indexOf("\n")) {
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!this.sawAnyLine && line.startsWith("\uFEFF")) line = line.slice(1);
      this.sawAnyLine = true;
      if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        return { frames, invalidLines, overflow: "line" };
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = this.parseLine(trimmed);
      if (parsed) {
        this.sawFrame = true;
        frames.push(parsed);
      } else if (!this.allowLeadingBanners || this.sawFrame) {
        firstInvalidAt ??= frames.length;
        invalidLines++;
      }
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxLineBytes) {
      return { frames, invalidLines, overflow: "line" };
    }
    return firstInvalidAt === undefined ? { frames, invalidLines } : { frames, invalidLines, firstInvalidAt };
  }

  flush(): NdjsonDecodeBatch {
    this.buffer += this.decoder.end();
    const trimmed = this.buffer.trim();
    this.buffer = "";
    if (!trimmed) return { frames: [], invalidLines: 0 };
    if (Buffer.byteLength(trimmed, "utf8") > this.maxLineBytes) {
      return { frames: [], invalidLines: 0, overflow: "line" };
    }
    const parsed = this.parseLine(trimmed);
    if (parsed) {
      this.sawFrame = true;
      return { frames: [parsed], invalidLines: 0 };
    }
    return { frames: [], invalidLines: !this.allowLeadingBanners || this.sawFrame ? 1 : 0 };
  }

  private parseLine(line: string): ClassifiedAcpFrame | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return undefined;
    }
    const classified = classifyAcpFrame(raw);
    return classified.kind === "invalid" ? undefined : classified;
  }
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  return "";
}

/** Convert an ACP `session/update` payload to OpenCodex `AdapterEvent`s. */
export function acpSessionUpdateToEvents(update: Record<string, unknown>): AdapterEvent[] {
  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "text_delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const text = chunkText(update.content);
    return text ? [{ type: "thinking_delta", thinking: text }] : [];
  }
  if (typeof kind === "string") return [{ type: "heartbeat" }];
  return [];
}

function nonNegativeToken(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function firstToken(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = nonNegativeToken(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Normalize ACP token usage into OpenCodex's inclusive `OcxUsage` shape. */
export function mapAcpUsage(raw: unknown): OcxUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = firstToken(raw, ["inputTokens", "input_tokens"]);
  const output = firstToken(raw, ["outputTokens", "output_tokens"]);
  const cachedRead = firstToken(raw, ["cachedReadTokens", "cachedRead", "cached_read_tokens", "cache_read_input_tokens"]);
  const cachedWrite = firstToken(raw, ["cachedWriteTokens", "cachedWrite", "cached_write_tokens", "cache_creation_input_tokens"]);
  const thought = firstToken(raw, ["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"]);
  const inputTokens = (input ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0);
  const outputTokens = output ?? 0;
  const hasPositive = inputTokens > 0 || outputTokens > 0 || (thought ?? 0) > 0;
  if (!hasPositive || !Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(inputTokens + outputTokens)) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedRead !== undefined ? { cachedInputTokens: cachedRead, cacheReadInputTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined ? { cacheCreationInputTokens: cachedWrite } : {}),
    ...(thought !== undefined ? { reasoningOutputTokens: thought } : {}),
  };
}

export function mapAcpUsageUpdate(update: Record<string, unknown>, current?: OcxUsage): OcxUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const mapped = mapAcpUsage(update.usage);
  const used = nonNegativeToken(update.used);
  if (mapped) {
    return used !== undefined && used > 0 ? { ...mapped, contextTotalTokens: used } : mapped;
  }
  if (used !== undefined && used > 0) {
    return current ? { ...current, contextTotalTokens: used } : { inputTokens: used, outputTokens: 0, contextTotalTokens: used };
  }
  return undefined;
}

type AcpTerminalOutcome =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "turn_limit" }
  | { kind: "cancelled" }
  | { kind: "protocol" };

export function classifyAcpStopReason(stopReason: unknown, aborted: boolean): AcpTerminalOutcome {
  if (aborted && (stopReason === "cancelled" || stopReason === undefined)) return { kind: "aborted" };
  if (stopReason === "end_turn") return { kind: "done" };
  if (stopReason === "max_tokens") return { kind: "done", stopReason: "max_tokens" };
  if (stopReason === "refusal") return { kind: "refusal" };
  if (stopReason === "max_turn_requests") return { kind: "turn_limit" };
  if (stopReason === "cancelled") return { kind: "cancelled" };
  return { kind: "protocol" };
}
