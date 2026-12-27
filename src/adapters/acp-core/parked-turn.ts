/**
 * Custody of an ACP agent whose prompt waits for client tool results.
 *
 * Between two client requests nobody else reads the agent's stdout. A parked turn does: it keeps the
 * output for the next request, answers the agent's own requests, and ends the wait in time. The
 * agent gives up a tools/call after its MCP client timeout, so the wait ends earlier. The prompt is
 * then cancelled, and a later request can prompt the same agent again with the results as text.
 */
import type { AcpAccountSwitchGuard } from "./account-switch";
import {
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  parseAcpConfigOptions,
  type ClassifiedAcpFrame,
  type JsonRpcFrame,
  type JsonRpcId,
  type NdjsonLineDecoder,
} from "./framing";
import type { AcpMcpToolResult, AcpParkedCall, AcpToolBridge } from "./parked-mcp";
import type { AcpChildProcess } from "./process";
import type { AcpLiveChildHandle } from "./session";

/** Request timeout commonly used by the MCP client of an ACP agent. */
export const DEFAULT_ACP_MCP_CLIENT_TIMEOUT_MS = 180_000;
const DEFAULT_SETTLE_GRACE_MS = 2_000;
/** Output an agent may produce while it should be waiting. */
const MAX_PARKED_OUTPUT_BYTES = 1024 * 1024;
const EXPIRED_MESSAGE = "The tool result did not arrive in time. It will follow in the next message.";

/** Longest wait for a tool result, 150 s for the default client timeout. */
export function acpMaxParkMs(clientTimeoutMs = DEFAULT_ACP_MCP_CLIENT_TIMEOUT_MS): number {
  return Math.floor(clientTimeoutMs * 5 / 6);
}

/**
 * - parked: the prompt is open and its calls can be answered.
 * - settling: the prompt is being cancelled.
 * - clean: the agent confirmed the cancellation and can take another prompt.
 * - lost: the agent exited, misbehaved, or did not confirm. It must be released.
 * - resumed: a client request took the agent over.
 * - disposed: the owner gave the turn up.
 */
export type AcpParkedTurnState = "parked" | "settling" | "clean" | "lost" | "resumed" | "disposed";

export interface AcpStdoutHandoff {
  /** Output of the agent since the turn was parked. */
  frames: ClassifiedAcpFrame[];
  /** Continue with this decoder. It holds the unread part of the last line. */
  decoder: NdjsonLineDecoder;
}

/** Attach the stdout consumer. It runs in the same step in which the parked turn stops reading. */
export type AcpAttachStdout = (handoff: AcpStdoutHandoff) => void;

export interface AcpParkedTurn {
  readonly account: string;
  readonly sessionId: string;
  /** Id of the session/prompt request that is still open. */
  readonly promptId: JsonRpcId;
  /** Calls the client has seen and must answer. */
  readonly callIds: readonly string[];
  state(): AcpParkedTurnState;
  /** First of clean, lost, resumed or disposed that the turn reaches. */
  readonly settled: Promise<AcpParkedTurnState>;
  /** Calls back when a turn that settled clean is lost afterwards. */
  onLost(handler: () => void): void;
  /** Continue the open prompt. Returns false and delivers nothing when that is no longer possible. */
  deliver(results: ReadonlyMap<string, AcpMcpToolResult>, guard: AcpAccountSwitchGuard, attach: AcpAttachStdout): boolean;
  /** Cancel the open prompt, because the results cannot be delivered into it. */
  settle(): void;
  /** Take a clean agent over for another prompt. */
  claimIdle(attach: AcpAttachStdout): boolean;
  /** Stop waiting. The caller releases the child afterwards. */
  dispose(): void;
}

export interface AcpParkTurnOptions {
  live: AcpLiveChildHandle;
  bridge: AcpToolBridge;
  /** Guard of the current client request. It stays locked, because the account must not change now. */
  guard: AcpAccountSwitchGuard;
  sessionId: string;
  promptId: JsonRpcId;
  /** The calls this client request has emitted. */
  calls: readonly AcpParkedCall[];
  decoder: NdjsonLineDecoder;
  /** Request timeout of this agent's MCP client. */
  clientTimeoutMs?: number;
  maxParkMs?: number;
  /** Time the agent gets to confirm a cancellation, once before and once after its calls are released. */
  settleGraceMs?: number;
  /** Answer an agent request during the wait. The default cancels permissions and refuses the rest. */
  answerAgentRequest?: (request: Extract<ClassifiedAcpFrame, { kind: "request" }>) => JsonRpcFrame | undefined;
  now?: () => number;
}

const errorSafeChildren = new WeakSet<AcpChildProcess>();

/** A write to an exited child raises an error event, which would end the proxy without a listener. */
function keepChildErrorsHandled(child: AcpChildProcess): void {
  if (errorSafeChildren.has(child)) return;
  errorSafeChildren.add(child);
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
}

const hasExited = (child: AcpChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/**
 * Reap a live child and close its tool endpoint. The endpoint closes last: closing answers the open
 * calls, and a model that is still running would act on that answer.
 */
export async function releaseAcpLiveChild(live: AcpLiveChildHandle): Promise<void> {
  live.toolBridge?.setBatchHandler(undefined);
  try {
    await live.release();
  } finally {
    live.toolBridge?.close();
  }
}

/** Take over a child whose prompt waits for the given calls. The caller must have detached its own listeners. */
export function parkAcpTurn(options: AcpParkTurnOptions): AcpParkedTurn {
  const { live, bridge, sessionId, promptId, decoder } = options;
  const { child } = live;
  const now = options.now ?? Date.now;
  const clientTimeoutMs = options.clientTimeoutMs ?? DEFAULT_ACP_MCP_CLIENT_TIMEOUT_MS;
  const maxParkMs = options.maxParkMs ?? acpMaxParkMs(clientTimeoutMs);
  const graceMs = options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;
  if (!(maxParkMs > 0) || !(graceMs >= 0) || maxParkMs + 2 * graceMs >= clientTimeoutMs) {
    throw new RangeError("The ACP park limit and its grace periods must end before the MCP client timeout.");
  }
  const account = options.guard.lock();
  const callIds = options.calls.map(call => call.callId);

  let state: AcpParkedTurnState = "parked";
  let frames: ClassifiedAcpFrame[] = [];
  let outputBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lostHandler: (() => void) | undefined;
  let resolveSettled!: (state: AcpParkedTurnState) => void;
  const settled = new Promise<AcpParkedTurnState>(resolve => { resolveSettled = resolve; });

  const arm = (ms: number, run: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, ms));
    timer.unref?.();
  };

  const write = (frame: JsonRpcFrame): void => {
    try {
      child.stdin?.write(JSON.stringify(frame) + "\n");
    } catch {
      /* The child is gone, and its exit ends the turn. */
    }
  };

  const detach = (): void => {
    clearTimeout(timer);
    child.stdout?.off("data", onData);
    child.off("exit", lose);
    child.off("close", lose);
    child.off("error", lose);
    bridge.setLostHandler(undefined);
    bridge.setBatchHandler(undefined);
  };

  /** Leave custody for good. */
  const end = (next: "lost" | "resumed" | "disposed"): void => {
    detach();
    state = next;
    frames = [];
    resolveSettled(next);
  };

  const isOpen = (): boolean => state === "parked" || state === "settling" || state === "clean";

  function lose(): void {
    if (!isOpen()) return;
    end("lost");
    lostHandler?.();
  }

  /** End the cancelled prompt's calls. Later ones must not reach the next request either. */
  const refuseCalls = (): void => {
    bridge.failPending(EXPIRED_MESSAGE);
    bridge.setBatchHandler(() => bridge.failPending(EXPIRED_MESSAGE));
  };

  const settle = (): void => {
    if (state !== "parked") return;
    state = "settling";
    frames = [];
    bridge.setLostHandler(undefined);
    write(buildSessionCancelFrame(sessionId));
    arm(graceMs, () => {
      // Some agents answer the cancelled prompt only after their tool call has returned.
      refuseCalls();
      arm(graceMs, lose);
    });
  };

  const onFrame = (frame: ClassifiedAcpFrame): void => {
    if (frame.kind === "request") {
      const permission = frame.method === "session/request_permission";
      let reply: JsonRpcFrame | undefined;
      try {
        if (state === "parked" || !permission) reply = options.answerAgentRequest?.(frame);
      } catch {
        console.warn("An ACP agent request could not be answered. The waiting turn was given up.");
        return lose();
      }
      write(reply ?? (permission ? buildPermissionCancelledFrame(frame.id) : buildMethodNotFoundFrame(frame.id)));
      return;
    }
    if (frame.kind === "response" && frame.id === promptId) {
      const result = frame.result as { stopReason?: unknown } | null | undefined;
      if (state !== "settling" || result?.stopReason !== "cancelled") return lose();
      clearTimeout(timer);
      refuseCalls();
      state = "clean";
      resolveSettled("clean");
      return;
    }
    if (frame.kind === "notification" && frame.method === "session/update") {
      const params = frame.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; configOptions?: unknown } } | null | undefined;
      if (params?.sessionId === sessionId && params.update?.sessionUpdate === "config_option_update") {
        live.configOptions = parseAcpConfigOptions(params.update.configOptions) ?? live.configOptions;
      }
    }
    if (state === "parked") frames.push(frame);
  };

  function onData(chunk: string | Buffer): void {
    if (!isOpen()) return;
    outputBytes += Buffer.byteLength(chunk);
    if (outputBytes > MAX_PARKED_OUTPUT_BYTES) return lose();
    const batch = decoder.push(chunk);
    for (const frame of batch.frames) {
      onFrame(frame);
      if (!isOpen()) return;
    }
    if (batch.overflow || batch.invalidLines > 0) lose();
  }

  const handOver = (attach: AcpAttachStdout): boolean => {
    const handoff: AcpStdoutHandoff = { frames, decoder };
    decoder.resetTurnBudget();
    end("resumed");
    try {
      attach(handoff);
    } catch (error) {
      state = "lost";
      throw error;
    }
    return true;
  };

  keepChildErrorsHandled(child);
  decoder.resetTurnBudget();
  child.stdout?.on("data", onData);
  child.once("exit", lose);
  child.once("close", lose);
  child.once("error", lose);
  bridge.setBatchHandler(undefined);
  bridge.setLostHandler(settle);
  // The age counts from the arrival of the call, so a sibling that waited for an earlier turn keeps it.
  const deadline = (bridge.oldestPendingAt() ?? now()) + maxParkMs;
  arm(deadline - now(), settle);
  // The agent may have exited or given a call up before the listeners above existed.
  if (hasExited(child)) lose();
  else if (!callIds.every(bridge.isPending)) settle();

  return {
    account,
    sessionId,
    promptId,
    callIds,
    state: () => state,
    settled,
    onLost(handler) {
      lostHandler = handler;
    },
    deliver(results, guard, attach) {
      if (state !== "parked") return false;
      if (hasExited(child)) {
        lose();
        return false;
      }
      // Timers stop while the machine sleeps, so the clock decides as well.
      if (now() >= deadline || !callIds.every(bridge.isPending)) {
        settle();
        return false;
      }
      if (results.size !== callIds.length || !callIds.every(id => results.has(id))) return false;
      guard.delivered();
      handOver(attach);
      bridge.answer(results);
      return true;
    },
    settle,
    claimIdle(attach) {
      if (state !== "clean" || hasExited(child)) return false;
      // A call that still waits for its batch belongs to the cancelled prompt.
      bridge.failPending(EXPIRED_MESSAGE);
      return handOver(attach);
    },
    dispose() {
      if (!isOpen()) return;
      if (state === "parked") write(buildSessionCancelFrame(sessionId));
      end("disposed");
    },
  };
}
