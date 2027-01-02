/**
 * Safe boundary classification, continuation detection, workspace extraction,
 * and structured 3-part handoff extraction for AGY-containing Responses Combos.
 *
 * Pure module: never spawns processes, never reads disk, never replays raw full history.
 */
import { isBatchContext, isToolCallItem, isToolOutputItem, inspectToolBatch } from "./combo-agy-tool-results";
import { isCodexMetadataUserText } from "../adapters/agy-acp/acp";
import { hasMandatoryToolChoice } from "../server/responses/combo-required-tool-contract";
import { carriesCompactionTrigger } from "../protocols/forced-tool-choice";
import type { AgyDelegationExecutionMode } from "../agy-delegation/types";

const MAX_SNIPPET_CHARS = 600;
const MAX_TOOL_SUMMARY_CHARS = 1_200;

const ENVELOPE_TAGS = [
  "environment_context",
  "skills_instructions",
  "plugins_instructions",
  "apps_instructions",
  "permissions instructions",
  "memory_instructions",
  "system-reminder",
  "codex_internal_context",
  "recommended_plugins",
  "app-context",
  "collaboration_mode",
  "model_switch",
  "multi_agent_mode",
] as const;
const ENV_CWD_RE = /<cwd>\s*([^<\r\n]+?)\s*<\/cwd>/i;
const NEW_TASK_PREFIX_RE = /^(?:\/new\b|new task\s*:|start a new task\b|unrelated task\s*:|새 작업\s*:|다른 작업\s*:)/i;



export type ComboAgySwitchBoundaryKind = "new_task_entry" | "post_tool_boundary" | "active_agy_followup";

type ComboAgySwitchBoundaryResult =
  | { allowed: true; kind: ComboAgySwitchBoundaryKind }
  | { allowed: false; reason: "compaction_turn" | "mid_stream_output" | "uncertain_tool_outcome" | "unsupported_input_image" | "unsupported_client_tool_choice"; message: string };

export interface ComboAgyActiveSessionHint {
  executionMode?: AgyDelegationExecutionMode;
  delegationSessionId: string;
  workspacePath: string;
  ownerPrincipal: string;
  lastResponseId?: string;
}

export function agyResponseMessageId(responseId: string): string {
  return `msg_${responseId}`;
}

interface RequestedWorkspaceInfo {
  cwd?: string;
  executionMode?: string;
}

interface StructuredAgyHandoffPrompt {
  task: string;
  contextSummary?: string;
  parts?: {
    lastCompletedWork: string;
    confirmedToolResults: string;
    remainingGoal: string;
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function containsUnsupportedAgyPart(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsUnsupportedAgyPart);
  const rec = asRecord(value);
  if (!rec) return false;
  if (rec.type === "input_image" || rec.type === "image_url" || rec.type === "input_file") return true;
  return Object.values(rec).some(containsUnsupportedAgyPart);
}

/** ACP cannot receive Responses image payloads. Call only on an AGY delegation path. */
function hasUnsupportedAgyInputImage(body: unknown): boolean {
  const input = asRecord(body)?.input;
  if (!Array.isArray(input)) return false;
  for (let i = currentTaskStart(input, hasToolTail(input)); i < input.length; i++) {
    const item = asRecord(input[i]);
    if (item?.role !== "user") continue;
    if (containsUnsupportedAgyPart(item.content)) return true;
  }
  return false;
}

function clipText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function stripEnvelopes(text: string): string {
  // The fixed tag set bounds each token check; pairing and removal each scan tokens once.
  const tokens: { tag: string; start: number; end: number; closing: boolean; matchEnd?: number }[] = [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf("<", searchFrom);
    if (start < 0) break;
    searchFrom = start + 1;
    const closing = text[start + 1] === "/";
    const nameStart = start + (closing ? 2 : 1);
    for (const tag of ENVELOPE_TAGS) {
      if (text.slice(nameStart, nameStart + tag.length).toLowerCase() !== tag) continue;
      const afterName = nameStart + tag.length;
      if (closing) {
        if (text[afterName] === ">") {
          tokens.push({ tag, start, end: afterName + 1, closing: true });
        }
        break;
      }
      if (text[afterName] === ">") {
        tokens.push({ tag, start, end: afterName + 1, closing: false });
        break;
      }
      if (!text[afterName] || !/\s/.test(text[afterName])) break;
      let end = afterName + 1;
      while (end < text.length && text[end] !== ">" && text[end] !== "<") end++;
      if (text[end] === ">") tokens.push({ tag, start, end: end + 1, closing: false });
      break;
    }
  }

  const nextClosing = new Map<string, number>();
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (token.closing) nextClosing.set(token.tag, i);
    else token.matchEnd = nextClosing.get(token.tag);
  }

  const parts: string[] = [];
  let copiedThrough = 0;
  for (const token of tokens) {
    if (token.closing || token.matchEnd === undefined || token.start < copiedThrough) continue;
    parts.push(text.slice(copiedThrough, token.start), " ");
    copiedThrough = tokens[token.matchEnd]!.end;
  }
  parts.push(text.slice(copiedThrough));
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    const rec = asRecord(part);
    if (!rec) continue;
    if ((rec.type === "input_text" || rec.type === "output_text" || rec.type === "text") && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

// Pending calls must not take the active-session shortcut, even before a result arrives.
function hasToolTail(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = asRecord(items[i]);
    if (!item) return false;
    if (isBatchContext(item)) continue;
    return isToolCallItem(item) || isToolOutputItem(item) || item.role === "tool" || item.role === "function"
      || (item.role === "assistant" && (Boolean(item.function_call) || (Array.isArray(item.tool_calls) && item.tool_calls.length > 0)));
  }
  return false;
}

/** Keep the current task's batches separate so a later result cannot repair a missing one. */
function inspectTaskToolHistory(body: unknown): {
  confirmed: boolean;
  reason?: string;
  entries: Array<{ name: string; summary: string }>;
} {
  const raw = asRecord(body);
  const input = raw?.input;
  const reject = (reason: string) => ({ confirmed: false, reason, entries: [] });
  if (!Array.isArray(input) || Array.isArray(raw?.messages)) {
    return reject("Chat tool continuations cannot be confirmed safely for an automatic switch to Antigravity.");
  }

  const entries: Array<{ name: string; summary: string }> = [];
  let start = -1;
  let sawOutput = false;
  for (let i = currentTaskStart(input, true); i <= input.length; i++) {
    const item = asRecord(input[i]);
    if (item && isBatchContext(item)) continue;
    const call = item && isToolCallItem(item);
    const output = item && isToolOutputItem(item);
    if (start !== -1 && ((!call && !output) || (call && sawOutput))) {
      const batch = inspectToolBatch(input.slice(start, i), stripEnvelopes);
      if (!batch.confirmed) return batch;
      entries.push(...batch.entries);
      start = -1;
      sawOutput = false;
    }
    if (call || output) {
      if (start === -1) start = i;
      if (output) sawOutput = true;
    } else if (item && hasToolTail([item])) {
      return reject("Chat tool continuations cannot be confirmed safely for an automatic switch to Antigravity.");
    }
  }
  if (!entries.length) return reject("No confirmed tool actions are available for handoff.");
  if (entries.map(entry => `- ${entry.name}: ${entry.summary}`).join("\n").length > MAX_TOOL_SUMMARY_CHARS) {
    return reject("The complete tool history exceeds the safe handoff size limit.");
  }
  return { confirmed: true, entries };
}

function hasToolContinuation(body: unknown): boolean {
  const raw = asRecord(body);
  if (hasToolTail(raw?.input) || hasToolTail(raw?.messages)) return true;
  // A user can add an instruction before the assistant finishes the current task.
  for (const items of [raw?.input, raw?.messages]) {
    if (!Array.isArray(items)) continue;
    let instructed = false;
    for (let i = currentTaskStart(items, false); i < items.length; i++) {
      if (userInstruction(asRecord(items[i]))) instructed = true;
      else if (instructed && hasToolTail([items[i]])) return true;
    }
  }
  return false;
}

function userInstruction(item: Record<string, unknown> | undefined): string {
  if (item?.role !== "user") return "";
  const text = stripEnvelopes(extractTextFromContent(item.content));
  return text && !isCodexMetadataUserText(text) ? text : "";
}

function currentTaskStart(input: unknown[], afterTools: boolean): number {
  let lookingForTask = afterTools;
  let beforeCall = false;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = asRecord(input[i]);
    if (!item || isBatchContext(item)) continue;
    // An unphased progress message immediately before a call is not a terminal answer.
    if (!lookingForTask && item.role === "assistant" && item.phase !== "commentary" && item.status !== "incomplete" && item.status !== "in_progress"
      && !item.function_call && !(Array.isArray(item.tool_calls) && item.tool_calls.length)
      && !(beforeCall && item.phase == null)) return i + 1;
    beforeCall = isToolCallItem(item);
    const instruction = userInstruction(item);
    if (NEW_TASK_PREFIX_RE.test(instruction)) return i;
    if (instruction) lookingForTask = false;
  }
  return 0;
}

function getCurrentUserText(body: unknown, afterTools = false): string {
  const raw = asRecord(body);
  if (!raw) return "";
  if (typeof raw.input === "string") return userInstruction({ role: "user", content: raw.input });
  if (!Array.isArray(raw.input)) return "";
  return raw.input.slice(currentTaskStart(raw.input, afterTools))
    .map(item => userInstruction(asRecord(item))).filter(Boolean).join("\n");
}

function getLastCompletedAssistantText(body: unknown): string {
  const raw = asRecord(body);
  if (!raw || !Array.isArray(raw.input)) return "";
  for (let i = raw.input.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(raw.input[i]);
    if (!rec || rec.role !== "assistant" || rec.phase === "commentary" || rec.status === "incomplete" || rec.status === "in_progress") continue;
    const text = stripEnvelopes(extractTextFromContent(rec.content));
    if (text) return clipText(text, MAX_SNIPPET_CHARS);
  }
  return "";
}

/**
 * Determine whether a request on a lane with an active AGY session is a
 * same-task follow-up instruction or a brand-new task that must re-run Combo strategy.
 */
export function classifyAgyLaneContinuation(
  body: unknown,
  headers: Headers,
  activeSession: ComboAgyActiveSessionHint | undefined,
): "same_task_followup" | "new_task" | "stale_continuation" {
  if (!activeSession) return "new_task";
  if (hasToolContinuation(body)) return "new_task";
  const raw = asRecord(body);
  const metadata = asRecord(raw?.metadata);
  if (metadata?.task_boundary === "new" || headers.get("x-ocx-task-boundary")?.trim().toLowerCase() === "new") {
    return "new_task";
  }
  const prevId = typeof raw?.previous_response_id === "string" ? raw.previous_response_id.trim() : "";
  if (prevId && prevId !== activeSession.lastResponseId) return "stale_continuation";
  if (!prevId && activeSession.lastResponseId && Array.isArray(raw?.input)) {
    const latestAssistant = raw.input.findLast(item => asRecord(item)?.role === "assistant");
    const latestAssistantId = asRecord(latestAssistant)?.id;
    if (typeof latestAssistantId === "string" && latestAssistantId.startsWith("msg_resp_agy_")
      && latestAssistantId !== agyResponseMessageId(activeSession.lastResponseId)) return "stale_continuation";
  }
  const latestUser = getCurrentUserText(body);
  if (latestUser && NEW_TASK_PREFIX_RE.test(latestUser)) {
    return "new_task";
  }
  if (prevId) return prevId === activeSession.lastResponseId ? "same_task_followup" : "stale_continuation";
  if (!activeSession.lastResponseId || !Array.isArray(raw?.input)) return "new_task";
  const latestAssistant = raw.input.findLast(item => asRecord(item)?.role === "assistant");
  const latestAssistantId = asRecord(latestAssistant)?.id;
  if (latestAssistantId === agyResponseMessageId(activeSession.lastResponseId)) return "same_task_followup";
  return typeof latestAssistantId === "string" && latestAssistantId.startsWith("msg_resp_agy_")
    ? "stale_continuation" : "new_task";
}

/**
 * Evaluate whether switching a Responses combo turn to Antigravity ACP task delegation
 * is permitted at the current execution boundary.
 */
export function evaluateComboAgySwitchBoundary(params: {
  body: unknown;
  headers: Headers;
  streamBytesEmitted?: number;
  partialOutputEmitted?: boolean;
  isCompactionTurn?: boolean;
  activeSession?: ComboAgyActiveSessionHint;
}): ComboAgySwitchBoundaryResult {
  if (params.isCompactionTurn || carriesCompactionTrigger(params.body)) {
    return {
      allowed: false,
      reason: "compaction_turn",
      message: "Automatic compaction cannot switch to Antigravity. Run /compact manually to compact this conversation.",
    };
  }
  if ((params.streamBytesEmitted ?? 0) > 0 || params.partialOutputEmitted) {
    return {
      allowed: false,
      reason: "mid_stream_output",
      message: "Quota exhausted after response output or a tool call was already streamed. Stopping instead of switching to Antigravity mid-response to preserve consistency.",
    };
  }
  if (hasUnsupportedAgyInputImage(params.body)) {
    return {
      allowed: false,
      reason: "unsupported_input_image",
      message: "Antigravity ACP cannot receive input images or files. Continue with a GPT target or remove them before delegating.",
    };
  }
  if (hasMandatoryToolChoice(params.body)) {
    return {
      allowed: false,
      reason: "unsupported_client_tool_choice",
      message: "Antigravity ACP cannot guarantee a required client tool call. Continue with a target that supports the requested tool choice.",
    };
  }
  const body = asRecord(params.body);
  if ([body?.input, body?.messages].some(items => Array.isArray(items) && items.some(value => {
    const item = asRecord(value);
    return (item?.type === "tool_search_output" || item?.type === "additional_tools")
      && Array.isArray(item.tools) && item.tools.length > 0;
  }))) {
    return {
      allowed: false,
      reason: "uncertain_tool_outcome",
      message: "Antigravity ACP cannot use client tools supplied by additional_tools or an earlier search.",
    };
  }
  if (hasToolContinuation(params.body)) {
    const batch = inspectTaskToolHistory(params.body);
    if (!batch.confirmed) {
      return {
        allowed: false,
        reason: "uncertain_tool_outcome",
        message: batch.reason ?? "Tool execution outcome is uncertain; automatic switch to Antigravity is blocked.",
      };
    }
    return { allowed: true, kind: "post_tool_boundary" };
  }
  if (params.activeSession && classifyAgyLaneContinuation(params.body, params.headers, params.activeSession) === "same_task_followup") {
    return { allowed: true, kind: "active_agy_followup" };
  }
  return { allowed: true, kind: "new_task_entry" };
}

/**
 * Extract only the minimal, structured prompt required for the boundary kind.
 * Never replays full conversation history.
 */
export function buildStructuredAgyHandoffPrompt(
  body: unknown,
  kind: ComboAgySwitchBoundaryKind,
): StructuredAgyHandoffPrompt {
  const raw = asRecord(body);
  const constraints: string[] = [];
  const instructions = stripEnvelopes(extractTextFromContent(raw?.instructions));
  if (instructions) constraints.push(instructions);
  if (Array.isArray(raw?.input)) {
    for (const item of raw.input) {
      const message = asRecord(item);
      if (message?.role !== "developer" && message?.role !== "system") continue;
      const text = stripEnvelopes(extractTextFromContent(message.content));
      if (text) constraints.push(`${message.role}: ${text}`);
    }
  }
  const guidanceParts = constraints.length ? [`Task constraints:\n${constraints.join("\n")}`] : [];
  if (kind !== "active_agy_followup" && Array.isArray(raw?.input)) {
    for (const value of raw.input.slice(currentTaskStart(raw.input, kind === "post_tool_boundary"))) {
      const item = asRecord(value);
      if (item?.role !== "assistant" || (item.status !== "incomplete" && item.status !== "in_progress")) continue;
      const text = stripEnvelopes(extractTextFromContent(item.content));
      if (text) guidanceParts.push(`Partial assistant output (verify progress before continuing, do not repeat completed actions):\n${text}`);
    }
  }
  const guidance = guidanceParts.join("\n\n");
  if (kind === "active_agy_followup") {
    const currentUser = getCurrentUserText(body);
    return {
      task: currentUser || "Continue the current task.",
      ...(guidance && { contextSummary: guidance }),
    };
  }

  if (kind === "post_tool_boundary") {
    const latestUser = getCurrentUserText(body, true);
    const lastCompletedWork = getLastCompletedAssistantText(body) || "No prior assistant summary recorded.";
    const batch = inspectTaskToolHistory(body);
    if (!batch.confirmed) return { task: latestUser, ...(guidance && { contextSummary: guidance }) };
    const toolLines = batch.entries.map(entry => `- ${entry.name}: ${entry.summary}`);
    const confirmedToolResults = toolLines.join("\n");
    const remainingGoal = latestUser || "Finish the pending task using the confirmed tool results.";
    const contextSummary = [
      ...(guidance ? [guidance] : []),
      `1. Last completed work: ${lastCompletedWork}`,
      `2. Current task state (confirmed tool results):\n${confirmedToolResults}`,
      "Do not repeat completed actions. Apply the goal below only to unfinished work.",
      `3. Remaining goal:`,
    ].join("\n\n");
    return {
      task: remainingGoal,
      contextSummary,
      parts: {
        lastCompletedWork,
        confirmedToolResults,
        remainingGoal,
      },
    };
  }

  const latestUser = getCurrentUserText(body);
  const priorInput = Array.isArray(raw?.input) ? raw.input.slice(0, currentTaskStart(raw.input, false)) : [];
  const priorRequest = priorInput.map(item => userInstruction(asRecord(item))).filter(Boolean).at(-1);
  const priorProposal = getLastCompletedAssistantText({ input: priorInput });
  const referentialContext = (/^(?:go ahead|yes|sure|proceed|approved|do it|make that change|please do|sounds good|okay|ok)\b/i.test(latestUser)
    || /^(?:please\s+)?(?:implement|apply|execute|proceed with|do|make|use|try)\s+(?:that|this|those|them|it)\b/i.test(latestUser))
    && !NEW_TASK_PREFIX_RE.test(latestUser) && priorRequest && priorProposal
    ? `Prior request: ${clipText(priorRequest, MAX_SNIPPET_CHARS)}\nAssistant proposal: ${priorProposal}` : undefined;
  return {
    task: latestUser || "Complete the requested task.",
    ...((guidance || referentialContext) && { contextSummary: [guidance, referentialContext].filter(Boolean).join("\n\n") }),
  };
}

/**
 * Extract the requested workspace `cwd` and optional `executionMode` hint from
 * request metadata, headers, or `<environment_context><cwd>...</cwd></environment_context>`.
 * The returned path is UNTRUSTED and must always pass multi-layer workspace authorization.
 */
export function extractRequestedWorkspaceCwd(body: unknown, headers: Headers): RequestedWorkspaceInfo {
  const raw = asRecord(body);
  const metadata = asRecord(raw?.metadata);
  const executionMode = typeof metadata?.executionMode === "string" && metadata.executionMode.trim()
    ? metadata.executionMode.trim()
    : (headers.get("x-ocx-execution-mode")?.trim() || undefined);

  const directCandidates = [
    metadata?.cwd,
    metadata?.workspacePath,
    headers.get("x-ocx-workspace"),
    headers.get("x-codex-cwd"),
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return { cwd: candidate.trim(), ...(executionMode ? { executionMode } : {}) };
    }
  }

  const scanText = (text: string): string | undefined => {
    if (!isCodexMetadataUserText(text)) return undefined;
    let cwd: string | undefined;
    const opening = /<environment_context(?:\s[^<>]*)?>/gi;
    const closing = /<\/environment_context>/gi;
    for (let start = opening.exec(text); start; start = opening.exec(text)) {
      closing.lastIndex = opening.lastIndex;
      const end = closing.exec(text);
      if (!end) break;
      const found = ENV_CWD_RE.exec(text.slice(opening.lastIndex, end.index))?.[1]?.trim();
      opening.lastIndex = closing.lastIndex;
      if (found) cwd = found;
    }
    return cwd;
  };
  if (Array.isArray(raw?.input)) {
    for (let i = raw.input.length - 1; i >= 0; i--) {
      const rec = asRecord(raw.input[i]);
      if (!rec || (rec.role !== "user" && rec.role !== "developer" && rec.role !== "system")) continue;
      const text = extractTextFromContent(rec.content);
      const found = scanText(text);
      if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
    }
  } else if (typeof raw?.input === "string") {
    const found = scanText(raw.input);
    if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
  }
  if (typeof raw?.instructions === "string") {
    const found = scanText(raw.instructions);
    if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
  }

  return executionMode ? { executionMode } : {};
}
