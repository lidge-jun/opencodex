import type { UnknownField } from "@bufbuild/protobuf";
import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import type { AgentServerMessage, InteractionUpdate, TurnEndedUpdate } from "./gen/agent_pb";
import { MAX_CURSOR_PROTO_FIELDS, readBoundedProtoFields } from "./wire-decode";

// Cursor Connect wire extensions for TurnEndedUpdate and InteractionUpdate: decoders for newer `agent.v1`
// protobuf fields preserved in `@bufbuild/protobuf` `$unknown` entries without modifying `gen/agent_pb.ts`.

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

const TURN_ENDED_USAGE_FIELDS: Readonly<Record<number, keyof CursorWireTokenUsage>> = {
  1: "inputTokens",
  2: "outputTokens",
  3: "cacheReadTokens",
  4: "cacheWriteTokens",
  5: "reasoningTokens",
};

const MODEL_CALL_USAGE_FIELDS: Readonly<Record<number, keyof CursorWireTokenUsage>> = {
  2: "inputTokens",
  3: "outputTokens",
  4: "cacheReadTokens",
  5: "cacheWriteTokens",
  6: "reasoningTokens",
};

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
    return new BinaryReader(data).bytes();
  } catch {
    return undefined;
  }
}

function decodeSingleStringField(bytes: Uint8Array, targetField: number): string | undefined {
  try {
    let result: string | undefined;
    const ok = readBoundedProtoFields(bytes, MAX_CURSOR_PROTO_FIELDS, "stop", (field, wire, reader) => {
      if (field === targetField && wire === WireType.LengthDelimited) {
        const raw = reader.bytes();
        if (raw.byteLength > MAX_EXTENSION_TEXT_BYTES) return "reject";
        result = utf8Decoder.decode(raw);
        return "handled";
      }
      return "skip";
    });
    return ok ? result : undefined;
  } catch {
    return undefined;
  }
}

function decodeModelCallCompleted(bytes: Uint8Array): { modelCallId?: string; usage: CursorWireTokenUsage } | undefined {
  try {
    let modelCallId: string | undefined;
    const usage: CursorWireTokenUsage = {};
    const ok = readBoundedProtoFields(bytes, MAX_CURSOR_PROTO_FIELDS, "stop", (field, wire, reader) => {
      if (field === 1 && wire === WireType.LengthDelimited) {
        const raw = reader.bytes();
        if (raw.byteLength <= 1024) modelCallId = utf8Decoder.decode(raw);
        return "handled";
      }
      const usageKey = wire === WireType.Varint ? MODEL_CALL_USAGE_FIELDS[field] : undefined;
      if (usageKey) {
        const value = nonNegativeSafeInt(reader.int64());
        if (value !== undefined) usage[usageKey] = value;
        return "handled";
      }
      return "skip";
    });
    return ok ? { ...(modelCallId ? { modelCallId } : {}), usage } : undefined;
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
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
    const value = delta[key];
    if (value !== undefined) next[key] = (next[key] ?? 0) + value;
  }
  return next;
}

/** Decode Cursor `TurnEndedUpdate` token fields (1..5) from preserved unknown fields. */
export function decodeTurnEndedUsage(turnEnded: TurnEndedUpdate): CursorWireTokenUsage | undefined {
  const unknown: readonly UnknownField[] | undefined = turnEnded.$unknown;
  if (!unknown || unknown.length === 0) return undefined;
  const usage: CursorWireTokenUsage = {};
  const limit = Math.min(unknown.length, MAX_CURSOR_PROTO_FIELDS);
  for (let i = 0; i < limit; i++) {
    const entry = unknown[i]!;
    if (entry.wireType !== WireType.Varint) continue;
    const key = TURN_ENDED_USAGE_FIELDS[entry.no];
    if (!key) continue;
    const value = readVarintInt64(entry.data);
    if (value !== undefined) usage[key] = value;
  }
  return hasAnyCursorWireTokenUsage(usage) ? usage : undefined;
}

/** Decode newer `InteractionUpdate` oneof variants (fields 24, 27, 28, 31) from `$unknown`. */
export function decodeInteractionUpdateExtension(
  update: InteractionUpdate,
): CursorInteractionUpdateExtension | undefined {
  const unknown: readonly UnknownField[] | undefined = update.$unknown;
  if (!unknown || unknown.length === 0) return undefined;
  const limit = Math.min(unknown.length, MAX_CURSOR_PROTO_FIELDS);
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
