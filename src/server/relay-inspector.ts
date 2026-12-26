/**
 * Shared SSE inspection state machine. consumeForInspection, the response-log
 * metadata path, and the eager relay all feed the same inspector.
 */
import type { ResponsesTerminalStatus } from "../bridge";
import {
  inspectResponseLogSsePayloadParsed,
  type RequestLogContext,
} from "./request-log";
import {
  EMPTY_BYTES,
  MAX_CLIENT_SSE_FRAME_BYTES,
  sseDelimiterLengthAt,
} from "./sse-frame-buffer";
import { sseDataPayload } from "./sse-payload-rewrite";
import { nativeResponseFingerprint } from "./responses/native-response-json";
import { nativeResponseOutput } from "./responses/native-response-output";
import {
  isUntypedBareUpstreamError,
} from "./bare-upstream-error";
import {
  cyberPolicyTerminalError,
  isPolicyRewriteType,
  createFirstOutputReporter,
  createTerminalStatusTracker,
} from "./relay-sse-policy";

export const MAX_INSPECTION_SSE_FRAME_BYTES = MAX_CLIENT_SSE_FRAME_BYTES;
export const MAX_COMPLETED_OUTPUT_ITEMS = 256;
export const MAX_COMPLETED_OUTPUT_ITEM_SOURCE_BYTES = 8 * 1024 * 1024;

export type InspectionCounters = {
  frameBufferHighWaterBytes: number;
  completedItemsMaxCount: number;
  frameCapOverflows: number;
  itemCapEvictions: number;
  postCancelDrainStops: number;
};

const inspectionCounters: InspectionCounters = {
  frameBufferHighWaterBytes: 0,
  completedItemsMaxCount: 0,
  frameCapOverflows: 0,
  itemCapEvictions: 0,
  postCancelDrainStops: 0,
};

export function getInspectionCounters(): InspectionCounters {
  return { ...inspectionCounters };
}

export function resetInspectionCountersForTest(): void {
  inspectionCounters.frameBufferHighWaterBytes = 0;
  inspectionCounters.completedItemsMaxCount = 0;
  inspectionCounters.frameCapOverflows = 0;
  inspectionCounters.itemCapEvictions = 0;
  inspectionCounters.postCancelDrainStops = 0;
}

export type SseInspector = {
  /** Feed one upstream chunk through the SSE scanning state machine. */
  feed(chunk: Uint8Array): void;
  /** Flush the decoder + trailing unterminated buffer (upstream cleanly done). */
  finish(): void;
  /** Drop every retained frame/item reference without parsing. Idempotent. */
  dispose(): void;
  /** True once a protocol terminal was detected and reported. */
  reported(): boolean;
  /** True once any protocol terminal was parsed, including metadata-only inspectors. */
  terminalSeen(): boolean;
};

export type SseInspectorHandlers = {
  onTerminal?: (status: ResponsesTerminalStatus, httpStatusOverride?: number) => void;
  logCtx?: RequestLogContext;
  /** Client-side reinspection leaves usage to the native raw-body observer. */
  collectUsage?: boolean | (() => boolean);
  onCompletedResponse?: (response: { id?: unknown; output?: unknown; status?: unknown }) => void;
  /** A reconstructed snapshot for any valid terminal kind; unlike persistence, includes failures. */
  onTerminalResponse?: (
    status: ResponsesTerminalStatus,
    response: { id?: unknown; output?: unknown; status?: unknown },
  ) => void;
  /**
   * Opt-in reconstruction policy for a caller that must materialize the whole terminal response.
   * Persistence inspectors omit this and retain their smaller historical caps/merge semantics.
   */
  terminalReconstruction?: {
    maxItems: number;
    maxSourceBytes: number;
    requireCompleteOutputIndices?: boolean;
    mergeSparseTerminalOutput?: boolean;
  };
  /**
   * Every parsed SSE payload, delivered BEFORE any onCompletedResponse derived from that same
   * payload. A caller that must decide on the whole turn -- not just its terminal snapshot --
   * needs to see the incremental events, because a stream can announce an item and then close
   * with an empty `output`.
   */
  onParsedPayload?: (payload: unknown) => void;
  /** Opt-in access to the original bounded frame before payload classification. */
  onFrame?: (frame: string) => void;
  /**
   * A complete data payload that did not parse as a JSON event, `[DONE]` included.
   *
   * An inspector that only hears about parsed events cannot tell "nothing has been emitted"
   * from "something was emitted that I could not read", and a replay decision needs that
   * difference: an unreadable payload is a payload the caller may already have seen.
   * The payload lets bounded collectors distinguish the valid `[DONE]` sentinel from malformed
   * JSON without adding a second SSE parser; existing observers may ignore the argument.
   */
  onOpaquePayload?: (payload: string | null) => void;
  onFirstOutput?: () => void;
  /**
   * Provider-scoped compatibility: persist the completed snapshot under the
   * first response id exposed to the client when an upstream changes ids
   * between `response.created` and `response.completed`.
   */
  pinCompletedResponseIdToFirstSeen?: boolean;
};

type CompletedOutputItem = { item: unknown; sourceBytes: number };

function outputBearingSseEvent(event: { type?: unknown; output_index?: unknown } | null): boolean {
  if (!event || typeof event.type !== "string") return false;
  if (Object.hasOwn(event, "output_index")) return true;
  return /^response\.(?:output_item|content_part|output_text|refusal|reasoning_[^.]+|function_call_arguments|custom_tool_call_input|image_generation_call|code_interpreter_call|file_search_call|web_search_call|computer_call|tool_search_call)\./
    .test(event.type);
}

export function noteInspectionPostCancelDrain(): void {
  inspectionCounters.postCancelDrainStops += 1;
}


/**
 * Per-chunk SSE inspection state machine shared by consumeForInspection,
 * consumeForResponseLogMetadata, and the eager bounded relay (relay-eager.ts).
 *
 * Extraction-fidelity invariants (devlog/_plan/260723_win_mem_safestream/020):
 * - logCtx SSE inspection is gated on !reported; in the metadata configuration
 *   (no onTerminal) `reported` stays permanently false, which reproduces the
 *   metadata consumer's unconditional inspection through the same gate.
 * - finish() skips the trailing-buffer scan once reported, while per-block
 *   onCompletedResponse continues firing after reported — an intentional
 *   asymmetry inherited from consumeForInspection.
 * - logCtx.transportPhase/terminalSource are mutated BEFORE onTerminal fires.
 * - Synthetic terminals (incomplete / failed-502) are the CALLER's decision:
 *   the caller owns `cancelled` state and reads `reported()` to decide.
 */
export function createSseInspector(handlers: SseInspectorHandlers): SseInspector {
  let decoder: TextDecoder | null = new TextDecoder();
  let reported = false;
  let sawTerminal = false;
  // A later completion after a provider verdict cannot become continuation state.
  let completionBlocked = false;
  const classifyTerminal = createTerminalStatusTracker();
  let disposed = false;
  let delimiterTail: Uint8Array = EMPTY_BYTES;
  let pendingLineFeed = false;
  let candidate: Uint8Array = EMPTY_BYTES;
  let candidateBytes = 0;
  let discardingOversizedFrame = false;
  const reportFirstOutput = createFirstOutputReporter(handlers.onFirstOutput);
  const reconstructionPolicy = handlers.terminalReconstruction;
  if (reconstructionPolicy
    && (!Number.isSafeInteger(reconstructionPolicy.maxItems) || reconstructionPolicy.maxItems <= 0
      || !Number.isSafeInteger(reconstructionPolicy.maxSourceBytes) || reconstructionPolicy.maxSourceBytes <= 0)) {
    throw new RangeError("terminal reconstruction limits must be positive safe integers");
  }
  const maxCompletedItems = reconstructionPolicy?.maxItems ?? MAX_COMPLETED_OUTPUT_ITEMS;
  const maxCompletedItemSourceBytes = reconstructionPolicy?.maxSourceBytes
    ?? MAX_COMPLETED_OUTPUT_ITEM_SOURCE_BYTES;
  // Allocate reconstruction state only for snapshot-capable inspectors.
  const completedItemsByOutputIndex = handlers.onCompletedResponse || handlers.onTerminalResponse
    ? new Map<number, CompletedOutputItem>()
    : null;
  let aggregateItemBytes = 0;
  let reconstructionTainted = false;
  const observedOutputIndices = reconstructionPolicy?.requireCompleteOutputIndices
    ? new Set<number>()
    : null;
  let firstResponseId: string | undefined;

  const clearFrameState = (): void => {
    delimiterTail = EMPTY_BYTES;
    pendingLineFeed = false;
    candidate = EMPTY_BYTES;
    candidateBytes = 0;
    discardingOversizedFrame = false;
  };

  const clearCompletedItems = (): void => {
    completedItemsByOutputIndex?.clear();
    observedOutputIndices?.clear();
    aggregateItemBytes = 0;
    reconstructionTainted = false;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    decoder = null;
    clearFrameState();
    clearCompletedItems();
    firstResponseId = undefined;
  };

  const ensureCandidateCapacity = (requiredBytes: number): void => {
    if (candidate.byteLength >= requiredBytes) return;
    let capacity = candidate.byteLength === 0
      ? Math.min(MAX_INSPECTION_SSE_FRAME_BYTES, Math.max(requiredBytes, 4096))
      : candidate.byteLength;
    while (capacity < requiredBytes) {
      capacity = Math.min(
        MAX_INSPECTION_SSE_FRAME_BYTES,
        Math.max(requiredBytes, capacity * 2),
      );
    }
    const grown = new Uint8Array(capacity);
    if (candidateBytes > 0) grown.set(candidate.subarray(0, candidateBytes));
    candidate = grown;
  };

  const takeCandidate = (): Uint8Array => {
    if (candidateBytes === 0) return EMPTY_BYTES;
    const frame = candidate.slice(0, candidateBytes);
    candidate = EMPTY_BYTES;
    candidateBytes = 0;
    return frame;
  };

  const retainCandidateSlice = (slice: Uint8Array): void => {
    if (slice.byteLength === 0 || discardingOversizedFrame) return;
    const nextBytes = candidateBytes + slice.byteLength;
    inspectionCounters.frameBufferHighWaterBytes = Math.max(
      inspectionCounters.frameBufferHighWaterBytes,
      Math.min(nextBytes, MAX_INSPECTION_SSE_FRAME_BYTES),
    );
    if (nextBytes > MAX_INSPECTION_SSE_FRAME_BYTES) {
      candidate = EMPTY_BYTES;
      candidateBytes = 0;
      discardingOversizedFrame = true;
      inspectionCounters.frameCapOverflows += 1;
      // The rejected frame may have carried an output item we will never see;
      // any later empty-output terminal must not synthesize a partial replay
      // from the surviving map entries (same taint rule as item eviction).
      reconstructionTainted = true;
      return;
    }
    ensureCandidateCapacity(nextBytes);
    candidate.set(slice, candidateBytes);
    candidateBytes = nextBytes;
  };

  const retainCompletedItem = (index: number, item: unknown, sourceBytes: number): void => {
    const previous = completedItemsByOutputIndex!.get(index);
    if (previous) {
      if (reconstructionPolicy?.mergeSparseTerminalOutput === true) {
        // Repeated identical done frames are harmless, but a later frame must never rewrite an
        // already-completed index. The strict buffered path treats that contradiction as taint.
        if (nativeResponseFingerprint(previous.item) !== nativeResponseFingerprint(item)) {
          reconstructionTainted = true;
        }
        return;
      }
      aggregateItemBytes -= previous.sourceBytes;
      completedItemsByOutputIndex!.delete(index);
    }
    if (sourceBytes > maxCompletedItemSourceBytes) {
      reconstructionTainted = true;
      inspectionCounters.itemCapEvictions += 1;
      return;
    }
    completedItemsByOutputIndex!.set(index, { item, sourceBytes });
    aggregateItemBytes += sourceBytes;
    while (completedItemsByOutputIndex!.size > maxCompletedItems
      || aggregateItemBytes > maxCompletedItemSourceBytes) {
      let highestIndex = -1;
      for (const retainedIndex of completedItemsByOutputIndex!.keys()) {
        if (retainedIndex > highestIndex) highestIndex = retainedIndex;
      }
      const evicted = completedItemsByOutputIndex!.get(highestIndex);
      if (!evicted) break;
      completedItemsByOutputIndex!.delete(highestIndex);
      aggregateItemBytes -= evicted.sourceBytes;
      reconstructionTainted = true;
      inspectionCounters.itemCapEvictions += 1;
    }
    inspectionCounters.completedItemsMaxCount = Math.max(
      inspectionCounters.completedItemsMaxCount,
      completedItemsByOutputIndex!.size,
    );
  };

  const scanPayload = (payload: string | null, sourceBytes: number): void => {
    if (!payload) return;
    let parsed: unknown | undefined;
    if (payload !== "[DONE]") {
      try {
        parsed = JSON.parse(payload);
      } catch {
        /* malformed SSE payloads remain best-effort/no-throw */
      }
    }
    if (!reported && handlers.logCtx) {
      const collectUsage = typeof handlers.collectUsage === "function" ? handlers.collectUsage() : handlers.collectUsage;
      inspectResponseLogSsePayloadParsed(handlers.logCtx, payload, parsed, collectUsage);
    }
    // Before any terminal handling: a consumer deciding on the whole turn must observe this
    // payload even when the terminal snapshot that follows no longer mentions it.
    if (handlers.onParsedPayload && parsed !== undefined) {
      try { handlers.onParsedPayload(parsed); } catch { /* inspection must never throw into the pump */ }
    }
    // The other half of the same observation. A payload that did not parse still reached the
    // caller, so a consumer deciding whether anything has been emitted has to hear about it.
    if (handlers.onOpaquePayload && parsed === undefined) {
      try { handlers.onOpaquePayload(payload); } catch { /* inspection must never throw into the pump */ }
    }
    reportFirstOutput.parsed(parsed);
    const status = classifyTerminal(parsed);
    type ParsedSseEvent = { type?: unknown; output_index?: unknown; item?: unknown; response?: unknown };
    const parsedEvent = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as ParsedSseEvent
      : null;
    if (observedOutputIndices && outputBearingSseEvent(parsedEvent)) {
      const outputIndex = parsedEvent?.output_index;
      if (Number.isInteger(outputIndex) && (outputIndex as number) >= 0
        && (outputIndex as number) < maxCompletedItems) {
        observedOutputIndices.add(outputIndex as number);
      } else {
        reconstructionTainted = true;
      }
    }
    let reconstructedTerminalResponse: { id?: unknown; output?: unknown; status?: unknown } | null = null;
    if (completedItemsByOutputIndex) {
      const responseRecord = parsedEvent
        && typeof parsedEvent.response === "object"
        && parsedEvent.response !== null
        && !Array.isArray(parsedEvent.response)
        ? parsedEvent.response as { id?: unknown; output?: unknown; status?: unknown }
        : null;
      if (handlers.pinCompletedResponseIdToFirstSeen
        && responseRecord
        && typeof responseRecord.id === "string") {
        firstResponseId ??= responseRecord.id;
      }
      const doneItem = parsedEvent?.type === "response.output_item.done" ? parsedEvent.item : undefined;
      if (parsedEvent
        && doneItem !== undefined
        && Number.isInteger(parsedEvent.output_index)
        && (parsedEvent.output_index as number) >= 0
        && (!observedOutputIndices || (parsedEvent.output_index as number) < maxCompletedItems)
        && typeof doneItem === "object"
        && doneItem !== null
        && !Array.isArray(doneItem)
        && typeof (doneItem as { type?: unknown }).type === "string") {
        retainCompletedItem(parsedEvent.output_index as number, doneItem, sourceBytes);
      }
      if (status && responseRecord) {
        reconstructedTerminalResponse = responseRecord;
        if (handlers.pinCompletedResponseIdToFirstSeen
          && firstResponseId !== undefined
          && reconstructedTerminalResponse.id !== firstResponseId) {
          reconstructedTerminalResponse = { ...reconstructedTerminalResponse, id: firstResponseId };
        }
        const explicitTerminalOutput = reconstructedTerminalResponse.output;
        const terminalOutput = Array.isArray(explicitTerminalOutput)
          ? explicitTerminalOutput
          : null;
        if (explicitTerminalOutput !== undefined && explicitTerminalOutput !== null && !terminalOutput) {
          reconstructionTainted = true;
        }
        if (terminalOutput && terminalOutput.length > maxCompletedItems) reconstructionTainted = true;
        const hasAuthoritativeOutput = terminalOutput !== null && terminalOutput.length > 0;
        if (reconstructionPolicy?.mergeSparseTerminalOutput === true) {
          if (terminalOutput?.some(item => !item || typeof item !== "object" || Array.isArray(item)
            || typeof (item as { type?: unknown }).type !== "string")) reconstructionTainted = true;
          let output: Record<string, unknown>[] = [];
          if (!reconstructionTainted) {
            try {
              output = nativeResponseOutput(
                new Map([...completedItemsByOutputIndex.entries()].map(([index, retained]) => [
                  index,
                  retained.item as Record<string, unknown>,
                ])),
                terminalOutput,
              );
            } catch {
              reconstructionTainted = true;
            }
          }
          if (output.length > maxCompletedItems) reconstructionTainted = true;
          for (const index of observedOutputIndices ?? []) {
            if (index >= output.length) reconstructionTainted = true;
          }
          reconstructedTerminalResponse = reconstructionTainted
            ? null
            : { ...reconstructedTerminalResponse, output };
        } else if (!hasAuthoritativeOutput && reconstructionTainted) {
          reconstructedTerminalResponse = null;
        } else if (!hasAuthoritativeOutput && completedItemsByOutputIndex.size > 0) {
          reconstructedTerminalResponse = {
            ...reconstructedTerminalResponse,
            output: [...completedItemsByOutputIndex.entries()]
              .sort(([left], [right]) => left - right)
              .map(([, retained]) => retained.item),
          };
        }
      }
    }
    const policyTerminal = status === "failed"
      && isPolicyRewriteType(parsed)
      && cyberPolicyTerminalError(parsed) !== undefined;
    // A first failed bare event has already ended the client stream, including a replay veto.
    // Later completion frames may still reach the raw inspection branch in the same chunk.
    if (!sawTerminal && status === "failed"
      && (policyTerminal || parsedEvent?.type === "response.completed" || parsedEvent?.type === "error" || isUntypedBareUpstreamError(parsed))) {
      completionBlocked = true;
    }
    if (status) sawTerminal = true;
    try {
      if (!reported && handlers.onTerminal && status) {
        reported = true;
        if (handlers.logCtx) {
          handlers.logCtx.transportPhase = "terminal_sse";
          handlers.logCtx.terminalSource = "upstream";
        }
        handlers.onTerminal(status, policyTerminal ? 400 : undefined);
      }
      if (status === "completed" && !completionBlocked && reconstructedTerminalResponse && handlers.onCompletedResponse) {
        handlers.onCompletedResponse(reconstructedTerminalResponse);
      }
      if (status && reconstructedTerminalResponse && handlers.onTerminalResponse) {
        handlers.onTerminalResponse(status, reconstructedTerminalResponse);
      }
    } finally {
      if (status) clearCompletedItems();
    }
  };

  const completeCandidate = (): void => {
    if (discardingOversizedFrame) {
      discardingOversizedFrame = false;
      return;
    }
    const sourceBytes = candidateBytes;
    const frame = takeCandidate();
    if (reported && !handlers.onCompletedResponse && !handlers.onTerminalResponse) return;
    const decoded = decoder!.decode(frame);
    try { handlers.onFrame?.(decoded); } catch { /* inspection must never throw into the pump */ }
    scanPayload(sseDataPayload(decoded), sourceBytes);
  };

  const scanChunk = (chunk: Uint8Array): void => {
    const previousTail = delimiterTail;
    delimiterTail = EMPTY_BYTES;
    const tailLength = previousTail.byteLength;
    const totalLength = tailLength + chunk.byteLength;
    const byteAt = (index: number): number => index < tailLength
      ? previousTail[index]!
      : chunk[index - tailLength]!;
    const retainRange = (start: number, end: number): void => {
      if (end <= start || discardingOversizedFrame) return;
      if (start < tailLength) {
        retainCandidateSlice(previousTail.subarray(start, Math.min(end, tailLength)));
      }
      if (end > tailLength) {
        retainCandidateSlice(chunk.subarray(Math.max(0, start - tailLength), end - tailLength));
      }
    };
    let index = pendingLineFeed && byteAt(0) === 10 ? 1 : 0;
    if (totalLength > 0) pendingLineFeed = false;
    let retainedThrough = index;
    while (index < totalLength) {
      const delimiterLength = sseDelimiterLengthAt(index, totalLength, byteAt);
      if (delimiterLength === undefined) break;
      if (delimiterLength > 0) {
        retainRange(retainedThrough, index);
        completeCandidate();
        index += delimiterLength;
        pendingLineFeed = index === totalLength && byteAt(index - 1) === 13;
        retainedThrough = index;
        continue;
      }
      index += 1;
    }
    retainRange(retainedThrough, index);
    if (index < totalLength) {
      delimiterTail = new Uint8Array(totalLength - index);
      for (let offset = 0; offset < delimiterTail.byteLength; offset += 1) {
        delimiterTail[offset] = byteAt(index + offset);
      }
    }
  };

  return {
    feed(chunk) {
      if (!disposed) scanChunk(chunk);
    },
    finish() {
      if (disposed) return;
      try {
        retainCandidateSlice(delimiterTail);
        delimiterTail = EMPTY_BYTES;
        if (!discardingOversizedFrame && candidateBytes > 0 && !reported) {
          const sourceBytes = candidateBytes;
          const decoded = decoder!.decode(takeCandidate());
          try { handlers.onFrame?.(decoded); } catch { /* inspection must never throw into the pump */ }
          scanPayload(decoded.trim() ? sseDataPayload(decoded) : null, sourceBytes);
        }
      } finally {
        clearFrameState();
        clearCompletedItems();
      }
    },
    dispose,
    reported: () => reported,
    terminalSeen: () => sawTerminal,
  };
}
