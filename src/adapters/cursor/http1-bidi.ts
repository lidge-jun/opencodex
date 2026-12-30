import { create, toBinary } from "@bufbuild/protobuf";
import type { TranslatorBudget, TranslatorTransientReservation } from "../../lib/translator-budget";
import { readBoundedResponseBytes } from "../../lib/bounded-body";
import { withUpstreamHttpVersionValue } from "../../lib/upstream-http-version";
import { isPreConnectReachabilityError } from "../../lib/upstream-reachability";
import { BidiRequestIdSchema } from "./gen/agent_pb";
import { parseCursorUnaryConnectError } from "./error-details";
import { encodeConnectFrame } from "./framing";
import {
  cursorBidiAppendRequestSize,
  encodeCursorBidiAppendRequest,
  extractHttp1AppendPayload,
} from "./http1-bidi-codec";
import { fetchWithPhysicalSendReceipt } from "../../lib/executor-physical-send-receipt";

export { cursorBidiAppendRequestSize, encodeCursorBidiAppendRequest };

const CURSOR_RUN_SSE_PATH = "/agent.v1.AgentService/RunSSE";
const CURSOR_BIDI_APPEND_PATH = "/aiserver.v1.BidiService/BidiAppend";
const CURSOR_HTTP1_APPEND_TIMEOUT_MS = 30_000;
const CURSOR_HTTP1_APPEND_RESPONSE_MAX_BYTES = 64 * 1024;
const CURSOR_HTTP1_ERROR_BODY_MAX_BYTES = 16 * 1024;

export interface CursorHttp1BidiCallbacks {
  onCommitted(): void;
  onResponseHeaders?(headers: Headers): void;
  onData(chunk: Uint8Array): void;
  onEnd(): void;
  onError(error: Error): void;
  /** Receive errors follow previously delivered bytes; outbound failures remain immediate. */
  onReceiveError?(error: Error): void;
}

export interface CursorHttp1BidiOptions {
  baseUrl: string;
  token: string;
  clientVersion: string;
  sessionId: string;
  requestId: string;
  translatorBudget: TranslatorBudget;
  callbacks: CursorHttp1BidiCallbacks;
  fetch?: typeof globalThis.fetch;
  onRunDispatch?: () => void;
}

interface PendingAppend {
  payload: Uint8Array;
  seqno: bigint;
  rawBytesCharged: boolean;
  encodedReservation?: TranslatorTransientReservation;
}

function cursorHttp1Error(operation: "RunSSE" | "BidiAppend", status: number): Error {
  return new Error(`Cursor HTTP/1.1 ${operation} failed with HTTP ${status || "unknown"}`);
}

async function cursorHttp1ResponseError(
  operation: "RunSSE" | "BidiAppend",
  response: Response,
  signal?: AbortSignal,
): Promise<Error> {
  try {
    const body = await readBoundedResponseBytes(response, {
      maxBytes: CURSOR_HTTP1_ERROR_BODY_MAX_BYTES,
      signal,
    });
    if (!body.oversized) {
      const connectErr = parseCursorUnaryConnectError(body.bytes);
      if (connectErr) return connectErr;
    }
  } catch {
    void response.body?.cancel().catch(() => undefined);
  }
  return cursorHttp1Error(operation, response.status);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Bun accepts Uint8Array request bodies; TypeScript's DOM BodyInit omits that runtime shape. */
function bunFetchBody(bytes: Uint8Array): BodyInit {
  return bytes as unknown as BodyInit;
}

/**
 * Cursor's HTTP/1.1 compatibility bridge: a server-streaming RunSSE request carries
 * output, while each client message is posted separately through BidiAppend.
 */
export class CursorHttp1BidiConnection {
  private readonly abortController = new AbortController();
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly runSseReady: Promise<void>;
  private resolveRunSseReady!: () => void;
  private rejectRunSseReady!: (reason?: unknown) => void;
  private appendChain: Promise<void> = Promise.resolve();
  private pendingAppends = 0;
  private pendingHeartbeat?: () => Uint8Array;
  private decodeReservationBytes = 0;
  private wakePendingAppend?: () => void;
  private nextAppendSeqno = 0n;
  private committed = false;
  private paused = false;
  private resumeWaiters: Array<() => void> = [];
  private terminal = false;
  private closed = false;
  destroyed = false;

  constructor(private readonly options: CursorHttp1BidiOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.runSseReady = new Promise<void>((resolve, reject) => {
      this.resolveRunSseReady = resolve;
      this.rejectRunSseReady = reject;
    });
    void this.runSseReady.catch(() => undefined);
  }

  start(): void {
    void this.runSse().catch(error => {
      this.rejectRunSseReady(error);
      this.fail(asError(error), true);
    });
  }

  write(frameBytes: Uint8Array): boolean {
    if (this.closed || this.terminal) return false;
    try { return this.enqueueAppend(extractHttp1AppendPayload(frameBytes)); }
    catch (error) { this.fail(asError(error)); return false; }
  }

  /** Keep one deferred heartbeat intent, without retaining an uncharged payload. */
  writeHeartbeat(buildFrame: () => Uint8Array): void {
    if (this.closed || this.terminal) return;
    this.pendingHeartbeat = buildFrame;
    this.flushPendingHeartbeat();
  }

  flushPendingHeartbeat(): void {
    if (!this.pendingHeartbeat || this.closed || this.terminal || this.pendingAppends || this.decodeReservationBytes) return;
    try {
      const payload = extractHttp1AppendPayload(this.pendingHeartbeat());
      const encodedBytes = cursorBidiAppendRequestSize(payload.byteLength, this.options.requestId, this.nextAppendSeqno);
      const budget = this.options.translatorBudget;
      if (payload.byteLength + encodedBytes > budget.availableTurnBytes()) return;
      const reservation = budget.reserveTransient(encodedBytes, { kind: "request_copies" });
      this.pendingHeartbeat = undefined;
      this.enqueueAppend(payload, reservation);
    } catch (error) { this.fail(asError(error)); }
  }

  private enqueueAppend(payload: Uint8Array, encodedReservation?: TranslatorTransientReservation): boolean {
    try {
      this.options.translatorBudget.chargeRetained(payload.byteLength, { kind: "request_copies" });
    } catch (error) {
      encodedReservation?.release();
      this.fail(asError(error));
      return false;
    }

    const pending: PendingAppend = {
      payload,
      seqno: this.nextAppendSeqno++,
      rawBytesCharged: true,
      encodedReservation,
    };
    this.pendingAppends++;
    this.appendChain = this.appendChain
      .then(() => this.postAppend(pending))
      .catch(error => this.fail(asError(error)))
      .finally(() => {
        if (pending.rawBytesCharged) {
          pending.rawBytesCharged = false;
          this.options.translatorBudget.releaseRetained(pending.payload.byteLength, { kind: "request_copies" });
        }
        pending.encodedReservation?.release();
        this.pendingAppends--;
        this.flushPendingHeartbeat();
      });
    return true;
  }

  pause(): void {
    this.paused = true;
  }

  /** One serial decode owns the ceiling until the transport has charged the actual output. */
  setDecodeReservation(bytes: number): void {
    this.decodeReservationBytes = bytes;
    if (bytes === 0) {
      this.wakePendingAppend?.();
      this.flushPendingHeartbeat();
    }
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const resume of waiters) resume();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingHeartbeat = undefined;
    this.destroyed = true;
    this.resume();
    const reason = new DOMException("Cursor HTTP/1.1 connection closed", "AbortError");
    this.rejectRunSseReady(reason);
    this.abortController.abort(reason);
    queueMicrotask(() => this.finish());
  }

  destroy(): void {
    this.close();
  }

  private commonHeaders(contentType: string): Headers {
    return new Headers({
      "content-type": contentType,
      "connect-protocol-version": "1",
      authorization: `Bearer ${this.options.token}`,
      "x-ghost-mode": "true",
      "x-cursor-streaming": "true",
      "x-cursor-client-version": this.options.clientVersion,
      "x-cursor-client-type": "cli",
      "x-request-id": this.options.requestId,
      "x-session-id": this.options.sessionId,
    });
  }

  private requestUrl(path: string): string {
    const url = new URL(path, this.options.baseUrl);
    if (url.protocol !== "https:") {
      throw new Error("Cursor HTTP/1.1 transport requires an HTTPS base URL");
    }
    return url.toString();
  }

  private http1Init(url: string, init: RequestInit): RequestInit {
    return withUpstreamHttpVersionValue(url, init, "http1.1") ?? init;
  }

  private markCommitted(): void {
    if (this.committed) return;
    this.committed = true;
    this.options.callbacks.onCommitted();
  }

  private async runSse(): Promise<void> {
    const url = this.requestUrl(CURSOR_RUN_SSE_PATH);
    const requestId = toBinary(BidiRequestIdSchema, create(BidiRequestIdSchema, {
      requestId: this.options.requestId,
    }));
    const init = this.http1Init(url, {
      method: "POST",
      headers: this.commonHeaders("application/connect+proto"),
      body: bunFetchBody(encodeConnectFrame(requestId)),
      redirect: "manual",
      signal: this.abortController.signal,
    });
    const response = await (this.options.onRunDispatch
      ? fetchWithPhysicalSendReceipt(this.fetchImpl, url, init, this.options.onRunDispatch)
      : this.fetchImpl(url, init));
    if (response.status !== 200) {
      throw await cursorHttp1ResponseError("RunSSE", response, this.abortController.signal);
    }
    if (!response.body) throw new Error("Cursor HTTP/1.1 RunSSE returned no response body");
    this.options.callbacks.onResponseHeaders?.(response.headers);
    this.resolveRunSseReady();
    const reader = response.body.getReader();
    let readerSettled = false;
    const wakeForTerminal = () => { readerSettled = true; this.resume(); };
    void reader.closed.then(wakeForTerminal, wakeForTerminal);
    try {
      while (!this.closed && !this.terminal) {
        if (!readerSettled) await this.waitWhilePaused();
        if (this.closed || this.terminal) break;
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) this.options.callbacks.onData(value);
      }
      this.finish();
    } finally {
      try { reader.releaseLock(); } catch { /* a pending abort may still own it */ }
    }
  }

  private async postAppend(pending: PendingAppend): Promise<void> {
    if (this.closed || this.terminal) return;
    await this.runSseReady;
    if (this.closed || this.terminal) return;
    const encodedBytes = cursorBidiAppendRequestSize(
      pending.payload.byteLength,
      this.options.requestId,
      pending.seqno,
    );
    const signal = AbortSignal.any([this.abortController.signal, AbortSignal.timeout(CURSOR_HTTP1_APPEND_TIMEOUT_MS)]);
    const budget = this.options.translatorBudget;
    const available = budget.availableTurnBytes();
    const reservation = pending.encodedReservation ?? (encodedBytes > available && encodedBytes <= available + this.decodeReservationBytes
      ? await this.reserveAfterDecode(encodedBytes, signal)
      : budget.reserveTransient(encodedBytes, { kind: "request_copies" }));
    pending.encodedReservation = undefined;
    if (!reservation) return;
    try {
      if (this.closed || this.terminal) return;
      signal.throwIfAborted();
      const body = encodeCursorBidiAppendRequest(pending.payload, this.options.requestId, pending.seqno);
      pending.rawBytesCharged = false;
      this.options.translatorBudget.releaseRetained(pending.payload.byteLength, { kind: "request_copies" });
      const url = this.requestUrl(CURSOR_BIDI_APPEND_PATH);
      let response: Response;
      try {
        response = await this.fetchImpl(url, this.http1Init(url, {
          method: "POST",
          headers: this.commonHeaders("application/proto"),
          body: bunFetchBody(body),
          redirect: "manual",
          signal,
        }));
      } catch (error) {
        if (!isPreConnectReachabilityError(error)) this.markCommitted();
        throw error;
      }
      this.markCommitted();
      if (response.status !== 200) {
        throw await cursorHttp1ResponseError("BidiAppend", response, signal);
      }
      const result = await readBoundedResponseBytes(response, {
        maxBytes: CURSOR_HTTP1_APPEND_RESPONSE_MAX_BYTES,
        signal,
      });
      if (result.oversized) throw new Error("Cursor HTTP/1.1 BidiAppend response exceeds 64 KiB");
    } finally {
      reservation.release();
    }
  }

  private reserveAfterDecode(bytes: number, signal: AbortSignal): Promise<TranslatorTransientReservation | undefined> {
    return new Promise(resolve => {
      const wake = () => {
        this.wakePendingAppend = undefined;
        signal.removeEventListener("abort", wake);
        if (this.closed || this.terminal) return resolve(undefined);
        try {
          signal.throwIfAborted();
          resolve(this.options.translatorBudget.reserveTransient(bytes, { kind: "request_copies" }));
        } catch (error) {
          this.fail(asError(error));
          resolve(undefined);
        }
      };
      this.wakePendingAppend = wake;
      signal.addEventListener("abort", wake, { once: true });
      if (signal.aborted) wake();
    });
  }

  private waitWhilePaused(): Promise<void> {
    if (!this.paused) return Promise.resolve();
    return new Promise(resolve => this.resumeWaiters.push(resolve));
  }

  private fail(error: Error, fromReceive = false): void {
    if (this.terminal) return;
    this.terminal = true;
    this.pendingHeartbeat = undefined;
    this.destroyed = true;
    this.resume();
    this.rejectRunSseReady(error);
    if (!this.abortController.signal.aborted) this.abortController.abort(error);
    if (fromReceive && this.options.callbacks.onReceiveError) this.options.callbacks.onReceiveError(error);
    else this.options.callbacks.onError(error);
  }

  private finish(): void {
    if (this.terminal) return;
    this.terminal = true;
    this.pendingHeartbeat = undefined;
    this.destroyed = true;
    this.wakePendingAppend?.();
    this.resume();
    this.options.callbacks.onEnd();
  }
}
