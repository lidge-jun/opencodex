/** Custody of a single accepted app-server turn across HTTP response boundaries. */
import type { AdapterEvent } from "../../types";
import type { IncomingMeta } from "../base";
import type { CodexAppServerClient } from "./client";
import { admitToolCall, externalCallId, type DynamicTools, type PendingRpcCall } from "./dynamic-tools";
import { MAX_APP_SERVER_FRAME_BYTES, type RpcId } from "./protocol";
import { codexAppServerFailure, invalidRequest, type createTurnOutput } from "./turn-output";

export const PARK_TTL_MS = 150_000;
const MAX_PARKED = 16;
const MAX_QUEUED = 32;
const INTERRUPT_GRACE_MS = 250;
const protocolFailure = () => codexAppServerFailure("codex_app_server_protocol");
const mismatch = () => invalidRequest("unsupported_capability", "No matching Codex tool batch. Return every outstanding call exactly once on the original route.");

type State = "streaming" | "parked" | "claiming" | "resuming" | "closed";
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
type TurnEvent =
  | { type: "StdoutToolCall"; rpcId: RpcId; params: unknown }
  | { type: "StdoutTerminal"; payload: Terminal }
  | { type: "Output"; event: AdapterEvent }
  | { type: "Seal" | "ResponseDelivered" | "ResponseAbortedBeforeDelivery" | "ResumeAborted" | "Timeout"; response: Sink }
  | { type: "ResumeAttempt"; tools: DynamicTools; key: string; response: Sink }
  | { type: "WritesComplete" | "OwnerAborted" | "ServerShutdown" }
  | { type: "ParkTimeout"; generation: number };

function binding(tools: DynamicTools, profileName: string): string {
  return JSON.stringify([tools.owner.key, profileName, tools.model, tools.systemHash, tools.toolsHash]);
}

function responseSink(incoming: IncomingMeta, emit: Emit) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const response: Sink = { emit, signal: incoming.abortSignal, receipt: incoming.onToolResponse, resolve };
  return { promise, response };
}

/** A binding may have parallel requests. The first external id selects a batch within it. */
export class CodexParkedTurnStore {
  private readonly turns = new Set<CodexTurn>();

  reserve(turn: CodexTurn): boolean {
    if (this.turns.size >= MAX_PARKED && !this.turns.has(turn)) return false;
    this.turns.add(turn);
    return true;
  }

  remove(turn: CodexTurn): void {
    this.turns.delete(turn);
  }

  async resume(tools: DynamicTools, profileName: string, incoming: IncomingMeta, emit: Emit): Promise<void> {
    const key = binding(tools, profileName);
    const first = tools.results.keys().next().value;
    for (const turn of this.turns) {
      if (first && turn.matches(key, first)) {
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
  private readonly ownerSignal: AbortSignal;
  private readonly declaredToolNames: Set<string>;
  private readonly surfacedCalls = new Map<string, PendingRpcCall>();
  private readonly queuedCalls = new Map<string, PendingRpcCall>();
  private bufferedTerminal?: { kind: "completed" | "error"; payload: Terminal };
  private readonly turnEventQueue: TurnEvent[] = [];
  private dispatching = false;
  private active?: Sink;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private readonly closed = Promise.withResolvers<void>();
  private readonly ownerAborted = () => this.dispatch({ type: "OwnerAborted" });

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly threadId: string,
    private readonly turnId: string,
    tools: DynamicTools,
    profileName: string,
    private readonly timeoutMs: number,
    readOutput: ReturnType<typeof createTurnOutput>,
  ) {
    this.key = binding(tools, profileName);
    this.ownerSignal = tools.owner.signal;
    this.declaredToolNames = new Set(tools.specs.map(tool => tool.name));
    client.onToolCall((rpcId, params) => this.dispatch({ type: "StdoutToolCall", rpcId, params }));
    client.onNotification((method, params) => {
      const event = readOutput(method, params, threadId, turnId);
      if (event?.type === "done" || event?.type === "error") this.dispatch({ type: "StdoutTerminal", payload: event });
      else if (event) this.dispatch({ type: "Output", event });
    });
    client.onDisconnect(() => this.dispatch({ type: "StdoutTerminal", payload: protocolFailure() }));
    client.onShutdown(() => {
      this.dispatch({ type: "ServerShutdown" });
      return this.closed.promise;
    });
    this.ownerSignal.addEventListener("abort", this.ownerAborted, { once: true });
  }

  start(incoming: IncomingMeta, emit: Emit): Promise<void> {
    const { promise, response } = responseSink(incoming, emit);
    this.bind(response);
    if (this.ownerSignal.aborted) this.ownerAborted();
    return promise;
  }

  matches(key: string, id: string): boolean {
    return this.key === key && this.surfacedCalls.has(id);
  }

  private bind(response: Sink): void {
    this.active = response;
    const type = this.state === "streaming" ? "ResponseAbortedBeforeDelivery" : "ResumeAborted";
    const abort = () => this.dispatch({ type, response });
    response.signal?.addEventListener("abort", abort, { once: true });
    response.detach = () => response.signal?.removeEventListener("abort", abort);
    this.timer = setTimeout(() => this.dispatch({ type: "Timeout", response }), this.timeoutMs);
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
        if (this.state === "parked" && event.generation === this.generation) this.close(true);
        return;
      case "Timeout": return this.close(true, codexAppServerFailure("codex_app_server_timeout"));
      case "WritesComplete": return this.afterWrites();
      case "StdoutTerminal":
        if (this.state === "parked" || this.state === "claiming" || this.active?.sealed) {
          if (event.payload.type === "error" && !this.surfacedCalls.size) return this.close(true, event.payload);
          this.bufferedTerminal ??= { kind: event.payload.type === "done" ? "completed" : "error", payload: event.payload };
          return;
        }
        return this.close(false, event.payload);
      case "Output":
        if (this.active && !this.active.sealed && this.state !== "claiming") this.active.emit(event.event);
        return;
    }
  }

  private call(rpcId: RpcId, params: unknown): void {
    const call = admitToolCall(rpcId, params, this.threadId, this.turnId, this.declaredToolNames);
    if (this.state === "closed" || !call || [this.surfacedCalls, this.queuedCalls].some(batch =>
      [...batch.values()].some(other => other.rpcId === rpcId || other.callId === call.callId))) {
      const errorMessage = this.state === "closed" ? "turn_closed" : "rejected_tool_call";
      if (!this.client.writeFrame({ id: rpcId, result: { errorMessage, success: false } })) this.close(true, protocolFailure());
      return;
    }
    const id = externalCallId();
    if (this.state === "parked" || this.state === "claiming" || this.active?.sealed) {
      if (this.queuedCalls.size >= MAX_QUEUED) return this.close(true, protocolFailure());
      this.queuedCalls.set(id, call);
      return;
    }
    if (!parkedTurns.reserve(this)) return this.close(true, protocolFailure());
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

  private claim({ key, tools, response }: Extract<TurnEvent, { type: "ResumeAttempt" }>): void {
    const results = tools.results;
    if (this.state !== "parked" || key !== this.key || this.ownerSignal.aborted || tools.owner.signal.aborted
      || response.signal?.aborted || results.size !== this.surfacedCalls.size
      || [...this.surfacedCalls.keys()].some(id => !results.has(id))) {
      response.emit(mismatch());
      response.resolve();
      return;
    }
    const frames = [...this.surfacedCalls].map(([id, call]) => ({ id: call.rpcId, result: results.get(id)! }));
    if (frames.some(frame => Buffer.byteLength(JSON.stringify(frame)) + 1 > MAX_APP_SERVER_FRAME_BYTES)) {
      response.emit(mismatch());
      response.resolve();
      return;
    }
    this.state = "claiming";
    clearTimeout(this.timer);
    this.surfacedCalls.clear();
    this.bind(response);
    for (const frame of frames) {
      if (response.signal?.aborted || this.ownerSignal.aborted) return this.close(true);
      if (!this.client.writeFrame(frame)) return this.close(true, protocolFailure());
    }
    this.dispatch({ type: "WritesComplete" });
  }

  private afterWrites(): void {
    this.state = "resuming";
    if (this.queuedCalls.size) {
      const calls = [...this.queuedCalls];
      this.queuedCalls.clear();
      for (const [id, call] of calls) this.surface(id, call);
    } else if (this.bufferedTerminal) {
      this.close(false, this.bufferedTerminal.payload);
    } else {
      parkedTurns.remove(this);
      this.active!.emit({ type: "heartbeat", preflightReady: true });
    }
  }

  private close(interrupt: boolean, terminal?: Terminal): void {
    if (this.state === "closed") return;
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
      await this.client.interruptTurn(this.threadId, this.turnId, { timeoutMs: INTERRUPT_GRACE_MS }).catch(() => {});
    }
    try {
      await this.client.close();
    } catch {
      console.warn("Codex (App Server) cleanup unconfirmed.");
    }
  }
}
