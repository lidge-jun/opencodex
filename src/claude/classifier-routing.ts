import type { OcxClaudeClassifierEffort, OcxClaudeCodeConfig } from "../types";
import { isRec, type Rec } from "./inbound-records";

export const CLAUDE_CLASSIFIER_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly OcxClaudeClassifierEffort[];

const CLAUDE_CLASSIFIER_EFFORT_SET: ReadonlySet<string> = new Set(CLAUDE_CLASSIFIER_EFFORTS);

/** Stage-1 (fast screen) uses a small max_tokens budget (< 8192) and stops at `</block>`. */
export const CLASSIFIER_STAGE1_MAX_TOKENS_CEILING = 8192;
export const CLASSIFIER_STAGE1_STOP_SEQUENCE = "</block>";
export const CLASSIFIER_NATIVE_TARGET = "native";

export type ClaudeClassifierStage = "stage1" | "stage2";

export interface ClaudeClassifierRouteDecision {
  stage: ClaudeClassifierStage;
  /**
   * Configured target for this stage: a qualified `provider/model` string, `"native"` for
   * explicit native Anthropic passthrough, or `undefined` when no target is configured.
   */
  target?: string;
  /** True when Stage 1 explicitly selected `"native"` passthrough. */
  nativePassthrough: boolean;
  /** Optional reasoning/thinking effort override for this stage. */
  effort?: OcxClaudeClassifierEffort;
}

export function isClaudeClassifierEffort(value: unknown): value is OcxClaudeClassifierEffort {
  return typeof value === "string" && CLAUDE_CLASSIFIER_EFFORT_SET.has(value);
}

/** Normalize an operator-configured `classifierStage1` value (preserves `"native"` in lowercase). */
export function normalizeClassifierStage1Target(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.toLowerCase() === CLASSIFIER_NATIVE_TARGET ? CLASSIFIER_NATIVE_TARGET : trimmed;
}

/**
 * Explicitly configured default classifier route for Claude Code Auto Mode safety checks (#1697).
 *
 * Only OPERATOR-DECLARED targets are used: `classifierModel`, then the ordered
 * `classifierFallbacks`. Both are qualified `provider/model` strings the operator chose, so
 * routing them crosses no boundary the operator did not ask for.
 */
export function configuredClassifierRoute(cc?: OcxClaudeCodeConfig): string | undefined {
  const explicit = typeof cc?.classifierModel === "string" ? cc.classifierModel.trim() : "";
  if (explicit.length > 0) return explicit;
  if (Array.isArray(cc?.classifierFallbacks)) {
    for (const candidate of cc.classifierFallbacks) {
      if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
    }
  }
  return undefined;
}

/** Extract system prompt text strictly from `body.system` — never from `body.messages`. */
function extractClassifierSystemText(body: unknown): string | null {
  if (!isRec(body)) return null;
  const system = body.system;
  if (typeof system === "string") return system || null;
  if (!Array.isArray(system)) return null;
  const parts: string[] = [];
  for (const block of system) {
    if (isRec(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Identify Claude Code Auto Mode's security-monitor system prompt strictly from `body.system`.
 *
 * Derived from first-party Claude Code 2.1.334–2.1.337 Auto Mode local classifier requests:
 * the security monitor system prompt opens with "You are a security monitor for autonomous AI
 * coding agents." and defines `<block>yes</block>` / `<block>no</block>` output tags. User
 * messages are never inspected, so user-supplied text cannot trigger classifier routing.
 */
export function isSecurityMonitorSystemPrompt(systemText: string): boolean {
  const normalized = systemText.toLowerCase();
  if (normalized.includes("you are a security monitor for autonomous ai coding agents")) {
    return true;
  }
  return normalized.includes("security monitor")
    && normalized.includes("<block>yes</block>")
    && normalized.includes("<block>no</block>");
}

function isStage1StopSequence(stopSequences: unknown): boolean {
  return Array.isArray(stopSequences)
    && stopSequences.length === 1
    && stopSequences[0] === CLASSIFIER_STAGE1_STOP_SEQUENCE;
}

function isStage1MaxTokens(maxTokens: unknown): boolean {
  return typeof maxTokens === "number"
    && Number.isFinite(maxTokens)
    && maxTokens > 0
    && maxTokens < CLASSIFIER_STAGE1_MAX_TOKENS_CEILING;
}

/**
 * Detect whether an inbound Anthropic Messages body is a Claude Code Auto Mode local classifier
 * request and distinguish Stage 1 (fast screen) from Stage 2 / rest (full verdict & fast mode).
 *
 * - Must be tool-free (`tools` absent or empty).
 * - Must carry the security-monitor system prompt in `body.system` (never `body.messages`).
 * - Stage 1: single stop sequence `"</block>"` AND `max_tokens < 8192`.
 * - Stage 2 / rest: `max_tokens >= 8192` or different/absent `stop_sequences`.
 */
export function detectClaudeClassifierStage(body: unknown): ClaudeClassifierStage | null {
  if (!isRec(body)) return null;
  if (Array.isArray(body.tools) && body.tools.length > 0) return null;
  const sysText = extractClassifierSystemText(body);
  if (!sysText || !isSecurityMonitorSystemPrompt(sysText)) return null;
  if (isStage1StopSequence(body.stop_sequences) && isStage1MaxTokens(body.max_tokens)) {
    return "stage1";
  }
  return "stage2";
}

/**
 * Resolve target route and optional effort override for a detected Auto Mode classifier request.
 * Returns `null` for non-classifier requests so normal routing stays untouched.
 */
export function resolveClaudeClassifierRoute(
  body: unknown,
  cc?: OcxClaudeCodeConfig,
): ClaudeClassifierRouteDecision | null {
  const stage = detectClaudeClassifierStage(body);
  if (!stage) return null;

  const defaultTarget = configuredClassifierRoute(cc);
  if (stage === "stage1") {
    const stage1Target = normalizeClassifierStage1Target(cc?.classifierStage1);
    const effort = isClaudeClassifierEffort(cc?.classifierStage1Effort)
      ? cc.classifierStage1Effort
      : undefined;
    if (stage1Target === CLASSIFIER_NATIVE_TARGET) {
      return { stage, target: CLASSIFIER_NATIVE_TARGET, nativePassthrough: true, effort };
    }
    return {
      stage,
      target: stage1Target ?? defaultTarget,
      nativePassthrough: false,
      effort,
    };
  }

  const effort = isClaudeClassifierEffort(cc?.classifierEffort)
    ? cc.classifierEffort
    : undefined;
  return {
    stage,
    target: defaultTarget,
    nativePassthrough: false,
    effort,
  };
}

/**
 * Apply an explicit classifier effort override to an inbound Anthropic Messages body while leaving
 * the security-monitor system prompt, `stop_sequences`, and `max_tokens` untouched.
 */
export function applyClassifierEffortOverride(
  body: Rec,
  effort: OcxClaudeClassifierEffort,
): void {
  if (effort === "none") {
    body.thinking = { type: "disabled" };
    if (isRec(body.output_config)) {
      const nextOutputConfig = { ...body.output_config };
      delete nextOutputConfig.effort;
      if (Object.keys(nextOutputConfig).length > 0) body.output_config = nextOutputConfig;
      else delete body.output_config;
    }
    return;
  }
  body.output_config = {
    ...(isRec(body.output_config) ? body.output_config : {}),
    effort,
  };
  delete body.thinking;
}
