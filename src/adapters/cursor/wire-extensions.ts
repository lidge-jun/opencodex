import type { UnknownField } from "@bufbuild/protobuf";
import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import type { AgentServerMessage, InteractionUpdate, TurnEndedUpdate } from "./gen/agent_pb";

/**
 * Wire-level decoders for newer `agent.v1` protobuf fields shipped by Cursor 3.31+ /
 * cursor-agent 2026.11+ that are preserved in `@bufbuild/protobuf` `$unknown` entries
 * without modifying the generated `gen/agent_pb.ts` descriptor file.
 *
 * Verified against Cursor 3.31.15 (`cursor-agent-exec/dist/main.js`) and
 * `cursor-agent 2026.11.19` wire descriptors:
 *   - TurnEndedUpdate: 1=input_tokens (int64), 2=output_tokens (int64),
 *     3=cache_read_tokens (int64), 4=cache_write_tokens (int64), 5=reasoning_tokens (int64)
 *   - InteractionUpdate oneof `message` extensions:
 *     24=routed_model (RoutedModelUpdate { 1=display_name }),
 *     27=tool_requests_listed,
 *     28=thinking_note (ThinkingNoteUpdate { 1=text }),
 *     31=model_call_completed (ModelCallCompletedUpdate {
 *       1=model_call_id, 2=input_tokens, 3=output_tokens,
 *       4=cache_read_tokens, 5=cache_write_tokens, 6=reasoning_tokens
 *     })
 *   - AgentServerMessage: 8=ttft_breakdown
 */

const MAX_UNKNOWN_FIELDS = 128;
const MAX_EXTENSION_TEXT_BYTES = 256 * 1024;
const utf8Decoder = new TextDecoder("utf-8");

export interface CursorWireTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type CursorInteractionUpdateExtension =
  | { kind: "thinkingNote"; text: string }
  | { kind: "routedModel"; displayName: string }
  | { kind: "toolRequestsListed" }
  | { kind: "modelCallCompleted"; modelCallId?: string; usage: CursorWireTokenUsage };

function nonNegativeSafeInt(raw: bigint | string): number | undefined {
  let value: bigint;
  try {
    value = typeof raw === "bigint" ? raw : BigInt(raw);
  } catch {
    return undefined;
  }
  if (value < 0n) return undefined;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  return Number(value > maxSafe ? maxSafe : value);
}

function readVarintInt64(data: Uint8Array): number | undefined {
  try {
    const reader = new BinaryReader(data);
    if (reader.len === 0) return undefined;
    return nonNegativeSafeInt(reader.int64());
  } catch {
    return undefined;
  }
}

function unwrapLengthDelimited(data: Uint8Array): Uint8Array | undefined {
  try {
    const reader = new BinaryReader(data);
    return reader.bytes();
  } catch {
    return undefined;
  }
}

function decodeSingleStringField(bytes: Uint8Array, targetField: number): string | undefined {
  try {
    const reader = new BinaryReader(bytes);
    let fields = 0;
    let result: string | undefined;
    while (reader.pos < reader.len) {
      if (++fields > MAX_UNKNOWN_FIELDS) break;
      const [field, wire] = reader.tag();
      if (wire === WireType.StartGroup || wire === WireType.EndGroup) return undefined;
      if (field === targetField && wire === WireType.LengthDelimited) {
        const raw = reader.bytes();
        if (raw.byteLength > MAX_EXTENSION_TEXT_BYTES) return undefined;
        result = utf8Decoder.decode(raw);
      } else {
        reader.skip(wire);
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

function decodeModelCallCompleted(bytes: Uint8Array): { modelCallId?: string; usage: CursorWireTokenUsage } | undefined {
  try {
    const reader = new BinaryReader(bytes);
    let fields = 0;
    let modelCallId: string | undefined;
    const usage: CursorWireTokenUsage = {};
    while (reader.pos < reader.len) {
      if (++fields > MAX_UNKNOWN_FIELDS) break;
      const [field, wire] = reader.tag();
      if (wire === WireType.StartGroup || wire === WireType.EndGroup) return undefined;
      if (field === 1 && wire === WireType.LengthDelimited) {
        const raw = reader.bytes();
        if (raw.byteLength <= 1024) modelCallId = utf8Decoder.decode(raw);
      } else if (wire === WireType.Varint && field >= 2 && field <= 6) {
        const value = nonNegativeSafeInt(reader.int64());
        if (value === undefined) continue;
        if (field === 2) usage.inputTokens = value;
        else if (field === 3) usage.outputTokens = value;
        else if (field === 4) usage.cacheReadTokens = value;
        else if (field === 5) usage.cacheWriteTokens = value;
        else if (field === 6) usage.reasoningTokens = value;
      } else {
        reader.skip(wire);
      }
    }
    return { ...(modelCallId ? { modelCallId } : {}), usage };
  } catch {
    return undefined;
  }
}

export function hasAnyCursorWireTokenUsage(usage: CursorWireTokenUsage | undefined): boolean {
  if (!usage) return false;
  return usage.inputTokens !== undefined
    || usage.outputTokens !== undefined
    || usage.cacheReadTokens !== undefined
    || usage.cacheWriteTokens !== undefined
    || usage.reasoningTokens !== undefined;
}

/** Merge additive per-model-call usage counts into an accumulator. */
export function addCursorWireTokenUsage(
  acc: CursorWireTokenUsage | undefined,
  delta: CursorWireTokenUsage,
): CursorWireTokenUsage {
  const next: CursorWireTokenUsage = acc ? { ...acc } : {};
  const add = (key: keyof CursorWireTokenUsage) => {
    const value = delta[key];
    if (value !== undefined) next[key] = (next[key] ?? 0) + value;
  };
  add("inputTokens");
  add("outputTokens");
  add("cacheReadTokens");
  add("cacheWriteTokens");
  add("reasoningTokens");
  return next;
}

/** Decode Cursor 3.31+ `TurnEndedUpdate` token fields (1..5) from preserved unknown fields. */
export function decodeTurnEndedUsage(turnEnded: TurnEndedUpdate): CursorWireTokenUsage | undefined {
  const unknown: readonly UnknownField[] | undefined = turnEnded.$unknown;
  if (!unknown || unknown.length === 0) return undefined;
  const usage: CursorWireTokenUsage = {};
  const limit = Math.min(unknown.length, MAX_UNKNOWN_FIELDS);
  for (let i = 0; i < limit; i++) {
    const entry = unknown[i]!;
    if (entry.wireType !== WireType.Varint) continue;
    if (entry.no < 1 || entry.no > 5) continue;
    const value = readVarintInt64(entry.data);
    if (value === undefined) continue;
    if (entry.no === 1) usage.inputTokens = value;
    else if (entry.no === 2) usage.outputTokens = value;
    else if (entry.no === 3) usage.cacheReadTokens = value;
    else if (entry.no === 4) usage.cacheWriteTokens = value;
    else if (entry.no === 5) usage.reasoningTokens = value;
  }
  return hasAnyCursorWireTokenUsage(usage) ? usage : undefined;
}

/** Decode newer `InteractionUpdate` oneof variants (fields 24, 27, 28, 31) from `$unknown`. */
export function decodeInteractionUpdateExtension(
  update: InteractionUpdate,
): CursorInteractionUpdateExtension | undefined {
  const unknown: readonly UnknownField[] | undefined = update.$unknown;
  if (!unknown || unknown.length === 0) return undefined;
  const limit = Math.min(unknown.length, MAX_UNKNOWN_FIELDS);
  for (let i = 0; i < limit; i++) {
    const entry = unknown[i]!;
    if (entry.wireType !== WireType.LengthDelimited) continue;
    if (entry.no === 28) {
      const inner = unwrapLengthDelimited(entry.data);
      const text = inner ? decodeSingleStringField(inner, 1) : undefined;
      if (text !== undefined) return { kind: "thinkingNote", text };
    } else if (entry.no === 24) {
      const inner = unwrapLengthDelimited(entry.data);
      const displayName = inner ? decodeSingleStringField(inner, 1) : undefined;
      if (displayName !== undefined) return { kind: "routedModel", displayName };
    } else if (entry.no === 27) {
      return { kind: "toolRequestsListed" };
    } else if (entry.no === 31) {
      const inner = unwrapLengthDelimited(entry.data);
      const decoded = inner ? decodeModelCallCompleted(inner) : undefined;
      if (decoded) {
        return {
          kind: "modelCallCompleted",
          ...(decoded.modelCallId ? { modelCallId: decoded.modelCallId } : {}),
          usage: decoded.usage,
        };
      }
    }
  }
  return undefined;
}

/** True when `AgentServerMessage` carries field 8 (`ttft_breakdown`). */
export function hasCursorTtftBreakdown(serverMessage: AgentServerMessage): boolean {
  const unknown: readonly UnknownField[] | undefined = serverMessage.$unknown;
  if (!unknown || unknown.length === 0) return false;
  return unknown.some(entry => entry.no === 8 && entry.wireType === WireType.LengthDelimited);
}
