/**
 * Strict parser for PUT /api/advisor/settings.
 * The route handler stays in advisor-routes.ts.
 */
import {
  ADVISOR_CONTEXT_SHARING_CONSENT_VERSION,
  ADVISOR_EFFORTS,
  isValidAdvisorEffort,
  isValidAdvisorPolicy,
  isCurrentAdvisorContextSharingConsent,
  isValidAdvisorContextMode,
  isValidAdvisorTaskLimit,
  normalizeAdvisorMcpClients,
  isAdvisorMcpClientId,
  type AdvisorEffort,
  type AdvisorMcpClientId,
  type AdvisorPolicy,
  type AdvisorContextMode,
} from "../../advisor/settings";

type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface AdvisorPatch {
  enabled?: boolean;
  model?: string;
  /** "" clears the secondary model. */
  fallbackModel?: string;
  effort?: AdvisorEffort;
  policy?: AdvisorPolicy;
  contextMode?: AdvisorContextMode;
  timeoutMs?: number;
  maxConsultationsPerTask?: number;
  /** "v1" records current consent. null removes it. Enabling does not imply this field. */
  contextSharingConsent?: typeof ADVISOR_CONTEXT_SHARING_CONSENT_VERSION | null;
  autoMountMcp?: boolean;
  mcpClients?: AdvisorMcpClientId[] | null;
  reset?: boolean;
}

type ParsedPatch = { ok: true; patch: AdvisorPatch } | { ok: false; code: string; message: string };

const PATCH_KEYS = new Set([
  "enabled",
  "model",
  "fallbackModel",
  "effort",
  "policy",
  "contextMode",
  "timeoutMs",
  "maxConsultationsPerTask",
  "contextSharingConsent",
  "autoMountMcp",
  "mcpClients",
  "reset",
]);


export function parseAdvisorSettingsPatch(body: unknown): ParsedPatch {
  if (!isRec(body)) return { ok: false, code: "invalid_body", message: "body must be a JSON object" };
  if (Object.keys(body).length === 0) return { ok: false, code: "empty_body", message: "body must set at least one supported advisor setting or reset" };
  for (const key of Object.keys(body)) {
    if (!PATCH_KEYS.has(key)) {
      return { ok: false, code: "unknown_field", message: "body accepts only enabled, model, fallbackModel, effort, policy, contextMode, timeoutMs, maxConsultationsPerTask, contextSharingConsent, autoMountMcp, mcpClients and reset" };
    }
  }
  const patch: AdvisorPatch = {};
  if (body.reset !== undefined) {
    if (body.reset !== true) return { ok: false, code: "invalid_reset", message: "reset must be true when present" };
    if (Object.keys(body).length > 1) return { ok: false, code: "reset_with_fields", message: "reset must be the only field when present" };
    patch.reset = true;
    return { ok: true, patch };
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return { ok: false, code: "invalid_enabled", message: "enabled must be a boolean" };
    patch.enabled = body.enabled;
  }
  if (body.model !== undefined) {
    // An empty or whitespace-only value is the supported "clear the model" state, not an error:
    // the resolver defaults to an empty model and `advisorRunnable` requires a non-blank one. The
    // only structural rules are the string type and the trimmed length bound.
    if (typeof body.model !== "string" || body.model.trim().length > 200) {
      return {
        ok: false,
        code: "invalid_model",
        message: "model must be a string whose trimmed value is at most 200 characters; an empty value clears the advisor model",
      };
    }
    patch.model = body.model.trim();
  }
  if (body.fallbackModel !== undefined) {
    if (typeof body.fallbackModel !== "string" || body.fallbackModel.trim().length > 200) {
      return {
        ok: false,
        code: "invalid_fallback_model",
        message: "fallbackModel must be a string whose trimmed value is at most 200 characters; an empty value clears the fallback model",
      };
    }
    patch.fallbackModel = body.fallbackModel.trim();
  }
  if (body.effort !== undefined) {
    if (!isValidAdvisorEffort(body.effort)) {
      return { ok: false, code: "invalid_effort", message: `effort must be one of ${ADVISOR_EFFORTS.join(", ")}` };
    }
    patch.effort = body.effort;
  }
  if (body.policy !== undefined) {
    if (!isValidAdvisorPolicy(body.policy)) {
      return { ok: false, code: "invalid_policy", message: 'policy must be "manual", "preflight" or "adaptive"' };
    }
    patch.policy = body.policy;
  }
  if (body.contextMode !== undefined) {
    if (!isValidAdvisorContextMode(body.contextMode)) return { ok: false, code: "invalid_context_mode", message: 'contextMode must be "context", "full" or "question-only"' };
    patch.contextMode = body.contextMode;
  }
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs < 1_000 || body.timeoutMs > 1_800_000) {
      return { ok: false, code: "invalid_timeout", message: "timeoutMs must be a number between 1000 and 1800000" };
    }
    patch.timeoutMs = Math.floor(body.timeoutMs);
  }
  if (body.maxConsultationsPerTask !== undefined) {
    if (!isValidAdvisorTaskLimit(body.maxConsultationsPerTask)) return { ok: false, code: "invalid_task_limit", message: "maxConsultationsPerTask must be an integer between 1 and 3" };
    patch.maxConsultationsPerTask = body.maxConsultationsPerTask;
  }
  if (body.contextSharingConsent !== undefined) {
    if (body.contextSharingConsent === null) {
      patch.contextSharingConsent = null;
    } else if (isCurrentAdvisorContextSharingConsent(body.contextSharingConsent)) {
      patch.contextSharingConsent = body.contextSharingConsent;
    } else {
      return {
        ok: false,
        code: "invalid_context_sharing_consent",
        message: `contextSharingConsent must be "${ADVISOR_CONTEXT_SHARING_CONSENT_VERSION}" or null`,
      };
    }
  }
  if (body.autoMountMcp !== undefined) {
    if (typeof body.autoMountMcp !== "boolean") {
      return { ok: false, code: "invalid_auto_mount_mcp", message: "autoMountMcp must be a boolean" };
    }
    patch.autoMountMcp = body.autoMountMcp;
  }
  if (body.mcpClients !== undefined) {
    if (body.mcpClients === null) {
      patch.mcpClients = null;
    } else if (Array.isArray(body.mcpClients) && body.mcpClients.every(isAdvisorMcpClientId)) {
      patch.mcpClients = normalizeAdvisorMcpClients(body.mcpClients) ?? [];
    } else {
      return {
        ok: false,
        code: "invalid_mcp_clients",
        message: "mcpClients must be null or an array of supported client ids",
      };
    }
  }
  return { ok: true, patch };
}
