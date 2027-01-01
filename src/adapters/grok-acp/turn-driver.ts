/**
 * Per-turn stdio lifecycle driver for `Grok Build (ACP)` (`grok-acp`). Owns stream listeners,
 * exit-drain timing, live-child parking, trailing `config_option_update` handoff, and process reaping.
 */
import type { OcxMessage } from "../../types";
import { EXIT_DRAIN_MS } from "../coding-agent/turn";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  buildInitializeFrame,
  buildSessionCancelFrame,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type ClassifiedAcpFrame,
} from "../acp-core/framing";
import { createAcpToolBatcher } from "../acp-core/capture-turn";
import { parkLiveAcpChild } from "../acp-core/live-child";
import { AcpCleanupError, acpSpawnCreatedNoProcess } from "../acp-core/process";
import type { AcpLiveChildHandle } from "../acp-core/session";
import { writeJsonRpcFrame } from "../acp-core/turn-io";
import { GROK_ACP_INSTALL_HINT } from "./binary";
import {
  applyGrokModelOrPrompt,
  failFromClassifiedError,
  failGrok,
  handleGrokFrame,
  type GrokTurnCtx,
  type GrokTurnParams,
} from "./turn-protocol";

const CANCEL_SETTLE_MS = 3_000;
const MAX_PARKED_TAIL_BYTES = 1 * 1024 * 1024;

function tryParkGrokLiveChild(ctx: GrokTurnCtx, lastToolCallIds: string[]): void {
  const { params } = ctx;
  const owner = params.parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted || !ctx.sessionId || params.child.exitCode !== null || params.child.signalCode !== null) {
    return;
  }
  let liveConfigOptions = ctx.configOptions;
  let unexpectedExitCb: (() => void) | undefined;
  const sharedUtf8 = ctx.decoder.utf8Decoder();
  const parkedControl = parkLiveAcpChild({
    child: params.child,
    pendingTail: ctx.decoder.tail(),
    maxBufferedBytes: MAX_PARKED_TAIL_BYTES,
    utf8Decoder: sharedUtf8,
    closeStreamsOnRelease: false,
    reap: () => params.reap(params.child, true),
    onIdleJsonLine: raw => {
      if (raw.method === "session/update" && raw.params && typeof raw.params === "object") {
        const p = raw.params as { sessionId?: unknown; update?: Record<string, unknown> };
        if (p.sessionId === ctx.sessionId && p.update?.sessionUpdate === "config_option_update") {
          const updated = parseAcpConfigOptions(p.update.configOptions);
          if (updated) liveConfigOptions = updated;
        }
      }
    },
    onGone: () => unexpectedExitCb?.(),
  });
  if (parkedControl.isGone()) return;

  const liveHandle: AcpLiveChildHandle = {
    child: params.child,
    nextId: ctx.nextId,
    get configOptions() { return liveConfigOptions; },
    set configOptions(value: AcpConfigOption[] | undefined) { liveConfigOptions = value; },
    modes: undefined,
    allowsEmbeddedContext: ctx.allowsEmbeddedContext,
    allowsImage: ctx.allowsImage, allowsAudio: ctx.allowsAudio,
    supportsResume: ctx.supportsResume,
    supportsLoad: ctx.supportsLoad,
    toolsKey: params.toolsKey,
    executableIdentity: params.executableIdentity,
    profileKey: params.sessionProfileKey,
    seenToolCalls: ctx.batcher.allSeenIds(),
    utf8Decoder: sharedUtf8,
    onUnexpectedExit: cb => {
      unexpectedExitCb = cb;
      if (parkedControl.isGone()) cb();
    },
    claim: parkedControl.claim,
    release: parkedControl.release,
  };

  const nextPrefix: OcxMessage[] = [
    ...params.parsed.context.messages,
    ...(ctx.assistantParts.length > 0 ? [{ role: "assistant" as const, content: ctx.assistantParts, timestamp: Date.now() }] : []),
  ];
  ctx.parked = params.pool.keep({
    owner, sessionId: ctx.sessionId, workspace: params.workspace, model: params.requestedModel,
    systemKey: params.systemKey, toolsKey: params.toolsKey, profileKey: params.sessionProfileKey,
    executableIdentity: params.executableIdentity, prefixMessages: nextPrefix,
    lastToolCallIds, supportsResume: ctx.supportsResume, supportsLoad: ctx.supportsLoad,
    live: liveHandle, liveTtlMs: params.liveTtlMs, resumeTtlMs: params.resumeTtlMs,
  });
  if (ctx.parked) ctx.parkedLiveHandle = liveHandle;
  else parkedControl.detach();
}

function finishGrokDone(ctx: GrokTurnCtx, stopReason?: "max_tokens" | "tool_use", canPark = true): void {
  if (ctx.settled) return;
  const tools = ctx.batcher.allCapturedTools();
  if (!tools.length && ctx.params.tools.required) return failGrok(ctx, "required_tool_contract_unsatisfied");
  if (!tools.length && stopReason === "tool_use") return failGrok(ctx, "grok_acp_cancelled");
  ctx.settled = true;
  if (ctx.textBuffer.length > 0) {
    ctx.assistantParts.push({ type: "text", text: ctx.textBuffer });
    ctx.textBuffer = "";
  }
  ctx.detachListeners();
  for (const tool of tools) {
    ctx.assistantParts.push({ type: "toolCall", id: tool.callId, name: tool.wireName, arguments: tool.args });
  }
  if (canPark) tryParkGrokLiveChild(ctx, tools.map(tool => tool.callId));
  for (const tool of tools) for (const event of tool.events) ctx.params.emit(event);
  ctx.params.emit({
    type: "done",
    ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(stopReason === "tool_use" ? { endTurn: false } : {}),
  });
  ctx.resolveTurn();
}

function cancelCapturedPrompt(ctx: GrokTurnCtx): void {
  if (ctx.settled || ctx.cancelled || ctx.aborted || !ctx.sessionId) return;
  ctx.cancelled = true;
  ctx.cancelTimer = setTimeout(() => finishGrokDone(ctx, "tool_use", false), CANCEL_SETTLE_MS);
  if (!writeJsonRpcFrame(ctx.params.child, buildSessionCancelFrame(ctx.sessionId))) finishGrokDone(ctx, "tool_use", false);
}

function applyTrailingParkedConfigUpdates(ctx: GrokTurnCtx, frames: readonly ClassifiedAcpFrame[], startIndex: number): void {
  if (!ctx.parked || !ctx.parkedLiveHandle) return;
  for (let j = startIndex; j < frames.length; j++) {
    const trailing = frames[j]!;
    if (trailing.kind !== "notification" || trailing.method !== "session/update") continue;
    const p = trailing.params && typeof trailing.params === "object"
      ? trailing.params as { sessionId?: unknown; update?: Record<string, unknown> } : undefined;
    if (p && p.sessionId === ctx.sessionId && p.update?.sessionUpdate === "config_option_update") {
      const updated = parseAcpConfigOptions(p.update.configOptions);
      if (updated) ctx.parkedLiveHandle.configOptions = updated;
    }
  }
}

function attachGrokTurnListeners(ctx: GrokTurnCtx): void {
  const { child, incoming, turnTimeoutMs } = ctx.params;
  const onStdinError = (): void => { /* handled via writeJsonRpcFrame / close; prevents uncaught EPIPE */ };
  const onStdout = (chunk: Buffer | string): void => {
    if (ctx.settled) return;
    const batch = ctx.decoder.push(chunk);
    if (batch.overflow) return failGrok(ctx, "grok_acp_protocol", "Grok Build (ACP) exceeded the stdout frame byte limit.");
    if (batch.invalidLines > 0) return failGrok(ctx, "grok_acp_protocol", "Grok Build (ACP) emitted an invalid JSON-RPC frame.");
    for (let i = 0; i < batch.frames.length; i++) {
      handleGrokFrame(ctx, batch.frames[i]!);
      if (ctx.settled) { applyTrailingParkedConfigUpdates(ctx, batch.frames, i + 1); break; }
    }
  };
  const onStderr = (chunk: Buffer | string): void => {
    if (ctx.stderrTail.length >= 8192) return;
    ctx.stderrTail = (ctx.stderrTail + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(0, 8192);
  };
  const onChildError = (error: NodeJS.ErrnoException): void => {
    ctx.spawnFailed = acpSpawnCreatedNoProcess(child, error);
    failGrok(ctx, "grok_acp_unavailable", GROK_ACP_INSTALL_HINT);
  };
  const onChildClose = (): void => {
    if (ctx.settled) return;
    const flushed = ctx.decoder.flush();
    if (!flushed.overflow && flushed.invalidLines === 0) {
      for (const frame of flushed.frames) { handleGrokFrame(ctx, frame); if (ctx.settled) return; }
    }
    if (ctx.aborted) { ctx.settled = true; ctx.detachListeners(); ctx.resolveTurn(); return; }
    if (flushed.overflow || flushed.invalidLines) return failGrok(ctx, "grok_acp_protocol", "Grok Build (ACP) emitted an invalid final frame.");
    if (ctx.batcher.getPending()) return finishGrokDone(ctx, "tool_use", false);
    failFromClassifiedError(ctx, { stderr: ctx.stderrTail });
  };
  const onChildExit = (): void => {
    if (!ctx.settled) ctx.exitTimer = setTimeout(onChildClose, EXIT_DRAIN_MS);
  };
  ctx.onAbort = (): void => {
    ctx.aborted = true;
    if (ctx.settled) return;
    if (ctx.promptSent && ctx.sessionId && !ctx.cancelled) {
      ctx.cancelled = true;
      ctx.cancelTimer = setTimeout(() => {
        if (!ctx.settled) { ctx.settled = true; ctx.detachListeners(); ctx.resolveTurn(); }
      }, CANCEL_SETTLE_MS);
      writeJsonRpcFrame(child, buildSessionCancelFrame(ctx.sessionId));
      return;
    }
    ctx.settled = true;
    ctx.detachListeners();
    ctx.resolveTurn();
  };
  const heartbeat = setInterval(() => {
    if (!ctx.settled && !ctx.aborted) ctx.params.emit({ type: "heartbeat" });
  }, 15_000);
  heartbeat.unref?.();
  ctx.detachListeners = (): void => {
    clearInterval(heartbeat);
    clearTimeout(ctx.turnTimer);
    clearTimeout(ctx.cancelTimer);
    clearTimeout(ctx.exitTimer);
    incoming.abortSignal?.removeEventListener("abort", ctx.onAbort);
    child.stdin?.off("error", onStdinError);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    child.off("error", onChildError);
    child.off("exit", onChildExit);
    child.off("close", onChildClose);
  };
  ctx.turnTimer = setTimeout(() => failGrok(ctx, "grok_acp_protocol", "Grok Build (ACP) turn timed out."), turnTimeoutMs);
  child.stdin?.on("error", onStdinError);
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  child.on("error", onChildError);
  child.once("exit", onChildExit);
  child.once("close", onChildClose);
  incoming.abortSignal?.addEventListener("abort", ctx.onAbort, { once: true });
}

/** Drive one Grok Build (ACP) turn over stdio, managing parked live reuse and reaping. */
export async function runGrokAcpTurn(params: GrokTurnParams): Promise<void> {
  const { child, workspace, incoming, resumed, clientVersion, reap } = params;
  const live = resumed?.live;
  let resolveTurn!: () => void;
  const donePromise = new Promise<void>(resolve => { resolveTurn = resolve; });

  const ctx: GrokTurnCtx = {
    params, activeResumed: resumed, nextId: live?.nextId ?? 1, sessionId: resumed?.sessionId,
    allowsEmbeddedContext: live?.allowsEmbeddedContext ?? false,
    allowsImage: live?.allowsImage ?? false, allowsAudio: live?.allowsAudio ?? false, supportsResume: live?.supportsResume ?? false,
    supportsLoad: live?.supportsLoad ?? false, supportsSystemPrompt: false,
    configOptions: live?.configOptions,
    batcher: createAcpToolBatcher({
      initialRejectedIds: live?.seenToolCalls,
      capture: params.parsed.options.toolChoice || params.parsed.context.tools?.length
        ? params.tools.capture : params.captureHooks?.captureToolCall ?? params.tools.capture,
      canCapture: () => ctx.promptSent && !ctx.aborted && !ctx.settled,
      hasPromptReplied: () => ctx.settled,
      onSettleToolUse: () => cancelCapturedPrompt(ctx),
      onSettleDeferred: outcome => outcome.kind === "done" ? ctx.finishDone(outcome.stopReason) : failGrok(ctx, "grok_acp_cancelled"),
    }),
    assistantParts: [], textBuffer: "", stderrTail: "",
    spawnFailed: false, parked: false, promptSent: false, cancelled: false,
    aborted: Boolean(incoming.abortSignal?.aborted), settled: false, stage: { name: "done" },
    decoder: new NdjsonLineDecoder({
      maxLineBytes: MAX_ACP_LINE_BYTES, maxTotalBytes: MAX_ACP_TOTAL_BYTES,
      allowLeadingBanners: !live, initialTail: resumed?.liveTail ?? "", utf8Decoder: live?.utf8Decoder,
    }),
    detachListeners: () => {}, onAbort: () => {},
    finishDone: stopReason => finishGrokDone(ctx, stopReason),
    resolveTurn,
  };
  attachGrokTurnListeners(ctx);

  if (ctx.aborted) ctx.onAbort();
  else if (live && ctx.sessionId) applyGrokModelOrPrompt(ctx);
  else {
    const id = ctx.nextId++;
    ctx.stage = { name: "initialize", id };
    if (!writeJsonRpcFrame(child, buildInitializeFrame(id, clientVersion, {}))) {
      failGrok(ctx, "grok_acp_unavailable", GROK_ACP_INSTALL_HINT);
    }
  }

  await donePromise;

  if (!ctx.parked) {
    let retainWorkspace = false;
    if (!ctx.spawnFailed) {
      try { await reap(child, ctx.aborted); } catch (error) {
        if (error instanceof AcpCleanupError) retainWorkspace = true;
      }
    }
    if (!retainWorkspace) await workspace.remove().catch(() => { /* best-effort workspace removal */ });
  }
  if (ctx.thrownError !== undefined) throw ctx.thrownError;
}
