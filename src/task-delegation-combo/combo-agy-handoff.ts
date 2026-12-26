/**
 * Safe boundary classification, continuation detection, workspace extraction,
 * and structured 3-part handoff extraction for AGY-containing Responses Combos.
 *
 * Pure module: never spawns processes, never reads disk, never replays raw full history.
 */
import { isToolLoopContinuation } from "../server/responses/combo-tool-loop-pin";

const MAX_SNIPPET_CHARS = 600;
const MAX_TASK_CHARS = 1_600;
const MAX_TOOL_SUMMARY_CHARS = 1_200;

const ENVELOPE_TAG_RE = /<(environment_context|skills_instructions|plugins_instructions|apps_instructions|permissions instructions|memory_instructions|system-reminder|codex_internal_context|recommended_plugins|app-context|collaboration_mode|model_switch|multi_agent_mode)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi;
const ENV_CWD_RE = /<cwd>\s*([^<\r\n]+?)\s*<\/cwd>/i;
const NEW_TASK_PREFIX_RE = /^(?:\/new\b|new task\s*:|start a new task\b|unrelated task\s*:|새 작업\s*:|다른 작업\s*:)/i;

const MUTATING_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "create_file",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "shell",
  "bash",
  "sh",
  "powershell",
  "cmd",
  "exec_command",
  "run_command",
  "terminal",
  "git_push",
  "git_commit",
  "http_request",
  "fetch_url",
  "write_stdin",
]);

const NON_CONFIRMED_STATUSES = new Set([
  "incomplete",
  "in_progress",
  "pending",
  "cancelled",
  "canceled",
  "failed",
  "error",
  "timeout",
  "timed_out",
  "aborted",
  "unknown",
]);

const UNCERTAIN_OUTPUT_RE = /\b(?:timed?\s*out|timeout|connection\s+(?:lost|reset|closed|aborted)|econnreset|etimedout|epipe|broken\s+pipe|exit\s+(?:code\s+)?unknown|partial\s+write|ambiguous|interrupted|killed\s+by\s+signal|sigkill|sigterm|side[\s-]effect)\b/i;

export type ComboAgySwitchBoundaryKind = "new_task_entry" | "post_tool_boundary" | "active_agy_followup";

export type ComboAgySwitchBoundaryResult =
  | { allowed: true; kind: ComboAgySwitchBoundaryKind }
  | { allowed: false; reason: "compaction_turn" | "mid_stream_output" | "uncertain_tool_outcome"; message: string };

export interface ComboAgyActiveSessionHint {
  delegationSessionId: string;
  workspacePath: string;
  ownerPrincipal: string;
  lastResponseId?: string;
}

export interface RequestedWorkspaceInfo {
  cwd?: string;
  executionMode?: string;
}

export interface StructuredAgyHandoffPrompt {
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

function clipText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function stripEnvelopes(text: string): string {
  return text.replace(ENVELOPE_TAG_RE, " ").replace(/\n{3,}/g, "\n\n").trim();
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

function extractOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const entry of output) {
      if (typeof entry === "string") {
        parts.push(entry);
        continue;
      }
      const rec = asRecord(entry);
      if (!rec) continue;
      for (const key of ["text", "output", "content", "message"] as const) {
        if (typeof rec[key] === "string") {
          parts.push(rec[key] as string);
          break;
        }
      }
    }
    return parts.join("\n");
  }
  const rec = asRecord(output);
  if (!rec) return "";
  for (const key of ["text", "output", "content", "error", "message"] as const) {
    if (typeof rec[key] === "string") return rec[key] as string;
  }
  try {
    return JSON.stringify(rec);
  } catch {
    return "";
  }
}

function isToolCallItem(item: Record<string, unknown>): boolean {
  const type = typeof item.type === "string" ? item.type : "";
  return type === "function_call" || type === "custom_tool_call" || type === "local_shell_call";
}

function isToolOutputItem(item: Record<string, unknown>): boolean {
  const type = typeof item.type === "string" ? item.type : "";
  return type.endsWith("_output");
}

function toolItemName(item: Record<string, unknown>): string {
  if (typeof item.name === "string" && item.name.trim()) return item.name.trim();
  if (item.type === "local_shell_call") return "shell";
  return "tool";
}

function outputLooksUncertain(item: Record<string, unknown>, toolName: string): boolean {
  if (typeof item.status === "string" && NON_CONFIRMED_STATUSES.has(item.status.trim().toLowerCase())) {
    return true;
  }
  if (item.is_error === true || item.isError === true || item.success === false) {
    return true;
  }
  const rawOutput = asRecord(item.output);
  if (rawOutput) {
    if (rawOutput.timed_out === true || rawOutput.timeout === true || rawOutput.aborted === true) {
      return true;
    }
    if (typeof rawOutput.status === "string" && NON_CONFIRMED_STATUSES.has(rawOutput.status.trim().toLowerCase())) {
      return true;
    }
  }
  const text = extractOutputText(item.output);
  if (text && UNCERTAIN_OUTPUT_RE.test(text)) {
    return true;
  }
  if (MUTATING_TOOL_NAMES.has(toolName.toLowerCase()) && !text.trim() && item.status !== "completed") {
    return true;
  }
  return false;
}

/**
 * Inspect the trailing tool-call / tool-output batch in `body.input`.
 * Returns `confirmed: false` if any call lacks a confirmed output or shows ambiguous/timeout/side-effect risk.
 */
function inspectTrailingToolBatch(body: unknown): {
  confirmed: boolean;
  reason?: string;
  entries: Array<{ name: string; summary: string }>;
} {
  const raw = asRecord(body);
  const input = raw?.input;
  if (!Array.isArray(input) || input.length === 0) {
    return { confirmed: true, entries: [] };
  }

  let end = input.length - 1;
  while (end >= 0) {
    const rec = asRecord(input[end]);
    if (rec?.role === "developer") {
      end -= 1;
      continue;
    }
    break;
  }

  // Collect trailing tool outputs.
  const outputs: Record<string, unknown>[] = [];
  let cursor = end;
  while (cursor >= 0) {
    const rec = asRecord(input[cursor]);
    if (!rec) break;
    if (rec.role === "developer") {
      cursor -= 1;
      continue;
    }
    if (isToolOutputItem(rec)) {
      outputs.unshift(rec);
      cursor -= 1;
      continue;
    }
    break;
  }

  // Collect the immediately preceding tool-call batch.
  const calls: Record<string, unknown>[] = [];
  while (cursor >= 0) {
    const rec = asRecord(input[cursor]);
    if (!rec) break;
    if (rec.role === "developer") {
      cursor -= 1;
      continue;
    }
    if (isToolCallItem(rec)) {
      calls.unshift(rec);
      cursor -= 1;
      continue;
    }
    break;
  }

  const callById = new Map<string, Record<string, unknown>>();
  for (const call of calls) {
    const callId = typeof call.call_id === "string" && call.call_id.trim()
      ? call.call_id.trim()
      : (typeof call.id === "string" ? call.id.trim() : "");
    if (!callId) {
      return { confirmed: false, reason: "A preceding tool call has no call_id to confirm its outcome.", entries: [] };
    }
    callById.set(callId, call);
  }

  const outputById = new Map<string, Record<string, unknown>>();
  const entries: Array<{ name: string; summary: string }> = [];
  for (const output of outputs) {
    const callId = typeof output.call_id === "string" ? output.call_id.trim() : "";
    const matchedCall = callId ? callById.get(callId) : undefined;
    const name = matchedCall ? toolItemName(matchedCall) : toolItemName(output);
    if (callId) outputById.set(callId, output);
    if (outputLooksUncertain(output, name)) {
      return {
        confirmed: false,
        reason: `Tool "${name}" returned an unconfirmed, failed, or ambiguous outcome; automatic switch to Antigravity is blocked to avoid re-running side effects.`,
        entries: [],
      };
    }
    const snippet = clipText(stripEnvelopes(extractOutputText(output.output)), 260) || "(completed)";
    entries.push({ name, summary: snippet });
  }

  for (const callId of callById.keys()) {
    if (!outputById.has(callId)) {
      const name = toolItemName(callById.get(callId)!);
      return {
        confirmed: false,
        reason: `Tool call "${name}" has no confirmed output; automatic switch to Antigravity is blocked.`,
        entries: [],
      };
    }
  }

  return { confirmed: true, entries };
}

function getLatestUserText(body: unknown): string {
  const raw = asRecord(body);
  if (!raw) return "";
  if (typeof raw.input === "string") return stripEnvelopes(raw.input);
  if (Array.isArray(raw.input)) {
    for (let i = raw.input.length - 1; i >= 0; i -= 1) {
      const rec = asRecord(raw.input[i]);
      if (!rec || rec.role !== "user") continue;
      const text = stripEnvelopes(extractTextFromContent(rec.content));
      if (text) return text;
    }
  }
  return "";
}

function hasPriorAssistantTurn(body: unknown): boolean {
  const raw = asRecord(body);
  if (!raw || !Array.isArray(raw.input)) return false;
  return raw.input.some(item => {
    const rec = asRecord(item);
    return rec?.role === "assistant" || (rec !== undefined && isToolCallItem(rec));
  });
}

function getLastCompletedAssistantText(body: unknown): string {
  const raw = asRecord(body);
  if (!raw || !Array.isArray(raw.input)) return "";
  for (let i = raw.input.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(raw.input[i]);
    if (!rec || rec.role !== "assistant") continue;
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
): "same_task_followup" | "new_task" {
  if (!activeSession) return "new_task";
  if (isToolLoopContinuation(body)) return "new_task";
  const raw = asRecord(body);
  const metadata = asRecord(raw?.metadata);
  if (metadata?.task_boundary === "new" || headers.get("x-ocx-task-boundary")?.trim().toLowerCase() === "new") {
    return "new_task";
  }
  const latestUser = getLatestUserText(body);
  if (latestUser && NEW_TASK_PREFIX_RE.test(latestUser)) {
    return "new_task";
  }
  const prevId = typeof raw?.previous_response_id === "string" ? raw.previous_response_id.trim() : "";
  if (prevId && activeSession.lastResponseId && prevId === activeSession.lastResponseId) {
    return "same_task_followup";
  }
  if (hasPriorAssistantTurn(body)) {
    return "same_task_followup";
  }
  return "new_task";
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
  if (params.isCompactionTurn) {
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
  if (isToolLoopContinuation(params.body)) {
    const batch = inspectTrailingToolBatch(params.body);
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
  const latestUser = clipText(getLatestUserText(body), MAX_TASK_CHARS);

  if (kind === "active_agy_followup") {
    return {
      task: latestUser || "Continue the current task.",
    };
  }

  if (kind === "post_tool_boundary") {
    const lastCompletedWork = getLastCompletedAssistantText(body) || "No prior assistant summary recorded.";
    const batch = inspectTrailingToolBatch(body);
    const toolLines = batch.entries.map(entry => `- ${entry.name}: ${entry.summary}`);
    const confirmedToolResults = clipText(
      toolLines.length > 0 ? toolLines.join("\n") : "Confirmed tool execution completed.",
      MAX_TOOL_SUMMARY_CHARS,
    );
    const remainingGoal = latestUser || "Finish the pending task using the confirmed tool results.";
    const contextSummary = [
      `1. Last completed work: ${lastCompletedWork}`,
      `2. Current task state (confirmed tool results):\n${confirmedToolResults}`,
      `3. Remaining goal: ${remainingGoal}`,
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

  return {
    task: latestUser || "Complete the requested task.",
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
    const match = ENV_CWD_RE.exec(text);
    return match?.[1]?.trim() || undefined;
  };
  if (typeof raw?.instructions === "string") {
    const found = scanText(raw.instructions);
    if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
  }
  if (Array.isArray(raw?.input)) {
    for (const item of raw.input) {
      const rec = asRecord(item);
      if (!rec) continue;
      const text = extractTextFromContent(rec.content);
      if (!text.includes("<cwd>")) continue;
      const found = scanText(text);
      if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
    }
  } else if (typeof raw?.input === "string" && raw.input.includes("<cwd>")) {
    const found = scanText(raw.input);
    if (found) return { cwd: found, ...(executionMode ? { executionMode } : {}) };
  }

  return executionMode ? { executionMode } : {};
}
