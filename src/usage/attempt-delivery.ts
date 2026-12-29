/** Counting what an attempt delivered, without recording what it said. */
import type { AttemptDeliverySummary } from "./telemetry-contract";
import { CLIENT_EXECUTED_CALL_TYPE_SET } from "../responses/client-tool-items";

export interface AttemptDeliveryTarget {
  deliverySummary?: AttemptDeliverySummary;
}

export interface RelayedEventObservation {
  semanticBytes?: number;
  sideEffect?: boolean;
  terminal?: boolean;
}

export interface AttemptDeliveryRecorder {
  noteAdapterEvent(): void;
  noteRelayedEvent(observation?: RelayedEventObservation): void;
  noteBufferedDelivery(body: Record<string, unknown>): void;
}

export function createAttemptDeliverySummary(): AttemptDeliverySummary {
  return { adapterEvents: 0, relayedEvents: 0, semanticBytes: 0, sideEffectEvents: 0, terminalEvents: 0 };
}

/** Saturating addition. */
function bump(current: number, by: number): number {
  if (!Number.isFinite(by) || by <= 0) return current;
  return Math.min(Number.MAX_SAFE_INTEGER, current + Math.floor(by));
}

const SEMANTIC_DELTA_EVENTS: ReadonlySet<string> = new Set([
  "response.output_text.delta",
  "response.reasoning_summary_text.delta",
  "response.reasoning_text.delta",
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
]);

const TERMINAL_EVENTS: ReadonlySet<string> = new Set([
  "response.completed",
  "response.incomplete",
  "response.failed",
]);

const SIDE_EFFECT_ITEM_TYPES: ReadonlySet<string> = new Set([
  ...CLIENT_EXECUTED_CALL_TYPE_SET,
  "web_search_call",
]);

/** What one relayed frame contributes, read from its type name alone. */
export function classifyRelayedResponseEvent(
  name: string,
  data: Record<string, unknown>,
): RelayedEventObservation {
  const observation: RelayedEventObservation = {};
  if (SEMANTIC_DELTA_EVENTS.has(name) && typeof data.delta === "string") {
    observation.semanticBytes = Buffer.byteLength(data.delta, "utf8");
  }
  if (name === "response.output_item.added") {
    const item = data.item;
    const type = item !== null && typeof item === "object"
      ? (item as Record<string, unknown>).type
      : undefined;
    if (typeof type === "string" && SIDE_EFFECT_ITEM_TYPES.has(type)) observation.sideEffect = true;
  }
  if (TERMINAL_EVENTS.has(name)) observation.terminal = true;
  return observation;
}

/** What one buffered response body delivered. */
function observeBufferedBody(body: Record<string, unknown>): { semanticBytes: number; sideEffects: number } {
  const output = Array.isArray(body.output) ? body.output : [];
  let semanticBytes = 0;
  let sideEffects = 0;
  for (const entry of output) {
    if (entry === null || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.type === "string" && SIDE_EFFECT_ITEM_TYPES.has(item.type)) sideEffects += 1;
    if (typeof item.arguments === "string") semanticBytes += Buffer.byteLength(item.arguments, "utf8");
    const content = Array.isArray(item.content) ? item.content : [];
    for (const part of content) {
      if (part === null || typeof part !== "object") continue;
      const text = (part as Record<string, unknown>).text;
      if (typeof text === "string") semanticBytes += Buffer.byteLength(text, "utf8");
    }
    const summary = Array.isArray(item.summary) ? item.summary : [];
    for (const part of summary) {
      if (part === null || typeof part !== "object") continue;
      const { type, text } = part as Record<string, unknown>;
      if (type === "summary_text" && typeof text === "string") semanticBytes += Buffer.byteLength(text, "utf8");
    }
  }
  return { semanticBytes, sideEffects };
}

const recordersByScope = new WeakMap<object, AttemptDeliveryRecorder>();

/** Bind a recorder to a request-scoped object. */
export function bindAttemptDeliveryRecorder(
  scope: object,
  currentAttempt: () => AttemptDeliveryTarget | undefined,
): AttemptDeliveryRecorder {
  const summaryFor = (): AttemptDeliverySummary | undefined => {
    const attempt = currentAttempt();
    if (!attempt) return undefined;
    return attempt.deliverySummary ??= createAttemptDeliverySummary();
  };
  const recorder: AttemptDeliveryRecorder = {
    noteAdapterEvent(): void {
      const summary = summaryFor();
      if (summary) summary.adapterEvents = bump(summary.adapterEvents, 1);
    },
    noteRelayedEvent(observation): void {
      const summary = summaryFor();
      if (!summary) return;
      summary.relayedEvents = bump(summary.relayedEvents, 1);
      if (observation?.semanticBytes) summary.semanticBytes = bump(summary.semanticBytes, observation.semanticBytes);
      if (observation?.sideEffect) summary.sideEffectEvents = bump(summary.sideEffectEvents, 1);
      if (observation?.terminal) summary.terminalEvents = bump(summary.terminalEvents, 1);
    },
    noteBufferedDelivery(body): void {
      const summary = summaryFor();
      if (!summary) return;
      const observed = observeBufferedBody(body);
      summary.relayedEvents = Math.max(summary.relayedEvents, summary.adapterEvents);
      summary.semanticBytes = bump(summary.semanticBytes, observed.semanticBytes);
      summary.sideEffectEvents = bump(summary.sideEffectEvents, observed.sideEffects);
      summary.terminalEvents = bump(summary.terminalEvents, 1);
    },
  };
  recordersByScope.set(scope, recorder);
  return recorder;
}

export function attemptDeliveryRecorder(scope: object | undefined): AttemptDeliveryRecorder | undefined {
  return scope ? recordersByScope.get(scope) : undefined;
}

/** A persisted summary is trusted only when all five counts are non-negative safe integers. */
export function normalizeAttemptDeliverySummary(value: unknown): AttemptDeliverySummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const counts = createAttemptDeliverySummary();
  for (const key of Object.keys(counts) as Array<keyof AttemptDeliverySummary>) {
    const count = raw[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
    counts[key] = count;
  }
  return counts;
}

/** A detached copy, so a snapshotted attempt cannot keep counting after it was finalized. */
export function cloneAttemptDeliverySummary(
  summary: AttemptDeliverySummary | undefined,
): AttemptDeliverySummary | undefined {
  return summary ? { ...summary } : undefined;
}
