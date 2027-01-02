/**
 * Cursor ACP JSON-RPC protocol state transitions: initialize/session/mode/model handshake,
 * model-proof verification, prompt dispatch, `session/update` translation, Cursor extension
 * request/notification handling, and post-cancel sibling frame handling.
 */
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxUsage } from "../../types";
import type { IncomingMeta } from "../base";
import { defaultReasoningLogForNewLevel } from "../reasoning-controls";
import type { AcpToolBatcher } from "../acp-core/capture-turn";
import { patchAcpConfigOptionValue, patchRawAcpConfigOptionValue } from "../acp-core/config-options";
import { formatJsonRpcErrorCodeSuffix, parseAcpAgentCapabilities } from "../acp-core/framing";
import { fitAcpImages } from "../acp-core/images";
import { writeJsonRpcFrame, type RawLinePump } from "../acp-core/turn-io";
import {
  CURSOR_ACP_IDENTITY_URL,
  MAX_ACP_LINE_BYTES,
  UnsupportedCursorAcpMedia,
  acpSystemText,
  acpTerminal,
  acpUpdateToEvents,
  buildCursorAcpPromptBlocks,
  classifyFrame,
  currentSelection,
  cursorFailure,
  cursorInvalidRequest,
  detectAcpSystemPromptSupport,
  extResultFrame,
  mapCursorAcpUsage,
  mapCursorAcpUsageUpdate,
  methodNotFoundFrame,
  parseConfigOptions,
  parseCursorModes,
  permissionCancelledFrame,
  proveCursorModel,
  selectCursorSessionMode,
  sessionCancelFrame,
  sessionLoadFrame,
  sessionNewFrame,
  sessionPromptFrame,
  sessionResumeFrame,
  sessionSetModeFrame,
  setConfigOptionFrame,
  type AcpConfigOption,
  type CursorAcpFailureCode,
  type CursorSessionMode,
  type JsonRpcId,
} from "./acp";
import { cursorInitializeRefusal } from "./binary";
import type { StagedCursorTools } from "./client-tools";
import { CursorTodoTracker, handleCursorExtNotification, handleCursorExtRequest } from "./ext";
import { classifyCursorAuthError } from "./probe";
import type { CursorAcpChild, CursorAcpSpawn, CursorTurnWorkspace } from "./process";
import type { CursorResumeCandidate } from "./session-cache";

type CursorPendingKind =
  | "initialize" | "session/new" | "session/resume" | "session/load" | "set_mode" | "set_model" | "prompt";
export type CursorCapturedTool = NonNullable<ReturnType<StagedCursorTools["capture"]>>;

export interface CursorTurnParams {
  binary: string;
  executableIdentity: string;
  networkEnv: Record<string, string>;
  workspace: CursorTurnWorkspace;
  tools: StagedCursorTools;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  requested: string;
  budgetBytes: number;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  desiredMode: CursorSessionMode;
  clientVersion: string;
  turnTimeoutMs: number;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  spawnChild: CursorAcpSpawn;
  reap: (child: CursorAcpChild, immediate?: boolean) => Promise<void>;
  cleanup: (workspace: CursorTurnWorkspace, child?: CursorAcpChild) => Promise<void>;
  resumeFrom?: CursorResumeCandidate;
}

export interface CursorTurnCtx {
  turn: CursorTurnParams;
  child: CursorAcpChild;
  resumeFrom?: CursorResumeCandidate;
  outstanding: Map<JsonRpcId, CursorPendingKind>;
  nextId: number;
  supportsResume: boolean;
  supportsLoad: boolean;
  allowsImage: boolean;
  allowsAudio: boolean;
  allowsEmbeddedContext: boolean;
  systemOnSession: boolean;
  sessionId?: string;
  lastConfigOptions: unknown;
  lastModes: unknown;
  configState: AcpConfigOption[];
  hasModelSelector: boolean;
  prompting: boolean;
  promptReplied: boolean;
  promptIdSent?: JsonRpcId;
  settled: boolean;
  spawnFailed: boolean;
  emittedText: string;
  provisionalUsage?: OcxUsage;
  promptReplyUsage?: OcxUsage;
  contextCheckpoint?: number;
  todos: CursorTodoTracker;
  startNewSession: () => void;
  detachTurn: () => void;
  cancelWaitCleanup: () => void;
  turnTimer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  finish: (terminal: AdapterEvent | undefined, aborted?: boolean, refusal?: { error: unknown }) => void;
  pump: RawLinePump;
  batcher: AcpToolBatcher<CursorCapturedTool>;
  resolveTurn: () => void;
  rejectTurn: (error: unknown) => void;
}

export const hasModelConfigOption = (options: readonly AcpConfigOption[]): boolean =>
  options.some(opt => opt.type === "select" && (opt.category === "model" || opt.id === "model"));

export function mergeContextCheckpoint(usage: OcxUsage | undefined, checkpoint: number | undefined): OcxUsage | undefined {
  if (usage) {
    return checkpoint !== undefined && usage.contextTotalTokens === undefined
      ? { ...usage, contextTotalTokens: checkpoint }
      : usage;
  }
  return checkpoint !== undefined
    ? { inputTokens: checkpoint, outputTokens: 0, contextTotalTokens: checkpoint }
    : undefined;
}

function sendCursorFrame(ctx: CursorTurnCtx, frame: Record<string, unknown>): void {
  writeJsonRpcFrame(ctx.child, frame);
}

export function sendCursorRequest(
  ctx: CursorTurnCtx,
  kind: CursorPendingKind,
  build: (id: JsonRpcId) => Record<string, unknown>,
): void {
  const id = ctx.nextId++;
  ctx.outstanding.set(id, kind);
  sendCursorFrame(ctx, build(id));
}

export function failCursorTurn(ctx: CursorTurnCtx, code: CursorAcpFailureCode, detail?: string): void {
  ctx.finish(cursorFailure(code, detail));
}

function checkModelBeforePrompt(ctx: CursorTurnCtx): boolean {
  const { requested } = ctx.turn;
  if (!ctx.hasModelSelector) {
    if (requested === "auto") return true;
    if (ctx.prompting && ctx.sessionId) sendCursorFrame(ctx, sessionCancelFrame(ctx.sessionId));
    failCursorTurn(ctx, ctx.prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
    return false;
  }
  if (requested === "auto") {
    if (proveCursorModel(ctx.configState, "selected", "auto").ok) return true;
    const initialAuto = proveCursorModel(ctx.configState, "initial", "auto");
    if (!initialAuto.ok && initialAuto.reason === "requested_not_offered") return true;
    failCursorTurn(ctx, ctx.prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
    return false;
  }
  if (proveCursorModel(ctx.configState, "selected", requested).ok) return true;
  if (ctx.prompting && ctx.sessionId) sendCursorFrame(ctx, sessionCancelFrame(ctx.sessionId));
  failCursorTurn(ctx, ctx.prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
  return false;
}

function sendCursorPrompt(ctx: CursorTurnCtx): void {
  void prepareCursorPrompt(ctx);
}

async function prepareCursorPrompt(ctx: CursorTurnCtx): Promise<void> {
  if (ctx.settled || !checkModelBeforePrompt(ctx)) return;
  const { turn } = ctx;
  const refuse = (error: unknown): void => ctx.finish(undefined, false, { error });
  try {
    const source = ctx.resumeFrom?.delta ?? turn.parsed;
    const fitted = ctx.allowsImage ? await fitAcpImages(source, turn.incoming.abortSignal) : source;
    if (ctx.settled) return;
    if (turn.incoming.abortSignal?.aborted) return ctx.onAbort();
    const includeSystem = !ctx.resumeFrom && !ctx.systemOnSession;
    const promptBlocks = buildCursorAcpPromptBlocks(
      fitted, includeSystem, includeSystem ? turn.tools.instruction : undefined, turn.budgetBytes,
      { allowImages: ctx.allowsImage, allowAudio: ctx.allowsAudio, allowEmbeddedContext: ctx.allowsEmbeddedContext },
    );
    const promptId = ctx.nextId++;
    ctx.promptIdSent = promptId;
    const promptLine = `${JSON.stringify(sessionPromptFrame(promptId, ctx.sessionId!, promptBlocks))}\n`;
    if (Buffer.byteLength(promptLine, "utf8") > MAX_ACP_LINE_BYTES) {
      return ctx.finish(cursorInvalidRequest("unsupported_input_modality", "The Cursor ACP prompt exceeds the maximum frame size."));
    }
    const decision = turn.incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: CURSOR_ACP_IDENTITY_URL });
    if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
    const permit = decision?.permit;
    const dispatch = async (): Promise<void> => {
      try {
        await Promise.resolve();
        if (ctx.settled) return;
        if (turn.incoming.abortSignal?.aborted) return ctx.onAbort();
        if (!checkModelBeforePrompt(ctx)) return;
        const stdin = ctx.child.stdin;
        if (!stdin || stdin.destroyed || stdin.writableEnded) return failCursorTurn(ctx, "cursor_acp_protocol", "prompt pipe closed");
        turn.incoming.beforePhysicalSend?.();
        if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
        ctx.prompting = true;
        turn.incoming.onReasoningLog?.(defaultReasoningLogForNewLevel(turn.parsed.options.reasoning));
        turn.incoming.onPhysicalSend?.({ ordinal: 1 });
        ctx.outstanding.set(promptId, "prompt");
        stdin.write(promptLine);
      } catch (error) {
        refuse(error);
      }
    };
    const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
    void sending.catch(refuse).finally(() => permit?.release());
  } catch (error) {
    if (error instanceof UnsupportedCursorAcpMedia) {
      return ctx.finish(cursorInvalidRequest("unsupported_input_modality", error.message));
    }
    refuse(error);
  }
}

export function selectModelAndPrompt(ctx: CursorTurnCtx): void {
  const { requested } = ctx.turn;
  if (!ctx.hasModelSelector) {
    if (requested === "auto") return sendCursorPrompt(ctx);
    return failCursorTurn(ctx, "cursor_acp_model_unproven");
  }
  const proof = proveCursorModel(ctx.configState, "initial", requested);
  if (!proof.ok) {
    if (requested === "auto" && proof.reason === "requested_not_offered") return sendCursorPrompt(ctx);
    if (proof.reason === "requested_not_offered" || proof.reason === "requested_ambiguous") {
      return ctx.finish(cursorInvalidRequest("cursor_acp_model_not_offered", `The requested model "${requested}" is not offered by Cursor CLI.`));
    }
    return failCursorTurn(ctx, "cursor_acp_model_unproven");
  }
  if (currentSelection(proof.selector)?.value !== proof.target.value) {
    sendCursorRequest(ctx, "set_model", id => setConfigOptionFrame(id, ctx.sessionId!, proof.selector.id, proof.target.value));
    return;
  }
  sendCursorPrompt(ctx);
}

function onInitializeReply(ctx: CursorTurnCtx, r: Record<string, unknown>): void {
  if (r.protocolVersion !== 1) return failCursorTurn(ctx, "cursor_acp_protocol", "initialize: unsupported protocol version");
  const grokRefusal = cursorInitializeRefusal(r);
  if (grokRefusal) return failCursorTurn(ctx, "cursor_acp_grok_binary", grokRefusal);
  const caps = parseAcpAgentCapabilities(r.agentCapabilities);
  ctx.allowsImage = caps.allowsImage === true;
  ctx.allowsAudio = caps.allowsAudio === true;
  ctx.allowsEmbeddedContext = caps.allowsEmbeddedContext === true;
  ctx.supportsResume = caps.supportsResume;
  ctx.supportsLoad = caps.supportsLoad;
  const system = [acpSystemText(ctx.turn.parsed), ctx.turn.tools.instruction].filter(Boolean).join("\n\n");
  ctx.systemOnSession = Boolean(system) && detectAcpSystemPromptSupport(r.agentCapabilities);

  ctx.startNewSession = () => sendCursorRequest(ctx, "session/new", id =>
    sessionNewFrame(id, ctx.turn.workspace.dir, ctx.systemOnSession ? system : undefined, ctx.turn.tools.servers),
  );
  if (ctx.resumeFrom && ctx.supportsResume) {
    sendCursorRequest(ctx, "session/resume", id => sessionResumeFrame(id, ctx.resumeFrom!.sessionId, ctx.turn.workspace.dir, ctx.turn.tools.servers));
  } else if (ctx.resumeFrom && ctx.supportsLoad) {
    sendCursorRequest(ctx, "session/load", id => sessionLoadFrame(id, ctx.resumeFrom!.sessionId, ctx.turn.workspace.dir, ctx.turn.tools.servers));
  } else {
    ctx.resumeFrom = undefined;
    ctx.startNewSession();
  }
}

function onSessionReply(ctx: CursorTurnCtx, kind: "session/new" | "session/resume" | "session/load", r: Record<string, unknown>): void {
  const resolvedId = typeof r.sessionId === "string" && r.sessionId
    ? r.sessionId : kind !== "session/new" ? ctx.resumeFrom?.sessionId : undefined;
  if (!resolvedId) return failCursorTurn(ctx, "cursor_acp_protocol", `${kind}: missing sessionId`);
  ctx.sessionId = resolvedId;
  if (r.configOptions !== undefined) {
    const parsedOptions = parseConfigOptions(r.configOptions);
    if (!parsedOptions) return failCursorTurn(ctx, "cursor_acp_protocol", `${kind}: malformed configOptions`);
    ctx.configState = parsedOptions;
    ctx.lastConfigOptions = r.configOptions;
    ctx.hasModelSelector = hasModelConfigOption(parsedOptions);
  }
  if (r.modes !== undefined) ctx.lastModes = r.modes;
  const parsedModes = parseCursorModes(ctx.lastModes);
  const targetMode = selectCursorSessionMode(ctx.turn.desiredMode, parsedModes);
  if (targetMode && parsedModes?.currentModeId !== targetMode) {
    sendCursorRequest(ctx, "set_mode", id => sessionSetModeFrame(id, ctx.sessionId!, targetMode));
    return;
  }
  selectModelAndPrompt(ctx);
}

function onSetModelReply(ctx: CursorTurnCtx, r: Record<string, unknown>): void {
  if (r.configOptions !== undefined) {
    const parsedOptions = parseConfigOptions(r.configOptions);
    if (!parsedOptions) return failCursorTurn(ctx, "cursor_acp_model_unproven");
    ctx.configState = parsedOptions;
    ctx.lastConfigOptions = r.configOptions;
  } else if (ctx.hasModelSelector) {
    const proof = proveCursorModel(ctx.configState, "initial", ctx.turn.requested);
    if (proof.ok) {
      ctx.configState = patchAcpConfigOptionValue(ctx.configState, proof.selector.id, proof.target.value);
      ctx.lastConfigOptions = patchRawAcpConfigOptionValue(ctx.lastConfigOptions, proof.selector.id, proof.target.value);
    }
  }
  sendCursorPrompt(ctx);
}

function onPromptReply(ctx: CursorTurnCtx, r: Record<string, unknown>): void {
  ctx.promptReplied = true;
  ctx.promptReplyUsage = mapCursorAcpUsage(r.usage) ?? ctx.promptReplyUsage;
  const finalUsage = mergeContextCheckpoint(ctx.promptReplyUsage ?? ctx.provisionalUsage, ctx.contextCheckpoint);
  const terminal = acpTerminal(r.stopReason, ctx.turn.incoming.abortSignal?.aborted === true);
  if (terminal.kind === "aborted") return ctx.finish(undefined, true);
  if (terminal.kind === "error") {
    const pending = ctx.batcher.getPending();
    if (terminal.code === "cursor_acp_cancelled" && pending && ctx.batcher.permissionCancelledCalls.has(pending.id)) {
      ctx.batcher.setDeferredOutcome({ kind: "cancelled" });
      return;
    }
    return failCursorTurn(ctx, terminal.code);
  }
  if (terminal.kind === "refusal") {
    return ctx.finish({ type: "incomplete", reason: "content_filter", retryable: false, ...(finalUsage ? { usage: finalUsage } : {}) });
  }
  if (ctx.batcher.getPending()) {
    ctx.batcher.setDeferredOutcome({ kind: "done", stopReason: terminal.stopReason, usage: ctx.promptReplyUsage });
    return;
  }
  if (ctx.turn.tools.required) return failCursorTurn(ctx, "required_tool_contract_unsatisfied");
  ctx.finish({ type: "done", ...(finalUsage ? { usage: finalUsage } : {}), ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}) });
}

function onCursorReply(
  ctx: CursorTurnCtx,
  kind: CursorPendingKind,
  result: unknown,
  error: { code?: unknown; message?: string } | undefined,
): void {
  if (error) {
    const authHint = classifyCursorAuthError(error);
    if (authHint) return failCursorTurn(ctx, "cursor_acp_auth_required", authHint);
    if (kind === "session/resume" || kind === "session/load") {
      ctx.resumeFrom = undefined;
      ctx.startNewSession();
      return;
    }
    return failCursorTurn(ctx, "cursor_acp_protocol", `${kind} failed${formatJsonRpcErrorCodeSuffix(error.code)}`);
  }
  const r = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
  if (kind === "initialize") return onInitializeReply(ctx, r);
  if (kind === "session/new" || kind === "session/resume" || kind === "session/load") return onSessionReply(ctx, kind, r);
  if (kind === "set_mode") return selectModelAndPrompt(ctx);
  if (kind === "set_model") return onSetModelReply(ctx, r);
  onPromptReply(ctx, r);
}

function handleSessionUpdate(
  ctx: CursorTurnCtx,
  params: { sessionId?: unknown; update?: Record<string, unknown> } | undefined,
): void {
  if (!ctx.sessionId) return;
  if (params?.sessionId !== undefined && params.sessionId !== ctx.sessionId) {
    if (ctx.prompting) ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  const update = params?.update;
  if (!update || typeof update !== "object" || Array.isArray(update)) return;
  if (update.sessionUpdate === "config_option_update") {
    const parsedOptions = parseConfigOptions(update.configOptions);
    if (!parsedOptions) {
      if (ctx.hasModelSelector) failCursorTurn(ctx, ctx.prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
      return;
    }
    ctx.configState = parsedOptions;
    ctx.lastConfigOptions = update.configOptions;
    ctx.hasModelSelector = hasModelConfigOption(parsedOptions);
    if (ctx.prompting && !checkModelBeforePrompt(ctx)) return;
    if (ctx.prompting) ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  if (!ctx.prompting) return;
  if (update.sessionUpdate === "usage_update") {
    const nextUsage = mapCursorAcpUsageUpdate(update, ctx.provisionalUsage);
    if (nextUsage) {
      ctx.provisionalUsage = nextUsage;
      if (nextUsage.contextTotalTokens !== undefined) ctx.contextCheckpoint = nextUsage.contextTotalTokens;
    }
    ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && ctx.batcher.captureCall(update)) {
    return;
  }
  for (const event of acpUpdateToEvents(update)) {
    if (event.type === "text_delta") ctx.emittedText += event.text;
    ctx.turn.emit(event);
  }
}

export function handleCursorFrame(ctx: CursorTurnCtx, raw: unknown): void {
  const frame = classifyFrame(raw);
  if (frame.kind === "invalid") return failCursorTurn(ctx, "cursor_acp_protocol", "malformed frame");
  if (frame.kind === "request") {
    if (frame.method === "session/request_permission") {
      sendCursorFrame(ctx, permissionCancelledFrame(frame.id));
      const params = frame.params as { sessionId?: unknown; toolCall?: unknown } | undefined;
      if (ctx.sessionId && (params?.sessionId === undefined || params.sessionId === ctx.sessionId)) {
        ctx.batcher.captureCall(params?.toolCall, true);
      }
      return;
    }
    const extOutcome = handleCursorExtRequest(frame.method, frame.params, ctx.todos);
    if (extOutcome.handled) {
      sendCursorFrame(ctx, extResultFrame(frame.id, extOutcome.response));
      if (ctx.prompting) ctx.turn.emit({ type: "heartbeat" });
      return;
    }
    sendCursorFrame(ctx, methodNotFoundFrame(frame.id));
    return;
  }
  if (frame.kind === "response") {
    const kind = ctx.outstanding.get(frame.id);
    if (!kind) return failCursorTurn(ctx, "cursor_acp_protocol", "unexpected reply");
    ctx.outstanding.delete(frame.id);
    return onCursorReply(ctx, kind, frame.result, frame.error);
  }
  if (frame.method.startsWith("cursor/")) {
    handleCursorExtNotification(frame.method, frame.params, ctx.todos);
    if (ctx.prompting) ctx.turn.emit({ type: "heartbeat" });
    return;
  }
  if (frame.method !== "session/update") return;
  ctx.todos.observeUpdate(frame.params);
  handleSessionUpdate(ctx, frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined);
}

export function handlePostCancelFrame(ctx: CursorTurnCtx, frame: Record<string, unknown>): void {
  const params = frame.params as { sessionId?: unknown; toolCall?: Record<string, unknown>; update?: Record<string, unknown> } | undefined;
  const permission = frame.method === "session/request_permission" && frame.id !== undefined;
  if (permission) sendCursorFrame(ctx, permissionCancelledFrame(frame.id as JsonRpcId));
  if (params?.sessionId !== ctx.sessionId && !(permission && params?.sessionId === undefined)) return;
  if (!permission && frame.method !== "session/update") return;
  const update = permission ? params?.toolCall : params?.update;
  if (!update) return;
  if (!permission && update.sessionUpdate === "config_option_update") {
    if (parseConfigOptions(update.configOptions)) ctx.lastConfigOptions = update.configOptions;
    return;
  }
  if (!permission && update.sessionUpdate === "usage_update") {
    ctx.provisionalUsage = mapCursorAcpUsageUpdate(update, ctx.provisionalUsage) ?? ctx.provisionalUsage;
    ctx.contextCheckpoint = ctx.provisionalUsage?.contextTotalTokens ?? ctx.contextCheckpoint;
    return;
  }
  if (!permission && update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
  const id = update.toolCallId;
  const { batcher } = ctx;
  if (typeof id !== "string" || !id || id === batcher.getPending()?.id || batcher.rejectedToolCalls.has(id)) return;
  if (update.status === "failed") {
    batcher.rejectedToolCalls.add(id);
    batcher.permissionCancelledCalls.delete(id);
    if (batcher.batchIds.delete(id)) {
      const idx = batcher.batchTools.findIndex(item => item.id === id);
      if (idx >= 0) batcher.batchTools.splice(idx, 1);
    }
    return;
  }
  if (batcher.batchIds.has(id)) return;
  const sibling = ctx.turn.tools.capture(update, true);
  if (sibling) {
    batcher.batchIds.add(id);
    batcher.batchTools.push(sibling);
  }
}
