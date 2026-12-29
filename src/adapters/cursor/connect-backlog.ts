/** Raw Connect frame backlog, zero-copy drain, and bounded async decompression for one Cursor turn. */
import {
  CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES, CURSOR_MAX_PENDING_FRAMES,
  CURSOR_TRANSPORT_MAX_BUFFERED_BYTES, TranslatorBudgetExceededError,
} from "../../lib/translator-budget";
import {
  CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES, connectFrameDecompressionLimit,
  connectFrameEncoding, decompressConnectFramePayload,
} from "./connect-decompress";
import { CursorFrameWork } from "./frame-work";
import { CONNECT_FRAME_HEADER_BYTES, ConnectFrameError, consumeConnectFrames } from "./framing";
import type { CursorStreamHost } from "./transport";

const BACKLOG_COMPACT_MIN_SAVINGS = 64 * 1024;

export interface ConnectFrameBacklogOptions {
  host: CursorStreamHost;
  frameAbort: AbortController;
  getContentEncoding: () => string | undefined;
  dispatchFrame: (flags: number, payload: Uint8Array) => Promise<void>;
  onError: (error: Error) => void;
}

export class ConnectFrameBacklog {
  private backlog = new Uint8Array();
  private backlogStart = 0;
  private backlogEnd = 0;
  private decompressedTurnBytes = 0;
  private backlogLeaseReleased = false;
  private readonly frameWork: CursorFrameWork;

  constructor(private readonly options: ConnectFrameBacklogOptions) {
    this.frameWork = new CursorFrameWork(err =>
      options.onError(err instanceof Error ? err : new Error(String(err))));
  }

  private appendBacklog(chunk: Uint8Array): void {
    const used = this.backlogEnd - this.backlogStart;
    let start = this.backlogStart;
    let end = this.backlogEnd;
    if (start > 0 && (start >= BACKLOG_COMPACT_MIN_SAVINGS || end + chunk.byteLength > this.backlog.byteLength)) {
      this.backlog = this.backlog.slice(start, end);
      start = 0;
      end = used;
    }
    if (end + chunk.byteLength > this.backlog.byteLength) {
      const capacity = Math.max(8192, this.backlog.byteLength * 2, end + chunk.byteLength);
      const next = new Uint8Array(Math.min(CURSOR_TRANSPORT_MAX_BUFFERED_BYTES, capacity));
      next.set(this.backlog.subarray(start, end), 0);
      this.backlog = next;
    }
    this.backlog.set(chunk, end);
    this.backlogStart = start;
    this.backlogEnd = end + chunk.byteLength;
  }

  releaseBacklogLease(): void {
    if (this.backlogLeaseReleased) return;
    this.backlogLeaseReleased = true;
    const leftover = this.backlogEnd - this.backlogStart;
    if (leftover > 0) this.options.host.releaseTransportBytes(leftover);
    this.backlog = new Uint8Array();
    this.backlogStart = 0;
    this.backlogEnd = 0;
  }

  private async handleCompressedFrame(
    frame: ReturnType<typeof consumeConnectFrames>["frames"][number],
    encoding: string,
  ): Promise<void> {
    const { host, frameAbort, dispatchFrame } = this.options;
    let payload: Uint8Array;
    try {
      if (frameAbort.signal.aborted) return;
      const frameCeiling = connectFrameDecompressionLimit(
        frame.payload.byteLength,
        CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES,
        CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES - this.decompressedTurnBytes,
      );
      const ceiling = Math.min(
        frameCeiling,
        host.translatorBudget.availableTurnBytes(),
        CURSOR_TRANSPORT_MAX_BUFFERED_BYTES - host.transportBufferedBytes,
      );
      const transportAllowance = host.transportBufferedBytes + ceiling;
      if (ceiling < 1) throw new TranslatorBudgetExceededError("cursor_transport", transportAllowance);
      host.reserveTransportBytes(ceiling);
      const bidi = host.http1Connection;
      bidi?.setDecodeReservation(ceiling);
      try {
        payload = await decompressConnectFramePayload(frame.payload, encoding, ceiling, frameAbort.signal);
      } catch (error) {
        if (ceiling < frameCeiling && error instanceof ConnectFrameError && error.code === "payload_too_large") {
          throw new TranslatorBudgetExceededError("cursor_transport", transportAllowance);
        }
        throw error;
      } finally {
        host.releaseTransportBytes(ceiling);
      }
      // Replace the ceiling with actual retained output in the same synchronous turn.
      if (frameAbort.signal.aborted) return;
      this.decompressedTurnBytes += payload.byteLength;
      host.reserveTransportBytes(payload.byteLength);
      bidi?.setDecodeReservation(0);
    } finally {
      host.pendingCompressedDecodes--;
    }
    try {
      host.updateTransportFlowControl();
      if (!frameAbort.signal.aborted) await dispatchFrame(frame.flags, payload);
    } finally {
      host.releaseTransportBytes(payload.byteLength);
    }
  }

  private async handleFrame(
    frame: ReturnType<typeof consumeConnectFrames>["frames"][number],
    encoding?: string,
  ): Promise<void> {
    const { frameAbort, dispatchFrame } = this.options;
    if (encoding !== undefined && encoding !== "identity") {
      await this.handleCompressedFrame(frame, encoding);
      return;
    }
    if (frameAbort.signal.aborted) return;
    const payload = encoding === undefined
      ? frame.payload
      : await decompressConnectFramePayload(
          frame.payload, encoding,
          connectFrameDecompressionLimit(
            frame.payload.byteLength, CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES,
            CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES - this.decompressedTurnBytes,
          ),
          frameAbort.signal,
        );
    if (!frameAbort.signal.aborted) {
      if (encoding === "identity") this.decompressedTurnBytes += payload.byteLength;
      await dispatchFrame(frame.flags, payload);
    }
  }

  private drainPendingFrames(): void {
    const { host, frameAbort, getContentEncoding, onError } = this.options;
    if (frameAbort.signal.aborted) return;
    const availableSlots = CURSOR_MAX_PENDING_FRAMES - host.pendingTransportFrames;
    const used = this.backlogEnd - this.backlogStart;
    if (availableSlots <= 0 || used === 0) {
      host.transportBacklogPartialOnly = used === 0;
      if (used === 0) this.frameWork.noCompleteFrameRemaining();
      host.updateTransportFlowControl();
      return;
    }
    const decoded = consumeConnectFrames(
      this.backlog.subarray(this.backlogStart, this.backlogEnd),
      CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES,
      availableSlots,
    );
    host.transportBacklogPartialOnly = decoded.frames.length < availableSlots;
    if (decoded.frames.length > 0) {
      this.backlogStart += decoded.consumedBytes;
      host.releaseTransportBytes(
        decoded.consumedBytes - decoded.frames.reduce((n, frame) => n + frame.payload.byteLength, 0),
      );
    }
    for (const frame of decoded.frames) {
      host.pendingTransportFrames += 1;
      const encoding = frame.compressed ? connectFrameEncoding(frame.payload, getContentEncoding()) : undefined;
      if (encoding !== undefined && encoding !== "identity") host.pendingCompressedDecodes++;
      host.updateTransportFlowControl();
      this.frameWork.frame(CONNECT_FRAME_HEADER_BYTES + frame.payload.byteLength, async () => {
        try { await this.handleFrame(frame, encoding); }
        catch (err) { onError(err instanceof Error ? err : new Error(String(err))); }
        finally {
          host.releaseTransportBytes(frame.payload.byteLength);
          host.pendingTransportFrames = Math.max(0, host.pendingTransportFrames - 1);
          host.updateTransportFlowControl();
          this.drainPendingFrames();
        }
      });
    }
    if (decoded.frames.length < availableSlots) this.frameWork.noCompleteFrameRemaining();
  }

  appendAndDrain(bytes: Uint8Array): void {
    let charged = false;
    let appended = false;
    try {
      this.options.host.reserveTransportBytes(bytes.byteLength);
      charged = true;
      this.appendBacklog(bytes);
      appended = true;
      this.drainPendingFrames();
    } catch (err) {
      if (charged && !appended) this.options.host.releaseTransportBytes(bytes.byteLength);
      this.options.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  afterReceivedFrames(run: () => void): void {
    if (this.options.frameAbort.signal.aborted) return;
    this.frameWork.afterReceived(this.backlogEnd - this.backlogStart, () => {
      if (!this.options.frameAbort.signal.aborted) run();
    });
    this.drainPendingFrames();
  }

  leftoverBytes(): number { return this.backlogEnd - this.backlogStart; }

  async drainToQuiescence(): Promise<void> {
    let previous: Promise<void>;
    do {
      previous = this.frameWork.current;
      await previous;
    } while (previous !== this.frameWork.current);
  }
}
