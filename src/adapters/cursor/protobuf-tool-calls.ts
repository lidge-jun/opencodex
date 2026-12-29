/** Atomic client tool-call state machine and MCP argument decoding for Cursor protobuf events. */
import { randomUUID } from "node:crypto";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { McpArgs, ToolCall } from "./gen/agent_pb";
import { decodeCursorArgsMap } from "./arg-codec";
import { normalizeArgKeys } from "./arg-normalize";
import { sanitizeEmittedApplyPatchArgs } from "./apply-patch-sanitize";
import type { CursorContextUsageState } from "./context-usage-tracker";
import { canonicalCursorFreeformArgs } from "./freeform-args";
import { translateStructuredEditCall } from "./structured-edit-translate";
import type { DrainedTextToolCall, SuppressedTextToolCallScan } from "./text-toolcall";
import {
  CODEX_APPLY_PATCH_TOOL,
  OCX_RESPONSES_TOOL_PROVIDER,
  cursorShellBridgeArgsValid,
  cursorShellBridgeDropError,
  defaultShellBridgeArgNormalizeSchema,
  isCodexShellBridgeToolName,
  normalizeCursorWireName,
  resolveShellBridgeAliasKey,
  responsesToolNameFromCursorWire,
} from "./tool-definitions";
import type { CursorServerMessage } from "./types";

export interface CursorProtobufEventState extends CursorContextUsageState {
  openToolCalls: Map<string, { name: string; args: string; awaitingNativeArgs?: boolean }>;
  completedToolCalls: Set<string>;
  /** Set once a terminal `done`/truncation has been emitted, so post-terminal frames stay inert. */
  terminated?: boolean;
  clientToolNames?: Set<string>;
  /** Responses/Codex names of request-declared freeform tools advertised to Cursor. */
  freeformToolNames?: ReadonlySet<string>;
  parallelToolCalls?: boolean;
  startedClientToolCalls: number;
  /** Hard cap on client tool-call records retained during one upstream turn. */
  maxClientToolCalls: number;
  /** Tool wire-name -> original JSON Schema parameters object, for arg-key normalization. */
  toolSchemas?: Map<string, unknown>;
  /** Cursor wire-name -> original Responses/Codex tool name for this request. */
  cursorToolNameMap?: Map<string, string>;
  /** Bare names advertised as synthetic structured-edit tools on this request. */
  syntheticStructuredEditToolNames?: ReadonlySet<string>;
  translatorBudget?: TranslatorBudget;
  pendingTextToolCall?: string;
  suppressedTextToolCall?: SuppressedTextToolCallScan;
  bufferedTextToolCalls?: Array<DrainedTextToolCall & { callId: string }>;
  sawRealClientToolCall?: boolean;
  wireModelId?: string;
  identityScope: string;
}

/** Exported for live-transport's client-tool frame classification (finalize revocation). */
export function mcpArgsFromToolCall(toolCall: ToolCall | undefined): McpArgs | undefined {
  if (toolCall?.tool.case !== "mcpToolCall") return undefined;
  const args = toolCall.tool.value.args;
  return args?.providerIdentifier === OCX_RESPONSES_TOOL_PROVIDER ? args : undefined;
}

export function mcpWireNameFromArgs(args: McpArgs | undefined): string | undefined {
  const raw = args?.toolName || args?.name;
  return raw && raw.length > 0 ? normalizeCursorWireName(raw) : undefined;
}

export function mcpCursorWireName(toolCall: ToolCall | undefined): string | undefined {
  return mcpWireNameFromArgs(mcpArgsFromToolCall(toolCall));
}

export function hasMcpArgBytes(args: McpArgs | undefined): boolean {
  return Object.keys(args?.args ?? {}).length > 0;
}

export function resolveAdvertisedClientToolName(
  state: CursorProtobufEventState,
  cursorWireName: string,
): string | undefined {
  const normalized = normalizeCursorWireName(cursorWireName);
  if (!state.clientToolNames) return normalized;
  return resolveShellBridgeAliasKey(normalized, alias => (state.clientToolNames!.has(alias) ? alias : undefined));
}

function toolSchemaForWireName(state: CursorProtobufEventState, toolName: string | undefined): unknown | undefined {
  if (!toolName || !state.toolSchemas) return undefined;
  return resolveShellBridgeAliasKey(toolName, alias => state.toolSchemas!.get(alias));
}

function isFreeformCall(state: CursorProtobufEventState, responsesName: string | undefined): boolean {
  return responsesName !== undefined && state.freeformToolNames?.has(responsesName) === true;
}

function decodeMcpArgsNormalized(
  args: McpArgs | undefined,
  state: CursorProtobufEventState,
  openResponsesName?: string,
): string {
  const toolName = mcpWireNameFromArgs(args);
  const responsesName = toolName
    ? responsesToolNameFromCursorWire(toolName, state.cursorToolNameMap)
    : openResponsesName;
  const decoded = decodeCursorArgsMap(args?.args, { preserveStrings: isFreeformCall(state, responsesName) });
  const schema = toolSchemaForWireName(state, toolName);
  return schema ? JSON.stringify(normalizeArgKeys(decoded, schema)) : JSON.stringify(decoded);
}

function isCompleteJson(text: string): boolean {
  if (text.length === 0) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Schema-normalize a JSON-text argument blob for a named tool, if a schema is known. */
export function normalizeJsonText(
  text: string,
  toolName: string | undefined,
  state: CursorProtobufEventState,
): string {
  const schema = toolSchemaForWireName(state, toolName);
  if (!schema) return text;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify(normalizeArgKeys(parsed as Record<string, unknown>, schema));
    }
  } catch {
    /* Not parseable as an object: leave as-is. */
  }
  return text;
}

export function resolveCompletedArgs(
  buffered: string,
  args: McpArgs | undefined,
  state: CursorProtobufEventState,
  openResponsesName?: string,
): string {
  if (hasMcpArgBytes(args)) return decodeMcpArgsNormalized(args, state, openResponsesName);
  const name = mcpWireNameFromArgs(args);
  if (isCompleteJson(buffered)) return normalizeJsonText(buffered, name, state);
  return buffered;
}

export function discardBufferedTextToolCalls(state: CursorProtobufEventState): void {
  for (const call of state.bufferedTextToolCalls ?? []) state.translatorBudget?.closeCall(call.callId);
  delete state.bufferedTextToolCalls;
}

export function recordToolCall(
  state: CursorProtobufEventState,
  callId: string,
  cursorWireName: string,
): CursorServerMessage[] {
  if (state.completedToolCalls.has(callId) || state.openToolCalls.has(callId)) return [];
  const advertisedName = resolveAdvertisedClientToolName(state, cursorWireName);
  if (state.clientToolNames && !advertisedName) {
    return [{ type: "error", message: `Cursor requested unknown Responses tool: ${cursorWireName}` }];
  }
  if (state.startedClientToolCalls >= state.maxClientToolCalls) {
    return [{ type: "error", message: `Cursor exceeded client tool-call limit (${state.maxClientToolCalls})` }];
  }
  const mapKey = advertisedName ?? normalizeCursorWireName(cursorWireName);
  state.openToolCalls.set(callId, { name: responsesToolNameFromCursorWire(mapKey, state.cursorToolNameMap), args: "" });
  state.translatorBudget?.openCall(callId);
  state.startedClientToolCalls++;
  return [];
}

export function recordRealToolCall(
  state: CursorProtobufEventState,
  callId: string,
  cursorWireName: string,
): CursorServerMessage[] {
  discardBufferedTextToolCalls(state);
  state.sawRealClientToolCall = true;
  return recordToolCall(state, callId, cursorWireName);
}

export function cursorFreeformArgsCommittable(args: string, toolName: string): boolean {
  return canonicalCursorFreeformArgs(args, toolName).ok;
}

function replaceOpenToolArgs(
  state: CursorProtobufEventState,
  callId: string,
  open: { args: string },
  nextArgs: string,
): void {
  const previousBytes = Buffer.byteLength(open.args);
  const reservation = state.translatorBudget?.reserveTransient(
    Buffer.byteLength(nextArgs),
    { kind: "tool_args", callId },
  );
  open.args = nextArgs;
  reservation?.commitRetained();
  state.translatorBudget?.releaseRetained(previousBytes, { kind: "tool_args", callId });
}

function dropClientToolCall(
  state: CursorProtobufEventState,
  callId: string,
  event: CursorServerMessage,
): CursorServerMessage[] {
  state.openToolCalls.delete(callId);
  state.translatorBudget?.closeCall(callId);
  state.completedToolCalls.add(callId);
  return [event];
}

export function commitToolCall(
  state: CursorProtobufEventState,
  callId: string,
  committedArgs: string,
): CursorServerMessage[] {
  const open = state.openToolCalls.get(callId);
  if (!open) return [];
  let finalArgs = committedArgs;
  if (isFreeformCall(state, open.name)) {
    const freeform = canonicalCursorFreeformArgs(finalArgs, open.name);
    if (!freeform.ok) {
      return dropClientToolCall(state, callId, {
        type: "error",
        message: `${open.name} call had invalid freeform arguments; expected {input:string} (${freeform.reason})`,
      });
    }
    finalArgs = freeform.args;
  }
  const schema = toolSchemaForWireName(state, open.name);
  if (!cursorShellBridgeArgsValid(finalArgs, open.name, schema) && isCodexShellBridgeToolName(open.name)) {
    return dropClientToolCall(state, callId, { type: "error", message: cursorShellBridgeDropError(open.name) });
  }
  const translation = state.syntheticStructuredEditToolNames?.has(open.name) === true
    ? translateStructuredEditCall(open.name, finalArgs)
    : undefined;
  if (translation?.error !== undefined) {
    return dropClientToolCall(state, callId, {
      type: "text",
      text: `\n${open.name} call was not converted to apply_patch: ${translation.error}`,
    });
  }
  if (finalArgs !== open.args) replaceOpenToolArgs(state, callId, open, finalArgs);
  const emittedName = translation ? CODEX_APPLY_PATCH_TOOL : open.name;
  const rawArgs = translation ? JSON.stringify({ input: translation.patch }) : finalArgs;
  const emittedArgs = emittedName === CODEX_APPLY_PATCH_TOOL ? sanitizeEmittedApplyPatchArgs(rawArgs) : rawArgs;
  const out: CursorServerMessage[] = [{ type: "tool_call_start", id: callId, name: emittedName }];
  if (emittedArgs.length > 0) out.push({ type: "tool_call_delta", arguments: emittedArgs });
  state.openToolCalls.delete(callId);
  state.translatorBudget?.closeCall(callId);
  state.completedToolCalls.add(callId);
  out.push({ type: "tool_call_end", id: callId });
  return out;
}

/** Buffer Cursor's cumulative `argsTextDelta` into the open call without emitting a delta. */
export function bufferToolArgs(state: CursorProtobufEventState, callId: string, cumulative: string): void {
  const open = state.openToolCalls.get(callId);
  if (open && cumulative.length >= open.args.length) {
    replaceOpenToolArgs(state, callId, open, cumulative);
  }
}

export function mapSyntheticMcpExecToToolEvents(
  args: McpArgs,
  fallbackCallId?: string,
  options: { allowEmptyArgs?: boolean; state?: CursorProtobufEventState } = {},
): CursorServerMessage[] {
  if (args.providerIdentifier !== OCX_RESPONSES_TOOL_PROVIDER) return [];
  if (options.state?.terminated) return [];
  if (options.state) {
    discardBufferedTextToolCalls(options.state);
    options.state.sawRealClientToolCall = true;
  }
  if (options.allowEmptyArgs !== true && !hasMcpArgBytes(args)) return [];
  const cursorWireName = mcpWireNameFromArgs(args);
  if (!cursorWireName) return [{ type: "error", message: "Cursor requested a Responses tool without a tool name" }];
  const callId = args.toolCallId || fallbackCallId || `cursor_mcp_exec_${randomUUID().replace(/-/g, "")}`;
  if (options.state?.completedToolCalls.has(callId)) return [];
  if (options.state) {
    const out: CursorServerMessage[] = [...recordToolCall(options.state, callId, cursorWireName)];
    if (out.some(event => event.type === "error")) return out;
    const open = options.state.openToolCalls.get(callId);
    const finalArgs = resolveCompletedArgs(open?.args ?? "", args, options.state, open?.name);
    out.push(...commitToolCall(options.state, callId, finalArgs));
    return out;
  }
  const responsesName = responsesToolNameFromCursorWire(cursorWireName);
  const normSchema = defaultShellBridgeArgNormalizeSchema(responsesName);
  const normalizedArgs = JSON.stringify(normalizeArgKeys(decodeCursorArgsMap(args?.args), normSchema));
  if (!cursorShellBridgeArgsValid(normalizedArgs, responsesName, normSchema) && isCodexShellBridgeToolName(responsesName)) {
    return [{ type: "error", message: cursorShellBridgeDropError(responsesName) }];
  }
  return [
    { type: "tool_call_start", id: callId, name: responsesName },
    ...(normalizedArgs.length > 2 ? [{ type: "tool_call_delta" as const, arguments: normalizedArgs }] : []),
    { type: "tool_call_end", id: callId },
  ];
}
