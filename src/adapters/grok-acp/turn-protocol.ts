/**
 * Per-turn ACP JSON-RPC protocol state machine for `Grok Build (ACP)` (`grok-acp`).
 * Owns prompt rendering/dispatch (`beforeCredentialSend` + `sendBudget`), model proof/selection,
 * notification/request/response handling, and tool-capture recording.
 */
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type {
  AdapterEvent,
  OcxAssistantContentPart,
  OcxParsedRequest,
  OcxUsage,
} from "../../types";
import type { IncomingMeta } from "../base";
import { patchAcpConfigOptionValue } from "../acp-core/config-options";
import {
  MAX_ACP_LINE_BYTES,
  NdjsonLineDecoder,
  UnsupportedAcpMediaError,
  acpSessionUpdateToEvents,
  acpSystemPromptText,
  buildAcpPromptBlocks,
  buildJsonRpcResultFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionLoadFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  buildSessionResumeFrame,
  buildSetConfigOptionFrame,
  classifyAcpStopReason,
  currentAcpSelection,
  detectAcpSystemPromptSupport,
  findAcpConfigSelector,
  mapAcpUsage,
  mapAcpUsageUpdate,
  matchAcpSelectValue,
  parseAcpAgentCapabilities,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type ClassifiedAcpFrame,
  type JsonRpcId,
} from "../acp-core/framing";
import type { AcpChildProcess, AcpTurnWorkspace } from "../acp-core/process";
import type { AcpCaptureHooks, AcpLiveChildHandle, AcpResumeCandidate, AcpSessionPool } from "../acp-core/session";
import { writeJsonRpcFrame } from "../acp-core/turn-io";
import { grokInitializeRefusal } from "./binary";
import { grokErrorEvent, type GrokAcpFailureCode } from "./errors";
import { GROK_ACP_IDENTITY_URL } from "./metadata";
import {
  GROK_NEEDS_LOGIN_MESSAGE,
  GROK_NOT_ELIGIBLE_MESSAGE,
  GROK_QUOTA_EXHAUSTED_MESSAGE,
  classifyGrokAcpError,
} from "./quota";

export interface GrokTurnParams {
  child: AcpChildProcess;
  workspace: AcpTurnWorkspace;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  requestedModel: string;
  systemKey: string;
  toolsKey: string;
  sessionProfileKey: string;
  executableIdentity: string;
  resumed?: AcpResumeCandidate;
  allowUnprovenModel: boolean;
  clientVersion: string;
  turnTimeoutMs: number;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  pool: AcpSessionPool;
  captureHooks?: AcpCaptureHooks;
  reap: (child: AcpChildProcess, immediate?: boolean) => Promise<void>;
}

export type GrokStage =
  | { name: "initialize"; id: JsonRpcId }
  | { name: "session_start"; id: JsonRpcId; via: "new" | "resume" | "load" }
  | { name: "set_model"; id: JsonRpcId; selectorId: string; targetValue: string }
  | { name: "prompt"; id: JsonRpcId }
  | { name: "done" };

export interface GrokTurnCtx {
  params: GrokTurnParams;
  activeResumed?: AcpResumeCandidate;
  nextId: number;
  sessionId?: string;
  allowsImage: boolean;
  supportsResume: boolean;
  supportsLoad: boolean;
  supportsSystemPrompt: boolean;
  configOptions?: AcpConfigOption[];
  provenModelValue?: string;
  parkedLiveHandle?: AcpLiveChildHandle;
  latestUsage?: OcxUsage;
  seenToolCalls: Set<string>;
  emittedToolCallIds: string[];
  assistantParts: OcxAssistantContentPart[];
  textBuffer: string;
  stderrTail: string;
  spawnFailed: boolean;
  parked: boolean;
  promptSent: boolean;
  cancelled: boolean;
  aborted: boolean;
  settled: boolean;
  thrownError?: unknown;
  stage: GrokStage;
  decoder: NdjsonLineDecoder;
  turnTimer?: ReturnType<typeof setTimeout>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  exitTimer?: ReturnType<typeof setTimeout>;
  detachListeners: () => void;
  onAbort: () => void;
  finishDone: (stopReason?: "max_tokens" | "tool_use") => void;
  resolveTurn: () => void;
}

export function failGrok(ctx: GrokTurnCtx, code: GrokAcpFailureCode, detail?: string): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.detachListeners();
  ctx.params.emit(grokErrorEvent(code, detail));
  ctx.resolveTurn();
}

export function refuseGrok(ctx: GrokTurnCtx, error: unknown): void {
  if (ctx.settled) return;
  ctx.settled = true;
  ctx.thrownError = error;
  ctx.detachListeners();
  ctx.resolveTurn();
}

export function failFromClassifiedError(
  ctx: GrokTurnCtx,
  input: { code?: unknown; message?: unknown; data?: unknown; stderr?: string },
): void {
  const kind = classifyGrokAcpError(input);
  if (kind === "not_eligible") return failGrok(ctx, "grok_acp_not_eligible", GROK_NOT_ELIGIBLE_MESSAGE);
  if (kind === "needs_login") return failGrok(ctx, "grok_acp_needs_login", GROK_NEEDS_LOGIN_MESSAGE);
  if (kind === "quota_exhausted") return failGrok(ctx, "grok_acp_quota_exhausted", GROK_QUOTA_EXHAUSTED_MESSAGE);
  failGrok(ctx, "grok_acp_protocol");
}

function recordCapturedTool(ctx: GrokTurnCtx, raw: unknown): void {
  const captured = ctx.params.captureHooks?.captureToolCall?.(raw, false);
  if (!captured || ctx.seenToolCalls.has(captured.id)) return;
  ctx.seenToolCalls.add(captured.id);
  ctx.emittedToolCallIds.push(captured.callId);
  if (ctx.textBuffer.length > 0) {
    ctx.assistantParts.push({ type: "text", text: ctx.textBuffer });
    ctx.textBuffer = "";
  }
  ctx.assistantParts.push({ type: "toolCall", id: captured.callId, name: captured.wireName, arguments: captured.args });
  for (const ev of captured.events) ctx.params.emit(ev);
}

function sendGrokPrompt(ctx: GrokTurnCtx): void {
  if (ctx.settled || !ctx.sessionId) return failGrok(ctx, "grok_acp_protocol");
  const { params } = ctx;
  let blocks;
  try {
    blocks = buildAcpPromptBlocks(ctx.activeResumed ? ctx.activeResumed.delta : params.parsed, {
      includeSystem: !ctx.activeResumed && !ctx.supportsSystemPrompt,
      allowImages: ctx.allowsImage,
    });
  } catch (error) {
    if (error instanceof UnsupportedAcpMediaError) return failGrok(ctx, "unsupported_input_modality", error.message);
    return failGrok(ctx, "grok_acp_protocol");
  }
  const id = ctx.nextId++;
  const promptFrame = buildSessionPromptFrame(id, ctx.sessionId, blocks);
  if (Buffer.byteLength(`${JSON.stringify(promptFrame)}\n`, "utf8") > MAX_ACP_LINE_BYTES) {
    return failGrok(ctx, "unsupported_input_modality", "The Grok Build (ACP) prompt exceeds the maximum frame size.");
  }
  const decision = params.incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: GROK_ACP_IDENTITY_URL });
  if (decision && !decision.allowed) return refuseGrok(ctx, new SendBudgetExhaustedError());
  const permit = decision?.permit;

  const dispatch = async (): Promise<void> => {
    try {
      await Promise.resolve();
      if (ctx.settled) return;
      if (params.incoming.abortSignal?.aborted) return ctx.onAbort();
      if (ctx.provenModelValue !== undefined && ctx.configOptions) {
        const sel = findAcpConfigSelector(ctx.configOptions, "model");
        if (!sel.ok || currentAcpSelection(sel.selector)?.value !== ctx.provenModelValue) {
          return failGrok(ctx, "grok_acp_model_switched");
        }
      }
      params.incoming.beforeCredentialSend?.();
      params.incoming.beforePhysicalSend?.();
      if (permit && !permit.use()) return refuseGrok(ctx, new SendBudgetExhaustedError());
      ctx.promptSent = true;
      params.incoming.onPhysicalSend?.({ ordinal: 1 });
      ctx.stage = { name: "prompt", id };
      if (!writeJsonRpcFrame(params.child, promptFrame)) {
        failGrok(ctx, "grok_acp_protocol", "Could not write ACP prompt frame to Grok Build.");
      }
    } catch (error) {
      refuseGrok(ctx, error);
    }
  };
  const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
  void sending.catch(err => refuseGrok(ctx, err)).finally(() => permit?.release());
}

function startFreshGrokSession(ctx: GrokTurnCtx): void {
  ctx.activeResumed = undefined;
  ctx.sessionId = undefined;
  const id = ctx.nextId++;
  ctx.stage = { name: "session_start", id, via: "new" };
  const sysPrompt = ctx.supportsSystemPrompt ? acpSystemPromptText(ctx.params.parsed) : undefined;
  if (!writeJsonRpcFrame(ctx.params.child, buildSessionNewFrame(id, ctx.params.workspace.dir, { systemPrompt: sysPrompt }))) {
    failGrok(ctx, "grok_acp_protocol");
  }
}

export function applyGrokModelOrPrompt(ctx: GrokTurnCtx, fallbackToFreshOnMissingSelector = false): void {
  const { requestedModel, allowUnprovenModel } = ctx.params;
  if (!ctx.configOptions) {
    if (requestedModel === "auto" || allowUnprovenModel) return sendGrokPrompt(ctx);
    if (fallbackToFreshOnMissingSelector) return startFreshGrokSession(ctx);
    return failGrok(ctx, "grok_acp_model_unproven");
  }
  const modelSel = findAcpConfigSelector(ctx.configOptions, "model");
  if (!modelSel.ok) {
    if (modelSel.reason === "missing" && (requestedModel === "auto" || allowUnprovenModel)) return sendGrokPrompt(ctx);
    if (modelSel.reason === "missing" && fallbackToFreshOnMissingSelector) return startFreshGrokSession(ctx);
    return failGrok(ctx, "grok_acp_model_unproven");
  }
  const matched = matchAcpSelectValue(modelSel.selector.values, [requestedModel]);
  if (!matched.ok) {
    if (requestedModel === "auto" && matched.reason === "none") return sendGrokPrompt(ctx);
    return failGrok(ctx, "grok_acp_model_not_offered", `Model "${requestedModel}" is not offered by this Grok Build session.`);
  }
  if (currentAcpSelection(modelSel.selector)?.value === matched.value.value) {
    ctx.provenModelValue = matched.value.value;
    return sendGrokPrompt(ctx);
  }
  if (!ctx.sessionId) return failGrok(ctx, "grok_acp_protocol");
  const id = ctx.nextId++;
  ctx.stage = { name: "set_model", id, selectorId: modelSel.selector.id, targetValue: matched.value.value };
  if (!writeJsonRpcFrame(ctx.params.child, buildSetConfigOptionFrame(id, ctx.sessionId, modelSel.selector.id, matched.value.value))) {
    failGrok(ctx, "grok_acp_protocol");
  }
}

function handleGrokNotification(ctx: GrokTurnCtx, method: string, params: unknown): void {
  if (method !== "session/update") {
    ctx.params.captureHooks?.onExtNotification?.(method, params);
    return;
  }
  const p = params && typeof params === "object" ? params as Record<string, unknown> : undefined;
  if (!p || (ctx.sessionId && p.sessionId !== ctx.sessionId)) return;
  const update = p.update && typeof p.update === "object" ? p.update as Record<string, unknown> : undefined;
  if (!update) return;

  if (update.sessionUpdate === "config_option_update") {
    const parsedOpts = parseAcpConfigOptions(update.configOptions);
    if (!parsedOpts) return;
    ctx.configOptions = parsedOpts;
    if (ctx.stage.name === "prompt" && ctx.provenModelValue !== undefined) {
      const sel = findAcpConfigSelector(parsedOpts, "model");
      const activeVal = sel.ok ? currentAcpSelection(sel.selector)?.value : undefined;
      if (activeVal !== ctx.provenModelValue) failGrok(ctx, "grok_acp_model_switched");
    }
    return;
  }
  if (ctx.stage.name !== "prompt") return;
  if (update.sessionUpdate === "usage_update") {
    const mapped = mapAcpUsageUpdate(update, ctx.latestUsage);
    if (mapped) ctx.latestUsage = mapped;
    return;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    recordCapturedTool(ctx, update);
    return;
  }
  for (const ev of acpSessionUpdateToEvents(update)) {
    if (ev.type === "text_delta") ctx.textBuffer += ev.text;
    ctx.params.emit(ev);
  }
}

function onGrokInitializeResult(ctx: GrokTurnCtx, result: Record<string, unknown>): void {
  const refusal = grokInitializeRefusal(result);
  if (refusal) return failGrok(ctx, "grok_acp_unavailable", refusal);
  const caps = parseAcpAgentCapabilities(result.agentCapabilities);
  ctx.supportsSystemPrompt = detectAcpSystemPromptSupport(result.agentCapabilities);
  if (caps.allowsImage === false) ctx.allowsImage = false;
  ctx.supportsResume = caps.supportsResume;
  ctx.supportsLoad = caps.supportsLoad;

  if (ctx.activeResumed && ctx.activeResumed.supportsResume && ctx.supportsResume) {
    const id = ctx.nextId++;
    ctx.stage = { name: "session_start", id, via: "resume" };
    if (!writeJsonRpcFrame(ctx.params.child, buildSessionResumeFrame(id, ctx.activeResumed.sessionId, ctx.params.workspace.dir))) {
      failGrok(ctx, "grok_acp_protocol");
    }
  } else if (ctx.activeResumed && ctx.activeResumed.supportsLoad && ctx.supportsLoad) {
    const id = ctx.nextId++;
    ctx.stage = { name: "session_start", id, via: "load" };
    if (!writeJsonRpcFrame(ctx.params.child, buildSessionLoadFrame(id, ctx.activeResumed.sessionId, ctx.params.workspace.dir))) {
      failGrok(ctx, "grok_acp_protocol");
    }
  } else {
    startFreshGrokSession(ctx);
  }
}

function handleGrokResponse(
  ctx: GrokTurnCtx,
  frame: Extract<ClassifiedAcpFrame, { kind: "response" }>,
): void {
  if (ctx.stage.name === "done" || frame.id !== ctx.stage.id) return;
  if (frame.error) {
    if (ctx.stage.name === "session_start" && ctx.stage.via !== "new") return startFreshGrokSession(ctx);
    return failFromClassifiedError(ctx, { ...frame.error, stderr: ctx.stderrTail });
  }
  const result = frame.result && typeof frame.result === "object" && !Array.isArray(frame.result)
    ? frame.result as Record<string, unknown> : {};

  if (ctx.stage.name === "initialize") return onGrokInitializeResult(ctx, result);
  if (ctx.stage.name === "session_start") {
    const via = ctx.stage.via;
    const nextSessionId = typeof result.sessionId === "string" && result.sessionId
      ? result.sessionId : via !== "new" ? ctx.sessionId : undefined;
    if (!nextSessionId) return failGrok(ctx, "grok_acp_protocol");
    ctx.sessionId = nextSessionId;
    const parsedOpts = parseAcpConfigOptions(result.configOptions);
    if (parsedOpts) ctx.configOptions = parsedOpts;
    return applyGrokModelOrPrompt(ctx, via !== "new");
  }
  if (ctx.stage.name === "set_model") {
    const { selectorId, targetValue } = ctx.stage;
    if (result.configOptions !== undefined) {
      const parsedOpts = parseAcpConfigOptions(result.configOptions);
      if (!parsedOpts) return failGrok(ctx, "grok_acp_model_unproven");
      ctx.configOptions = parsedOpts;
      const sel = findAcpConfigSelector(ctx.configOptions, "model");
      if (!sel.ok || currentAcpSelection(sel.selector)?.value !== targetValue) return failGrok(ctx, "grok_acp_model_unproven");
    } else if (ctx.configOptions) {
      ctx.configOptions = patchAcpConfigOptionValue(ctx.configOptions, selectorId, targetValue);
    }
    ctx.provenModelValue = targetValue;
    return sendGrokPrompt(ctx);
  }

  const usage = mapAcpUsage(result.usage);
  if (usage) ctx.latestUsage = usage;
  const terminal = classifyAcpStopReason(result.stopReason, ctx.aborted);
  if (terminal.kind === "aborted") { ctx.settled = true; ctx.detachListeners(); ctx.resolveTurn(); return; }
  if (terminal.kind === "done") return ctx.finishDone(terminal.stopReason);
  if (terminal.kind === "refusal") {
    if (ctx.settled) return;
    ctx.settled = true;
    ctx.detachListeners();
    ctx.params.emit({ type: "incomplete", reason: "content_filter", retryable: false, ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}) });
    ctx.resolveTurn();
    return;
  }
  if (terminal.kind === "cancelled" && ctx.emittedToolCallIds.length > 0) return ctx.finishDone("tool_use");
  if (terminal.kind === "turn_limit") return failGrok(ctx, "grok_acp_turn_limit");
  if (terminal.kind === "cancelled") return failGrok(ctx, "grok_acp_cancelled");
  failGrok(ctx, "grok_acp_protocol");
}

export function handleGrokFrame(ctx: GrokTurnCtx, frame: ClassifiedAcpFrame): void {
  if (ctx.settled) return;
  if (frame.kind === "notification") return handleGrokNotification(ctx, frame.method, frame.params);
  if (frame.kind === "request") {
    if (frame.method === "session/request_permission") {
      if (ctx.stage.name === "prompt") recordCapturedTool(ctx, frame.params);
      writeJsonRpcFrame(ctx.params.child, buildPermissionCancelledFrame(frame.id));
      return;
    }
    const extResult = ctx.params.captureHooks?.onExtRequest?.(frame.method, frame.params);
    writeJsonRpcFrame(
      ctx.params.child,
      extResult !== undefined ? buildJsonRpcResultFrame(frame.id, extResult) : buildMethodNotFoundFrame(frame.id),
    );
    return;
  }
  if (frame.kind === "response") handleGrokResponse(ctx, frame);
}
