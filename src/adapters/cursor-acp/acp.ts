// Agent Client Protocol (v1) framing, Cursor modes, model proof, prompt projection, and usage mapping
// for the official Cursor CLI (`cursor-agent --disable-auto-update acp`).
import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { CURSOR_SIGN_IN_HINT } from "./probe";
import {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  UnsupportedAcpMediaError,
  acpSessionUpdateToEvents,
  acpSystemPromptText,
  buildAcpPromptBlocks,
  buildInitializeFrame,
  buildJsonRpcResultFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  buildSessionLoadFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  buildSessionResumeFrame,
  buildSessionSetModeFrame,
  buildSetConfigOptionFrame,
  classifyAcpFrame,
  classifyAcpStopReason,
  currentAcpSelection,
  detectAcpSystemPromptSupport,
  findAcpConfigSelector,
  mapAcpUsage,
  mapAcpUsageUpdate,
  matchAcpSelectValue,
  normalizeAcpLabel,
  parseAcpConfigOptions,
  parseAcpInlineImage,
  type AcpConfigOption,
  type AcpPromptBlock,
  type AcpSelectValue,
  type ClassifiedAcpFrame,
  type JsonRpcFrame,
  type JsonRpcId,
} from "../acp-core/framing";

export {
  ACP_AUTH_REQUIRED,
  ACP_METHOD_NOT_FOUND,
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  UnsupportedAcpMediaError as UnsupportedCursorAcpMedia,
  acpSessionUpdateToEvents as acpUpdateToEvents,
  acpSystemPromptText as acpSystemText,
  buildJsonRpcResultFrame as extResultFrame,
  buildMethodNotFoundFrame as methodNotFoundFrame,
  buildPermissionCancelledFrame as permissionCancelledFrame,
  buildSessionCancelFrame as sessionCancelFrame,
  buildSessionLoadFrame as sessionLoadFrame,
  buildSessionPromptFrame as sessionPromptFrame,
  buildSessionSetModeFrame as sessionSetModeFrame,
  buildSetConfigOptionFrame as setConfigOptionFrame,
  classifyAcpFrame as classifyFrame,
  currentAcpSelection as currentSelection,
  detectAcpSystemPromptSupport,
  findAcpConfigSelector as findSelector,
  mapAcpUsage as mapCursorAcpUsage,
  mapAcpUsageUpdate as mapCursorAcpUsageUpdate,
  matchAcpSelectValue as matchValue,
  normalizeAcpLabel as normalizeLabel,
  parseAcpConfigOptions as parseConfigOptions,
  parseAcpInlineImage,
};
export type {
  AcpConfigOption,
  AcpPromptBlock,
  AcpSelectValue,
  ClassifiedAcpFrame as ClassifiedFrame,
  JsonRpcId,
};

/**
 * ACP `initialize` request for Cursor: requests parameterized model picker and subagent child
 * session stream in `_meta`, with NO unserved `fs` or `terminal` client capabilities.
 */
export function initializeFrame(id: JsonRpcId, clientVersion: string): JsonRpcFrame {
  return buildInitializeFrame(id, clientVersion, {
    _meta: { parameterizedModelPicker: true, subagents: {} },
  });
}

export function sessionNewFrame(
  id: JsonRpcId,
  cwd: string,
  systemPrompt?: string,
  mcpServers: readonly object[] = [],
): JsonRpcFrame {
  return buildSessionNewFrame(id, cwd, { systemPrompt, mcpServers });
}

export function sessionResumeFrame(
  id: JsonRpcId,
  sessionId: string,
  cwd: string,
  mcpServers: readonly object[] = [],
): JsonRpcFrame {
  return buildSessionResumeFrame(id, sessionId, cwd, { mcpServers });
}

export type CursorSessionMode = "agent" | "plan" | "ask";

export interface CursorModesState {
  currentModeId?: string;
  availableModes: Array<{ id: string; name: string }>;
}

export function parseCursorModes(raw: unknown): CursorModesState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.availableModes)) return undefined;
  const availableModes: Array<{ id: string; name: string }> = [];
  for (const entry of r.availableModes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id) continue;
    availableModes.push({ id: item.id, name: typeof item.name === "string" ? item.name : item.id });
  }
  return {
    ...(typeof r.currentModeId === "string" ? { currentModeId: r.currentModeId } : {}),
    availableModes,
  };
}

/** Select a Cursor ACP session mode from the advertised list. */
export function selectCursorSessionMode(
  desired: CursorSessionMode,
  modes: CursorModesState | undefined,
): string | undefined {
  if (!modes) return undefined;
  const has = (id: string) => modes.availableModes.some(m => m.id === id);
  if (desired === "agent") return has("agent") ? "agent" : undefined;
  if (desired === "plan") {
    if (has("plan")) return "plan";
    return has("ask") ? "ask" : undefined;
  }
  return has("ask") ? "ask" : undefined;
}

export type CursorModelProof =
  | { ok: true; selector: AcpConfigOption; target: AcpSelectValue }
  | { ok: false; reason: "no_selector" | "ambiguous_selector" | "unknown_current" | "requested_not_offered" | "requested_ambiguous" | "not_requested" };

export function proveCursorModel(
  state: readonly AcpConfigOption[],
  phase: "initial" | "selected",
  requested: string,
): CursorModelProof {
  const found = findAcpConfigSelector(state, "model");
  if (!found.ok) return { ok: false, reason: found.reason === "missing" ? "no_selector" : "ambiguous_selector" };
  const selector = found.selector;
  const current = currentAcpSelection(selector);
  if (!current) return { ok: false, reason: "unknown_current" };
  const match = matchAcpSelectValue(selector.values, [requested]);
  if (!match.ok) return { ok: false, reason: match.reason === "none" ? "requested_not_offered" : "requested_ambiguous" };
  if (phase === "selected" && current.value !== match.value.value) {
    return { ok: false, reason: "not_requested" };
  }
  return { ok: true, selector, target: match.value };
}

/** Build the ACP prompt blocks (text + inline images) for one turn or delta continuation. */
export function buildCursorAcpPromptBlocks(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  prefix?: string,
  budgetBytes = MAX_ACP_PROMPT_BYTES,
): AcpPromptBlock[] {
  return buildAcpPromptBlocks(parsed, { includeSystem, prefix, budgetBytes });
}

export type CursorAcpFailureCode =
  | "cursor_acp_auth_required"
  | "cursor_acp_grok_binary"
  | "cursor_acp_unavailable"
  | "cursor_acp_protocol"
  | "cursor_acp_cancelled"
  | "cursor_acp_turn_limit"
  | "cursor_acp_model_unproven"
  | "cursor_acp_model_switched";

export type CursorAcpTerminal =
  | { kind: "done"; stopReason?: "max_tokens" }
  | { kind: "refusal" }
  | { kind: "aborted" }
  | { kind: "error"; code: CursorAcpFailureCode };

export function acpTerminal(stopReason: unknown, aborted: boolean): CursorAcpTerminal {
  const outcome = classifyAcpStopReason(stopReason, aborted);
  if (outcome.kind === "done" || outcome.kind === "refusal" || outcome.kind === "aborted") return outcome;
  if (outcome.kind === "turn_limit") return { kind: "error", code: "cursor_acp_turn_limit" };
  if (outcome.kind === "cancelled") return { kind: "error", code: "cursor_acp_cancelled" };
  return { kind: "error", code: "cursor_acp_protocol" };
}

/** Identity URL only: the transport is stdio. Never fetched over HTTP. */
export const CURSOR_ACP_IDENTITY_URL = "https://cursor.com/cli";

export type CursorErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const CURSOR_FAILURE_MESSAGES: Record<Exclude<CursorAcpFailureCode, "cursor_acp_auth_required">, string> = {
  cursor_acp_grok_binary: "This program is Grok Build, not the Cursor CLI. Point the Cursor ACP provider at cursor-agent.",
  cursor_acp_unavailable: "Cursor CLI (cursor-agent) could not be started.",
  cursor_acp_protocol: "Cursor CLI (ACP) ended the turn without a valid ACP answer.",
  cursor_acp_cancelled: "Cursor CLI (ACP) cancelled the turn.",
  cursor_acp_turn_limit: "Cursor CLI (ACP) stopped at its turn request limit before finishing.",
  cursor_acp_model_unproven: "Cursor CLI (ACP) did not confirm the requested model.",
  cursor_acp_model_switched: "Cursor CLI (ACP) switched away from the requested model during the turn.",
};

export function cursorFailure(code: CursorAcpFailureCode, detail?: string): CursorErrorEvent {
  debugProviderDiagnostic("cursor-acp", "failure", { code });
  if (code === "cursor_acp_auth_required") {
    return { type: "error", status: 401, errorType: "authentication_error", code, message: detail || CURSOR_SIGN_IN_HINT };
  }
  const status = code === "cursor_acp_unavailable" || code === "cursor_acp_grok_binary" ? 503 : 502;
  const message = code === "cursor_acp_grok_binary" && detail
    ? detail
    : detail ? `${CURSOR_FAILURE_MESSAGES[code]} (${detail})` : CURSOR_FAILURE_MESSAGES[code];
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message };
}

export function cursorInvalidRequest(
  code: "cursor_acp_model_not_offered" | "cursor_acp_tool_catalog" | "cursor_acp_invalid_proxy" | "unsupported_input_modality",
  message: string,
): CursorErrorEvent {
  debugProviderDiagnostic("cursor-acp", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message };
}
