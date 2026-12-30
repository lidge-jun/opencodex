import { randomUUID } from "node:crypto";
import type { ResponsesItemIdRepairConfig } from "../types";
import { relaySseWithPayloadRewrite, type SsePayloadRewrite } from "./sse-payload-rewrite";
import type { TranslatorBudget } from "../lib/translator-budget";

type RepairableItemType = "message" | "reasoning";

interface ResponsesItemIdRepairState {
  readonly repairMissingTerminalIds: boolean;
  readonly repairInvalidIds: boolean;
  readonly placeholders: Record<RepairableItemType, ReadonlySet<string>>;
  readonly outputIds: Record<RepairableItemType, Map<number, string>>;
  /** JSON [outputIndex, rawId] -> canonical id, for exact item_id rewrites on part/delta events. */
  readonly rawIds: Map<string, string>;
  readonly scope: string;
  readonly budget?: TranslatorBudget;
}

const REPAIRABLE_PREFIXES: Record<RepairableItemType, string> = {
  message: "msg_",
  reasoning: "rs_",
};

const ITEM_ID_EVENT_TYPES: Readonly<Record<string, RepairableItemType>> = {
  "response.content_part.added": "message",
  "response.content_part.done": "message",
  "response.output_text.annotation.added": "message",
  "response.output_text.delta": "message",
  "response.output_text.done": "message",
  "response.refusal.delta": "message",
  "response.refusal.done": "message",
  "response.reasoning_summary_part.added": "reasoning",
  "response.reasoning_summary_part.done": "reasoning",
  "response.reasoning_summary_text.delta": "reasoning",
  "response.reasoning_summary_text.done": "reasoning",
  "response.reasoning_text.delta": "reasoning",
  "response.reasoning_text.done": "reasoning",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asOutputIndex(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function repairableItemType(item: Record<string, unknown>): RepairableItemType | null {
  return item.type === "message" || item.type === "reasoning" ? item.type : null;
}

function mintCanonicalId(type: RepairableItemType, scope: string, outputIndex: number): string {
  return `${REPAIRABLE_PREFIXES[type]}ocx_${scope}_${outputIndex}`;
}

function createRepairState(config: ResponsesItemIdRepairConfig, budget?: TranslatorBudget): ResponsesItemIdRepairState {
  const state = {
    repairMissingTerminalIds: config.repairMissingTerminalIds === true,
    repairInvalidIds: config.repairInvalidIds === true,
    placeholders: {
      message: new Set(config.message ?? []),
      reasoning: new Set(config.reasoning ?? []),
    },
    outputIds: {
      message: new Map<number, string>(),
      reasoning: new Map<number, string>(),
    },
    rawIds: new Map<string, string>(),
    scope: randomUUID().replace(/-/g, ""),
    budget,
  };
  budget?.chargeRetained(new TextEncoder().encode(JSON.stringify({
    message: [...state.placeholders.message],
    reasoning: [...state.placeholders.reasoning],
    scope: state.scope,
  })).byteLength, { kind: "item_ids" });
  return state;
}

function rememberMappedId(
  state: ResponsesItemIdRepairState,
  outputIndex: number,
  item: Record<string, unknown>,
): string | null {
  const type = repairableItemType(item);
  if (!type) return null;
  const existing = state.outputIds[type].get(outputIndex);
  if (existing) return existing;
  const rawId = typeof item.id === "string" ? item.id : undefined;
  if (!rawId) return null;
  const mapped = state.placeholders[type].has(rawId)
    ? mintCanonicalId(type, state.scope, outputIndex)
    : state.repairInvalidIds && !rawId.startsWith(REPAIRABLE_PREFIXES[type])
      // An existing id without the canonical msg_/rs_ prefix (bare UUIDs from
      // DeepSeek's Responses route) leaves Codex stuck on Thinking (#938).
      ? mintCanonicalId(type, state.scope, outputIndex)
      : state.repairMissingTerminalIds
        ? rawId
        : null;
  if (!mapped) return null;
  state.budget?.chargeRetained(new TextEncoder().encode(JSON.stringify([outputIndex, rawId, mapped])).byteLength, { kind: "item_ids" });
  state.outputIds[type].set(outputIndex, mapped);
  // Keyed by (index, rawId): an upstream that reuses one placeholder id across
  // several items must not collapse them into the last item's canonical id.
  if (rawId !== mapped) state.rawIds.set(JSON.stringify([outputIndex, rawId]), mapped);
  return mapped;
}

function rewriteOutputItem(
  state: ResponsesItemIdRepairState,
  outputIndex: number,
  item: Record<string, unknown>,
): { item: Record<string, unknown>; changed: boolean } {
  const mapped = rememberMappedId(state, outputIndex, item);
  if (!mapped) return { item, changed: false };
  const currentId = typeof item.id === "string" ? item.id : undefined;
  if (currentId === mapped) return { item, changed: false };
  if (currentId === undefined && !state.repairMissingTerminalIds) return { item, changed: false };
  return { item: { ...item, id: mapped }, changed: true };
}

function rewriteItemIdField(
  state: ResponsesItemIdRepairState,
  event: Record<string, unknown>,
  outputIndex: number,
): { event: Record<string, unknown>; changed: boolean } {
  const eventType = typeof event.type === "string" ? ITEM_ID_EVENT_TYPES[event.type] : undefined;
  if (!eventType) return { event, changed: false };
  const currentId = typeof event.item_id === "string" ? event.item_id : undefined;
  if (currentId !== undefined) {
    const mapped = state.rawIds.get(JSON.stringify([outputIndex, currentId]));
    if (!mapped || currentId === mapped) return { event, changed: false };
    return { event: { ...event, item_id: mapped }, changed: true };
  }
  if (!state.repairMissingTerminalIds) return { event, changed: false };
  const mapped = state.outputIds[eventType].get(outputIndex);
  if (!mapped) return { event, changed: false };
  return { event: { ...event, item_id: mapped }, changed: true };
}

function rewriteResponseSnapshot(
  state: ResponsesItemIdRepairState,
  response: Record<string, unknown>,
): { response: Record<string, unknown>; changed: boolean } {
  if (!Array.isArray(response.output)) return { response, changed: false };
  let changed = false;
  const output = response.output.map((item, outputIndex) => {
    if (!isPlainObject(item)) return item;
    const rewritten = rewriteOutputItem(state, outputIndex, item);
    changed = changed || rewritten.changed;
    return rewritten.item;
  });
  return changed ? { response: { ...response, output }, changed: true } : { response, changed: false };
}

function repairEventPayload(
  payload: string,
  state: ResponsesItemIdRepairState,
): string {
  let event: unknown;
  try {
    event = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (!isPlainObject(event)) return payload;

  let changed = false;
  let nextEvent = event;
  const outputIndex = asOutputIndex(event.output_index);
  if (outputIndex !== null && isPlainObject(event.item)) {
    const rewritten = rewriteOutputItem(state, outputIndex, event.item);
    if (rewritten.changed) {
      nextEvent = { ...nextEvent, item: rewritten.item };
      changed = true;
    }
  }
  if (outputIndex !== null) {
    const rewritten = rewriteItemIdField(state, nextEvent, outputIndex);
    if (rewritten.changed) {
      nextEvent = rewritten.event;
      changed = true;
    }
  }
  if (isPlainObject(event.response)) {
    const rewritten = rewriteResponseSnapshot(state, event.response);
    if (rewritten.changed) {
      nextEvent = { ...nextEvent, response: rewritten.response };
      changed = true;
    }
  }
  if (!changed) return payload;
  const rewritten = JSON.stringify(nextEvent);
  const bytes = new TextEncoder().encode(rewritten).byteLength;
  const reservation = state.budget?.reserveTransient(bytes, { kind: "item_ids" });
  reservation?.commitRetained();
  if (state.budget) queueMicrotask(() => state.budget?.releaseRetained(bytes, { kind: "item_ids" }));
  return rewritten;
}

// [Decision Log] - 목적과 의도: 일부 openai-responses 호환 게이트웨이가 재사용/누락하는 message·reasoning item id를
// downstream SSE에서만 선택적으로 보정해 Codex Desktop 카드 상관관계를 안정화한다.
/** Stateful payload rewrite for composition with other client-facing SSE transforms. */
export function createResponsesItemIdPayloadRewrite(
  config: ResponsesItemIdRepairConfig,
  budget?: TranslatorBudget,
): SsePayloadRewrite {
  const state = createRepairState(config, budget);
  return (payload) => repairEventPayload(payload, state);
}

export function relaySseWithResponsesItemIdRepair(
  body: ReadableStream<Uint8Array>,
  config: ResponsesItemIdRepairConfig,
  budget: TranslatorBudget,
): ReadableStream<Uint8Array> {
  return relaySseWithPayloadRewrite(body, createResponsesItemIdPayloadRewrite(config, budget), budget);
}

export function hasResponsesItemIdRepair(config: ResponsesItemIdRepairConfig | undefined): boolean {
  return config?.repairMissingTerminalIds === true
    || config?.repairInvalidIds === true
    || (config?.message?.length ?? 0) > 0
    || (config?.reasoning?.length ?? 0) > 0;
}

/** Client-facing id normalization for a WHOLE bounded-JSON Responses object. */
export function repairResponsesJsonItemIds(
  response: Record<string, unknown>,
  config: ResponsesItemIdRepairConfig,
  budget?: TranslatorBudget,
): Record<string, unknown> {
  const state = createRepairState(config, budget);
  const rewritten = rewriteResponseSnapshot(state, response);
  return rewritten.changed ? rewritten.response : response;
}
