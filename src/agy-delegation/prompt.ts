import { isExecutionMode } from "./config";
import type { AgyDelegationAgentReport, AgyDelegationEffort, AgyDelegationExecutionMode, AgyDelegationTaskRequest } from "./types";

export const MAX_TASK_CHARS = 65_536;
export const MAX_CONSTRAINTS = 32;
export const MAX_ACCEPTANCE_CRITERIA = 32;
export const MAX_ITEM_CHARS = 2_048;
export const MAX_OUTPUT_CHARS = 65_536;

const VALID_EFFORTS = new Set<AgyDelegationEffort>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function hasDisallowedControlChars(text: string): boolean {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
}

function validateStringList(
  items: unknown,
  fieldName: string,
  maxItems: number,
): { ok: true; values: string[] } | { ok: false; message: string } {
  if (items === undefined) return { ok: true, values: [] };
  if (!Array.isArray(items)) return { ok: false, message: `${fieldName} must be an array of strings.` };
  if (items.length > maxItems) return { ok: false, message: `${fieldName} supports at most ${maxItems} items.` };
  const values: string[] = [];
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, message: `Each entry in ${fieldName} must be a non-empty string.` };
    }
    if (item.length > MAX_ITEM_CHARS) {
      return { ok: false, message: `Each entry in ${fieldName} must be at most ${MAX_ITEM_CHARS} characters.` };
    }
    if (hasDisallowedControlChars(item)) {
      return { ok: false, message: `Entries in ${fieldName} cannot contain control characters.` };
    }
    values.push(item.trim());
  }
  return { ok: true, values };
}

export type TaskValidationResult =
  | { ok: true; request: AgyDelegationTaskRequest }
  | { ok: false; message: string };

export function validateTaskRequest(input: unknown): TaskValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, message: "Task request must be an object." };
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.task !== "string" || !obj.task.trim()) {
    return { ok: false, message: "task must be a non-empty string." };
  }
  if (obj.task.length > MAX_TASK_CHARS) {
    return { ok: false, message: `task must be at most ${MAX_TASK_CHARS} characters.` };
  }
  if (hasDisallowedControlChars(obj.task)) {
    return { ok: false, message: "task cannot contain control characters." };
  }
  if (typeof obj.workspace !== "string" || !obj.workspace.trim()) {
    return { ok: false, message: "workspace must be a non-empty absolute directory path." };
  }
  const constraints = validateStringList(obj.constraints, "constraints", MAX_CONSTRAINTS);
  if (!constraints.ok) return constraints;
  const acceptance = validateStringList(obj.acceptanceCriteria, "acceptanceCriteria", MAX_ACCEPTANCE_CRITERIA);
  if (!acceptance.ok) return acceptance;

  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 128 || hasDisallowedControlChars(obj.model)) {
      return { ok: false, message: "model must be a non-empty model identifier." };
    }
    model = obj.model.trim();
  }

  let reasoningEffort: AgyDelegationEffort | undefined;
  if (obj.reasoningEffort !== undefined) {
    if (typeof obj.reasoningEffort !== "string" || !VALID_EFFORTS.has(obj.reasoningEffort as AgyDelegationEffort)) {
      return { ok: false, message: "reasoningEffort must be one of minimal, low, medium, high, xhigh, max." };
    }
    reasoningEffort = obj.reasoningEffort as AgyDelegationEffort;
  }

  let timeoutMs: number | undefined;
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== "number" || !Number.isSafeInteger(obj.timeoutMs) || obj.timeoutMs < 5_000 || obj.timeoutMs > 1_800_000) {
      return { ok: false, message: "timeoutMs must be an integer between 5000 and 1800000." };
    }
    timeoutMs = obj.timeoutMs;
  }

  let mode: AgyDelegationExecutionMode | undefined;
  if (obj.mode !== undefined) {
    if (!isExecutionMode(obj.mode)) {
      return { ok: false, message: "mode must be one of default, plan, accept-edits, auto." };
    }
    mode = obj.mode;
  }

  return {
    ok: true,
    request: {
      task: obj.task.trim(),
      workspace: obj.workspace.trim(),
      ...(constraints.values.length ? { constraints: constraints.values } : {}),
      ...(acceptance.values.length ? { acceptanceCriteria: acceptance.values } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(mode ? { mode } : {}),
    },
  };
}

export function buildDelegationInstruction(request: AgyDelegationTaskRequest): string {
  const sections = [request.task.trim()];
  if (request.constraints?.length) {
    sections.push("", "## Constraints", ...request.constraints.map(item => `- ${item}`));
  }
  if (request.acceptanceCriteria?.length) {
    sections.push("", "## Acceptance Criteria", ...request.acceptanceCriteria.map(item => `- ${item}`));
  }
  return sections.join("\n");
}

/** Build the structured prompt sent to the independent Antigravity ACP agent. */
export function buildDelegationPrompt(request: AgyDelegationTaskRequest, workspaceName: string): string {
  const sections: string[] = [
    `You have been delegated an independent engineering task in the current workspace ("${workspaceName}").`,
    "Execute the task autonomously using your own workspace tools and verification commands.",
    "Respect your sandbox and permission boundaries. Do not invent file edits or test results you did not observe.",
    "",
    "## Task",
    buildDelegationInstruction(request),
  ];
  sections.push(
    "",
    "## Final Response Requirements",
    "When finished, report:",
    "1. A concise summary of what you changed or found.",
    "2. The workspace-relative file paths you modified.",
    "3. The exact verification commands you ran and their observed pass/fail outcomes.",
  );
  return sections.join("\n");
}

const VERIFICATION_LINE = /\b(?:pass(?:ed)?|fail(?:ed)?|exit(?:\s+code)?|test(?:s)?|typecheck|lint|build|bun\s+test|pytest|cargo\s+test)\b/i;
const BLOCKED_OUTCOME_LINE = /\b(?:cannot|could not|unable to|blocked|permission(?:s)? (?:denied|refused|required)|did not complete|failed to)\b/i;
const COMPLETE_OUTCOME_LINE = /\b(?:completed|fixed|resolved|updated|passed|implemented|all tests pass)\b/i;

/** Conservatively classify the agent's prose report without treating it as verified truth. */
export function classifyAgentReportedOutcome(
  redactedText: string,
): "claimed_complete" | "reported_blocked" | "unknown" {
  const trimmed = redactedText.trim();
  if (!trimmed) return "unknown";
  if (BLOCKED_OUTCOME_LINE.test(trimmed)) return "reported_blocked";
  if (COMPLETE_OUTCOME_LINE.test(trimmed)) return "claimed_complete";
  return "unknown";
}

/** Conservatively extract agent-reported claims from redacted final text. */
export function extractAgentReport(redactedText: string): AgyDelegationAgentReport {
  const summary = redactedText.trim();
  const changedFiles: string[] = [];
  const seenFiles = new Set<string>();
  const verificationClaims: string[] = [];
  const seenClaims = new Set<string>();

  for (const rawLine of summary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (VERIFICATION_LINE.test(line) && !seenClaims.has(line) && verificationClaims.length < 20) {
      seenClaims.add(line);
      verificationClaims.push(line.slice(0, 300));
    }
    for (const match of line.matchAll(/(?:^|[\s`("'])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=[`)"':,\s]|$)/g)) {
      const candidate = match[1];
      if (!candidate || candidate.startsWith("http") || candidate.startsWith("//") || candidate.includes("..")) continue;
      if (!seenFiles.has(candidate) && changedFiles.length < 50) {
        seenFiles.add(candidate);
        changedFiles.push(candidate);
      }
    }
  }
  return { summary, changedFiles, verificationClaims };
}
