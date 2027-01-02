/**
 * Antigravity ACP JSON-RPC protocol state transitions: initialize/session/model/thought handshake,
 * echoed `configOptions` proof, login-fence prompt dispatch, replay fallback, output/quota/envelope
 * redaction gating, and `session/update` translation.
 */
import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/telemetry-contract";
import type { IncomingMeta } from "../base";
import { defaultReasoningLogForNewLevel } from "../reasoning-controls";
import type { AcpAccountSwitchGuard } from "../acp-core/account-switch";
import { acpAgentSupportsHttpMcp, openAcpToolBridge, type AcpToolBridge } from "../acp-core/parked-mcp";
import { agyToolPermission, parkAgyTools } from "./parked-tools";
import type { AcpToolBatcher } from "../acp-core/capture-turn";
import { resolveAcpPromptBudgetBytes } from "../acp-core/budget";
import { formatJsonRpcErrorCodeSuffix, parseAcpAgentCapabilities } from "../acp-core/framing";
import { writeJsonRpcFrame, type RawLinePump } from "../acp-core/turn-io";
import {
  ACP_AUTH_REQUIRED,
  MAX_ACP_LINE_BYTES,
  UnsupportedAcpMedia,
  acpPromptBlocks,
  acpSystemText,
  acpTerminal,
  acpUpdateToEvents,
  classifyFrame,
  detectAcpSystemPromptMode,
  mapAcpUsage,
  mapAcpUsageUpdate,
  methodNotFoundFrame,
  permissionCancelledFrame,
  sessionCancelFrame,
  sessionNewFrame,
  sessionPromptFrame,
  sessionResumeFrame,
  setConfigOptionFrame,
  type AcpFailureCode,
  type AcpPromptStats,
  type JsonRpcId,
} from "./acp";
import type { stageClientTools } from "./client-tools";
import type { linuxDescendantObserver } from "./descendants";
import type { AcpInvalidArgumentGate } from "./error-envelope";
import { AGY_ACP_IDENTITY_URL, agyChangedLogin, agyFailure, agyInvalidRequest, agyStartupDrop, agyQuotaExhausted } from "./errors";
import { retryablePromptError } from "./failover";
import { AGY_IDLE_RESUME_CLARIFICATION, idleReclaimedAgySessions, isFalseServerRestartNotice } from "./idle-resume";
import type { AcpImageWorkBudget, fitAcpImages } from "../acp-core/images";
import {
  currentSelection,
  findSelector,
  matchValue,
  parseConfigOptions,
  proveModel,
  type AcpConfigOption,
  type AcpSelectValue,
} from "./options";
import type { AcpTurnOutput } from "./output-redaction";
import type { AgyAcpChild, AgyAcpSpawn, TurnWorkspace } from "./process";
import type { AcpQuotaBannerGate } from "./quota-banner";
import { retireAgySession, type AgyRecoveryPlan } from "./recovery";
import type { AccountAttempt, LiveAgy, PromptCount, ResumeFrom, StderrState } from "./session-store";

/** Model turns only capture client tools: agy's own file, command and subagent tools stay off in every session. */
const RESTRICT_LOCAL_BUILTINS = true;

type AgyPendingKind = "initialize" | "session/new" | "session/resume" | "set_model" | "set_thought" | "prompt";
type AgyStagedTools = Awaited<ReturnType<typeof stageClientTools>>;
export type AgyCapturedTool = NonNullable<ReturnType<AgyStagedTools["capture"]>>;

export interface AgyTurnParams extends AccountAttempt {
  guard: AcpAccountSwitchGuard;
  provider: OcxProviderConfig;
  profilesDir?: string;
  clientVersion: string;
  turnTimeoutMs: number;
  fitImages: typeof fitAcpImages;
  observeLinux?: Awaited<ReturnType<typeof linuxDescendantObserver>>;
  spawnChild: AgyAcpSpawn;
  reap: (child: AgyAcpChild, immediate?: boolean) => Promise<void>;
  cleanup: (workspace: TurnWorkspace, child?: AgyAcpChild) => Promise<void>;
  recovery: AttemptRecoveryKind | undefined;
  sent: PromptCount;
  version: string;
  tools: AgyStagedTools;
  binary: string;
  executableIdentity: string;
  workspace: TurnWorkspace;
  parsed: OcxParsedRequest;
  prompt?: OcxParsedRequest;
  imageWorkBudget: AcpImageWorkBudget;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  requested: string;
  thoughtWanted: readonly string[] | undefined;
  resumeFrom?: ResumeFrom;
  toolsKey: string;
}

export interface AgyTurnCtx {
  turn: AgyTurnParams; owner: OcxParsedRequest["_acpResumeOwner"]; profileKey: string; systemKey: string;
  bridge?: AcpToolBridge; deliveredTools?: boolean;
  child: AgyAcpChild; live?: LiveAgy; resumeFrom?: ResumeFrom; supportsResume: boolean;
  promptIdSent?: JsonRpcId; promptReplied: boolean; startNewSession: () => void;
  outstanding: Map<JsonRpcId, AgyPendingKind>; nextId: number;
  detachTurn: () => void; cancelWaitCleanup: () => void; stopCancelSettlement: () => void;
  settled: boolean; replayAbort: AbortController; replayPreparing: boolean; spawnFailed: boolean;
  stderrState: StderrState; sessionId?: string; systemOnSession: boolean; allowsImage: boolean;
  allowsAudio: boolean; allowsEmbeddedContext: boolean;
  lastConfigOptions: unknown; configState: AcpConfigOption[]; target?: AcpSelectValue;
  modelSetterPending: boolean; fixedThinking: boolean; prompting: boolean;
  provisionalUsage?: OcxUsage; promptReplyUsage?: OcxUsage;
  emittedText: string; sawNonWhitespaceText: boolean; refusedBuiltinPermission: boolean;
  suppressFalseRestartNotice: boolean; idleResumeClarification?: string;
  output: AcpTurnOutput; quotaBanner: AcpQuotaBannerGate; invalidEnvelope: AcpInvalidArgumentGate;
  turnTimer: ReturnType<typeof setTimeout>; onAbort: () => void;
  finish: (terminal: AdapterEvent | undefined, aborted?: boolean, refusal?: { error: unknown }) => void;
  pump: RawLinePump; batcher: AcpToolBatcher<AgyCapturedTool>;
  resolveTurn: () => void; rejectTurn: (error: unknown) => void;
}

function sendAgyFrame(ctx: AgyTurnCtx, frame: Record<string, unknown>): void {
  writeJsonRpcFrame(ctx.child, frame);
}

export function sendAgyRequest(
  ctx: AgyTurnCtx,
  kind: AgyPendingKind,
  build: (id: JsonRpcId) => Record<string, unknown>,
): void {
  const id = ctx.nextId++;
  ctx.outstanding.set(id, kind);
  sendAgyFrame(ctx, build(id));
}

export function failAgyTurn(ctx: AgyTurnCtx, code: AcpFailureCode, detail?: string): void {
  ctx.finish(agyFailure(code, detail));
}

export function retireCurrentSession(ctx: AgyTurnCtx, id?: string): void {
  const targetId = id ?? ctx.sessionId ?? ctx.resumeFrom?.sessionId;
  if (!targetId) return;
  retireAgySession(targetId);
  idleReclaimedAgySessions.remove(ctx.profileKey, targetId);
}

export function checkSelectedModel(ctx: AgyTurnCtx): boolean {
  const proof = proveModel(ctx.configState, ctx.modelSetterPending ? "pending" : "selected", ctx.turn.requested);
  if (proof.ok) return true;
  if (ctx.prompting) {
    if (ctx.sessionId) sendAgyFrame(ctx, sessionCancelFrame(ctx.sessionId));
    failAgyTurn(ctx, "agy_acp_model_switched");
  } else {
    failAgyTurn(ctx, "agy_acp_model_unproven");
  }
  return false;
}

function adoptAgyState(ctx: AgyTurnCtx, raw: unknown): boolean {
  const parsedState = parseConfigOptions(raw);
  if (!parsedState) { failAgyTurn(ctx, ctx.prompting ? "agy_acp_model_switched" : "agy_acp_model_unproven"); return false; }
  ctx.configState = parsedState;
  ctx.lastConfigOptions = raw;
  return true;
}

const hasThoughtOption = (state: readonly AcpConfigOption[]): boolean =>
  state.some(option => option.id === "thought_level" || option.category === "thought_level");

export function checkSelectedThinking(ctx: AgyTurnCtx): boolean {
  if (!ctx.turn.thoughtWanted || (ctx.fixedThinking && !hasThoughtOption(ctx.configState))) return true;
  const thought = findSelector(ctx.configState, "thought_level");
  if (thought.ok) {
    const desired = matchValue(thought.selector.values, ctx.turn.thoughtWanted);
    if (desired.ok && currentSelection(thought.selector)?.value === desired.value.value) return true;
  }
  failAgyTurn(ctx, "agy_acp_protocol", "thinking level not acknowledged");
  return false;
}

function afterModelSelected(ctx: AgyTurnCtx): void {
  if (!checkSelectedModel(ctx)) return;
  if (ctx.turn.thoughtWanted) {
    const found = findSelector(ctx.configState, "thought_level");
    if (!found.ok) {
      if (!hasThoughtOption(ctx.configState)) { ctx.fixedThinking = true; return sendAgyPrompt(ctx); }
      return ctx.finish(agyInvalidRequest("agy_acp_effort_not_offered", "This Antigravity CLI offers no thinking level selector."));
    }
    const match = matchValue(found.selector.values, ctx.turn.thoughtWanted);
    if (!match.ok) {
      return ctx.finish(agyInvalidRequest("agy_acp_effort_not_offered", "The requested reasoning effort is not offered by this Antigravity CLI."));
    }
    if (currentSelection(found.selector)?.value !== match.value.value) {
      sendAgyRequest(ctx, "set_thought", id => setConfigOptionFrame(id, ctx.sessionId!, found.selector.id, match.value.value));
      return;
    }
  }
  sendAgyPrompt(ctx);
}

export function listenForAgyTools(ctx: AgyTurnCtx): void {
  ctx.bridge?.setBatchHandler(calls => {
    if (ctx.settled || !ctx.prompting || ctx.turn.incoming.abortSignal?.aborted) return;
    if (checkSelectedModel(ctx) && checkSelectedThinking(ctx)) parkAgyTools(ctx, calls);
  });
}

function sendAgyPrompt(ctx: AgyTurnCtx): void {
  if (ctx.settled || !checkSelectedModel(ctx) || !checkSelectedThinking(ctx)) return;
  const { turn } = ctx;
  const refuse = (error: unknown): void => ctx.finish(undefined, false, { error });
  try {
    const mode = ctx.resumeFrom ? "resume-delta" : "full-replay";
    const resumeMode = ctx.resumeFrom ? (ctx.live ? "live-resume" : "cold-resume") : "full-replay";
    debugProviderDiagnostic("agy-acp", "session", { resumeMode, ...(!ctx.owner ? { missReason: "no_owner" } : {}) });
    const logBudget = (stats: AcpPromptStats) => debugProviderDiagnostic("agy-acp", "prompt-budget", { ...stats });
    const logDelivery = (stats: AcpPromptStats) => debugProviderDiagnostic("agy-acp", "prompt-delivery", { mode, ...stats });
    const resumePrefix = ctx.resumeFrom ? ctx.idleResumeClarification : undefined;
    ctx.idleResumeClarification = undefined;
    const options = {
      budgetBytes: resolveAcpPromptBudgetBytes(turn.provider, turn.parsed.modelId),
      allowImages: ctx.allowsImage, allowAudio: ctx.allowsAudio, allowEmbeddedContext: ctx.allowsEmbeddedContext,
    };
    const prompt = ctx.resumeFrom
      ? acpPromptBlocks(ctx.resumeFrom.delta, false, resumePrefix, logBudget, logDelivery, options)
      : acpPromptBlocks(turn.prompt!, !ctx.systemOnSession, ctx.systemOnSession ? undefined : turn.tools.instruction, logBudget, logDelivery, options);
    const promptId = ctx.nextId++;
    ctx.promptIdSent = promptId;
    const promptLine = `${JSON.stringify(sessionPromptFrame(promptId, ctx.sessionId!, prompt))}\n`;
    if (Buffer.byteLength(promptLine, "utf8") > MAX_ACP_LINE_BYTES) {
      return ctx.finish(agyInvalidRequest("unsupported_input_modality", "The ACP prompt exceeds the maximum frame size."));
    }
    const rotating = turn.sent.count > 0 && (turn.recovery === "rate-limit-429" || turn.recovery === "oauth-401");
    const decision = turn.incoming.sendBudget?.reserveDispatch({ sendClass: rotating ? "auth-recovery" : "transient", targetKey: AGY_ACP_IDENTITY_URL });
    if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
    const permit = decision?.permit;
    const dispatch = async (): Promise<void> => {
      try {
        await Promise.resolve();
        if (ctx.settled) return;
        if (turn.incoming.abortSignal?.aborted) return ctx.onAbort();
        if (!checkSelectedModel(ctx) || !checkSelectedThinking(ctx)) return;
        const stdin = ctx.child.stdin;
        if (!stdin || stdin.destroyed || stdin.writableEnded) return failAgyTurn(ctx, "agy_acp_protocol", "prompt pipe closed");
        turn.incoming.beforePhysicalSend?.();
        if (!turn.sameLogin()) return ctx.finish(agyChangedLogin());
        if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
        ctx.prompting = true;
        const ordinal = ++turn.sent.count;
        turn.incoming.onReasoningLog?.(
          ctx.fixedThinking || !ctx.turn.thoughtWanted ? defaultReasoningLogForNewLevel(turn.parsed.options.reasoning) : undefined,
        );
        turn.incoming.onPhysicalSend?.(ordinal > 1 && turn.recovery ? { ordinal, recovery: turn.recovery } : { ordinal });
        ctx.outstanding.set(promptId, "prompt");
        ctx.bridge?.failPending("The previous prompt has finished.");
        listenForAgyTools(ctx);
        stdin.write(promptLine);
      } catch (error) {
        refuse(error);
      }
    };
    const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
    void sending.catch(refuse).finally(() => permit?.release());
  } catch (error) {
    if (error instanceof UnsupportedAcpMedia) return ctx.finish(agyInvalidRequest("unsupported_input_modality", error.message));
    refuse(error);
  }
}

function startFullAgyReplay(ctx: AgyTurnCtx): void {
  if (ctx.settled || ctx.replayPreparing) return;
  if (ctx.resumeFrom?.sessionId) idleReclaimedAgySessions.remove(ctx.profileKey, ctx.resumeFrom.sessionId);
  ctx.resumeFrom = undefined;
  ctx.suppressFalseRestartNotice = false;
  ctx.idleResumeClarification = undefined;
  ctx.sessionId = undefined;
  ctx.configState = [];
  ctx.lastConfigOptions = undefined;
  ctx.target = undefined;
  ctx.modelSetterPending = false;
  ctx.replayPreparing = true;
  void (async () => {
    if (!ctx.turn.prompt) {
      ctx.turn.prompt = await ctx.turn.fitImages(ctx.turn.parsed, ctx.replayAbort.signal, { workBudget: ctx.turn.imageWorkBudget });
    }
    ctx.replayPreparing = false;
    if (ctx.settled) return;
    if (ctx.turn.incoming.abortSignal?.aborted) return ctx.onAbort();
    ctx.startNewSession();
  })().catch(error => {
    ctx.replayPreparing = false;
    if (ctx.settled) return;
    if (ctx.turn.incoming.abortSignal?.aborted) return ctx.onAbort();
    ctx.finish(agyInvalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
  });
}

export function settleCleanEndTurn(
  ctx: AgyTurnCtx,
  stopReason: Extract<ReturnType<typeof acpTerminal>, { kind: "done" }>["stopReason"],
  finalUsage: OcxUsage | undefined,
): void {
  if (!stopReason && ctx.invalidEnvelope.finish()) {
    return ctx.finish(agyInvalidRequest("agy_acp_upstream_invalid_argument", "Antigravity CLI (ACP) reported an invalid upstream request."));
  }
  if (!stopReason && ctx.quotaBanner.finishAsQuotaExhausted()) return ctx.finish(agyQuotaExhausted());
  if (ctx.turn.tools.required) return failAgyTurn(ctx, "agy_acp_protocol", "required client tool was not called");
  if (!stopReason && ctx.refusedBuiltinPermission && !ctx.sawNonWhitespaceText) {
    return failAgyTurn(ctx, "agy_acp_cancelled", "built-in tool permission refused");
  }
  ctx.finish({ type: "done", ...(finalUsage ? { usage: finalUsage } : {}), ...(stopReason ? { stopReason } : {}) });
}

function onAgyInitializeReply(ctx: AgyTurnCtx, r: Record<string, unknown>): void {
  if (r.protocolVersion !== 1) return failAgyTurn(ctx, "agy_acp_protocol", "initialize: unsupported protocol version");
  const caps = parseAcpAgentCapabilities(r.agentCapabilities);
  ctx.allowsImage = caps.allowsImage === true;
  ctx.allowsAudio = caps.allowsAudio === true;
  ctx.allowsEmbeddedContext = caps.allowsEmbeddedContext === true;
  ctx.supportsResume = caps.supportsResume;
  if (ctx.owner && !ctx.owner.signal.aborted && ctx.turn.tools.http.tools.length && acpAgentSupportsHttpMcp(r.agentCapabilities)) {
    try { ctx.bridge = openAcpToolBridge(ctx.turn.tools.http); }
    catch { debugProviderDiagnostic("agy-acp", "tool-bridge", { mode: "stdio" }); }
  }
  const servers = ctx.bridge ? [ctx.bridge.mcpServer] : ctx.turn.tools.servers;
  const systemMode = detectAcpSystemPromptMode(r.agentCapabilities);
  const system = [acpSystemText(ctx.turn.parsed), ctx.turn.tools.instruction].filter(Boolean).join("\n\n");
  ctx.systemOnSession = Boolean(system) && systemMode !== undefined;
  ctx.startNewSession = () => sendAgyRequest(ctx, "session/new", id =>
    sessionNewFrame(id, ctx.turn.workspace.dir, ctx.systemOnSession ? system : undefined, servers, systemMode, ctx.turn.version, RESTRICT_LOCAL_BUILTINS),
  );
  if (ctx.resumeFrom && ctx.supportsResume) {
    sendAgyRequest(ctx, "session/resume", id => sessionResumeFrame(id, ctx.resumeFrom!.sessionId, ctx.turn.workspace.dir, servers, ctx.turn.version, RESTRICT_LOCAL_BUILTINS));
  } else if (ctx.resumeFrom) startFullAgyReplay(ctx);
  else ctx.startNewSession();
}

function onAgySessionReply(ctx: AgyTurnCtx, kind: "session/new" | "session/resume", r: Record<string, unknown>): void {
  const returnedSessionId = typeof r.sessionId === "string" && r.sessionId ? r.sessionId : undefined;
  const fallbackResume = kind === "session/resume" && !ctx.live;
  if (fallbackResume && returnedSessionId && returnedSessionId !== ctx.resumeFrom?.sessionId) return startFullAgyReplay(ctx);
  const resolvedSessionId = returnedSessionId ?? (kind === "session/resume" ? ctx.resumeFrom?.sessionId : undefined);
  if (!resolvedSessionId) return failAgyTurn(ctx, "agy_acp_protocol", `${kind}: no session`);
  const initialState = parseConfigOptions(r.configOptions);
  if (!initialState || (fallbackResume && initialState.length === 0)) {
    return fallbackResume ? startFullAgyReplay(ctx) : failAgyTurn(ctx, "agy_acp_unsupported_selection");
  }
  const proof = proveModel(initialState, "initial", ctx.turn.requested);
  if (!proof.ok) {
    if (proof.reason === "no_selector" || proof.reason === "ambiguous_selector") {
      return fallbackResume ? startFullAgyReplay(ctx) : failAgyTurn(ctx, "agy_acp_unsupported_selection");
    }
    if (proof.reason === "unknown_current") {
      return fallbackResume ? startFullAgyReplay(ctx) : failAgyTurn(ctx, "agy_acp_model_unproven");
    }
    if (proof.reason === "requested_not_offered" || proof.reason === "requested_ambiguous") {
      return ctx.finish(agyInvalidRequest("agy_acp_model_not_offered", "The requested model is not offered by this Antigravity CLI."));
    }
    return failAgyTurn(ctx, "agy_acp_model_unproven");
  }
  ctx.sessionId = resolvedSessionId;
  if (fallbackResume && ctx.resumeFrom?.sessionId === resolvedSessionId && idleReclaimedAgySessions.take(ctx.profileKey, resolvedSessionId)) {
    ctx.suppressFalseRestartNotice = true;
    ctx.idleResumeClarification = AGY_IDLE_RESUME_CLARIFICATION;
  }
  ctx.configState = initialState;
  ctx.lastConfigOptions = r.configOptions;
  ctx.target = proof.target;
  if (currentSelection(proof.selector)?.value !== ctx.target!.value) {
    ctx.modelSetterPending = true;
    sendAgyRequest(ctx, "set_model", id => setConfigOptionFrame(id, ctx.sessionId!, proof.selector.id, ctx.target!.value));
    return;
  }
  afterModelSelected(ctx);
}

function onAgyPromptReply(ctx: AgyTurnCtx, r: Record<string, unknown>): void {
  ctx.promptReplied = true;
  ctx.promptReplyUsage = mapAcpUsage(r.usage) ?? ctx.promptReplyUsage;
  const finalUsage = ctx.promptReplyUsage ?? ctx.provisionalUsage;
  const terminal = acpTerminal(r.stopReason, ctx.turn.incoming.abortSignal?.aborted === true);
  if (terminal.kind === "aborted") return ctx.finish(undefined, true);
  if (terminal.kind === "error") {
    const pending = ctx.batcher.getPending();
    if (terminal.code === "agy_acp_cancelled" && pending && ctx.batcher.permissionCancelledCalls.has(pending.id)) {
      ctx.batcher.setDeferredOutcome({ kind: "cancelled" });
      return;
    }
    return failAgyTurn(ctx, terminal.code);
  }
  if (terminal.kind === "refusal") return ctx.finish({ type: "incomplete", reason: "content_filter", retryable: false, usage: finalUsage });
  if (ctx.batcher.getPending()) {
    ctx.batcher.setDeferredOutcome({ kind: "done", stopReason: terminal.stopReason, usage: ctx.promptReplyUsage });
    return;
  }
  settleCleanEndTurn(ctx, terminal.stopReason, finalUsage);
}

function onAgyErrorReply(
  ctx: AgyTurnCtx,
  kind: AgyPendingKind,
  error: { code?: unknown; signInRequired?: boolean; recovery?: AgyRecoveryPlan },
): void {
  if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) return failAgyTurn(ctx, "agy_login_required");
  if (kind === "session/resume") {
    if (error.recovery?.retireSession) retireCurrentSession(ctx, ctx.resumeFrom?.sessionId);
    return startFullAgyReplay(ctx);
  }
  const recovery = error.recovery;
  if (recovery?.kind === "corrupted_thinking_signature") {
    retireCurrentSession(ctx);
    return ctx.finish({ ...agyFailure("agy_acp_protocol", "corrupted thinking signature; session retired"), retryable: true });
  }
  if (recovery?.kind === "quota_exhausted") return ctx.finish(agyQuotaExhausted(recovery.resetAt));
  const invalidRpc = error.code === -32600 || error.code === -32601 || error.code === -32602 || error.code === -32700;
  if (!invalidRpc && recovery && (recovery.kind === "transient_transport_drop" || recovery.kind === "overloaded")) {
    if ((kind === "initialize" || kind === "session/new") && !ctx.turn.sent.count) return ctx.finish(agyStartupDrop());
    const overloaded = recovery.kind === "overloaded";
    const ev = { ...agyFailure("agy_acp_protocol", overloaded ? "upstream overloaded" : "transient transport drop"), retryable: true };
    if (ctx.deliveredTools) return ctx.finish({ ...ev, retryable: false });
    return ctx.finish(kind === "prompt" ? retryablePromptError(ev, overloaded ? "transient-5xx" : "connection-reset") : ev);
  }
  failAgyTurn(ctx, "agy_acp_protocol", `${kind} failed${formatJsonRpcErrorCodeSuffix(error.code)}`);
}

export function onAgyReply(
  ctx: AgyTurnCtx,
  kind: AgyPendingKind,
  result: unknown,
  error: { code?: unknown; signInRequired?: boolean; recovery?: AgyRecoveryPlan } | undefined,
): void {
  if (error) return onAgyErrorReply(ctx, kind, error);
  const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
  if (kind === "initialize") return onAgyInitializeReply(ctx, r);
  if (kind === "session/new" || kind === "session/resume") return onAgySessionReply(ctx, kind, r);
  if (kind === "set_model") {
    ctx.modelSetterPending = false;
    if (adoptAgyState(ctx, r.configOptions)) afterModelSelected(ctx);
    return;
  }
  if (kind === "set_thought") {
    if (adoptAgyState(ctx, r.configOptions)) sendAgyPrompt(ctx);
    return;
  }
  onAgyPromptReply(ctx, r);
}

function answerAgyRequest(ctx: AgyTurnCtx, frame: Extract<ReturnType<typeof classifyFrame>, { kind: "request" }>): void {
  const params = frame.params as { sessionId?: unknown; toolCall?: unknown } | undefined;
  if (ctx.bridge && frame.method === "session/request_permission") {
    const active = ctx.prompting && ctx.owner && !ctx.owner.signal.aborted && ctx.turn.sameLogin();
    const reply = agyToolPermission(frame.id, params, active ? ctx.sessionId : undefined, ctx.bridge, ctx.turn.tools);
    if (ctx.prompting && params?.sessionId === ctx.sessionId && (reply.result as { outcome: { outcome: string } }).outcome.outcome === "cancelled") {
      ctx.refusedBuiltinPermission = true;
    }
    return sendAgyFrame(ctx, reply);
  }
  sendAgyFrame(ctx, frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
  if (frame.method === "session/request_permission" && ctx.sessionId && params?.sessionId === ctx.sessionId) {
    if (!ctx.batcher.captureCall(params.toolCall, true) && ctx.prompting) ctx.refusedBuiltinPermission = true;
  }
}

export function handleAgyFrame(ctx: AgyTurnCtx, raw: unknown): void {
  const frame = classifyFrame(raw);
  if (frame.kind === "invalid") return failAgyTurn(ctx, "agy_acp_protocol", "malformed frame");
  if (frame.kind === "request") return answerAgyRequest(ctx, frame);
  if (frame.kind === "response") {
    const kind = ctx.outstanding.get(frame.id);
    if (!kind) return failAgyTurn(ctx, "agy_acp_protocol", "unexpected reply");
    ctx.outstanding.delete(frame.id);
    return onAgyReply(ctx, kind, frame.result, frame.error);
  }
  if (frame.method !== "session/update") return;
  const params = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
  if (!ctx.sessionId || params?.sessionId !== ctx.sessionId) return;
  const update = params.update;
  if (!update || typeof update !== "object") return;
  if (update.sessionUpdate === "config_option_update") {
    if (!adoptAgyState(ctx, update.configOptions)) return;
    if (ctx.target && !checkSelectedModel(ctx)) return;
    if (ctx.prompting) ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  if (!ctx.prompting) return;
  if (update.sessionUpdate === "usage_update") {
    const nextUsage = mapAcpUsageUpdate(update, ctx.provisionalUsage);
    if (nextUsage) ctx.provisionalUsage = nextUsage;
    ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  if (ctx.suppressFalseRestartNotice && isFalseServerRestartNotice(update)) return;
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    ctx.invalidEnvelope.flush();
    if (!ctx.bridge && ctx.batcher.captureCall(update)) return;
  }
  for (const event of acpUpdateToEvents(update)) {
    if (event.type !== "text_delta" && event.type !== "thinking_delta") { ctx.turn.emit(event); continue; }
    if (event.type === "text_delta") {
      if (event.text.trim()) ctx.sawNonWhitespaceText = true;
      if (!ctx.invalidEnvelope.pushText(event.text)) ctx.turn.emit({ type: "heartbeat" });
      continue;
    }
    ctx.invalidEnvelope.flush();
    ctx.quotaBanner.onNonTextActivity();
    if (!ctx.output.push("thinking_delta", event.thinking)) ctx.turn.emit({ type: "heartbeat" });
  }
}
