/** Custody of a single accepted app-server turn across HTTP response boundaries. */
import type { AdapterEvent } from "../../types";
import type { IncomingMeta } from "../base";
import { retainedEventCodeUnits } from "../run-turn-queue";
import type { CodexAppServerClient } from "./client";
import { admitToolCall, completedBatchReceipt, externalCallId, type DynamicTools, type PendingRpcCall } from "./dynamic-tools";
import { CodexAppServerInputError, modelModalityRefusal } from "./media";
import type { CodexAppServerProfile } from "./profiles";
import { buildServerRequestDeclineFrame, MAX_APP_SERVER_FRAME_BYTES, type RpcId } from "./protocol";
import {
  codexAppServerFailure, invalidRequest, MAX_HELD_OUTPUT_CODE_UNITS, MAX_HELD_OUTPUT_EVENTS, type createTurnOutput,
} from "./turn-output";

const PARK_TTL_MS = 150_000;
const MAX_PARKED = 16;
const MAX_QUEUED = 32;
const protocolFailure = () => codexAppServerFailure("codex_app_server_protocol");
const mismatch = () => invalidRequest("unsupported_capability", "No matching Codex tool batch. Return every outstanding call exactly once on the original route.");

type State = "streaming" | "checking" | "parked" | "claiming" | "resuming" | "closed";
type Emit = (event: AdapterEvent) => void;
type Terminal = Extract<AdapterEvent, { type: "done" | "error" }>;
type Sink = {
  emit: Emit;
  signal?: AbortSignal;
  receipt?: IncomingMeta["onToolResponse"];
  resolve: () => void;
  detach?: () => void;
  sealed?: boolean;
};
type ResumeAttempt = {
  type: "ResumeAttempt";
  tools: DynamicTools;
  key: string;
  response: Sink;
  imageCheck?: "supported" | "failed" | { unsupported: string };
};
export type EarlyFrame =
  | { type: "Notification"; method: string; params: unknown }
  | { type: "StdoutToolCall"; rpcId: RpcId; params: unknown };

type TurnEvent =
  | { type: "StdoutToolCall"; rpcId: RpcId; params: unknown }
  | { type: "StdoutTerminal"; payload: Terminal }
  | { type: "Output"; event: AdapterEvent }
  | { type: "Seal" | "ResponseDelivered" | "ResponseAbortedBeforeDelivery" | "ResumeAborted" | "Timeout"; response: Sink }
  | ResumeAttempt
  | { type: "TransportFailed" | "WriteFailed" | "WritesComplete" | "OwnerAborted" | "ServerShutdown" }
  | { type: "ParkTimeout"; generation: number };

function binding(tools: DynamicTools, profile: CodexAppServerProfile): string {
  return JSON.stringify([tools.owner.key, profile.name, profile.authKind, tools.model, tools.systemHash, tools.toolsHash]);
}

function responseSink(incoming: IncomingMeta, emit: Emit) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const response: Sink = { emit, signal: incoming.abortSignal, receipt: incoming.onToolResponse, resolve };
  return { promise, response };
}

/** A binding may have parallel requests. The first external id selects a batch within it. */
class CodexParkedTurnStore {
  private readonly turns = new Set<CodexTurn>();

  /** Reserve before the first client-visible call. Only delivery makes the batch claimable. */
  reserve(turn: CodexTurn): boolean {
    if (this.turns.size >= MAX_PARKED) return false;
    this.turns.add(turn);
    return true;
  }

  remove(turn: CodexTurn): void {
    this.turns.delete(turn);
  }

  hasOutstanding(id: string): boolean {
    for (const turn of this.turns) if (turn.hasCall(id)) return true;
    return false;
  }

  async resume(tools: DynamicTools, profile: CodexAppServerProfile, incoming: IncomingMeta, emit: Emit): Promise<void> {
    const key = binding(tools, profile);
    const first = tools.results.keys().next().value;
    for (const turn of this.turns) {
      if (first && turn.hasCall(first, key)) {
        const { promise, response } = responseSink(incoming, emit);
        turn.dispatch({ type: "ResumeAttempt", tools, key, response });
        return promise;
      }
    }
    emit(mismatch());
  }
}

export const parkedTurns = new CodexParkedTurnStore();

export class CodexTurn {
  private state: State = "streaming";
  private readonly key: string;
  private readonly conversationHash?: string;
  private readonly ownerSignal: AbortSignal;
  private readonly declaredToolNames: Set<string>;
  private readonly surfacedCalls = new Map<string, PendingRpcCall>();
  private readonly queuedCalls = new Map<string, PendingRpcCall>();
  private readonly pendingRpcIds = new Set<RpcId>();
  private readonly pendingCallIds = new Set<string>();
  private bufferedTerminal?: { kind: "completed" | "error"; payload: Terminal };
  private readonly pendingOutput: { afterCalls: number; event: AdapterEvent }[] = [];
  private pendingOutputUnits = 0;
  private readonly turnEventQueue: TurnEvent[] = [];
  private dispatching = false;
  private active?: Sink;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private recordCompletion?: () => void;
  private readonly closed = Promise.withResolvers<void>();
  private readonly ownerAborted = () => this.dispatch({ type: "OwnerAborted" });

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly threadId: string,
    private readonly turnId: string,
    tools: DynamicTools,
    profile: CodexAppServerProfile,
    private readonly timeoutMs: number,
    private readonly readOutput: ReturnType<typeof createTurnOutput>,
  ) {
    this.key = binding(tools, profile);
    this.ownerSignal = tools.owner.signal;
    this.conversationHash = tools.conversationHash;
    this.declaredToolNames = new Set(tools.specs.map(tool => tool.name));
    client.onToolCall((rpcId, params) => this.dispatch({ type: "StdoutToolCall", rpcId, params }));
    client.onNotification((method, params) => this.notify(method, params));
    client.onDisconnect(() => this.dispatch({ type: "TransportFailed" }));
    client.onShutdown(() => {
      this.dispatch({ type: "ServerShutdown" });
      return this.closed.promise;
    });
    this.ownerSignal.addEventListener("abort", this.ownerAborted, { once: true });
  }

  private notify(method: string, params: unknown): void {
    const event = this.readOutput(method, params, this.threadId, this.turnId);
    if (event?.type === "done" || event?.type === "error") this.dispatch({ type: "StdoutTerminal", payload: event });
    else if (event) this.dispatch({ type: "Output", event });
  }

  start(incoming: IncomingMeta, emit: Emit, early: EarlyFrame[]): Promise<void> {
    const { promise, response } = responseSink(incoming, emit);
    this.bind(response);
    if (this.ownerSignal.aborted) this.ownerAborted();
    for (const frame of early) {
      if (frame.type === "StdoutToolCall") this.dispatch(frame);
      else this.notify(frame.method, frame.params);
    }
    early.length = 0;
    return promise;
  }

  hasCall(id: string, key?: string): boolean {
    return (key === undefined || this.key === key) && this.surfacedCalls.has(id);
  }

  private bind(response: Sink): void {
    this.active = response;
    const type = this.state === "streaming" ? "ResponseAbortedBeforeDelivery" : "ResumeAborted";
    const abort = () => this.dispatch({ type, response });
    response.signal?.addEventListener("abort", abort, { once: true });
    response.detach = () => response.signal?.removeEventListener("abort", abort);
    if (this.state !== "checking") this.timer = setTimeout(() => this.dispatch({ type: "Timeout", response }), this.timeoutMs);
    if (response.signal?.aborted) abort();
  }

  /** Synchronous single writer. Even aborts and stdout re-entering a write/emit join the FIFO. */
  dispatch(event: TurnEvent): void {
    this.turnEventQueue.push(event);
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.turnEventQueue.length) {
        const next = this.turnEventQueue.shift()!;
        try {
          this.handle(next);
        } catch {
          this.close(true, protocolFailure());
        }
      }
    } finally {
      this.dispatching = false;
    }
  }

  private handle(event: TurnEvent): void {
    if (event.type === "StdoutToolCall") return this.call(event.rpcId, event.params);
    if (event.type === "ResumeAttempt") return this.claim(event);
    if (this.state === "closed") return;
    if ("response" in event && event.response !== this.active) return;
    switch (event.type) {
      case "Seal": return this.seal(event.response);
      case "ResponseDelivered": {
        if (!event.response.sealed || !this.surfacedCalls.size) return;
        event.response.detach?.();
        this.active = undefined;
        this.state = "parked";
        clearTimeout(this.timer);
        const generation = ++this.generation;
        this.timer = setTimeout(() => this.dispatch({ type: "ParkTimeout", generation }), PARK_TTL_MS);
        return;
      }
      case "ResponseAbortedBeforeDelivery":
      case "ResumeAborted":
      case "OwnerAborted":
      case "ServerShutdown": return this.close(true);
      case "ParkTimeout":
        if (event.generation === this.generation) {
          if (this.state === "parked") this.close(true);
          if (this.state === "checking") this.close(true, codexAppServerFailure("codex_app_server_timeout"));
        }
        return;
      case "Timeout": return this.close(true, codexAppServerFailure("codex_app_server_timeout"));
      case "TransportFailed":
      case "WriteFailed": return this.close(true, protocolFailure());
      case "WritesComplete": return this.afterWrites();
      case "StdoutTerminal":
        // A call and its terminal can share a stdout chunk, before the Seal microtask.
        if (this.surfacedCalls.size || this.state === "claiming") {
          if (event.payload.type === "error" && !this.surfacedCalls.size) return this.close(true, event.payload);
          this.bufferedTerminal ??= { kind: event.payload.type === "done" ? "completed" : "error", payload: event.payload };
          return;
        }
        return this.close(false, event.payload);
      case "Output":
        if (this.state === "claiming" || this.state === "parked" || this.state === "checking" || this.active?.sealed) {
          // No writable sink between the producer's EOF and confirmation of all result writes.
          // Keep deltas in arrival order, subject to the same bounds as pre-acceptance output.
          this.pendingOutputUnits += retainedEventCodeUnits(event.event);
          if (this.pendingOutput.length >= MAX_HELD_OUTPUT_EVENTS || this.pendingOutputUnits > MAX_HELD_OUTPUT_CODE_UNITS) {
            return this.close(true, protocolFailure());
          }
          this.pendingOutput.push({ afterCalls: this.queuedCalls.size, event: event.event });
        } else if (this.active && !this.active.sealed) {
          this.active.emit(event.event);
        }
        return;
    }
  }

  private call(rpcId: RpcId, params: unknown): void {
    const call = admitToolCall(rpcId, params, this.threadId, this.turnId, this.declaredToolNames);
    if (this.state === "closed" || !call || this.pendingRpcIds.has(rpcId) || this.pendingCallIds.has(call.callId)) {
      if (!this.client.writeFrame(buildServerRequestDeclineFrame(rpcId, "item/tool/call"))) this.close(true, protocolFailure());
      return;
    }
    this.pendingRpcIds.add(rpcId);
    this.pendingCallIds.add(call.callId);
    const id = externalCallId();
    if (this.state === "parked" || this.state === "claiming" || this.state === "checking" || this.active?.sealed) {
      if (this.queuedCalls.size >= MAX_QUEUED) return this.close(true, protocolFailure());
      this.queuedCalls.set(id, call);
      return;
    }
    if (!this.surfacedCalls.size && !parkedTurns.reserve(this)) return this.close(true, protocolFailure());
    this.surface(id, call);
  }

  private surface(id: string, call: PendingRpcCall): void {
    const response = this.active!;
    this.surfacedCalls.set(id, call);
    if (this.surfacedCalls.size === 1) queueMicrotask(() => this.dispatch({ type: "Seal", response }));
    response.emit({ type: "tool_call_start", id, name: call.name });
    response.emit({ type: "tool_call_delta", arguments: call.args });
    response.emit({ type: "tool_call_end" });
  }

  /** End the producer after the current stdout batch. Only a body receipt can commit the park. */
  private seal(response: Sink): void {
    if (response.sealed || !this.surfacedCalls.size) return;
    response.sealed = true;
    const finish = (delivered: boolean) => this.dispatch({
      type: delivered ? "ResponseDelivered" : this.state === "streaming" ? "ResponseAbortedBeforeDelivery" : "ResumeAborted",
      response,
    });
    response.receipt?.([...this.surfacedCalls.keys()], finish);
    response.emit({ type: "done" });
    if (!response.receipt) finish(!response.signal?.aborted);
    response.resolve();
  }

  /** Keep the park and its deadline live while the child answers. */
  private async checkImageSupport(attempt: ResumeAttempt): Promise<void> {
    const signal = attempt.response.signal;
    let imageCheck: ResumeAttempt["imageCheck"];
    try {
      const modalities = await this.client.readModelInputModalities(attempt.tools.model, {
        timeoutMs: Math.min(30_000, this.timeoutMs), signal,
      });
      const reason = modelModalityRefusal("image", modalities);
      if (!reason && this.active === attempt.response && attempt.tools.resultMedia) {
        await attempt.tools.resultMedia.fit(signal);
      }
      imageCheck = reason ? { unsupported: reason } : "supported";
    } catch (error) {
      imageCheck = error instanceof CodexAppServerInputError ? { unsupported: error.message } : "failed";
    }
    this.dispatch({ ...attempt, imageCheck });
  }

  private claim(attempt: ResumeAttempt): void {
    const { key, tools, response, imageCheck } = attempt;
    const results = tools.results;
    if (imageCheck) {
      if (this.state !== "checking" || this.active !== response) return;
      if (imageCheck === "failed") return this.close(true, protocolFailure());
      if (response.signal?.aborted || tools.owner.signal.aborted || this.ownerSignal.aborted) return this.close(true);
      response.detach?.();
      this.active = undefined;
      this.state = "parked";
      if (typeof imageCheck === "object") {
        response.emit(invalidRequest("unsupported_input_modality", imageCheck.unsupported));
        response.resolve();
        return;
      }
    }
    if (this.state !== "parked" || key !== this.key || this.ownerSignal.aborted || tools.owner.signal.aborted
      || (tools.conversationHash !== undefined && tools.conversationHash !== this.conversationHash)
      || response.signal?.aborted
      || results.size !== this.surfacedCalls.size || [...this.surfacedCalls.keys()].some(id => !results.has(id))) {
      if (!response.signal?.aborted) response.emit(mismatch());
      response.resolve();
      return;
    }
    if (!imageCheck && [...results.values()].some(result => result.contentItems.some(item => item.type === "inputImage"))) {
      this.state = "checking";
      this.bind(response);
      void this.checkImageSupport(attempt);
      return;
    }
    const frames = [...this.surfacedCalls].map(([id, call]) => ({ id: call.rpcId, result: results.get(id)! }));
    if (frames.some(frame => Buffer.byteLength(JSON.stringify(frame)) + 1 > MAX_APP_SERVER_FRAME_BYTES)) {
      response.emit(mismatch());
      response.resolve();
      return;
    }
    this.recordCompletion = completedBatchReceipt(tools);
    this.state = "claiming";
    clearTimeout(this.timer);
    for (const call of this.surfacedCalls.values()) {
      this.pendingCallIds.delete(call.callId);
      this.pendingRpcIds.delete(call.rpcId);
    }
    this.surfacedCalls.clear();
    this.bind(response);
    let remaining = frames.length;
    const written = (error?: Error | null) => {
      if (error) this.dispatch({ type: "WriteFailed" });
      else if (--remaining === 0) this.dispatch({ type: "WritesComplete" });
    };
    for (const frame of frames) {
      if (response.signal?.aborted || this.ownerSignal.aborted) return this.close(true);
      if (!this.client.writeFrame(frame, written)) return this.close(true, protocolFailure());
    }
  }

  private afterWrites(): void {
    this.state = "resuming";
    // Calls and deltas retain their relative order, even when the peer interleaved them.
    const calls = [...this.queuedCalls];
    this.queuedCalls.clear();
    let cursor = 0;
    const promoteUntil = (count: number) => {
      while (cursor < count) {
        const [id, call] = calls[cursor++]!;
        this.surface(id, call);
      }
    };
    this.pendingOutputUnits = 0;
    for (const { afterCalls, event } of this.pendingOutput.splice(0)) {
      promoteUntil(afterCalls);
      this.active!.emit(event);
    }
    promoteUntil(calls.length);
    // A promoted batch inherits the reservation through its own delivery receipt.
    if (calls.length) return;
    parkedTurns.remove(this);
    if (this.bufferedTerminal) {
      this.close(false, this.bufferedTerminal.payload);
    } else {
      this.active!.emit({ type: "heartbeat", preflightReady: true });
    }
  }

  private close(interrupt: boolean, terminal?: Terminal): void {
    if (this.state === "closed") return;
    if (!interrupt && terminal?.type === "done") this.recordCompletion?.();
    this.state = "closed";
    parkedTurns.remove(this);
    clearTimeout(this.timer);
    this.ownerSignal.removeEventListener("abort", this.ownerAborted);
    const response = this.active;
    this.active = undefined;
    response?.detach?.();
    void this.teardown(interrupt).then(() => {
      try {
        if (terminal && response && !response.sealed && !response.signal?.aborted) response.emit(terminal);
      } finally {
        response?.resolve();
        this.closed.resolve();
      }
    });
  }

  private async teardown(interrupt: boolean): Promise<void> {
    if (interrupt) {
      await this.client.interruptTurn(this.threadId, this.turnId).catch(() => {});
    }
    try {
      await this.client.close();
    } catch {
      console.warn("Codex (App Server) cleanup unconfirmed.");
    }
  }
}
