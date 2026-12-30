/**
 * Single-attempt ACP JSON-RPC driver for Mistral Vibe (`vibe-acp`). Preserves strict D12
 * zero-output failover signals (`emittedOutput`, `sawPermissionRequest`, `sawToolActivity`),
 * profile-identity fences around dispatch hooks, and Windows exited-leader cleanup rules.
 */
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";
import { writeJsonRpcFrame } from "../acp-core/turn-io";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  VIBE_RETRYING_NOTIFICATION_METHOD,
  buildVibePrompt,
  classifyVibeError,
  extractVibe429ResetAtMs,
  extractVibeIdentity,
  initializeFrame,
  isVibeToolActivityUpdate,
  methodNotFoundFrame,
  parseVibeRetryingNotification,
  permissionCancelledFrame,
  sessionCancelFrame,
  sessionNewFrame,
  sessionPromptFrame,
  VIBE_ACP_IDENTITY_URL,
  vibeAcpFailure,
  sessionUpdateEvent,
  type ClassifiedFrame,
  type JsonRpcId,
  type VibeAcpFailureCode,
} from "./acp";
import { VIBE_ACP_INSTALL_HINT } from "./binary";
import { InvalidProviderEgressError, vibeAcpEnv } from "./env";
import {
  noteVibePoolSelection,
  recordVibeProfileAuthRequired,
  recordVibeProfileSuccess,
} from "./pool";
import {
  isCurrentVibeProfile,
  recordVibeProfileIdentity,
  type VibeProfileLaunchSpec,
} from "./profiles";
import {
  ensureVibeExitHook,
  trackVibeAcpChild,
  vibeProcessRegistry,
  type VibeAcpChild,
  type VibeAcpSpawn,
  type VibeTurnWorkspace,
} from "./process";

const CANCEL_SETTLE_MS = 3_000;
const MAX_STDERR_BYTES = 64 * 1024;

type PendingKind = "initialize" | "session/new" | "prompt";

export interface VibeAttemptResult {
  terminalEvent?: AdapterEvent;
  error?: unknown;
  emittedOutput: boolean;
  sawPermissionRequest: boolean;
  sawToolActivity: boolean;
  allowanceExhausted: boolean;
  cleanupConfirmed: boolean;
  resetAtMs?: number;
  cancelled: boolean;
}

export interface VibeAttemptParams {
  provider: OcxProviderConfig;
  hostEnv: NodeJS.ProcessEnv;
  clientVersion: string;
  turnTimeoutMs: number;
  nowFn: () => number;
  customSpawn: boolean;
  spawnChild: VibeAcpSpawn;
  reap: (child: VibeAcpChild) => Promise<void>;
  binary: string;
  workspace: VibeTurnWorkspace;
  launchSpec: VibeProfileLaunchSpec;
  configDir: string;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  manualSelection: number;
  isFailoverAttempt: boolean;
  preReservedPermit?: SingleUseDispatchPermit;
  canEarlyFailoverOnRateLimit: () => boolean;
  nextPhysicalOrdinal: () => number;
}

interface VibeAttemptCtx {
  params: VibeAttemptParams;
  child: VibeAcpChild;
  outstanding: Map<JsonRpcId, PendingKind>;
  decoder: NdjsonLineDecoder;
  nextId: number;
  sessionId?: string;
  settled: boolean;
  cancelling: boolean;
  emittedOutput: boolean;
  sawPermissionRequest: boolean;
  sawToolActivity: boolean;
  allowanceExhausted: boolean;
  resetAtMs?: number;
  stderrBytes: number;
  permitConsumedOrOwned: boolean;
  outcome?: { event?: AdapterEvent; error?: unknown };
  timers: ReturnType<typeof setTimeout>[];
  resolveTurn: () => void;
  onAbort: () => void;
}

function emptyAttemptResult(cleanupConfirmed: boolean, terminalEvent?: AdapterEvent, cancelled = false): VibeAttemptResult {
  return {
    cleanupConfirmed, terminalEvent, emittedOutput: false, sawPermissionRequest: false,
    sawToolActivity: false, allowanceExhausted: false, cancelled,
  };
}

// Cleanup controls whether another profile can run. It must never replace an already settled answer.
async function cleanupVibeAttempt(
  reap: (child: VibeAcpChild) => Promise<void>,
  workspace: VibeTurnWorkspace,
  child?: VibeAcpChild,
): Promise<boolean> {
  let confirmed = true;
  if (child?.pid !== undefined) {
    // Windows taskkill needs a live leader; an exited PID cannot prove tree cleanup.
    if (process.platform === "win32" && (child.exitCode != null || child.signalCode != null)) {
      confirmed = false;
    } else {
      try { await reap(child); } catch { confirmed = false; }
    }
  }
  try { await workspace.remove(); } catch { confirmed = false; }
  if (!confirmed) console.warn("Mistral Vibe (ACP) cleanup could not be confirmed.");
  return confirmed;
}

function finishAttempt(ctx: VibeAttemptCtx, result: { event?: AdapterEvent; error?: unknown }): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.outcome = result;
  ctx.resolveTurn();
}

function failAttempt(ctx: VibeAttemptCtx, code: VibeAcpFailureCode, detail?: string): void {
  finishAttempt(ctx, { event: vibeAcpFailure(code, detail) });
}

function sendVibeRequest(ctx: VibeAttemptCtx, kind: PendingKind, build: (id: JsonRpcId) => Record<string, unknown>): void {
  const id = ctx.nextId++;
  ctx.outstanding.set(id, kind);
  if (!writeJsonRpcFrame(ctx.child, build(id))) failAttempt(ctx, "vibe_acp_protocol", "request pipe closed");
}

function sendVibePrompt(ctx: VibeAttemptCtx): void {
  if (ctx.settled || !ctx.sessionId) return;
  const { params } = ctx;
  const promptId = ctx.nextId++;
  const line = `${JSON.stringify(sessionPromptFrame(promptId, ctx.sessionId, buildVibePrompt(params.parsed)))}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
    return failAttempt(ctx, "vibe_acp_protocol", "prompt exceeds the frame limit");
  }
  const refuse = (error: unknown): void => finishAttempt(ctx, { error });
  const targetKey = `${VIBE_ACP_IDENTITY_URL}#${params.launchSpec.name}`;
  let permit = params.preReservedPermit;
  if (permit) {
    ctx.permitConsumedOrOwned = true;
  } else {
    const decision = params.isFailoverAttempt
      ? params.incoming.sendBudget?.reserveDispatch({ sendClass: "account-failover", targetKey, replaySafe: true })
      : params.incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey });
    if (decision && !decision.allowed) {
      if (params.isFailoverAttempt) {
        params.incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
        return failAttempt(ctx, "vibe_acp_allowance_exhausted");
      }
      return refuse(new SendBudgetExhaustedError());
    }
    permit = decision?.permit;
  }
  const canDispatch = (): boolean => {
    if (ctx.settled || ctx.cancelling) return false;
    if (params.incoming.abortSignal?.aborted) { ctx.onAbort(); return false; }
    if (isCurrentVibeProfile(params.launchSpec)) return true;
    failAttempt(ctx, "vibe_acp_unavailable", "selected profile changed");
    return false;
  };
  const dispatch = async (): Promise<void> => {
    try {
      await Promise.resolve();
      if (!canDispatch()) return;
      if (params.incoming.beforePhysicalSend) {
        params.incoming.beforePhysicalSend();
        if (!canDispatch()) return;
      }
      if (permit && !permit.use()) {
        if (params.isFailoverAttempt) {
          params.incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
          return failAttempt(ctx, "vibe_acp_allowance_exhausted");
        }
        return refuse(new SendBudgetExhaustedError());
      }
      params.incoming.onPhysicalSend?.({
        ordinal: params.nextPhysicalOrdinal(),
        ...(params.isFailoverAttempt ? { recovery: "rate-limit-429" as const } : {}),
      });
      if (!canDispatch()) return;
      noteVibePoolSelection(params.launchSpec.name, params.configDir, params.manualSelection);
      ctx.outstanding.set(promptId, "prompt");
      const stdin = ctx.child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return failAttempt(ctx, "vibe_acp_protocol", "prompt pipe closed");
      try { stdin.write(line); } catch { failAttempt(ctx, "vibe_acp_protocol", "prompt pipe closed"); }
    } catch (error) {
      refuse(error);
    }
  };
  const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
  void sending.catch(refuse).finally(() => permit?.release());
}

function onVibeResponse(
  ctx: VibeAttemptCtx,
  id: JsonRpcId,
  result: unknown,
  error: { code?: unknown; message?: unknown; data?: unknown } | undefined,
): void {
  const kind = ctx.outstanding.get(id);
  if (!kind) return;
  ctx.outstanding.delete(id);
  const { params } = ctx;
  if (error) {
    if (kind === "prompt" && ctx.cancelling) return finishAttempt(ctx, {});
    const failure = classifyVibeError(error);
    if (failure === "auth_required") {
      if (isCurrentVibeProfile(params.launchSpec)) recordVibeProfileAuthRequired(params.launchSpec.name, { now: params.nowFn(), configDir: params.configDir });
      return failAttempt(ctx, "vibe_acp_auth_required");
    }
    if (failure === "allowance_exhausted") {
      ctx.allowanceExhausted = true;
      ctx.resetAtMs = extractVibe429ResetAtMs(error, params.nowFn());
      return failAttempt(ctx, "vibe_acp_allowance_exhausted");
    }
    const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? `, code ${error.code}` : "";
    return failAttempt(ctx, "vibe_acp_protocol", `${kind} failed${code}`);
  }
  const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
  const reportedIdentity = extractVibeIdentity(r);
  if (reportedIdentity && isCurrentVibeProfile(params.launchSpec)) {
    recordVibeProfileIdentity(params.launchSpec.name, reportedIdentity, params.configDir, params.nowFn());
  }
  if (kind === "initialize") {
    if (r.protocolVersion !== 1) return failAttempt(ctx, "vibe_acp_protocol", "unsupported protocol version");
    return sendVibeRequest(ctx, "session/new", reqId => sessionNewFrame(reqId, params.workspace.dir));
  }
  if (kind === "session/new") {
    if (typeof r.sessionId !== "string" || r.sessionId.length === 0 || r.sessionId.length > 512) {
      return failAttempt(ctx, "vibe_acp_protocol", "session/new returned no session");
    }
    ctx.sessionId = r.sessionId;
    if (params.incoming.abortSignal?.aborted) return ctx.onAbort();
    return sendVibePrompt(ctx);
  }
  const stopReason = r.stopReason;
  if (stopReason === "end_turn" || stopReason === "max_tokens") {
    if (isCurrentVibeProfile(params.launchSpec)) recordVibeProfileSuccess(params.launchSpec.name, { now: params.nowFn(), configDir: params.configDir });
    return finishAttempt(ctx, { event: stopReason === "max_tokens" ? { type: "done", stopReason: "max_tokens" } : { type: "done" } });
  }
  if (stopReason === "cancelled") return ctx.cancelling ? finishAttempt(ctx, {}) : failAttempt(ctx, "vibe_acp_protocol", "the agent cancelled the turn");
  if (stopReason === "refusal") return failAttempt(ctx, "vibe_acp_refused");
  if (stopReason === "max_turn_requests") return failAttempt(ctx, "vibe_acp_turn_limit");
  failAttempt(ctx, "vibe_acp_protocol", "unknown stop reason");
}

function handleVibeFrame(ctx: VibeAttemptCtx, frame: ClassifiedFrame): void {
  if (ctx.settled) return;
  if (frame.kind === "invalid") return failAttempt(ctx, "vibe_acp_protocol", "invalid frame");
  if (frame.kind === "response") return onVibeResponse(ctx, frame.id, frame.result, frame.error);
  if (frame.kind === "request") {
    if (frame.method === "session/request_permission") {
      ctx.sawPermissionRequest = true;
      writeJsonRpcFrame(ctx.child, permissionCancelledFrame(frame.id));
    } else {
      writeJsonRpcFrame(ctx.child, methodNotFoundFrame(frame.id));
    }
    return;
  }
  if (frame.method === VIBE_RETRYING_NOTIFICATION_METHOD && ctx.sessionId && !ctx.cancelling) {
    const retrying = parseVibeRetryingNotification(frame.params, ctx.sessionId);
    if (!retrying) return;
    debugProviderDiagnostic("vibe-acp", "retrying", { category: retrying.category });
    if (
      retrying.category === "rate_limited"
      && !ctx.emittedOutput && !ctx.sawPermissionRequest && !ctx.sawToolActivity
      && ctx.params.canEarlyFailoverOnRateLimit()
    ) {
      ctx.allowanceExhausted = true;
      ctx.resetAtMs = extractVibe429ResetAtMs({ message: retrying.detail }, ctx.params.nowFn());
      writeJsonRpcFrame(ctx.child, sessionCancelFrame(ctx.sessionId));
      failAttempt(ctx, "vibe_acp_allowance_exhausted");
    }
    return;
  }
  if (frame.method === "session/update" && ctx.sessionId && !ctx.cancelling) {
    if (isVibeToolActivityUpdate(frame.params, ctx.sessionId)) { ctx.sawToolActivity = true; return; }
    const event = sessionUpdateEvent(frame.params, ctx.sessionId);
    if (!event) return;
    if (
      event.type === "text_delta" || event.type === "thinking_delta"
      || event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end"
    ) {
      ctx.emittedOutput = true;
    }
    ctx.params.emit(event);
  }
}

function attachVibeChildListeners(ctx: VibeAttemptCtx): void {
  const { child, params } = ctx;
  child.stdout?.on("data", (chunk: string | Buffer) => {
    if (ctx.settled) return;
    const batch = ctx.decoder.push(chunk);
    if (batch.overflow === "total") return failAttempt(ctx, "vibe_acp_protocol", "output limit exceeded");
    if (batch.overflow === "line") return failAttempt(ctx, "vibe_acp_protocol", "line limit exceeded");
    for (const [index, frame] of batch.frames.entries()) {
      if (index === batch.firstInvalidAt) return failAttempt(ctx, "vibe_acp_protocol", "non-JSON output");
      handleVibeFrame(ctx, frame);
      if (ctx.settled) return;
    }
    if (batch.invalidLines > 0) return failAttempt(ctx, "vibe_acp_protocol", "non-JSON output");
  });
  child.stderr?.on("data", (chunk: string | Buffer) => {
    ctx.stderrBytes = Math.min(MAX_STDERR_BYTES, ctx.stderrBytes + chunk.length);
  });
  child.on("error", () => failAttempt(ctx, "vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
  child.on("exit", () => {
    if (ctx.settled) return;
    if (ctx.cancelling) return finishAttempt(ctx, {});
    failAttempt(
      ctx,
      ctx.decoder.hasSeenFrame() ? "vibe_acp_protocol" : "vibe_acp_unavailable",
      ctx.decoder.hasSeenFrame() ? "vibe-acp exited before the turn finished" : VIBE_ACP_INSTALL_HINT,
    );
  });
  params.incoming.abortSignal?.addEventListener("abort", ctx.onAbort, { once: true });
}

/** Run one profile attempt against `vibe-acp` and return its outcome + D12 failover signals. */
export async function driveVibeTurnAttempt(params: VibeAttemptParams): Promise<VibeAttemptResult> {
  const { workspace, launchSpec, incoming, reap } = params;
  let permitConsumedOrOwned = false;
  const releaseUnused = (): void => {
    if (params.preReservedPermit && !permitConsumedOrOwned) {
      permitConsumedOrOwned = true;
      params.preReservedPermit.release();
    }
  };

  let childEnv: Record<string, string>;
  try {
    childEnv = vibeAcpEnv(workspace, params.provider, params.hostEnv, { profileDir: launchSpec.profileDir });
  } catch (error) {
    releaseUnused();
    const cleanupConfirmed = await cleanupVibeAttempt(reap, workspace);
    if (!(error instanceof InvalidProviderEgressError)) throw error;
    return emptyAttemptResult(cleanupConfirmed, vibeAcpFailure("vibe_acp_invalid_proxy"));
  }

  const cancelled = incoming.abortSignal?.aborted === true;
  if (cancelled || !isCurrentVibeProfile(launchSpec)) {
    releaseUnused();
    const cleanupConfirmed = await cleanupVibeAttempt(reap, workspace);
    return emptyAttemptResult(cleanupConfirmed, cancelled ? undefined : vibeAcpFailure("vibe_acp_unavailable", "selected profile changed"), cancelled);
  }

  let child: VibeAcpChild;
  try {
    if (!params.customSpawn) ensureVibeExitHook();
    child = params.spawnChild(params.binary, [], { cwd: workspace.dir, env: childEnv });
  } catch {
    releaseUnused();
    return emptyAttemptResult(await cleanupVibeAttempt(reap, workspace), vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
  }
  child.stdin?.on("error", () => { /* absorb broken pipe on dying child */ });
  const releaseTracked = params.customSpawn ? () => {} : trackVibeAcpChild(child, vibeProcessRegistry);

  let resolveTurn!: () => void;
  const finished = new Promise<void>(resolve => { resolveTurn = resolve; });
  const ctx: VibeAttemptCtx = {
    params, child, outstanding: new Map(),
    decoder: new NdjsonLineDecoder({ maxLineBytes: MAX_ACP_LINE_BYTES, maxTotalBytes: MAX_ACP_TOTAL_BYTES, allowLeadingBanners: false }),
    nextId: 1, settled: false, cancelling: false, emittedOutput: false, sawPermissionRequest: false,
    sawToolActivity: false, allowanceExhausted: false, stderrBytes: 0, permitConsumedOrOwned: false,
    timers: [], resolveTurn,
    onAbort: () => {
      if (ctx.settled || ctx.cancelling) return;
      ctx.cancelling = true;
      if (ctx.sessionId) writeJsonRpcFrame(child, sessionCancelFrame(ctx.sessionId));
      ctx.timers.push(setTimeout(() => finishAttempt(ctx, {}), CANCEL_SETTLE_MS));
      if (!ctx.sessionId) finishAttempt(ctx, {});
    },
  };
  attachVibeChildListeners(ctx);
  if (incoming.abortSignal?.aborted) ctx.onAbort();
  else {
    ctx.timers.push(setTimeout(() => failAttempt(ctx, "vibe_acp_timeout"), params.turnTimeoutMs));
    sendVibeRequest(ctx, "initialize", id => initializeFrame(id, params.clientVersion));
  }

  await finished;
  permitConsumedOrOwned = ctx.permitConsumedOrOwned;
  releaseUnused();
  for (const timer of ctx.timers) clearTimeout(timer);
  incoming.abortSignal?.removeEventListener("abort", ctx.onAbort);
  const cleanupConfirmed = await cleanupVibeAttempt(reap, workspace, child).finally(releaseTracked);
  const terminalEvent = ctx.outcome?.event && !(ctx.cancelling && ctx.outcome.event.type === "error") ? ctx.outcome.event : undefined;
  return {
    cleanupConfirmed, terminalEvent, error: ctx.outcome?.error,
    emittedOutput: ctx.emittedOutput, sawPermissionRequest: ctx.sawPermissionRequest,
    sawToolActivity: ctx.sawToolActivity, allowanceExhausted: ctx.allowanceExhausted,
    resetAtMs: ctx.resetAtMs, cancelled: ctx.cancelling,
  };
}
