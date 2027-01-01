/**
 * Per-turn ACP stdio lifecycle driver for `cursor-agent --disable-auto-update acp`: spawning,
 * stream attachment, live-child parking, post-cancel/end-turn session retention, and teardown.
 * Protocol frame handling lives in `./turn-protocol.ts`.
 */
import type { AdapterEvent, OcxAssistantContentPart, OcxMessage } from "../../types";
import { createAcpToolBatcher, waitForCancelSettlement } from "../acp-core/capture-turn";
import { isLiveAcpChildUsable, parkLiveAcpChild } from "../acp-core/live-child";
import { attachRawTurnStreams, createRawLinePump, runAcpTurnAbort } from "../acp-core/turn-io";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  classifyFrame,
  cursorFailure,
  initializeFrame,
  mapCursorAcpUsage,
  parseConfigOptions,
} from "./acp";
import { CURSOR_ACP_DEFAULT_ARGS, CURSOR_ACP_INSTALL_HINT } from "./binary";
import { CursorTodoTracker } from "./ext";
import { CursorAcpCleanupError, cursorSpawnCreatedNoProcess, type CursorAcpChild } from "./process";
import { keepCursorSession, type LiveCursorChild } from "./session-cache";
import {
  failCursorTurn,
  handleCursorFrame,
  handlePostCancelFrame,
  hasModelConfigOption,
  mergeContextCheckpoint,
  selectModelAndPrompt,
  sendCursorRequest,
  type CursorCapturedTool,
  type CursorTurnCtx,
  type CursorTurnParams,
} from "./turn-protocol";

const CANCEL_GRACE_MS = 1_500;
const CANCEL_SETTLE_MS = 3_000;

function buildAssistantPrefixMessage(emittedText: string, emittedTools: readonly CursorCapturedTool[]): OcxMessage {
  const parts: OcxAssistantContentPart[] = [];
  if (emittedText.trim()) parts.push({ type: "text", text: emittedText });
  for (const tool of emittedTools) {
    parts.push({ type: "toolCall", id: tool.callId, name: tool.wireName, arguments: tool.args });
  }
  return { role: "assistant", content: parts, timestamp: 0 };
}

function goLive(ctx: CursorTurnCtx, pending: string): LiveCursorChild | undefined {
  if (!isLiveAcpChildUsable(ctx.child)) return undefined;
  const seenToolCalls = ctx.batcher.allSeenIds();
  let rawConfigOptions = ctx.lastConfigOptions;
  const parked = parkLiveAcpChild({
    child: ctx.child,
    pendingTail: pending,
    reap: () => ctx.turn.reap(ctx.child),
    onIdleJsonLine: frame => {
      const params = frame.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; toolCallId?: unknown; configOptions?: unknown } } | undefined;
      const update = params?.update;
      if (typeof update?.toolCallId === "string") seenToolCalls.add(update.toolCallId);
      if (
        frame.method === "session/update"
        && (params?.sessionId === undefined || params.sessionId === ctx.sessionId)
        && update?.sessionUpdate === "config_option_update"
      ) {
        if (!parseConfigOptions(update.configOptions)) return false;
        rawConfigOptions = update.configOptions;
      }
    },
  });
  if (parked.isGone()) return undefined;
  return {
    child: ctx.child, nextId: ctx.nextId,
    get rawConfigOptions() { return rawConfigOptions; },
    set rawConfigOptions(value: unknown) { rawConfigOptions = value; },
    modes: ctx.lastModes,
    allowsEmbeddedContext: ctx.allowsEmbeddedContext,
    allowsImage: ctx.allowsImage, allowsAudio: ctx.allowsAudio, supportsResume: ctx.supportsResume, supportsLoad: ctx.supportsLoad,
    toolsKey: ctx.turn.toolsKey, executableIdentity: ctx.turn.executableIdentity,
    profileKey: ctx.turn.profileKey, seenToolCalls, claim: parked.claim, release: parked.release,
  };
}

async function keepAfterToolCancel(
  ctx: CursorTurnCtx,
  terminal: AdapterEvent,
): Promise<void> {
  const { turn } = ctx;
  const owner = turn.parsed._acpResumeOwner;
  const settlement = await waitForCancelSettlement({
    child: ctx.child, sessionId: ctx.sessionId!, promptId: ctx.promptIdSent, promptReplied: ctx.promptReplied,
    initialTail: ctx.pump.takeBuffer(), settleMs: CANCEL_SETTLE_MS, abortSignal: turn.incoming.abortSignal,
    onFrame: frame => handlePostCancelFrame(ctx, frame),
  });
  const replyUsage = mergeContextCheckpoint(
    mapCursorAcpUsage(settlement.reply?.usage) ?? ctx.promptReplyUsage ?? ctx.provisionalUsage,
    ctx.contextCheckpoint,
  );
  if (replyUsage && terminal.type === "done") terminal.usage = replyUsage;
  if (turn.incoming.abortSignal?.aborted || !owner || owner.signal.aborted) {
    try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }
    await turn.reap(ctx.child, true);
    await turn.workspace.remove().catch(() => { /* best-effort workspace removal */ });
    return;
  }
  const allEmitted = ctx.batcher.allCapturedTools();
  const prefixMessages = [...turn.parsed.context.messages, buildAssistantPrefixMessage(ctx.emittedText, allEmitted)];
  const lv = settlement.replied ? goLive(ctx, settlement.tail) : undefined;
  const baseKeep = {
    owner, sessionId: ctx.sessionId!, workspace: turn.workspace, model: turn.requested,
    systemKey: turn.systemKey, toolsKey: turn.toolsKey, profileKey: turn.profileKey,
    executableIdentity: turn.executableIdentity, prefixMessages, lastToolCallIds: allEmitted.map(t => t.callId),
    supportsResume: ctx.supportsResume, supportsLoad: ctx.supportsLoad,
    liveTtlMs: turn.liveTtlMs, resumeTtlMs: turn.resumeTtlMs,
  };
  if (lv) { keepCursorSession({ ...baseKeep, live: lv }); return; }
  try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }
  await turn.reap(ctx.child);
  if (ctx.supportsResume || ctx.supportsLoad) keepCursorSession(baseKeep);
  else await turn.workspace.remove().catch(() => { /* best-effort workspace removal */ });
}

async function keepAfterEndTurn(ctx: CursorTurnCtx): Promise<LiveCursorChild | undefined> {
  const lv = goLive(ctx, ctx.pump.takeBuffer());
  if (lv) return lv;
  try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }
  await ctx.turn.reap(ctx.child);
  return undefined;
}

function finalizeEndTurnKeep(ctx: CursorTurnCtx, endLive: LiveCursorChild | undefined, aborted: boolean): void {
  const { turn } = ctx;
  const owner = turn.parsed._acpResumeOwner;
  if (owner && !aborted && !turn.incoming.abortSignal?.aborted && (endLive || ctx.supportsResume || ctx.supportsLoad)) {
    keepCursorSession({
      owner, sessionId: ctx.sessionId!, workspace: turn.workspace, model: turn.requested,
      systemKey: turn.systemKey, toolsKey: turn.toolsKey, profileKey: turn.profileKey,
      executableIdentity: turn.executableIdentity,
      prefixMessages: [...turn.parsed.context.messages, buildAssistantPrefixMessage(ctx.emittedText, [])],
      supportsResume: ctx.supportsResume, supportsLoad: ctx.supportsLoad,
      ...(endLive ? { live: endLive } : {}),
      liveTtlMs: turn.liveTtlMs, resumeTtlMs: turn.resumeTtlMs,
    });
    return;
  }
  const release = endLive ? endLive.release() : Promise.resolve();
  void release.then(() => turn.workspace.remove().catch(() => { /* best-effort */ }), () => { /* retain on reap failure */ });
}

function finishCursorTurn(
  ctx: CursorTurnCtx,
  terminal: AdapterEvent | undefined,
  aborted = false,
  refusal?: { error: unknown },
): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.cancelWaitCleanup();
  ctx.detachTurn();
  clearTimeout(ctx.turnTimer);
  ctx.turn.incoming.abortSignal?.removeEventListener("abort", ctx.onAbort);
  const owner = ctx.turn.parsed._acpResumeOwner;
  const alive = !aborted && !ctx.turn.incoming.abortSignal?.aborted;
  const drainTools = alive && terminal?.type === "done" && terminal.stopReason === "tool_use"
    && Boolean(ctx.batcher.getPending()) && Boolean(ctx.sessionId);
  const keepEndTurn = Boolean(owner) && alive && !drainTools && terminal?.type === "done" && !terminal.stopReason
    && ctx.promptReplied && Boolean(ctx.sessionId);
  let endLive: LiveCursorChild | undefined;
  const reaped = (
    drainTools ? keepAfterToolCancel(ctx, terminal!)
      : keepEndTurn ? keepAfterEndTurn(ctx).then(lv => { endLive = lv; })
      : aborted && !ctx.spawnFailed ? ctx.turn.reap(ctx.child, true).then(() => ctx.turn.workspace.remove())
      : ctx.turn.cleanup(ctx.turn.workspace, ctx.spawnFailed ? undefined : ctx.child)
  ).catch(error => {
    if (!refusal || !(error instanceof CursorAcpCleanupError)) throw error;
  });
  if (!drainTools && !keepEndTurn) {
    try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }
  }
  void reaped.then(() => {
    const stillAlive = !aborted && !ctx.turn.incoming.abortSignal?.aborted;
    if (keepEndTurn) finalizeEndTurnKeep(ctx, endLive, aborted);
    if (stillAlive && terminal) {
      if (terminal.type === "done" && terminal.stopReason === "tool_use") {
        for (const tool of ctx.batcher.allCapturedTools()) for (const ev of tool.events) ctx.turn.emit(ev);
      }
      ctx.turn.emit(terminal);
    }
    if (refusal) ctx.rejectTurn(refusal.error);
    else ctx.resolveTurn();
  }).catch(ctx.rejectTurn);
}

function createCursorTurnCtx(
  turn: CursorTurnParams,
  child: CursorAcpChild,
  resolveTurn: () => void,
  rejectTurn: (error: unknown) => void,
): CursorTurnCtx {
  const live = turn.resumeFrom?.live;
  const rawOptions = live?.rawConfigOptions;
  const parsedState = parseConfigOptions(rawOptions) ?? [];
  const ctx: CursorTurnCtx = {
    turn, child, resumeFrom: turn.resumeFrom, outstanding: new Map(), nextId: live?.nextId ?? 1,
    supportsResume: live?.supportsResume ?? false, supportsLoad: live?.supportsLoad ?? false,
    allowsEmbeddedContext: live?.allowsEmbeddedContext ?? false,
    allowsImage: live?.allowsImage ?? false, allowsAudio: live?.allowsAudio ?? false, systemOnSession: false,
    sessionId: live ? turn.resumeFrom?.sessionId : undefined,
    lastConfigOptions: rawOptions, lastModes: live?.modes, configState: parsedState,
    hasModelSelector: hasModelConfigOption(parsedState),
    prompting: false, promptReplied: false, settled: false, spawnFailed: false, emittedText: "",
    todos: new CursorTodoTracker(), startNewSession: () => {}, detachTurn: () => {}, cancelWaitCleanup: () => {},
    turnTimer: setTimeout(() => failCursorTurn(ctx, "cursor_acp_protocol", "timed out"), turn.turnTimeoutMs),
    finish: (terminal, aborted, refusal) => finishCursorTurn(ctx, terminal, aborted, refusal),
    onAbort: () => {
      if (ctx.settled) return;
      ctx.cancelWaitCleanup = runAcpTurnAbort({
        child, sessionId: ctx.sessionId, prompting: ctx.prompting, promptReplied: ctx.promptReplied,
        promptId: ctx.promptIdSent, graceMs: CANCEL_GRACE_MS, abortSignal: turn.incoming.abortSignal,
        onAbort: ctx.onAbort, turnTimer: ctx.turnTimer, detachTurn: ctx.detachTurn, takeBuffer: () => ctx.pump.takeBuffer(),
        isPromptReply: (raw, promptId) => { const f = classifyFrame(raw); return f.kind === "response" && f.id === promptId; },
        onFinishAborted: () => finishCursorTurn(ctx, undefined, true),
      });
    },
    pump: createRawLinePump({
      initialBuffer: turn.resumeFrom?.liveTail ?? "", initialSawFrame: Boolean(live),
      maxLineBytes: MAX_ACP_LINE_BYTES, maxTotalBytes: MAX_ACP_TOTAL_BYTES,
      isSettled: () => ctx.settled,
      onFrame: raw => handleCursorFrame(ctx, raw),
      onMalformedLine: () => failCursorTurn(ctx, "cursor_acp_protocol", "malformed frame"),
      onLineLimit: () => failCursorTurn(ctx, "cursor_acp_protocol", "frame over line limit"),
      onTotalLimit: () => failCursorTurn(ctx, "cursor_acp_protocol", "output over turn limit"),
    }),
    batcher: createAcpToolBatcher<CursorCapturedTool>({
      capture: (raw, sibling) => turn.tools.capture(raw, sibling),
      initialRejectedIds: live?.seenToolCalls,
      canCapture: () => ctx.prompting && !ctx.settled && !turn.incoming.abortSignal?.aborted,
      hasPromptReplied: () => ctx.promptReplied,
      onSettleToolUse: () => {
        const usage = mergeContextCheckpoint(ctx.promptReplyUsage ?? ctx.provisionalUsage, ctx.contextCheckpoint);
        finishCursorTurn(ctx, { type: "done", stopReason: "tool_use", endTurn: false, ...(usage ? { usage } : {}) });
      },
      onSettleDeferred: deferred => {
        if (deferred.kind === "cancelled") return failCursorTurn(ctx, "cursor_acp_cancelled");
        if (turn.tools.required) return failCursorTurn(ctx, "required_tool_contract_unsatisfied");
        const usage = mergeContextCheckpoint(deferred.usage ?? ctx.provisionalUsage, ctx.contextCheckpoint);
        finishCursorTurn(ctx, { type: "done", ...(usage ? { usage } : {}), ...(deferred.stopReason ? { stopReason: deferred.stopReason } : {}) });
      },
    }),
    resolveTurn, rejectTurn,
  };
  return ctx;
}

/** Drive one Cursor ACP turn over stdio, managing reuse, capture tools, and cleanup. */
export async function driveCursorTurn(turn: CursorTurnParams): Promise<void> {
  const live = turn.resumeFrom?.live;
  let child: CursorAcpChild;
  try {
    child = live?.child ?? turn.spawnChild(turn.binary, [...CURSOR_ACP_DEFAULT_ARGS], {
      cwd: turn.workspace.dir,
      env: turn.networkEnv,
    });
  } catch {
    await turn.cleanup(turn.workspace);
    turn.emit(cursorFailure("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT));
    return;
  }

  let resolveTurn!: () => void;
  let rejectTurn!: (error: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
  const ctx = createCursorTurnCtx(turn, child, resolveTurn, rejectTurn);

  const streams = attachRawTurnStreams({
    child,
    isLiveReuse: Boolean(live),
    isSettled: () => ctx.settled,
    pump: ctx.pump,
    abortSignal: turn.incoming.abortSignal,
    onAbort: ctx.onAbort,
    onHeartbeat: () => turn.emit({ type: "heartbeat" }),
    onChildError: error => {
      ctx.spawnFailed = cursorSpawnCreatedNoProcess(child, error);
      failCursorTurn(ctx, "cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT);
    },
    onMissingStreams: () => failCursorTurn(ctx, "cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT),
    onUnexpectedClose: code => failCursorTurn(ctx, "cursor_acp_protocol", `exited before answering${typeof code === "number" ? `, exit code ${code}` : ""}`),
    onUnexpectedStdoutEnd: () => failCursorTurn(ctx, "cursor_acp_protocol", "stdout ended before answering"),
  });
  ctx.detachTurn = streams.detach;
  if (!streams.hasStreams) return finished;

  if (turn.incoming.abortSignal?.aborted) ctx.onAbort();
  else if (live && ctx.resumeFrom) selectModelAndPrompt(ctx);
  else sendCursorRequest(ctx, "initialize", id => initializeFrame(id, turn.clientVersion));

  await finished;
}
