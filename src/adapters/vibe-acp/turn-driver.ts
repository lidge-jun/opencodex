/**
 * Single-attempt ACP JSON-RPC driver for Mistral Vibe (`vibe-acp`). Preserves strict D12
 * zero-output failover signals (`emittedOutput`, `sawPermissionRequest`, `sawToolActivity`),
 * profile-identity fences around dispatch hooks, and Windows exited-leader cleanup rules.
 */
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { IncomingMeta } from "../base";
import { defaultReasoningLogForNewLevel } from "../reasoning-controls";
import { EXIT_DRAIN_MS } from "../coding-agent/turn-support";
import { resolveAcpPromptBudgetBytes } from "../acp-core/budget";
import { wireModelId, buildSetConfigOptionFrame, mapAcpUsage, mapAcpUsageUpdate, parseAcpAgentCapabilities, UnsupportedAcpMediaError } from "../acp-core/framing";
import type { AcpToolBridge } from "../acp-core/parked-mcp";
import { openVibeTools } from "./client-tools";
import { confirmedVibeModel, selectVibeModel, type VibeModel } from "./model";
import { vibePromptLine } from "./prompt";
import { writeJsonRpcFrame } from "../acp-core/turn-io";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  VIBE_RETRYING_NOTIFICATION_METHOD,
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
  cleanupVibeAttempt,
  ensureVibeExitHook,
  trackVibeAcpChild,
  vibeProcessRegistry,
  type VibeAcpChild,
  type VibeAcpSpawn,
  type VibeTurnWorkspace,
} from "./process";

const CANCEL_SETTLE_MS = 3_000;

type PendingKind = "initialize" | "session/new" | "set_model" | "prompt";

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

interface VibeAttemptParams {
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
  capabilities?: ReturnType<typeof parseAcpAgentCapabilities>;
  model?: VibeModel;
  bridge?: AcpToolBridge;
  prompting: boolean;
  exited?: boolean;
  usage?: OcxUsage;
  settled: boolean;
  cancelling: boolean;
  emittedOutput: boolean;
  sawPermissionRequest: boolean;
  sawToolActivity: boolean;
  allowanceExhausted: boolean;
  resetAtMs?: number;
  permitConsumedOrOwned: boolean;
  outcome?: { event?: AdapterEvent; error?: unknown };
  deadline?: ReturnType<typeof setTimeout>;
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

function finishAttempt(ctx: VibeAttemptCtx, result: { event?: AdapterEvent; error?: unknown }): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.outcome = result;
  ctx.resolveTurn();
}

function failAttempt(ctx: VibeAttemptCtx, code: VibeAcpFailureCode, detail?: string): void {
  const event = vibeAcpFailure(code, detail);
  if (ctx.usage) event.usage = ctx.usage;
  finishAttempt(ctx, { event });
}

function sendVibeRequest(ctx: VibeAttemptCtx, kind: PendingKind, build: (id: JsonRpcId) => Record<string, unknown>): void {
  const id = ctx.nextId++;
  ctx.outstanding.set(id, kind);
  if (!writeJsonRpcFrame(ctx.child, build(id))) failAttempt(ctx, "vibe_acp_protocol", "request pipe closed");
}

function prepareVibePrompt(ctx: VibeAttemptCtx): void {
  void sendVibePrompt(ctx).catch(error => finishAttempt(ctx, { error }));
}

async function sendVibePrompt(ctx: VibeAttemptCtx): Promise<void> {
  if (ctx.settled || !ctx.sessionId) return;
  const { params } = ctx;
  const promptId = ctx.nextId++;
  let line: string;
  try {
    line = await vibePromptLine(params.parsed, promptId, ctx.sessionId, {
      signal: params.incoming.abortSignal,
      budgetBytes: resolveAcpPromptBudgetBytes(params.provider, wireModelId(params.parsed.modelId)),
      allowEmbeddedContext: ctx.capabilities?.allowsEmbeddedContext,
      allowImages: ctx.capabilities?.allowsImage === true, allowAudio: ctx.capabilities?.allowsAudio === true,
      tools: Boolean(ctx.bridge),
    });
  } catch (error) {
    if (ctx.settled || ctx.cancelling) return;
    if (error instanceof UnsupportedAcpMediaError) return failAttempt(ctx, "unsupported_input_modality", error.message);
    return failAttempt(ctx, "vibe_acp_protocol");
  }
  if (ctx.settled || ctx.cancelling || ctx.exited) return;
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
    if (ctx.settled || ctx.cancelling || ctx.exited) return false;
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
      params.incoming.onReasoningLog?.(defaultReasoningLogForNewLevel(params.parsed.options.reasoning));
      params.incoming.onPhysicalSend?.({
        ordinal: params.nextPhysicalOrdinal(),
        ...(params.isFailoverAttempt ? { recovery: "rate-limit-429" as const } : {}),
      });
      if (!canDispatch()) return;
      noteVibePoolSelection(params.launchSpec.name, params.configDir, params.manualSelection);
      ctx.prompting = true;
      ctx.outstanding.set(promptId, "prompt");
      const stdin = ctx.child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return failAttempt(ctx, "vibe_acp_protocol", "prompt pipe closed");
      try { stdin.write(line); } catch { failAttempt(ctx, "vibe_acp_protocol", "prompt pipe closed"); }
    } catch (error) {
      refuse(error);
    }
  };
  try {
    await (permit?.execute ? permit.execute(dispatch) : dispatch());
  } finally {
    permit?.release();
  }
}

function captureVibeTools(ctx: VibeAttemptCtx, events: AdapterEvent[]): void {
  if (ctx.cancelling || ctx.settled || ctx.exited) return;
  ctx.sawToolActivity = true;
  if (!ctx.prompting || !ctx.sessionId || !isCurrentVibeProfile(ctx.params.launchSpec)) return failAttempt(ctx, "vibe_acp_protocol");
  ctx.emittedOutput = true;
  for (const event of events) {
    if (ctx.cancelling || ctx.settled) return;
    ctx.params.emit(event);
  }
  if (ctx.cancelling || ctx.settled) return;
  finishAttempt(ctx, { event: { type: "done", stopReason: "tool_use", ...(ctx.usage && { usage: ctx.usage }) } });
  writeJsonRpcFrame(ctx.child, sessionCancelFrame(ctx.sessionId));
}

function startVibeSession(ctx: VibeAttemptCtx, result: Record<string, unknown>): void {
  if (result.protocolVersion !== 1) return failAttempt(ctx, "vibe_acp_protocol", "unsupported protocol version");
  ctx.capabilities = parseAcpAgentCapabilities(result.agentCapabilities);
  try {
    ctx.bridge = openVibeTools(ctx.params.parsed, result.agentCapabilities, events => captureVibeTools(ctx, events));
  } catch {
    return failAttempt(ctx, "vibe_acp_tool_catalog", "Check the tool definitions and HTTP MCP support, or set tool_choice to none.");
  }
  sendVibeRequest(ctx, "session/new", id => sessionNewFrame(id, ctx.params.workspace.dir, {
    mcpServers: ctx.bridge ? [ctx.bridge.mcpServer] : [],
  }));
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
  if (ctx.cancelling) return finishAttempt(ctx, {});
  if (error) {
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
    if (kind === "set_model") return failAttempt(ctx, "vibe_acp_model_unproven");
    return failAttempt(ctx, "vibe_acp_protocol", `${kind} failed`);
  }
  const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
  if (ctx.sessionId && r.sessionId !== undefined && r.sessionId !== ctx.sessionId) return failAttempt(ctx, "vibe_acp_protocol");
  const reportedIdentity = extractVibeIdentity(r);
  if (reportedIdentity && isCurrentVibeProfile(params.launchSpec)) {
    recordVibeProfileIdentity(params.launchSpec.name, reportedIdentity, params.configDir, params.nowFn());
  }
  if (kind === "initialize") return startVibeSession(ctx, r);
  if (kind === "set_model") {
    if (!ctx.model || !confirmedVibeModel(ctx.model, r.configOptions)) return failAttempt(ctx, "vibe_acp_model_unproven");
    return prepareVibePrompt(ctx);
  }
  if (kind === "session/new") {
    if (typeof r.sessionId !== "string" || r.sessionId.length === 0 || r.sessionId.length > 512) {
      return failAttempt(ctx, "vibe_acp_protocol", "session/new returned no session");
    }
    ctx.sessionId = r.sessionId;
    if (ctx.bridge && (!ctx.bridge.catalogRead() || ctx.bridge.oldestPendingAt() !== undefined)) {
      return failAttempt(ctx, "vibe_acp_tool_catalog", "The agent did not load the client tool catalog. Use tool_choice none to proceed without tools.");
    }
    if (params.incoming.abortSignal?.aborted) return ctx.onAbort();
    const selected = selectVibeModel(params.parsed.modelId, r.configOptions);
    if ("error" in selected) return failAttempt(ctx, selected.error);
    ctx.model = selected.target;
    const target = selected.target;
    if (selected.switchRequired && target) {
      return sendVibeRequest(ctx, "set_model", req => buildSetConfigOptionFrame(req, ctx.sessionId!, target.id, target.value));
    }
    return prepareVibePrompt(ctx);
  }
  ctx.usage = mapAcpUsage(r.usage) ?? ctx.usage;
  const stopReason = r.stopReason;
  if (stopReason === "end_turn" || stopReason === "max_tokens") {
    if (isCurrentVibeProfile(params.launchSpec)) recordVibeProfileSuccess(params.launchSpec.name, { now: params.nowFn(), configDir: params.configDir });
    return finishAttempt(ctx, { event: {
      type: "done", ...(stopReason === "max_tokens" && { stopReason }), ...(ctx.usage && { usage: ctx.usage }),
    } });
  }
  if (stopReason === "cancelled") return failAttempt(ctx, "vibe_acp_protocol", "the agent cancelled the turn");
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
  if (!ctx.sessionId || ctx.cancelling) return;
  if (frame.method === VIBE_RETRYING_NOTIFICATION_METHOD && ctx.prompting) {
    const retrying = parseVibeRetryingNotification(frame.params, ctx.sessionId);
    if (!retrying) return;
    debugProviderDiagnostic("vibe-acp", "retrying", { category: retrying.category });
    if (
      retrying.category === "rate_limited"
      && !ctx.emittedOutput && !ctx.sawPermissionRequest && !ctx.sawToolActivity && ctx.bridge?.oldestPendingAt() === undefined
      && ctx.params.canEarlyFailoverOnRateLimit()
    ) {
      ctx.allowanceExhausted = true;
      ctx.resetAtMs = extractVibe429ResetAtMs({ message: retrying.detail }, ctx.params.nowFn());
      writeJsonRpcFrame(ctx.child, sessionCancelFrame(ctx.sessionId));
      failAttempt(ctx, "vibe_acp_allowance_exhausted");
    }
    return;
  }
  if (frame.method !== "session/update") return;
  const p = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
  if (p?.sessionId !== ctx.sessionId || !p.update) return;
  const update = p.update;
  if (update.sessionUpdate === "config_option_update") {
    if (ctx.model && !confirmedVibeModel(ctx.model, update.configOptions)) return failAttempt(ctx, "vibe_acp_model_switched");
    ctx.params.emit({ type: "heartbeat" });
    return;
  }
  if (isVibeToolActivityUpdate(frame.params, ctx.sessionId)) { ctx.sawToolActivity = true; return; }
  if (!ctx.prompting) return;
  if (update.sessionUpdate === "usage_update") {
    ctx.usage = mapAcpUsageUpdate(update, ctx.usage) ?? ctx.usage;
    ctx.params.emit({ type: "heartbeat" });
    return;
  }
  const event = sessionUpdateEvent(frame.params, ctx.sessionId);
  if (!event) return;
  ctx.emittedOutput = true;
  ctx.params.emit(event);
}

function attachVibeChildListeners(ctx: VibeAttemptCtx): void {
  const { child, params } = ctx;
  const consume = (batch: ReturnType<NdjsonLineDecoder["push"]>): void => {
    if (batch.overflow === "total") return failAttempt(ctx, "vibe_acp_protocol", "output limit exceeded");
    if (batch.overflow === "line") return failAttempt(ctx, "vibe_acp_protocol", "line limit exceeded");
    for (const [index, frame] of batch.frames.entries()) {
      if (index === batch.firstInvalidAt) return failAttempt(ctx, "vibe_acp_protocol", "non-JSON output");
      handleVibeFrame(ctx, frame);
      if (ctx.settled) return;
    }
    if (batch.invalidLines > 0) return failAttempt(ctx, "vibe_acp_protocol", "non-JSON output");
  };
  child.stdout?.on("data", (chunk: string | Buffer) => {
    if (!ctx.settled) consume(ctx.decoder.push(chunk));
  });
  child.stderr?.resume();
  child.on("error", () => failAttempt(ctx, "vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
  const close = (): void => {
    if (ctx.settled) return;
    consume(ctx.decoder.flush());
    if (ctx.settled) return;
    if (ctx.cancelling) return finishAttempt(ctx, {});
    failAttempt(
      ctx,
      ctx.decoder.hasSeenFrame() ? "vibe_acp_protocol" : "vibe_acp_unavailable",
      ctx.decoder.hasSeenFrame() ? "vibe-acp exited before the turn finished" : VIBE_ACP_INSTALL_HINT,
    );
  };
  child.once("close", close);
  child.once("exit", () => {
    if (!ctx.settled) {
      ctx.exited = true;
      clearTimeout(ctx.deadline);
      ctx.timers.push(setTimeout(close, EXIT_DRAIN_MS));
    }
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
    childEnv = vibeAcpEnv(workspace, params.provider, params.hostEnv, {
      profileDir: launchSpec.profileDir,
      clientTools: Boolean(params.parsed.context.tools?.length && params.parsed.options.toolChoice !== "none"),
    });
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
    decoder: new NdjsonLineDecoder({ maxLineBytes: MAX_ACP_LINE_BYTES, maxTotalBytes: MAX_ACP_TOTAL_BYTES, allowLeadingBanners: true }),
    nextId: 1, prompting: false, settled: false, cancelling: false, emittedOutput: false, sawPermissionRequest: false,
    sawToolActivity: false, allowanceExhausted: false, permitConsumedOrOwned: false,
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
    ctx.deadline = setTimeout(() => failAttempt(ctx, "vibe_acp_timeout"), params.turnTimeoutMs);
    sendVibeRequest(ctx, "initialize", id => initializeFrame(id, params.clientVersion));
  }

  const heartbeat = setInterval(() => {
    if (!ctx.settled && !ctx.cancelling) params.emit({ type: "heartbeat" });
  }, 15_000);
  heartbeat.unref?.();
  await finished;
  clearInterval(heartbeat);
  clearTimeout(ctx.deadline);
  if (ctx.bridge?.oldestPendingAt() !== undefined) ctx.sawToolActivity = true;
  ctx.bridge?.close();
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
