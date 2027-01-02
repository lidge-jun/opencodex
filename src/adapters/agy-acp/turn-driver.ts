/**
 * Per-turn ACP stdio lifecycle driver for Antigravity CLI (`agy acp --sandbox`): launch prep,
 * synchronous spawning, stream/stderr-scanner wiring, live-child parking, post-cancel/end-turn
 * session retention, and teardown. Protocol frame handling lives in `./turn-protocol.ts`.
 */
import type { AdapterEvent } from "../../types";
import { createAcpToolBatcher, waitForCancelSettlement } from "../acp-core/capture-turn";
import { isLiveAcpChildUsable, parkLiveAcpChild } from "../acp-core/live-child";
import { attachRawTurnStreams, createRawLinePump, runAcpTurnAbort } from "../acp-core/turn-io";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  UnsupportedAcpMedia,
  classifyFrame,
  initializeFrame,
  mapAcpUsage,
} from "./acp";
import { AGY_INSTALL_HINT, readAgyExecutable } from "./binary";
import { agyAcpNetworkEnv, InvalidProviderEgressError } from "./env";
import { AcpInvalidArgumentGate } from "./error-envelope";
import {
  AGY_ACCOUNT_HINT,
  AGY_ACP_ARGS,
  AGY_ACP_CANCEL_GRACE_MS,
  agyChangedLogin,
  agyFailure,
  agyInvalidRequest,
  agyStartupDrop,
} from "./errors";
import { idleReclaimedAgySessions } from "./idle-resume";
import type { AgyHandoff } from "./parked-tools";
import { parseConfigOptions, proveModel } from "./options";
import { AcpTurnOutput } from "./output-redaction";
import { AgyAcpCleanupError, agySpawnCreatedNoProcess, type AgyAcpChild } from "./process";
import { launchForProfile } from "./profiles";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE, AcpQuotaBannerGate } from "./quota-banner";
import { retireAgySession } from "./recovery";
import {
  agyDescendants,
  canonicalMessages,
  endTurnSessionKey,
  keepSession,
  prefixHashOf,
  rememberDefaultRoute,
  systemKeyOf,
  type LiveAgy,
  type ResumeFrom,
  type StderrState,
} from "./session-store";
import { createHarnessFailureScanner } from "./stderr";
import {
  checkSelectedModel,
  checkSelectedThinking,
  failAgyTurn,
  handleAgyFrame,
  listenForAgyTools,
  onAgyReply,
  retireCurrentSession,
  sendAgyRequest,
  settleCleanEndTurn,
  type AgyCapturedTool,
  type AgyTurnCtx,
  type AgyTurnParams,
} from "./turn-protocol";

const CANCEL_SETTLE_MS = 3_000;

function goLiveAgy(ctx: AgyTurnCtx, pending: string): LiveAgy | undefined {
  if (ctx.stderrState.failed || !isLiveAcpChildUsable(ctx.child)) return undefined;
  if (!parseConfigOptions(ctx.lastConfigOptions)) return undefined;
  ctx.detachTurn();
  const seen = ctx.batcher.allSeenIds();
  const refuseIdle = () => ctx.bridge?.failPending("The prompt has finished.");
  refuseIdle();
  ctx.bridge?.setBatchHandler(refuseIdle);
  let configOptions = ctx.lastConfigOptions;
  const parked = parkLiveAcpChild({
    child: ctx.child,
    pendingTail: pending,
    reap: () => ctx.turn.reap(ctx.child),
    reapBeforeEndOnPosix: true,
    onIdleJsonLine: frame => {
      const params = frame.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; toolCallId?: unknown; configOptions?: unknown } } | undefined;
      const update = params?.update;
      if (typeof update?.toolCallId === "string") seen.add(update.toolCallId);
      if (
        frame.method === "session/update"
        && (params?.sessionId === undefined || params.sessionId === ctx.sessionId)
        && update?.sessionUpdate === "config_option_update"
      ) {
        configOptions = update.configOptions;
        if (!parseConfigOptions(update.configOptions)) return false;
      }
    },
    onGone: () => {
      ctx.bridge?.close();
      if (ctx.sessionId) idleReclaimedAgySessions.remove(ctx.profileKey, ctx.sessionId);
    },
  });
  if (parked.isGone()) { parked.detach(); return undefined; }
  const liveHandle: LiveAgy = {
    child: ctx.child, stderrState: ctx.stderrState, nextId: ctx.nextId, toolBridge: ctx.bridge, supportsResume: ctx.supportsResume,
    get configOptions() { return configOptions; },
    set configOptions(value: unknown) { configOptions = value; },
    allowsAudio: ctx.allowsAudio, allowsEmbeddedContext: ctx.allowsEmbeddedContext,
    allowsImage: ctx.allowsImage, toolsKey: ctx.turn.toolsKey, executableIdentity: ctx.turn.executableIdentity,
    profileKey: ctx.profileKey, seen, claim: parked.claim, release: () => parked.release().finally(() => ctx.bridge?.close()),
  };
  ctx.stderrState.onFailure = action => {
    if (action === "fail_and_retire" && ctx.sessionId) retireAgySession(ctx.sessionId);
    if (ctx.sessionId) idleReclaimedAgySessions.remove(ctx.profileKey, ctx.sessionId);
    void liveHandle.release().catch(() => { /* best-effort live release */ });
  };
  return liveHandle;
}

async function reapAgyOrDropWorkspace(ctx: AgyTurnCtx, immediate = false): Promise<void> {
  try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }
  try {
    await ctx.turn.reap(ctx.child, immediate);
  } catch (error) {
    if (!(error instanceof AgyAcpCleanupError)) await ctx.turn.workspace.remove().catch(() => { /* best-effort */ });
    throw error;
  }
}

async function keepAfterAgyEndTurn(ctx: AgyTurnCtx): Promise<LiveAgy | undefined> {
  const lv = goLiveAgy(ctx, ctx.pump.takeBuffer());
  if (lv) return lv;
  await reapAgyOrDropWorkspace(ctx);
  return undefined;
}

async function keepAfterAgyCancel(ctx: AgyTurnCtx, callId: string, terminal: AdapterEvent): Promise<void> {
  const { turn } = ctx;
  let cancelledReply = false;
  const settlement = await waitForCancelSettlement({
    child: ctx.child, sessionId: ctx.sessionId!, promptId: ctx.promptIdSent, promptReplied: ctx.promptReplied,
    initialTail: ctx.pump.takeBuffer(), settleMs: ctx.supportsResume ? CANCEL_SETTLE_MS : 250, abortSignal: turn.incoming.abortSignal,
    registerExternalStop: stop => { ctx.stopCancelSettlement = stop; },
    onFrame: frame => {
      if (frame.id === ctx.promptIdSent && frame.result) cancelledReply = true;
      const p = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
      const u = p?.sessionId === ctx.sessionId ? p?.update : undefined;
      if (u?.sessionUpdate === "config_option_update") ctx.lastConfigOptions = u.configOptions;
      // Same-step siblings: agy announces them as failed once cancelled; capture(u, true) accepts them.
      if (
        u && (!cancelledReply || u.status === "failed" || u.status === "cancelled")
        && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")
        && typeof u.toolCallId === "string" && u.toolCallId !== ctx.batcher.getPending()?.id
        && !ctx.batcher.batchIds.has(u.toolCallId) && !ctx.batcher.rejectedToolCalls.has(u.toolCallId)
      ) {
        const sib = turn.tools.capture(u, true);
        if (sib) { ctx.batcher.batchIds.add(u.toolCallId); ctx.batcher.batchTools.push(sib); }
      }
    },
  });
  const replyUsage = settlement.reply ? mapAcpUsage(settlement.reply.usage) : undefined;
  if (replyUsage && terminal.type === "done") terminal.usage = replyUsage;
  if (turn.incoming.abortSignal?.aborted || ctx.stderrState.failed) {
    await reapAgyOrDropWorkspace(ctx, true);
    await turn.workspace.remove().catch(() => { /* best-effort workspace removal */ });
    return;
  }
  if (!ctx.supportsResume || !ctx.owner || ctx.owner.signal.aborted) return turn.cleanup(turn.workspace, ctx.child);
  const lv = settlement.replied ? goLiveAgy(ctx, settlement.tail) : undefined;
  const prefixHash = prefixHashOf(turn.parsed.context.messages);
  const ids = [callId];
  for (const sibling of ctx.batcher.batchTools) {
    const first = sibling.events[0];
    if (first?.type === "tool_call_start") ids.push(first.id);
  }
  const toolWait = { ids, ...turn.toolOwner };
  if (lv) return keepSession(ctx.owner, callId, ctx.sessionId!, turn.workspace, turn.requested, ctx.systemKey, ctx.profileKey, lv, prefixHash, turn.account, toolWait);
  await reapAgyOrDropWorkspace(ctx);
  keepSession(ctx.owner, callId, ctx.sessionId!, turn.workspace, turn.requested, ctx.systemKey, ctx.profileKey, undefined, prefixHash, turn.account, toolWait);
}

function finalizeAgyEndTurn(ctx: AgyTurnCtx, endLive: LiveAgy | undefined, aborted: boolean): void {
  const { turn } = ctx;
  const endKey = !aborted && !turn.incoming.abortSignal?.aborted
    ? endTurnSessionKey(turn.requested, [...canonicalMessages(turn.parsed.context.messages), { role: "assistant", text: ctx.emittedText }])
    : undefined;
  if (endKey && ctx.owner) {
    keepSession(ctx.owner, endKey, ctx.sessionId!, turn.workspace, turn.requested, ctx.systemKey, ctx.profileKey, endLive, undefined, turn.account);
  } else if (endLive) {
    void endLive.release().then(() => turn.workspace.remove().catch(() => { /* best-effort */ }), () => { /* retain on reap failure */ });
  } else {
    void turn.workspace.remove().catch(() => { /* best-effort workspace removal */ });
  }
}

function finishAgyTurn(
  ctx: AgyTurnCtx,
  terminal: AdapterEvent | undefined,
  aborted = false,
  refusal?: { error: unknown },
): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.replayAbort.abort();
  ctx.cancelWaitCleanup();
  ctx.detachTurn();
  ctx.bridge?.setBatchHandler(undefined);
  clearTimeout(ctx.turnTimer);
  const { turn } = ctx;
  turn.incoming.abortSignal?.removeEventListener("abort", ctx.onAbort);
  const alive = !aborted && !turn.incoming.abortSignal?.aborted;
  const first = terminal?.type === "done" && terminal.stopReason === "tool_use" && ctx.sessionId && alive
    ? ctx.batcher.getPending()?.events[0]
    : undefined;
  const keepFor = first?.type === "tool_call_start" ? first.id : undefined;
  const keepEndTurn = Boolean(ctx.owner && ctx.supportsResume && !keepFor && terminal?.type === "done"
    && !terminal.stopReason && ctx.promptReplied && ctx.sessionId && alive);
  let endTurnReapedOk = false;
  let endLive: LiveAgy | undefined;
  const reaped = (
    keepFor ? keepAfterAgyCancel(ctx, keepFor, terminal!)
      : keepEndTurn ? keepAfterAgyEndTurn(ctx).then(lv => { endLive = lv; endTurnReapedOk = true; })
      : aborted && !ctx.spawnFailed ? turn.reap(ctx.child, true).then(() => turn.workspace.remove())
      : turn.cleanup(turn.workspace, ctx.spawnFailed ? undefined : ctx.child)
  ).finally(() => { if (!endLive) ctx.bridge?.close(); }).catch(error => {
    if (!refusal || !(error instanceof AgyAcpCleanupError)) throw error;
  });
  if (!keepFor && !keepEndTurn) try { ctx.child.stdout?.destroy(); } catch { /* already closed */ }

  void reaped.finally(() => {
    if (!aborted && !turn.incoming.abortSignal?.aborted && terminal) {
      if (terminal.type === "error" && terminal.code === AGY_ACP_QUOTA_EXHAUSTED_CODE) {
        ctx.invalidEnvelope.finish();
        ctx.quotaBanner.finishAsQuotaExhausted();
      } else {
        ctx.invalidEnvelope.flush();
        ctx.quotaBanner.flush();
      }
      ctx.output.flush();
    }
  }).then(() => {
    if (ctx.stderrState.failed && !aborted) {
      terminal = agyFailure("agy_acp_harness_failed");
      if (endLive) void endLive.release().then(() => turn.workspace.remove()).catch(() => { /* best-effort */ });
    }
    if (keepEndTurn && endTurnReapedOk && !ctx.stderrState.failed) finalizeAgyEndTurn(ctx, endLive, aborted);
    if (!aborted && !turn.incoming.abortSignal?.aborted && terminal) {
      if (terminal.type === "done" && turn.account === "default" && !turn.toolOwner.login) {
        const firstCall = ctx.batcher.getPending()?.events[0];
        if (terminal.stopReason === "tool_use" && firstCall?.type === "tool_call_start") {
          rememberDefaultRoute(turn.parsed, turn.requested, ctx.systemKey, turn.toolOwner, "", firstCall.id);
        } else if (!terminal.stopReason && ctx.promptReplied) {
          rememberDefaultRoute(turn.parsed, turn.requested, ctx.systemKey, turn.toolOwner, ctx.emittedText);
        }
      }
      if (terminal.type === "done" && terminal.stopReason === "tool_use") {
        for (const tool of ctx.batcher.allCapturedTools()) for (const ev of tool.events) turn.emit(ev);
      }
      turn.emit(terminal);
    }
    if (refusal) ctx.rejectTurn(refusal.error);
    else ctx.resolveTurn();
  }).catch(ctx.rejectTurn);
}

async function prepareAgyLaunch(turn: AgyTurnParams): Promise<{
  profile: ReturnType<typeof launchForProfile>;
  baseEnv: Record<string, string>;
  resumeFrom?: ResumeFrom;
  profileKey: string;
} | undefined> {
  const { workspace, parsed, incoming, emit } = turn;
  let resumeFrom = turn.resumeFrom;
  let profile: ReturnType<typeof launchForProfile>;
  try {
    profile = launchForProfile(turn.account, turn.version, turn.profilesDir);
  } catch {
    if (resumeFrom?.live) await resumeFrom.live.release();
    await turn.cleanup(workspace);
    emit(turn.sameLogin() ? agyFailure("agy_acp_unavailable", AGY_ACCOUNT_HINT) : agyChangedLogin());
    return undefined;
  }
  let baseEnv: Record<string, string>;
  try {
    baseEnv = agyAcpNetworkEnv(workspace, turn.provider);
  } catch (error) {
    if (resumeFrom?.live) await resumeFrom.live.release();
    await turn.cleanup(workspace);
    if (error instanceof InvalidProviderEgressError) {
      emit(agyInvalidRequest("agy_acp_invalid_proxy", "The Antigravity CLI (ACP) provider proxy configuration is invalid."));
      return undefined;
    }
    throw error;
  }
  const profileKey = JSON.stringify([profile.args, profile.env, baseEnv, turn.toolOwner.login]);
  if (resumeFrom && (resumeFrom.profileKey !== profileKey || (resumeFrom.live && resumeFrom.live.profileKey !== profileKey))) {
    const previous = resumeFrom.live;
    resumeFrom = undefined;
    await previous?.release();
  }
  if (!resumeFrom && !turn.prompt) {
    try {
      turn.prompt = await turn.fitImages(parsed, incoming.abortSignal, { workBudget: turn.imageWorkBudget });
    } catch (error) {
      await turn.cleanup(workspace);
      if (!incoming.abortSignal?.aborted) {
        emit(agyInvalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
      }
      return undefined;
    }
    if (incoming.abortSignal?.aborted || readAgyExecutable(turn.binary)?.identity !== turn.executableIdentity) {
      await turn.cleanup(workspace);
      if (!incoming.abortSignal?.aborted) emit(agyFailure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
      return undefined;
    }
  }
  if (!turn.sameLogin()) {
    await resumeFrom?.live?.release();
    await turn.cleanup(workspace);
    emit(agyChangedLogin());
    return undefined;
  }
  return { profile, baseEnv, resumeFrom, profileKey };
}

function createAgyTurnCtx(
  turn: AgyTurnParams,
  child: AgyAcpChild,
  resumeFrom: ResumeFrom | undefined,
  profileKey: string,
  stderrState: StderrState,
  resolveTurn: () => void,
  rejectTurn: (error: unknown) => void,
  pendingOutput?: AcpTurnOutput,
): AgyTurnCtx {
  const live = resumeFrom?.live;
  const emitOutput = (type: "text_delta" | "thinking_delta", text: string): void => {
    if (!text) return;
    if (type === "text_delta") ctx.emittedText += text;
    turn.emit(type === "text_delta" ? { type, text } : { type, thinking: text });
  };
  const output = pendingOutput?.resume(emitOutput) ?? new AcpTurnOutput(emitOutput);
  const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
  const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));

  const ctx: AgyTurnCtx = {
    turn, owner: turn.toolOwner.login ? turn.parsed._acpResumeOwner : undefined, profileKey,
    systemKey: systemKeyOf(turn.parsed), child, live, resumeFrom, bridge: live?.toolBridge, supportsResume: live?.supportsResume ?? Boolean(live),
    promptReplied: false, startNewSession: () => {}, outstanding: new Map(), nextId: live?.nextId ?? 1,
    detachTurn: () => {}, cancelWaitCleanup: () => {}, stopCancelSettlement: () => {}, settled: false,
    replayAbort: new AbortController(), replayPreparing: false, spawnFailed: false, stderrState,
    allowsAudio: live?.allowsAudio === true, allowsEmbeddedContext: live?.allowsEmbeddedContext === true,
    systemOnSession: false, allowsImage: live?.allowsImage ?? false, lastConfigOptions: live?.configOptions,
    configState: [], modelSetterPending: false, fixedThinking: false, prompting: false, emittedText: "",
    sawNonWhitespaceText: false, refusedBuiltinPermission: false, suppressFalseRestartNotice: false,
    output, quotaBanner, invalidEnvelope, resolveTurn, rejectTurn,
    turnTimer: setTimeout(() => failAgyTurn(ctx, "agy_acp_protocol", "timed out"), turn.turnTimeoutMs),
    finish: (terminal, aborted, refusal) => finishAgyTurn(ctx, terminal, aborted, refusal),
    onAbort: () => {
      if (ctx.settled) return;
      ctx.cancelWaitCleanup = runAcpTurnAbort({
        child, sessionId: ctx.sessionId, prompting: ctx.prompting, promptReplied: ctx.promptReplied,
        promptId: ctx.promptIdSent, graceMs: AGY_ACP_CANCEL_GRACE_MS, abortSignal: turn.incoming.abortSignal,
        onAbort: ctx.onAbort, turnTimer: ctx.turnTimer, detachTurn: ctx.detachTurn, takeBuffer: () => ctx.pump.takeBuffer(),
        isPromptReply: (raw, promptId) => { const f = classifyFrame(raw); return f.kind === "response" && f.id === promptId; },
        onFinishAborted: () => finishAgyTurn(ctx, undefined, true),
      });
    },
    pump: createRawLinePump({
      initialBuffer: resumeFrom?.liveTail ?? "", initialSawFrame: false,
      maxLineBytes: MAX_ACP_LINE_BYTES, maxTotalBytes: MAX_ACP_TOTAL_BYTES,
      isSettled: () => ctx.settled,
      onFrame: raw => handleAgyFrame(ctx, raw),
      onMalformedLine: () => failAgyTurn(ctx, "agy_acp_protocol", "malformed frame"),
      onLineLimit: () => failAgyTurn(ctx, "agy_acp_protocol", "frame over the line limit"),
      onTotalLimit: () => failAgyTurn(ctx, "agy_acp_protocol", "output over the turn limit"),
    }),
    batcher: createAcpToolBatcher<AgyCapturedTool>({
      capture: (raw, sibling) => turn.tools.capture(raw, sibling),
      initialRejectedIds: live?.seen,
      canCapture: () => ctx.prompting && !ctx.settled && !turn.incoming.abortSignal?.aborted,
      hasPromptReplied: () => ctx.promptReplied,
      validatePrimary: () => checkSelectedModel(ctx),
      onFirstCaptured: () => { ctx.invalidEnvelope.flush(); ctx.quotaBanner.onNonTextActivity(); },
      onSettleToolUse: () => {
        if (!checkSelectedModel(ctx) || !checkSelectedThinking(ctx)) return;
        finishAgyTurn(ctx, { type: "done", stopReason: "tool_use", endTurn: false, usage: ctx.provisionalUsage ?? ctx.promptReplyUsage });
      },
      onSettleDeferred: deferred => {
        if (deferred.kind === "cancelled") return failAgyTurn(ctx, "agy_acp_cancelled");
        settleCleanEndTurn(ctx, deferred.stopReason, deferred.usage ?? ctx.provisionalUsage);
      },
    }),
  };
  return ctx;
}

/** Drive one Antigravity ACP turn over stdio, managing reuse, redaction, capture tools, and cleanup. */
export async function driveAgyTurn(turn: AgyTurnParams): Promise<void> {
  const launched = await prepareAgyLaunch(turn);
  if (!launched) return;
  const { profile, baseEnv, resumeFrom, profileKey } = launched;
  const live = resumeFrom?.live;
  // Spawn synchronously here so error listeners attach in the same microtask as spawnChild.
  let child: AgyAcpChild;
  try {
    child = live?.child ?? turn.spawnChild(turn.binary, [...AGY_ACP_ARGS, ...profile.args], { cwd: turn.workspace.dir, env: { ...baseEnv, ...profile.env } });
    if (!live && turn.observeLinux && child.pid !== undefined) agyDescendants.set(child, turn.observeLinux(child.pid));
  } catch {
    await turn.cleanup(turn.workspace);
    turn.emit(agyFailure("agy_acp_unavailable", AGY_INSTALL_HINT));
    return;
  }
  return runAgyChild(turn, child, profileKey, resumeFrom);
}

export function continueAgyChild(turn: AgyTurnParams, resume: ResumeFrom & { live: LiveAgy }, handoff: AgyHandoff) {
  return runAgyChild(turn, resume.live.child, resume.profileKey, resume, handoff);
}

function runAgyChild(turn: AgyTurnParams, child: AgyAcpChild, profileKey: string, resumeFrom?: ResumeFrom, handoff?: AgyHandoff): Promise<void> {
  const live = resumeFrom?.live;
  const stderrState: StderrState = live?.stderrState ?? { onFailure: () => {}, failed: false };
  let resolveTurn!: () => void;
  let rejectTurn!: (error: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
  if (handoff?.output && handoff.promptId === undefined) {
    handoff.output.resume((type, text) => turn.emit(type === "text_delta" ? { type, text } : { type, thinking: text })).flush();
  }
  const ctx = createAgyTurnCtx(turn, child, resumeFrom, profileKey, stderrState, resolveTurn, rejectTurn,
    handoff?.promptId !== undefined ? handoff.output : undefined);

  stderrState.onFailure = action => {
    const targetId = ctx.sessionId ?? ctx.resumeFrom?.sessionId;
    if (action === "fail_and_retire") retireCurrentSession(ctx);
    else if (targetId) idleReclaimedAgySessions.remove(profileKey, targetId);
    if (ctx.settled) ctx.stopCancelSettlement();
    else failAgyTurn(ctx, "agy_acp_harness_failed");
  };

  const lostStream = (reason: string) => {
    const startup = [...ctx.outstanding.values()].some(kind => kind === "initialize" || kind === "session/new");
    if (startup && !turn.sent.count && !ctx.stderrState.failed) return ctx.finish(agyStartupDrop());
    failAgyTurn(ctx, "agy_acp_protocol", reason);
  };
  const streams = attachRawTurnStreams({
    child,
    isLiveReuse: Boolean(live),
    isSettled: () => ctx.settled,
    pump: ctx.pump,
    abortSignal: turn.incoming.abortSignal,
    onAbort: ctx.onAbort,
    onHeartbeat: () => turn.emit({ type: "heartbeat" }),
    onChildError: error => {
      ctx.spawnFailed = agySpawnCreatedNoProcess(child, error);
      failAgyTurn(ctx, "agy_acp_unavailable", AGY_INSTALL_HINT);
    },
    onMissingStreams: () => failAgyTurn(ctx, "agy_acp_unavailable", AGY_INSTALL_HINT),
    onUnexpectedClose: code => lostStream(`exited before answering${typeof code === "number" ? `, exit code ${code}` : ""}`),
    onUnexpectedStdoutEnd: () => lostStream("stdout ended before answering"),
    onStderrData: createHarnessFailureScanner(action => { stderrState.failed = true; stderrState.onFailure(action); }),
  });
  ctx.detachTurn = streams.detach;
  if (!streams.hasStreams) return finished;

  if (turn.incoming.abortSignal?.aborted) ctx.onAbort();
  else if (handoff?.promptId !== undefined && live && ctx.resumeFrom) {
    ctx.sessionId = ctx.resumeFrom.sessionId;
    ctx.configState = parseConfigOptions(live.configOptions) ?? [];
    ctx.fixedThinking = handoff.fixedThinking;
    ctx.deliveredTools = true;
    ctx.prompting = true;
    ctx.promptIdSent = handoff.promptId;
    ctx.outstanding.set(handoff.promptId, "prompt");
    const proof = proveModel(ctx.configState, "selected", turn.requested);
    if (proof.ok) ctx.target = proof.target;
    listenForAgyTools(ctx);
    for (const frame of handoff.frames) {
      if (ctx.settled) break;
      handleAgyFrame(ctx, frame);
    }
  } else if (live && ctx.resumeFrom) onAgyReply(ctx, "session/resume", { sessionId: ctx.resumeFrom.sessionId, configOptions: live.configOptions }, undefined);
  else sendAgyRequest(ctx, "initialize", id => initializeFrame(id, turn.clientVersion));

  return finished;
}
