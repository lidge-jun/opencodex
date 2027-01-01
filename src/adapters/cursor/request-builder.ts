import { createHash } from "node:crypto";
import { isQualifiedToolChoiceName, type OcxMessage, type OcxParsedRequest } from "../../types";
import { normalizeCursorIdentityScope } from "./bounded-map";
import { isNewReasoningLevel } from "../../reasoning-effort";
import type { AdapterReasoningLog } from "../base";
import { cursorGrokFastSelection, parseCursorVariantId, resolveCursorSelection } from "./catalog";
import {
  getCursorCheckpoint,
  getCursorCheckpointForPrefix,
  getCursorCheckpointForPrincipal,
  type CursorCheckpointInvalidationReason,
  type CursorCheckpointSnapshot,
} from "./checkpoint-store";
import { isCursorClientToolTraceArmed, snapshotCursorClientToolIngress } from "./client-tool-trace";
import { cursorCheckpointModelAffinityId, cursorWireModelSelection, type CursorRoutingLevel } from "./discovery";
import { extractCursorImageUrls } from "./images";
import { contentPartsToText, formatCursorToolResultText } from "./protobuf-tool-replay";
import { cursorPrincipalCheckpointCandidates } from "./principal-checkpoint";
import { lookupCursorThreadConversation, resolveCursorConversationRewrite } from "./thread-continuity";
import {
  CURSOR_TOOL_BYTES_LIMIT,
  CURSOR_TOOL_COUNT_LIMIT,
  applyCursorToolBudget,
  catalogLimitNote,
} from "./tool-budget";
import {
  cursorToolAllowedByChoice,
  cursorToolWireName,
  cursorToolsForActivePrompt,
} from "./tool-definitions";
import type { CursorRequestMessage, CursorRequestedModelParameter, CursorRunRequest } from "./types";

export { CURSOR_TOOL_BYTES_LIMIT, CURSOR_TOOL_COUNT_LIMIT, applyCursorToolBudget };

/** True when this turn should take Cursor's fast variant. */
function cursorFastRequested(parsed: OcxParsedRequest): boolean {
  return parsed.options.tierDecision?.kind === "set";
}

/** Whether the wire this request will carry expresses the fast variant, for tier telemetry. */
export function cursorRequestEmitsFastVariant(parsed: OcxParsedRequest): boolean {
  if (!cursorFastRequested(parsed)) return false;
  const model = normalizeCursorModelId(parsed.modelId, parsed.options.reasoning, true);
  return model.modelId.endsWith("-fast")
    || (model.requestedModelParameters ?? []).some(p => p.id === "fast" && p.value === "true");
}

export function cursorReasoningLog(request: CursorRunRequest, requested?: string): AdapterReasoningLog | undefined {
  if (!isNewReasoningLevel(requested)) return undefined;
  const effort = request.requestedModelParameters?.find(param => param.id === "effort")?.value;
  if (effort) return { effectiveEffort: effort, wireField: "effort", wireValue: effort };
  const tier = parseCursorVariantId(request.modelId).level;
  return tier ? { effectiveEffort: tier, wireField: "model", wireValue: request.modelId } : { effectiveEffort: "default" };
}

function normalizeCursorModelId(modelId: string, reasoning?: string, fast?: boolean, liveRosterScope?: string): {
  modelId: string;
  requestedModelParameters?: readonly CursorRequestedModelParameter[];
  routingLevel?: CursorRoutingLevel;
  maxMode?: boolean;
} {
  const selection = cursorWireModelSelection(modelId);
  if (selection.routingLevel !== undefined || selection.modelId === "default") return selection;
  const grokFast = cursorGrokFastSelection(selection.modelId, reasoning, fast);
  if (grokFast) {
    return {
      ...selection,
      modelId: grokFast.wireBaseId,
      requestedModelParameters: [
        { id: "effort", value: grokFast.effort },
        { id: "fast", value: "true" },
      ],
    };
  }
  const resolved = resolveCursorSelection(selection.modelId, reasoning, undefined, { fast, liveRosterScope });
  return {
    ...selection,
    ...(resolved.maxMode ? { maxMode: true } : {}),
    modelId: resolved.wireId,
  };
}

function requestMessage(message: OcxMessage): CursorRequestMessage | undefined {
  switch (message.role) {
    case "user":
    case "developer": {
      const content = contentPartsToText(message.content);
      if (content.length === 0 && extractCursorImageUrls(message.content).length === 0) return undefined;
      return { role: message.role, content };
    }
    case "assistant": {
      const content = contentPartsToText(message.content);
      return content.length > 0 ? { role: "assistant", content } : undefined;
    }
    case "toolResult":
      return { role: "tool", content: formatCursorToolResultText(message, { normalize: false }) };
  }
}

/** Rebuild the text `messages` channel from prepared `rawMessages` after image preparation. */
export function cursorRequestMessagesFromRaw(
  messages: readonly OcxMessage[] | undefined,
): CursorRequestMessage[] {
  if (!messages?.length) return [];
  return messages
    .map(requestMessage)
    .filter((message): message is CursorRequestMessage => !!message);
}

function generatedCursorConversationId(): string {
  return `cursor_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** Derive an opaque provider-scoped Cursor id from the upstream client's conversation identity. */
function cursorConversationIdFromClientThread(threadId: string, identityScope?: string): string {
  const digest = createHash("sha256")
    .update("ocx:cursor:thread:")
    .update(normalizeCursorIdentityScope(identityScope))
    .update("\0")
    .update(threadId)
    .digest("hex")
    .slice(0, 32);
  return `cursor_${digest}`;
}

export function cursorConversationIdentityScope(parsed: OcxParsedRequest): string {
  const base = normalizeCursorIdentityScope(parsed._cursorIdentityScope);
  const principal = parsed._admissionPrincipalId?.trim() || parsed._reasoningReplayScope?.clientPrincipalId?.trim();
  const owner = parsed._acpResumeOwner;
  const acpOwner = !principal && owner && !owner.signal.aborted && owner.key ? `acp:${owner.key}` : undefined;
  const caller = principal ?? acpOwner;
  if (!caller) return base;
  return createHash("sha256")
    .update("ocx:cursor:principal-scope:")
    .update(base)
    .update("\0")
    .update(caller)
    .digest("hex")
    .slice(0, 16);
}

/** Resolve the Cursor conversation id for this turn. */
function resolveCursorConversationId(
  parsed: OcxParsedRequest,
  _wireModelId: string,
  options: CreateCursorRequestOptions = {},
): string {
  if (options.forceFreshConversation === true || parsed._cursorIsolateConversation === true) {
    return generatedCursorConversationId();
  }
  const identityScope = cursorConversationIdentityScope(parsed);
  const threadId = cursorClientThreadOwner(parsed);
  if (threadId && parsed._compactionRequest !== true) {
    const recovered = lookupCursorThreadConversation(threadId, identityScope);
    if (recovered) return resolveCursorConversationRewrite(recovered, identityScope);
  }
  if (parsed._cursorConversationId) {
    return resolveCursorConversationRewrite(parsed._cursorConversationId, identityScope);
  }
  if (threadId) {
    return resolveCursorConversationRewrite(
      cursorConversationIdFromClientThread(`thread:${threadId}`, identityScope),
      identityScope,
    );
  }
  return generatedCursorConversationId();
}

export function cursorClientThreadOwner(parsed: OcxParsedRequest): string | undefined {
  return parsed._clientThreadId?.trim() || parsed._cursorClientThreadId?.trim() || undefined;
}

function updateFramed(hash: ReturnType<typeof createHash>, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.byteLength);
  hash.update(length);
  hash.update(bytes);
}

export function cursorInstructionDigest(parsed: OcxParsedRequest): string {
  const hash = createHash("sha256").update("ocx:cursor:sys:");
  updateFramed(hash, "text-format");
  updateFramed(hash, JSON.stringify(parsed.options.textFormat ?? null));
  for (const line of parsed.context.systemPrompt ?? []) updateFramed(hash, line);
  for (const message of parsed.context.messages) {
    if (message.role === "developer") updateFramed(hash, contentPartsToText(message.content));
  }
  return hash.digest("hex");
}

export function cursorCoveredPrefixDigest(parsed: OcxParsedRequest, coveredMessageCount: number): string {
  const hash = createHash("sha256").update("ocx:cursor:prefix:");
  updateFramed(hash, cursorInstructionDigest(parsed));
  for (const message of parsed.context.messages.slice(0, coveredMessageCount)) {
    updateFramed(hash, message.role);
    updateFramed(hash, contentPartsToText(message.content));
  }
  return hash.digest("hex");
}

interface CreateCursorRequestOptions {
  /** Force a brand-new Cursor conversation id even when remembered state exists. */
  forceFreshConversation?: boolean;
  /** Credential-bound scope for live Cursor model spelling and Max-Mode evidence. */
  liveRosterScope?: string;
}

function lookupPrefixSnapshot(
  parsed: OcxParsedRequest,
  request: CursorRunRequest,
  identityScope: string,
): CursorCheckpointSnapshot | undefined {
  const systemDigest = cursorInstructionDigest(parsed);
  const modelId = cursorCheckpointModelAffinityId(request.modelId);
  for (let covered = parsed.context.messages.length; covered >= 1; covered--) {
    const snapshot = getCursorCheckpointForPrefix({
      conversationId: request.conversationId,
      prefixDigest: cursorCoveredPrefixDigest(parsed, covered),
      systemDigest,
      coveredMessageCount: covered,
      identityScope,
      modelId,
    });
    if (snapshot) return snapshot;
  }
  return undefined;
}

function lookupPrincipalSnapshot(
  parsed: OcxParsedRequest,
  request: CursorRunRequest,
  identityScope: string,
): CursorCheckpointSnapshot | undefined {
  const modelId = cursorCheckpointModelAffinityId(request.modelId);
  for (const key of cursorPrincipalCheckpointCandidates(parsed, cursorInstructionDigest(parsed))) {
    const snapshot = getCursorCheckpointForPrincipal(key, identityScope, modelId);
    // A reminted conversation was abandoned on purpose, so its checkpoints stay behind with it.
    if (snapshot) {
      return resolveCursorConversationRewrite(snapshot.conversationId, identityScope) === snapshot.conversationId
        ? snapshot : undefined;
    }
  }
  return undefined;
}

function lineageMismatch(
  parsed: OcxParsedRequest,
  snapshot: CursorCheckpointSnapshot,
): CursorCheckpointInvalidationReason | undefined {
  const covered = snapshot.coveredMessageCount;
  if (covered === undefined || covered < 0 || covered > parsed.context.messages.length) return "lineage_mismatch";
  if (!snapshot.prefixDigest || !snapshot.systemDigest) return "lineage_mismatch";
  if (snapshot.systemDigest !== cursorInstructionDigest(parsed)) return "lineage_mismatch";
  if (snapshot.prefixDigest !== cursorCoveredPrefixDigest(parsed, covered)) return "lineage_mismatch";
  if (parsed.context.messages.at(-1)?.role === "toolResult" && covered >= parsed.context.messages.length) {
    return "trailing_tool_result";
  }
  return undefined;
}

function resolveCursorCheckpoint(
  parsed: OcxParsedRequest,
  request: CursorRunRequest,
  options: CreateCursorRequestOptions,
): { snapshot: CursorCheckpointSnapshot; byPrincipal: boolean } | { reason: CursorCheckpointInvalidationReason } {
  if (options.forceFreshConversation === true) return { reason: "force_fresh" };
  if (parsed._compactionRequest === true || parsed._contextCompactionBoundary === true) return { reason: "compaction" };
  const isolated = parsed._cursorIsolateConversation === true;
  const cursorState = parsed._providerContinuation?.cursor;
  const ref = isolated ? undefined : cursorState?.checkpointRef;
  const identityScope = cursorConversationIdentityScope(parsed);
  const byPrincipal = !ref && !parsed._cursorConversationId && !cursorClientThreadOwner(parsed);
  let snapshot: CursorCheckpointSnapshot | undefined;
  if (ref) {
    snapshot = getCursorCheckpoint(ref);
    if (!snapshot) return { reason: "expired" };
  } else {
    if (isolated) return { reason: "missing_ref" };
    snapshot = byPrincipal
      ? lookupPrincipalSnapshot(parsed, request, identityScope)
      : lookupPrefixSnapshot(parsed, request, identityScope);
    if (!snapshot) return { reason: "missing_ref" };
  }
  if (!byPrincipal && snapshot.conversationId !== request.conversationId) return { reason: "conversation_changed" };
  if (snapshot.identityScope !== identityScope) return { reason: "identity_changed" };
  if (cursorCheckpointModelAffinityId(snapshot.modelId) !== cursorCheckpointModelAffinityId(request.modelId)) {
    return { reason: "model_changed" };
  }
  if (
    parsed.context.messages.at(-1)?.role !== "toolResult"
    && (snapshot.toolSuspended === true || cursorState?.checkpointUsable === false)
  ) {
    return { reason: "trailing_tool_result" };
  }
  const lineage = lineageMismatch(parsed, snapshot);
  return lineage ? { reason: lineage } : { snapshot, byPrincipal };
}

export function createCursorRequest(
  parsed: OcxParsedRequest,
  options: CreateCursorRequestOptions = {},
): CursorRunRequest {
  const messages = cursorRequestMessagesFromRaw(parsed.context.messages);
  const activeText = [...messages].reverse().find(message => message.role === "user" || message.role === "developer")?.content ?? "";
  const catalog = parsed.context.tools ?? [];
  const originalChoice = parsed.options.toolChoice;
  const selectedTools = catalog.filter(tool => cursorToolAllowedByChoice(tool, originalChoice, catalog));
  const semanticChoiceName = (name: string): string => isQualifiedToolChoiceName(originalChoice, name)
    ? name
    : selectedTools.find(tool => !tool.namespace && cursorToolWireName(tool, catalog) === name
      && cursorToolAllowedByChoice(tool, { name }, catalog))?.name ?? name;
  const toolChoice = originalChoice && typeof originalChoice === "object"
    ? "name" in originalChoice
      ? { ...originalChoice, name: semanticChoiceName(originalChoice.name) }
      : { ...originalChoice, allowedTools: originalChoice.allowedTools.map(semanticChoiceName) }
    : originalChoice;
  const visibleTools = cursorToolsForActivePrompt(selectedTools, activeText, toolChoice);
  const budget = applyCursorToolBudget(visibleTools, toolChoice);
  const limitNote = catalogLimitNote(budget.tools, budget.omitted);
  const model = normalizeCursorModelId(
    parsed.modelId,
    parsed.options.reasoning,
    cursorFastRequested(parsed),
    options.liveRosterScope,
  );
  const request: CursorRunRequest = {
    ...(parsed.options.textFormat ? { textFormat: parsed.options.textFormat } : {}),
    modelId: model.modelId,
    ...(model.requestedModelParameters ? { requestedModelParameters: model.requestedModelParameters } : {}),
    ...(model.routingLevel ? { routingLevel: model.routingLevel } : {}),
    ...(model.maxMode ? { maxMode: true } : {}),
    conversationId: resolveCursorConversationId(parsed, model.modelId, options),
    system: [...(parsed.context.systemPrompt ?? []), ...(limitNote ? [limitNote] : [])],
    messages,
    rawMessages: parsed.context.messages,
    ...(parsed._compactionRequest === true || parsed._contextCompactionBoundary === true ? { contextUsageReset: true } : {}),
    ...(parsed._compactionRequest === true ? { contextUsageStoreCheckpoints: false } : {}),
    ...(budget.tools.length ? { tools: budget.tools } : {}),
    ...(budget.tools.length === 0 && !cursorClientThreadOwner(parsed)
      ? { suppressDefaultCursorToolCatalog: true }
      : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(parsed.options.parallelToolCalls !== undefined ? { parallelToolCalls: parsed.options.parallelToolCalls } : {}),
  };
  if (isCursorClientToolTraceArmed()) {
    request._clientToolTraceIngress = snapshotCursorClientToolIngress(catalog, originalChoice);
  }
  const resolved = resolveCursorCheckpoint(parsed, request, options);
  if ("reason" in resolved) {
    request.continuationMode = "full-replay";
    request.checkpointInvalidationReason = resolved.reason;
    return request;
  }
  if (resolved.byPrincipal) {
    request.conversationId = resolved.snapshot.conversationId;
    request._principalCheckpointRef = resolved.snapshot.ref;
  }
  request.checkpointBytes = resolved.snapshot.checkpointBytes;
  request.continuationMode = "checkpoint";
  if (parsed.context.messages.at(-1)?.role === "toolResult" && resolved.snapshot.coveredMessageCount !== undefined) {
    request.checkpointSuffixStart = resolved.snapshot.coveredMessageCount;
  }
  return request;
}
