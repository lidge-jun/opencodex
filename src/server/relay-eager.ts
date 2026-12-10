/**
 * Eager bounded single-reader SSE relay (#314 mitigation, WP2).
 *
 * Replaces the tee()+background-inspection passthrough shape on runtimes where
 * the Bun#32111 async-pull cancel fix is present (src/lib/bun-stream-caps.ts):
 * ONE eager producer loop reads upstream, feeds every chunk through the shared
 * SSE inspector (terminal outcome, quota, request log, context cache), and
 * enqueues it into a byte-bounded client queue. When the queue is full the
 * producer pauses — no unbounded tee branch queue can build up behind a slow
 * client.
 *
 * Honesty caveats (audit M5): full leak relief additionally assumes the
 * runtime carries the Bun#29831 fetch receive-backpressure fix and that Bun's
 * native Response sink pull-paces a JS ReadableStream. Neither is provable in
 * bun:test (a JS reader always paces); both remain "awaiting Windows user
 * verification".
 *
 * #44 cancel semantics: after client cancel the relay keeps reading upstream in
 * DISCARD-DRAIN mode (inspection only) until a terminal is seen or the bounded
 * drain window (ms/bytes) expires — a genuinely reached terminal records as
 * completed/failed, never downgraded to cancel. Only when no terminal arrives
 * within bounds does onClientCancel fire. This bounds today's unbounded tee
 * drain; the tradeoff is that client-cancel log finalization may be delayed by
 * up to the drain window.
 */

import {
  adapterEofIncompleteFrame,
  type CodexSafetyBufferingFilterOptions,
  createSseTerminalOutputBoundary,
  doneFrame,
  failedTailFrame,
  MAX_INSPECTION_SSE_FRAME_BYTES,
  refusalFailedTailFrame,
  upstreamErrorTailFrame,
} from "./relay";
import {
  nextSseBlock,
  payloadRewriteAsBlockRewrite,
  replaceSseDataPayload,
  sseDataPayload,
  type SseBlockRewrite,
  type SsePayloadRewrite,
} from "./sse-payload-rewrite";
import type { TranslatorBudget } from "../lib/translator-budget";
import { maxSseFramesPerFeed, SseFrameCountLimitError } from "./sse-frame-buffer";
import type { BareUpstreamError } from "./bare-upstream-error";
import { carryPacedStream, isPacedStream, PACED_READ_AHEAD_BYTES } from "../lib/paced-stream";

export type EagerRelayHooks = {
  /** Feed one upstream chunk through SSE inspection (createSseInspector.feed). */
  inspectChunk: (chunk: Uint8Array) => void;
  /**
   * Optional inline client-facing payload rewrite, framed to complete SSE
   * blocks inside the single reader. This is what lets win32 rewrite traffic
   * (image_gen restore, item-id repair) use this relay instead of the
   * Bun#32111-unsafe tee()+JS-pull chain (#864).
   */
  rewritePayload?: SsePayloadRewrite;
  /**
   * Optional block-level rewrite (zero or more blocks out per upstream
   * block) for lifecycle event injection (#893). Takes precedence over
   * rewritePayload when both are set.
   */
  rewriteBlocks?: SseBlockRewrite;
  /** Flush inspection at upstream end (createSseInspector.finish). */
  finishInspection: () => void;
  /** Drop inspector-owned frame/item state during producer teardown. */
  disposeInspection?: () => void;
  /** True once inspection has reported a protocol terminal (inspector.reported). */
  sawTerminal: () => boolean;
  /** Record a synthetic terminal (caller decides incomplete vs failed-502). */
  onSynthetic: (kind: "incomplete" | "failed", reason?: "upstream_error") => void;
  /** Client cancelled and NO terminal arrived within the drain bounds. */
  onClientCancel: () => void;
  /** Exactly once, after the producer fully stops (unregisterTurn parity). */
  onDone: () => void;
};

export type EagerRelayOptions = {
  /** Caller cancellation, independent of the turn/shutdown controller. */
  clientGoneSignal?: AbortSignal;
  /** Bounded client queue in bytes; producer pauses above it. Default 8 MiB. */
  maxQueueBytes?: number;
  /** Transient-budget owner for the inline-rewrite frame buffer. */
  rewriteBudget?: TranslatorBudget;
  /** Post-cancel discard-drain wall-clock bound. Default 15 000 ms. */
  postCancelDrainMs?: number;
  /** Post-cancel discard-drain byte bound. Default 32 MiB. */
  postCancelDrainBytes?: number;
  /** Last known upstream failure to preserve when EOF would otherwise become adapter_eof. */
  upstreamError?: string;
  /** Optional client-facing hint policy; inspection retains original frames. */
  terminalBoundary?: CodexSafetyBufferingFilterOptions;
  /** Mask the selected outbound credential in synthetic failures. */
  maskCredential?: (text: string) => string;
  /** Redaction for forwarded typed error frames, applied after classification (see relay.ts). */
  redactForwardedEvidence?: (block: string) => string;
  /** Receives the exact payload of every synthesized bare-verdict tail (see relaySseWithFailedTail). */
  onSyntheticTail?: (payload: string, verdict?: BareUpstreamError) => void;
  /** Injectable clock for tests. */
  now?: () => number;
};

const DEFAULT_MAX_QUEUE_BYTES = 8 * 1024 * 1024;
const DEFAULT_DRAIN_MS = 15_000;
const DEFAULT_DRAIN_BYTES = 32 * 1024 * 1024;

/**
 * Relay `body` to the returned stream with eager bounded reading and inline
 * inspection. `upstream` is aborted on cancel-drain expiry and observed for
 * shutdown teardown (its abort wakes a paused producer and suppresses
 * synthetic terminals — audit M3).
 */
export function relaySseEagerBounded(
  body: ReadableStream<Uint8Array>,
  upstream: AbortController,
  hooks: EagerRelayHooks,
  opts?: EagerRelayOptions,
): ReadableStream<Uint8Array> {
  // A paced source (#8601) queues one chunk for its client instead of the default allowance.
  const maxQueueBytes = opts?.maxQueueBytes ?? (isPacedStream(body) ? PACED_READ_AHEAD_BYTES : DEFAULT_MAX_QUEUE_BYTES);
  const drainMs = opts?.postCancelDrainMs ?? DEFAULT_DRAIN_MS;
  const drainBytes = opts?.postCancelDrainBytes ?? DEFAULT_DRAIN_BYTES;
  const now = opts?.now ?? Date.now;
  const clientGoneSignal = opts?.clientGoneSignal;

  const reader = body.getReader();
  const terminalEncoder = new TextEncoder();
  const adapterEofFrame = adapterEofIncompleteFrame(terminalEncoder);
  const terminalSentinel = doneFrame(terminalEncoder);
  const terminalBoundary = createSseTerminalOutputBoundary({ ...opts?.terminalBoundary, maskCredential: opts?.maskCredential, redactForwardedEvidence: opts?.redactForwardedEvidence });
  const activeRewrite: SseBlockRewrite | undefined = hooks.rewriteBlocks
    ?? (hooks.rewritePayload ? payloadRewriteAsBlockRewrite(hooks.rewritePayload) : undefined);
  const encodeFailedTail = (error: unknown): Uint8Array | null => {
    try {
      return failedTailFrame(terminalEncoder, error, opts?.maskCredential);
    } catch {
      return null;
    }
  };
  /**
   * Same tail, except that a bare verdict the boundary already captured outranks the
   * read failure that followed it — the upstream stated the turn's outcome before the
   * socket did. A refusal and a recognized class keep their identity; an ordinary
   * error frame is the provider's own terminal and keeps the transport failure after
   * it, so a mid-stream reset still reads as `upstream_reset`.
   */
  const encodeTerminalTail = (error: unknown): Uint8Array | null => {
    const verdict = terminalBoundary.upstreamVerdict();
    const message = terminalBoundary.upstreamError();
    if (verdict === undefined || message === undefined
      || (verdict.refusalCode === undefined && !terminalBoundary.recognizedBareError())) {
      return encodeFailedTail(error);
    }
    try {
      return refusalFailedTailFrame(terminalEncoder, message, verdict.refusalCode,
        opts?.maskCredential, verdict.errorType, verdict.errorCode, verdict, opts?.onSyntheticTail);
    } catch {
      return null;
    }
  };
  const rewriteDecoder = activeRewrite ? new TextDecoder() : null;
  const rewriteEncoder = activeRewrite ? new TextEncoder() : null;
  const rewriteBudget = opts?.rewriteBudget;
  let frameBuffer = "";
  let frameBufferBytes = 0;
  /** Set when the rewrite itself (or its budget) failed, as opposed to the terminal boundary. */
  let rewriteFault = false;
  // A block whose delimiter ended in CR at the end of the buffer may still receive its LF in the
  // next fragment. Like the tee relay's pull stage, consume that late LF instead of treating it as
  // content, and forward it only when the block produced output.
  let pendingLineFeed = false;
  let pendingLineFeedVisible = false;
  // The boundary now receives one block per feed, so the rewrite stage applies the boundary's
  // per-chunk frame cap itself. Exceeding it is a framing failure, exactly as when the boundary
  // framed the whole chunk, never a rewrite failure.
  const maxFramesPerChunk = maxSseFramesPerFeed(MAX_INSPECTION_SSE_FRAME_BYTES);
  /**
   * Frame complete SSE blocks, rewrite each one and feed the result to the terminal boundary,
   * block by block like the tee path's pull relay. Once the boundary has seen a Responses
   * terminal, later blocks in the same chunk are dropped unrewritten: a rewrite that throws on
   * them cannot replace the terminal, and stateful rewrites never observe them.
   */
  const rewriteThroughBoundary = (value: Uint8Array): Uint8Array => {
    const out: Uint8Array[] = [];
    let fragment = rewriteDecoder!.decode(value, { stream: true });
    let lateLineFeed = false;
    if (pendingLineFeed && fragment.length > 0) {
      pendingLineFeed = false;
      if (fragment.startsWith("\n")) {
        fragment = fragment.slice(1);
        lateLineFeed = pendingLineFeedVisible;
      }
    }
    if (rewriteBudget) {
      const nextBytes = frameBufferBytes + rewriteEncoder!.encode(fragment).byteLength;
      let reservation: ReturnType<typeof rewriteBudget.reserveTransient>;
      try {
        reservation = rewriteBudget.reserveTransient(nextBytes, { kind: "live_transient" });
      } catch (error) {
        rewriteFault = true;
        throw error;
      }
      try {
        frameBuffer += fragment;
        reservation.commitRetained();
        rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" });
        frameBufferBytes = nextBytes;
      } catch (error) {
        reservation.release();
        rewriteFault = true;
        throw error;
      }
    } else {
      frameBuffer += fragment;
      frameBufferBytes += value.byteLength;
    }
    if (lateLineFeed && !terminalBoundary.terminalSeen()) out.push(terminalBoundary.feed(rewriteEncoder!.encode("\n")));
    let framesThisChunk = 0;
    for (;;) {
      if (terminalBoundary.terminalSeen()) {
        frameBuffer = "";
        break;
      }
      const next = nextSseBlock(frameBuffer);
      if (!next) break;
      if (++framesThisChunk > maxFramesPerChunk) {
        // Like the boundary's framer, discard what remains so no tail flush can deliver it.
        frameBuffer = "";
        throw new SseFrameCountLimitError(maxFramesPerChunk);
      }
      let outBlocks: readonly string[];
      try {
        outBlocks = activeRewrite!(next.block);
      } catch (error) {
        rewriteFault = true;
        throw error;
      }
      frameBuffer = next.rest;
      pendingLineFeed = next.delimiter.endsWith("\r") && frameBuffer.length === 0;
      pendingLineFeedVisible = outBlocks.length > 0;
      let rewritten = "";
      for (const outBlock of outBlocks) rewritten += outBlock + next.delimiter;
      if (rewritten.length > 0) out.push(terminalBoundary.feed(rewriteEncoder!.encode(rewritten)));
    }
    if (rewriteBudget) {
      const remaining = rewriteEncoder!.encode(frameBuffer).byteLength;
      rewriteBudget.releaseRetained(frameBufferBytes - remaining, { kind: "live_transient" });
      frameBufferBytes = remaining;
    } else {
      frameBufferBytes = rewriteEncoder!.encode(frameBuffer).byteLength;
    }
    return joinAllUint8Arrays(out);
  };
  /**
   * Flush any trailing partial block at upstream end (rewrite applied, matching the pull relay).
   * A tail after a terminal the boundary already saw is dropped unrewritten.
   */
  const flushRewriteTail = (): Uint8Array => {
    if (!activeRewrite) return new Uint8Array(0);
    // Decoder-flushed bytes logically follow everything already decoded.
    let tail = frameBuffer + rewriteDecoder!.decode();
    if (terminalBoundary.terminalSeen()) {
      tail = "";
    } else {
      const rewritten = activeRewrite(tail);
      // Multiple emitted blocks must stay separately framed (#893 review);
      // join places the delimiter only between blocks, never after the last.
      tail = rewritten.join(tail.includes("\r\n") ? "\r\n\r\n" : "\n\n");
    }
    frameBuffer = "";
    if (rewriteBudget && frameBufferBytes > 0) {
      rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" });
    }
    frameBufferBytes = 0;
    return rewriteEncoder!.encode(tail);
  };
  let queuedBytes = 0;
  let cancelled = false;
  let done = false;
  let drainedBytes = 0;
  let drainDeadline = Number.POSITIVE_INFINITY;
  // Pause gate: resolved by client pull, client cancel, or upstream abort so a
  // paused producer ALWAYS resumes (audit blocker 2 — no deadlock; onDone and
  // turn unregistration stay reachable, drainAndShutdown never hangs).
  let wake: (() => void) | null = null;
  const wakeUp = () => { const w = wake; wake = null; w?.(); };
  const paused = () => new Promise<void>(resolve => {
    wake = resolve;
    // A pull, cancel, or abort can win the tiny window between the loop's
    // predicate check and installing this resolver. Re-check every wake
    // predicate after installation so that an already-fired wake cannot leave
    // the producer parked forever.
    if (queuedBytes <= maxQueueBytes || cancelled || upstream.signal.aborted) {
      wakeUp();
    }
  });
  upstream.signal.addEventListener("abort", wakeUp, { once: true });

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let doneFired = false;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const fireDone = () => {
    if (doneFired) return;
    doneFired = true;
    clientGoneSignal?.removeEventListener("abort", markClientGone);
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    try { hooks.onDone(); } catch { /* lifecycle callbacks must not break teardown */ }
  };
  // A silent upstream after cancel would park the drain loop in reader.read();
  // the wall-clock bound must fire regardless, so cancel arms a hard timer that
  // aborts upstream at the deadline (the abort wakes the read).
  const armDrainTimer = () => {
    if (drainTimer) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      upstream.abort(new Error("post-cancel drain window expired"));
    }, drainMs);
    (drainTimer as { unref?: () => void }).unref?.();
  };

  const markClientGone = () => {
    if (cancelled || doneFired) return;
    cancelled = true;
    drainDeadline = now() + drainMs;
    armDrainTimer();
    wakeUp();
  };
  const canDeliver = () => {
    // A rejected fetch read can settle before every abort listener is dispatched.
    // Also re-check after error serialization, which can re-enter caller abort.
    if (clientGoneSignal?.aborted) markClientGone();
    return !cancelled && !upstream.signal.aborted;
  };

  const producer = async () => {
    let syntheticKind: "incomplete" | "failed" | null = null;
    let syntheticReason: "upstream_error" | undefined;
    let deliveryFallbackSent = false;
    let priorRewriteFailure = false;
    let priorRewriteError: unknown;
    // reader.read() is not intrinsically tied to the upstream AbortController
    // (a fetch body usually rejects on abort, but that coupling is the fetch
    // implementation's, not the stream's), so abort must break a parked read on
    // a silent upstream. Cancelling the reader does that: the pending read
    // settles and the loop observes the abort. This is deliberately NOT a
    // shared `Promise.race([reader.read(), aborted])` companion — racing every
    // read against one never-settled promise retains a reaction per chunk, and
    // that is the exact retention class relay.ts avoids at its own drain.
    const wakeParkedRead = () => { reader.cancel(upstream.signal.reason).catch(() => {}); };
    if (upstream.signal.aborted) wakeParkedRead();
    else upstream.signal.addEventListener("abort", wakeParkedRead, { once: true });
    try {
      for (;;) {
        const result = await reader.read();
        const { done: upstreamDone, value } = result;
        if (clientGoneSignal?.aborted) markClientGone();
        // A chunk that already settled is INSPECTED before abort is honored. A read
        // can settle with a real chunk in the same tick the signal fires (post-cancel
        // drain: the terminal frame arrives, then the drain timer aborts upstream).
        // Checking the signal first discarded that frame, so the terminal was never
        // recorded and the turn was accounted as a plain cancel.
        if (!upstreamDone && value !== undefined) hooks.inspectChunk(value);
        if (upstream.signal.aborted) break;
        if (upstreamDone) {
          hooks.finishInspection();
          // Rewrite before the terminal boundary, as the tee path composes them: a terminal the
          // boundary synthesizes is final client output, so no rewrite may project it again.
          let rewrittenTail: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
          let rewriteFailed = false;
          let rewriteError: unknown;
          if (activeRewrite) {
            try {
              rewrittenTail = flushRewriteTail();
            } catch (error) {
              rewriteFailed = true;
              rewriteError = error;
            }
          }
          const boundedTail = joinUint8Arrays(rewriteFailed ? new Uint8Array(0) : terminalBoundary.feed(rewrittenTail), terminalBoundary.finish());
          const clientTail = rewriteFailed ? new Uint8Array(0) : boundedTail;
          if (rewriteFailed) {
            const safeTail = encodeFailedTail(rewriteError);
            if (safeTail && canDeliver()) {
              if (!hooks.sawTerminal()) syntheticKind = "failed";
              queuedBytes += safeTail.byteLength;
              try { controllerRef?.enqueue(safeTail); } catch { /* client already torn down */ }
              try { controllerRef?.close(); } catch { /* client already gone */ }
            }
            break;
          }
          if (clientTail.byteLength > 0 && !cancelled) {
            queuedBytes += clientTail.byteLength;
            try { controllerRef?.enqueue(clientTail); } catch { /* client already gone */ }
          }
          if (terminalBoundary.terminalSeen()) {
            if (!terminalBoundary.doneSeen() && !cancelled) {
              queuedBytes += terminalSentinel.byteLength;
              try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
            }
          } else if (!hooks.sawTerminal() && canDeliver()) {
            // A clean 200 EOF without a Responses terminal must be visible to
            // Codex as one incomplete turn, followed by the normal sentinel.
            const upstreamError = terminalBoundary.upstreamError() ?? opts?.upstreamError;
            // A clean EOF is not a read failure: the winning verdict states the turn's outcome,
            // so the tail carries it exactly as the request row and account inspector do.
            const upstreamErrorFrame = upstreamError === undefined
              ? adapterEofFrame
              : upstreamErrorTailFrame(
                terminalEncoder,
                upstreamError,
                terminalBoundary.upstreamRefusalCode(),
                opts?.maskCredential,
                terminalBoundary.upstreamErrorType(),
                terminalBoundary.upstreamErrorCode(),
                terminalBoundary.upstreamVerdict(),
                opts?.onSyntheticTail,
              );
            queuedBytes += upstreamErrorFrame.byteLength + terminalSentinel.byteLength;
            try {
              controllerRef?.enqueue(upstreamErrorFrame);
              controllerRef?.enqueue(terminalSentinel);
            } catch { /* client already gone */ }
            syntheticKind = upstreamError === undefined ? "incomplete" : "failed";
            syntheticReason = upstreamError === undefined ? undefined : "upstream_error";
          }
          break;
        }
        if (cancelled) {
          // Discard-drain: inspection only, nothing queued. Stop at terminal
          // or when the bounded window expires.
          drainedBytes += value.byteLength;
          if (hooks.sawTerminal() || drainedBytes >= drainBytes || now() >= drainDeadline) {
            break;
          }
          continue;
        }
        // Same order as the tee path: client rewrites see upstream frames, and the boundary sees
        // their result. A boundary-synthesized terminal (an untyped or bare policy refusal) carries a
        // local retryable:false that a later rewrite would misread as an upstream replay veto.
        let outbound: Uint8Array;
        if (activeRewrite) {
          try {
            rewriteFault = false;
            outbound = rewriteThroughBoundary(value);
          } catch (error) {
            // Preserve the first rewrite failure across the teardown flush. A
            // second empty flush may succeed, but the terminal bytes still
            // must not bypass the failed rewrite or become DONE-only output.
            // A boundary failure stays a read/framing failure, as before.
            if (rewriteFault) {
              priorRewriteFailure = true;
              priorRewriteError = error;
            }
            throw error;
          }
        } else {
          outbound = terminalBoundary.feed(value);
        }
        if (outbound.byteLength > 0) {
          queuedBytes += outbound.byteLength;
          try {
            controllerRef?.enqueue(outbound);
          } catch {
            // Controller already torn down (client went away without cancel()).
            markClientGone();
            continue;
          }
        }
        if (terminalBoundary.terminalSeen()) {
          // The Responses terminal event ends the turn even when a compatible
          // gateway keeps its HTTP connection alive. Add the conventional
          // sentinel and stop the single-reader relay at that protocol boundary.
          if (!terminalBoundary.doneSeen()) {
            queuedBytes += terminalSentinel.byteLength;
            try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
          }
          reader.cancel("Responses terminal event received").catch(() => {});
          break;
        }
        while (queuedBytes > maxQueueBytes && canDeliver()) {
          await paused();
        }
      }
    } catch (err) {
      if (clientGoneSignal?.aborted) markClientGone();
      // Upstream read failure. Distinguish genuine mid-stream reset from
      // abort-driven teardown (shutdown/cancel-expiry) — audit M3.
      // A read can fail after delivering an unterminated terminal block. Flush
      // both observers before deciding whether this is a synthetic reset so
      // eager mode matches the tee/pull boundary semantics at EOF.
      let boundedTail: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      let tailTerminal = false;
      let tailDone = false;
      try { hooks.finishInspection(); } catch { /* preserve the original read failure */ }
      let rewrittenTail: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      let rewriteFailed = false;
      let rewriteError: unknown;
      if (priorRewriteFailure) {
        rewriteFailed = true;
        rewriteError = priorRewriteError;
      } else if (activeRewrite) {
        try {
          rewrittenTail = flushRewriteTail();
        } catch (error) {
          rewriteFailed = true;
          rewriteError = error;
        }
      }
      try {
        // The boundary only ever holds rewritten bytes, so finishing it after a failed rewrite is safe.
        boundedTail = joinUint8Arrays(rewriteFailed ? new Uint8Array(0) : terminalBoundary.feed(rewrittenTail), terminalBoundary.finish());
        tailTerminal = terminalBoundary.terminalSeen();
        tailDone = terminalBoundary.doneSeen();
      } catch {
        // A near-cap ambiguous delimiter tail may itself overflow at EOF.
        // Preserve the original read/framing failure and continue emitting
        // the bounded failed tail instead of letting cleanup throw again.
      }
      const clientTail: Uint8Array<ArrayBufferLike> = rewriteFailed ? new Uint8Array(0) : boundedTail;
      if (clientTail.byteLength > 0 && canDeliver()) {
        queuedBytes += clientTail.byteLength;
        try { controllerRef?.enqueue(clientTail); } catch { /* client already torn down */ }
      }
      if (rewriteFailed && canDeliver()) {
        // Never bypass a client rewrite after it fails: boundedTail can contain
        // provider metadata or content that the active rewrite was required to
        // remove. Emit one safe failed envelope instead. When inspection has
        // already reported the real upstream terminal, this is a delivery
        // fallback only and must not create a second accounting outcome.
        const safeTail = encodeFailedTail(rewriteError ?? err);
        if (safeTail && canDeliver()) {
          if (!hooks.sawTerminal()) syntheticKind = "failed";
          deliveryFallbackSent = true;
          queuedBytes += safeTail.byteLength;
          try { controllerRef?.enqueue(safeTail); } catch { /* client already torn down */ }
          try { controllerRef?.close(); } catch { /* client already gone */ }
        }
      } else if (tailTerminal && canDeliver()) {
        if (!tailDone) {
          queuedBytes += terminalSentinel.byteLength;
          try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
        }
      } else if (!tailTerminal && canDeliver()) {
        // Serializing `err` can run user-defined accessors (Error.message
        // getters, toString) that re-entrantly cancel the client or abort the
        // upstream. Build the tail FIRST, then re-check eligibility before
        // committing to the synthetic terminal (adversarial review blocker).
        const tail = encodeTerminalTail(err);
        if (tail && canDeliver()) {
          // Inspection and client framing have separate bounded parsers. If
          // inspection resynchronized after an oversized frame and observed a
          // later real terminal, it still must not suppress a terminal delivery
          // to the client. Only accounting remains tied to the inspected result.
          if (!hooks.sawTerminal()) {
            syntheticKind = "failed";
            // Same predicate as encodeTerminalTail: only a refusal or a provider-stated class
            // outranks the read failure. An unrecognized verdict keeps the transport-failure
            // attribution (streamAborted, mid_stream) the tee path also records.
            const verdict = terminalBoundary.upstreamVerdict();
            if (verdict !== undefined && (verdict.refusalCode !== undefined || terminalBoundary.recognizedBareError())) {
              syntheticReason = "upstream_error";
            }
          }
          deliveryFallbackSent = true;
          queuedBytes += tail.byteLength;
          try { controllerRef?.enqueue(tail); } catch { /* client already torn down */ }
          try { controllerRef?.close(); } catch { /* client already torn down */ }
        }
      }
    } finally {
      upstream.signal.removeEventListener("abort", wakeUp);
      upstream.signal.removeEventListener("abort", wakeParkedRead);
      // Release any retained rewrite-buffer bytes on every teardown path
      // (error, cancel, upstream abort) — consumption/EOF release alone
      // leaves them charged.
      if (rewriteBudget && frameBufferBytes > 0) {
        try { rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" }); } catch { /* teardown must not throw */ }
        frameBufferBytes = 0;
      }
      terminalBoundary.dispose();
      if (syntheticKind && canDeliver()) {
        if (syntheticReason === undefined) hooks.onSynthetic(syntheticKind);
        else hooks.onSynthetic(syntheticKind, syntheticReason);
      }
      if (cancelled && !hooks.sawTerminal()) {
        // Finalize transport telemetry before the cancellation hook persists its usage row.
        upstream.abort();
        hooks.onClientCancel();
      }
      if (cancelled || upstream.signal.aborted || syntheticKind === "failed" || deliveryFallbackSent) {
        upstream.abort();
        reader.cancel().catch(() => {});
      }
      // Signal-driven cancellation need not have invoked the body's cancel hook.
      try { controllerRef?.close(); } catch { /* already closed/errored */ }
      try { hooks.disposeInspection?.(); } catch { /* inspection teardown must not block lifecycle cleanup */ }
      try { activeRewrite?.dispose?.(); } catch { /* rewrite teardown must not block lifecycle cleanup */ }
      fireDone();
    }
  };

  return carryPacedStream(body, new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      clientGoneSignal?.addEventListener("abort", markClientGone, { once: true });
      if (clientGoneSignal?.aborted) markClientGone();
      void producer();
    },
    pull() {
      // The client consumed from the queue; approximate accounting: reset on
      // pull below cap. desiredSize reflects internal queue in chunks, not
      // bytes, so we track bytes ourselves and drain optimistically.
      queuedBytes = 0;
      wakeUp();
    },
    cancel() {
      markClientGone();
    },
  }));
}

function joinUint8Arrays(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.byteLength === 0) return second;
  if (second.byteLength === 0) return first;
  const joined = new Uint8Array(first.byteLength + second.byteLength);
  joined.set(first);
  joined.set(second, first.byteLength);
  return joined;
}

/** One allocation for a chunk's boundary output; joining pairwise would recopy it per block. */
function joinAllUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}
