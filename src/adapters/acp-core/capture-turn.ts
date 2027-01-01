/**
 * Shared capture-only client tool batching and post-cancel settlement loop for ACP adapters
 * (`agy-acp`, `cursor-acp`). Coalesces same-step sibling calls in one microtask, tracks rejected
 * vs permission-cancelled calls, and settles cancelled prompts while collecting post-cancel siblings.
 */
import type { AdapterEvent, OcxUsage } from "../../types";
import { buildSessionCancelFrame, MAX_ACP_LINE_BYTES, type JsonRpcId } from "./framing";
import type { AcpChildProcess } from "./process";
import { writeJsonRpcFrame } from "./turn-io";

interface CapturedToolItem {
  id: string;
  events: AdapterEvent[];
}

type DeferredPromptOutcome =
  | { kind: "done"; stopReason?: "max_tokens"; usage?: OcxUsage }
  | { kind: "cancelled" };

interface ToolBatcherOptions<TCaptured extends CapturedToolItem> {
  capture: (raw: unknown, sibling?: boolean) => TCaptured | undefined;
  initialRejectedIds?: Iterable<string>;
  canCapture: () => boolean;
  hasPromptReplied: () => boolean;
  validatePrimary?: () => boolean;
  onFirstCaptured?: () => void;
  onSettleToolUse: () => void;
  onSettleDeferred: (outcome: DeferredPromptOutcome) => void;
}

export interface AcpToolBatcher<TCaptured extends CapturedToolItem> {
  readonly batchTools: TCaptured[];
  readonly batchIds: Set<string>;
  readonly permissionCancelledCalls: Set<string>;
  readonly rejectedToolCalls: Set<string>;
  getPending(): TCaptured | undefined;
  setDeferredOutcome(outcome: DeferredPromptOutcome): void;
  captureCall(call: unknown, permission?: boolean): boolean;
  allSeenIds(): Set<string>;
  allCapturedTools(): TCaptured[];
}

interface BatcherState<TCaptured extends CapturedToolItem> {
  options: ToolBatcherOptions<TCaptured>;
  pendingTool?: TCaptured;
  settleScheduled: boolean;
  deferredOutcome?: DeferredPromptOutcome;
  batchTools: TCaptured[];
  batchIds: Set<string>;
  permissionCancelledCalls: Set<string>;
  rejectedToolCalls: Set<string>;
}

function scheduleBatchSettle<TCaptured extends CapturedToolItem>(st: BatcherState<TCaptured>): void {
  if (st.settleScheduled) return;
  st.settleScheduled = true;
  queueMicrotask(() => {
    st.settleScheduled = false;
    if (!st.options.canCapture()) return;
    if (st.pendingTool) { st.options.onSettleToolUse(); return; }
    const deferred = st.deferredOutcome;
    st.deferredOutcome = undefined;
    if (deferred) st.options.onSettleDeferred(deferred);
  });
}

function rejectBatchId<TCaptured extends CapturedToolItem>(st: BatcherState<TCaptured>, id: string): void {
  st.rejectedToolCalls.add(id);
  st.permissionCancelledCalls.delete(id);
  if (st.batchIds.delete(id)) {
    const idx = st.batchTools.findIndex(item => item.id === id);
    if (idx >= 0) st.batchTools.splice(idx, 1);
  }
  if (st.pendingTool?.id === id) {
    st.pendingTool = st.batchTools.shift();
    if (st.pendingTool) {
      st.batchIds.delete(st.pendingTool.id);
      scheduleBatchSettle(st);
    }
  }
}

function captureBatchCall<TCaptured extends CapturedToolItem>(
  st: BatcherState<TCaptured>,
  call: unknown,
  permission: boolean,
): boolean {
  if (!st.options.canCapture()) return false;
  const record = call && typeof call === "object" && !Array.isArray(call) ? call as Record<string, unknown> : undefined;
  const id = typeof record?.toolCallId === "string" ? record.toolCallId : undefined;
  const status = record?.status;
  if (id && st.rejectedToolCalls.has(id)) return true;

  const isRejected = id !== undefined && (status === "failed" || (status === "cancelled" && !st.permissionCancelledCalls.has(id)));
  if (id && st.pendingTool && id !== st.pendingTool.id) {
    if (isRejected) { rejectBatchId(st, id); return true; }
    if (st.batchIds.has(id)) { if (permission) st.permissionCancelledCalls.add(id); return true; }
    if (st.options.hasPromptReplied()) return true;
    const sib = st.options.capture(call, true);
    if (sib) {
      if (permission) st.permissionCancelledCalls.add(id);
      st.batchIds.add(id);
      st.batchTools.push(sib);
    }
    return true;
  }
  if (id && isRejected) { rejectBatchId(st, id); return true; }
  if (st.deferredOutcome) return false;
  const captured = st.options.capture(call);
  if (!captured || (st.options.validatePrimary && !st.options.validatePrimary())) return false;
  if (permission && (!st.pendingTool || st.pendingTool.id === captured.id)) st.permissionCancelledCalls.add(captured.id);
  if (st.pendingTool) return true;
  st.options.onFirstCaptured?.();
  st.pendingTool = captured;
  scheduleBatchSettle(st);
  return true;
}

/** Create a microtask-coalesced capture-only client-tool batcher for one ACP turn. */
export function createAcpToolBatcher<TCaptured extends CapturedToolItem>(
  options: ToolBatcherOptions<TCaptured>,
): AcpToolBatcher<TCaptured> {
  const st: BatcherState<TCaptured> = {
    options,
    settleScheduled: false,
    batchTools: [],
    batchIds: new Set(),
    permissionCancelledCalls: new Set(),
    rejectedToolCalls: new Set(options.initialRejectedIds ?? []),
  };
  return {
    batchTools: st.batchTools,
    batchIds: st.batchIds,
    permissionCancelledCalls: st.permissionCancelledCalls,
    rejectedToolCalls: st.rejectedToolCalls,
    getPending: () => st.pendingTool,
    setDeferredOutcome(outcome): void { st.deferredOutcome = outcome; },
    captureCall: (call, permission = false) => captureBatchCall(st, call, permission),
    allSeenIds(): Set<string> {
      const seen = new Set<string>([...st.rejectedToolCalls, ...st.batchIds, ...st.permissionCancelledCalls]);
      if (st.pendingTool) seen.add(st.pendingTool.id);
      return seen;
    },
    allCapturedTools: () => (st.pendingTool ? [st.pendingTool, ...st.batchTools] : []),
  };
}

interface CancelSettlementOptions {
  child: AcpChildProcess;
  sessionId: string;
  promptId: JsonRpcId | undefined;
  promptReplied: boolean;
  initialTail: string;
  settleMs: number;
  abortSignal?: AbortSignal;
  registerExternalStop?: (stop: () => void) => void;
  onFrame: (frame: Record<string, unknown>) => void;
}

interface CancelSettlementResult {
  replied: boolean;
  reply?: Record<string, unknown>;
  tail: string;
}

/**
 * Send `session/cancel` for an active captured-tool prompt and wait up to `settleMs` for the
 * prompt reply so the agent persists history and surfaces same-step sibling tool calls.
 */
export async function waitForCancelSettlement(
  options: CancelSettlementOptions,
): Promise<CancelSettlementResult> {
  let tail = options.initialTail;
  if (options.promptReplied) return { replied: true, tail };
  const stdout = options.child.stdout;
  let replied = false;
  const reply = await new Promise<Record<string, unknown> | undefined>(resolve => {
    let settled = false;
    let replyFrame: Record<string, unknown> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const onEnd = (): void => done(replyFrame);
    const onCallerAbort = (): void => done();
    const onData = (chunk: string | Buffer): void => {
      tail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (let i = tail.indexOf("\n"); i >= 0; i = tail.indexOf("\n")) {
        const line = tail.slice(0, i);
        tail = tail.slice(i + 1);
        if (Buffer.byteLength(line) > MAX_ACP_LINE_BYTES) return done();
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const frame = parsed as Record<string, unknown>;
        try { options.onFrame(frame); } catch { /* ignore invalid or oversized post-cancel frame */ }
        if (frame.id === options.promptId && frame.result && typeof frame.result === "object" && !Array.isArray(frame.result)) {
          if (!replyFrame) {
            replyFrame = frame.result as Record<string, unknown>;
            drain = setTimeout(() => done(replyFrame), 25);
          }
        }
      }
      if (Buffer.byteLength(tail) > MAX_ACP_LINE_BYTES) done();
    };
    const done = (value?: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      options.registerExternalStop?.(() => {});
      clearTimeout(timer);
      clearTimeout(drain);
      options.abortSignal?.removeEventListener("abort", onCallerAbort);
      stdout?.off("data", onData);
      stdout?.off("end", onEnd);
      stdout?.off("close", onEnd);
      if (value) replied = true;
      resolve(value);
    };
    const timer = setTimeout(() => done(replyFrame), options.settleMs);
    options.registerExternalStop?.(() => done());
    if (options.abortSignal?.aborted) { done(); return; }
    options.abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
    stdout?.on("data", onData);
    stdout?.once("end", onEnd);
    stdout?.once("close", onEnd);
    onData("");
    if (!settled && !replyFrame) writeJsonRpcFrame(options.child, buildSessionCancelFrame(options.sessionId));
  });
  return { replied, reply, tail };
}
