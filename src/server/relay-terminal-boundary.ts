/**
 * Client-facing SSE boundary for a passthrough body. It admits bytes through the first
 * terminal and turns a later read failure into one synthetic tail.
 */
import {
  BoundedSseFrameBuffer,
  EMPTY_BYTES,
  joinSseFrameBytes,
  SseFrameCountLimitError,
} from "./sse-frame-buffer";
import { sseDataPayload } from "./sse-payload-rewrite";
import {
  isUntypedBareUpstreamError,
  reduceBareUpstreamEvidence,
  type BareUpstreamError,
  type BareUpstreamEvidence,
} from "./bare-upstream-error";
import {
  asJsonRecord,
  cyberPolicyTerminalError,
  parseSsePayload,
  isPolicyRewriteType,
  codexSafetyBufferingBlockAction,
  stripCodexSafetyBufferingField,
  rewritePolicyTerminalBlock,
  policyFailurePayload,
  terminalStatusFromParsed,
} from "./relay-sse-policy";
import {
  MAX_INSPECTION_SSE_FRAME_BYTES,
} from "./relay-inspector";
import type { CodexSafetyBufferingFilterOptions } from "./relay";

export type SseTerminalOutputBoundary = {
  feed(chunk: Uint8Array): Uint8Array;
  finish(): Uint8Array;
  terminalSeen(): boolean;
  doneSeen(): boolean;
  upstreamError(): string | undefined;
  upstreamRefusalCode(): string | undefined;
  upstreamErrorType(): string | undefined;
  upstreamErrorCode(): string | undefined;
  /** The winning bare verdict, already reduced; every synthetic tail is framed from it. */
  upstreamVerdict(): BareUpstreamError | undefined;
  /**
   * The winning bare verdict carries a provider status (recognized class, explicit refusal, or a
   * stated wrapper status), so a synthetic tail carries it instead of the read failure that
   * followed. A verdict without one keeps the transport failure.
   */
  recognizedBareError(): boolean;
  dispose(): void;
};

export class SseAggregateLimitError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`upstream SSE transcript exceeded ${maxBytes} bytes`);
    this.name = "SseAggregateLimitError";
    this.maxBytes = maxBytes;
  }
}

export type SseTerminalOutputBoundaryOptions = CodexSafetyBufferingFilterOptions & {
  /** Optional raw bytes admitted before the first terminal; omitted keeps streaming behavior. */
  maxInputBytes?: number;
  /** Optional client-facing bytes emitted through the first terminal. */
  maxOutputBytes?: number;
  /** Optional aggregate frame count through the first terminal. */
  maxFrames?: number;
  /** Per-request outbound mask, applied to upstream copy before the boundary bounds it. */
  maskCredential?: (text: string) => string;
  /**
   * Redaction for a typed bare `error` frame this boundary forwards, applied after the frame's
   * verdict is reduced from the original so every relay classifies the provider's own words.
   */
  redactForwardedEvidence?: (block: string) => string;
};

/**
 * Frame-aware client output boundary shared by both native Responses relays.
 * It buffers only the current incomplete SSE block under the same hard byte
 * cap as inspection, forwards complete blocks through the first Responses
 * terminal, and drops every later block/byte. A premature [DONE] is held until
 * a terminal arrives so clean EOF can synthesize one terminal and one sentinel.
 */
export function createSseTerminalOutputBoundary(
  options?: SseTerminalOutputBoundaryOptions,
): SseTerminalOutputBoundary {
  const dropSafetyBuffering = options?.dropCodexSafetyBuffering === true;
  const maxInputBytes = options?.maxInputBytes;
  const maxOutputBytes = options?.maxOutputBytes;
  const maxFrames = options?.maxFrames;
  if (maxInputBytes !== undefined && (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0)) {
    throw new RangeError("maxInputBytes must be a positive safe integer");
  }
  if (maxOutputBytes !== undefined && (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0)) {
    throw new RangeError("maxOutputBytes must be a positive safe integer");
  }
  if (maxFrames !== undefined && (!Number.isSafeInteger(maxFrames) || maxFrames <= 0)) {
    throw new RangeError("maxFrames must be a positive safe integer");
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const framer = new BoundedSseFrameBuffer(MAX_INSPECTION_SSE_FRAME_BYTES);
  let terminal = false;
  let done = false;
  let pendingDone: { block: Uint8Array; delimiter: Uint8Array } | null = null;
  // One sentinel per turn: a [DONE] repeated after the terminal is dropped.
  let doneEmitted = false;
  let disposed = false;
  let upstreamError: string | undefined;
  let upstreamRefusalCode: string | undefined;
  let upstreamErrorType: string | undefined;
  let upstreamErrorCode: string | undefined;
  let bareEvidence: BareUpstreamEvidence | undefined;
  let inputBytes = 0;
  let outputBytes = 0;
  let framesSeen = 0;

  const processFrames = (
    frames: ReturnType<BoundedSseFrameBuffer["feed"]>,
  ): Uint8Array => {
    if (disposed || terminal || frames.length === 0) return EMPTY_BYTES;
    const completedFrames = frames.reduce((count, frame) => count + (frame.continuation ? 0 : 1), 0);
    if (maxFrames !== undefined && completedFrames > maxFrames - framesSeen) {
      throw new SseFrameCountLimitError(maxFrames);
    }
    framesSeen += completedFrames;
    const output: Uint8Array[] = [];
    const appendOutput = (...parts: Uint8Array[]): void => {
      for (const part of parts) {
        if (maxOutputBytes !== undefined && part.byteLength > maxOutputBytes - outputBytes) {
          throw new SseAggregateLimitError(maxOutputBytes);
        }
        outputBytes += part.byteLength;
        output.push(part);
      }
    };
    let responsesTerminal = false;
    for (const frame of frames) {
      const payload = sseDataPayload(decoder.decode(frame.block));
      const isDone = payload === "[DONE]";
      if (responsesTerminal && !isDone) continue;
      const parsed = payload === null ? undefined : parseSsePayload(payload);
      // Observe on the client reader itself: a tee inspection branch may lag
      // behind EOF, so its log context cannot determine the outgoing terminal.
      const evidence = reduceBareUpstreamEvidence(bareEvidence, parsed, options?.maskCredential);
      const replay = evidence !== bareEvidence ? evidence?.verdict.replayProjection : undefined;
      if (evidence !== undefined && evidence !== bareEvidence) {
        bareEvidence = evidence;
        upstreamError = evidence.verdict.message;
        upstreamRefusalCode = evidence.verdict.refusalCode;
        upstreamErrorType = evidence.verdict.errorType;
        upstreamErrorCode = evidence.verdict.errorCode;
      }
      const safetyBuffering = dropSafetyBuffering && parsed !== undefined
        ? codexSafetyBufferingBlockAction(parsed) : "keep";
      if (safetyBuffering === "drop") continue;
      // An untyped policy envelope that loses to earlier typed evidence is not the turn's verdict.
      const typedBareSeen = bareEvidence?.typed === true;
      const policyError = parsed !== undefined && isPolicyRewriteType(parsed, typedBareSeen)
        ? cyberPolicyTerminalError(parsed)
        : undefined;
      const terminalPayload = replay
        ? JSON.stringify({ type: "response.failed", response: { status: "failed", ...replay.fields } })
        : policyError ? policyFailurePayload(policyError, parsed, options?.maskCredential) : undefined;
      // An untyped envelope is evidence, not a Responses event: the client receives the terminal it
      // decides (as the WebSocket bridge already does), never the provider's raw diagnostic frame.
      // Its verdict was reduced above; a winning refusal is emitted as a terminal.
      if (terminalPayload === undefined && parsed !== undefined && isUntypedBareUpstreamError(parsed)) continue;
      let outboundBlock = terminalPayload !== undefined
        // A replay veto or untyped refusal gets a fresh block so upstream diagnostics in extension
        // lines cannot accompany the public error. A typed policy frame keeps its guarded lines.
        ? encoder.encode(replay || (parsed !== undefined && isUntypedBareUpstreamError(parsed))
          ? `event: response.failed\ndata: ${terminalPayload}`
          // A typed source keeps its own lines, so they pass the same redaction as a forwarded frame.
          : (options?.redactForwardedEvidence ?? ((block: string) => block))(rewritePolicyTerminalBlock(decoder.decode(frame.block), terminalPayload)))
        : options?.redactForwardedEvidence !== undefined && asJsonRecord(parsed)?.type === "error"
          ? encoder.encode(options.redactForwardedEvidence(decoder.decode(frame.block)))
          : frame.block;
      if (safetyBuffering === "strip") {
        outboundBlock = encoder.encode(stripCodexSafetyBufferingField(
          decoder.decode(outboundBlock),
          terminalPayload !== undefined ? parseSsePayload(terminalPayload) : parsed,
        ));
      }
      if (isDone) {
        done = true;
        // The sentinel is protocol: a [DONE] block carrying extra upstream lines (comments, fields)
        // is emitted as the bare sentinel, so nothing provider-written rides along with it.
        if (!/^data:[ \t]*\[DONE\][ \t]*$/.test(decoder.decode(outboundBlock).trim())) outboundBlock = encoder.encode("data: [DONE]");
        if (responsesTerminal) {
          if (!doneEmitted) appendOutput(outboundBlock, frame.delimiter);
          doneEmitted = true;
        } else if (!pendingDone) {
          // Do not expose a sentinel before a Responses terminal. If EOF
          // follows, the synthetic incomplete path owns the one sentinel;
          // if a terminal arrives later, this pending frame is emitted then.
          pendingDone = { block: outboundBlock, delimiter: frame.delimiter };
        }
        continue;
      }
      // Preserve every frame through the first Responses terminal. Every
      // later non-DONE frame is dropped.
      if (!responsesTerminal) appendOutput(outboundBlock, frame.delimiter);
      // An emitted failure ends the turn at this frame.
      if (!responsesTerminal && payload && (terminalPayload !== undefined || terminalStatusFromParsed(parsed, typedBareSeen))) {
        responsesTerminal = true;
        if (pendingDone) {
          appendOutput(pendingDone.block, pendingDone.delimiter);
          pendingDone = null;
          doneEmitted = true;
        }
      }
    }
    if (responsesTerminal) {
      terminal = true;
      framer.dispose();
    }
    return joinSseFrameBytes(output);
  };

  return {
    feed(chunk) {
      if (disposed || terminal) return EMPTY_BYTES;
      if (maxInputBytes === undefined) return processFrames(framer.feed(chunk));
      // A fetch implementation may hand us one multi-megabyte chunk containing thousands of
      // complete frames. Slice BEFORE framing so neither the frame array nor the final join can be
      // allocated past the explicit transcript budget. Once a valid terminal appears, trailing
      // bytes in the same network chunk retain the ordinary terminal-authoritative behavior.
      const slices: Uint8Array[] = [];
      for (let offset = 0; offset < chunk.byteLength && !terminal;) {
        const remaining = maxInputBytes - inputBytes;
        if (remaining <= 0) throw new SseAggregateLimitError(maxInputBytes);
        const length = Math.min(64 * 1024, remaining, chunk.byteLength - offset);
        const slice = chunk.subarray(offset, offset + length);
        inputBytes += slice.byteLength;
        offset += length;
        const processed = processFrames(framer.feed(slice));
        if (processed.byteLength > 0) slices.push(processed);
        if (!terminal && offset < chunk.byteLength && inputBytes >= maxInputBytes) {
          throw new SseAggregateLimitError(maxInputBytes);
        }
      }
      return joinSseFrameBytes(slices);
    },
    finish() {
      if (disposed || terminal) return EMPTY_BYTES;
      const tail = framer.finish();
      if (tail.byteLength === 0) return EMPTY_BYTES;
      // EOF may cut off the final SSE block before its blank-line delimiter.
      // Feed it through the exact same parser/rewrite/terminal path as a
      // complete frame, using a synthetic delimiter so the client receives a
      // dispatchable event rather than an unterminated tail.
      const tailText = decoder.decode(tail);
      const delimiter = encoder.encode(tailText.includes("\r\n") ? "\r\n\r\n" : "\n\n");
      return processFrames([{ block: tail, delimiter }]);
    },
    terminalSeen: () => terminal,
    doneSeen: () => done,
    upstreamError: () => upstreamError,
    upstreamRefusalCode: () => upstreamRefusalCode,
    upstreamErrorType: () => upstreamErrorType,
    upstreamErrorCode: () => upstreamErrorCode,
    upstreamVerdict: () => bareEvidence?.verdict,
    recognizedBareError: () => bareEvidence?.verdict.httpStatus !== undefined,
    dispose() {
      if (disposed) return;
      disposed = true;
      pendingDone = null;
      framer.dispose();
    },
  };
}
