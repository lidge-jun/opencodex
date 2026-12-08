/**
 * The single reader of `advisor` config.
 *
 * Nothing else reads the `advisor` key directly: the sidecar planner, the management API and the
 * CLI all resolve through here, so they cannot disagree about defaults or validity. Type-only
 * config import keeps this module free of runtime edges.
 */
import type { OcxConfig } from "../types";
import { ADVISOR_CONTEXT_SHARING_CONSENT_VERSION } from "./disclosure";

export { ADVISOR_CONTEXT_SHARING_CONSENT_VERSION };

export type AdvisorPolicy = "manual" | "preflight" | "adaptive";
export type AdvisorContextMode = "context" | "full" | "question-only";

export function isValidAdvisorContextMode(value: unknown): value is AdvisorContextMode {
  return value === "context" || value === "full" || value === "question-only";
}

export const ADVISOR_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type AdvisorEffort = (typeof ADVISOR_EFFORTS)[number];

export const ADVISOR_POLICIES = ["manual", "preflight", "adaptive"] as const;

export const ADVISOR_MCP_CLIENT_IDS = [
  "workbuddy",
  "workbuddy-ai",
  "qoder",
  "qoder-cn",
  "commandcode",
  "cline",
  "opencode",
  "claude",
] as const;

export type AdvisorMcpClientId = (typeof ADVISOR_MCP_CLIENT_IDS)[number];

export function isAdvisorMcpClientId(value: unknown): value is AdvisorMcpClientId {
  return typeof value === "string" && (ADVISOR_MCP_CLIENT_IDS as readonly string[]).includes(value);
}

export function normalizeAdvisorMcpClients(value: unknown): AdvisorMcpClientId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<AdvisorMcpClientId>();
  const out: AdvisorMcpClientId[] = [];
  for (const item of value) {
    if (isAdvisorMcpClientId(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export interface AdvisorSettings {
  enabled: boolean;
  model: string;
  /**
   * Secondary Advisor model, consulted only when `model` names the same model as the routed
   * worker. Empty means no secondary: a same-model request skips the Advisor instead.
   */
  fallbackModel: string;
  effort: AdvisorEffort;
  policy: AdvisorPolicy;
  contextMode: AdvisorContextMode;
  timeoutMs: number;
  /** Adaptive task budget, including manual calls. Stable task identity is required. */
  maxConsultationsPerTask: number;
  /**
   * Current context-sharing consent, or null when absent, stale, or malformed.
   * `enabled` does not imply this. Only the current version allows data transfer.
   */
  contextSharingConsent: typeof ADVISOR_CONTEXT_SHARING_CONSENT_VERSION | null;
  /** Whether OpenCodex auto-mounts `opencodex-advisor` MCP for compatible active routes. */
  autoMountMcp: boolean;
  /** Optional explicit MCP client allowlist; undefined means follow active routed clients. */
  mcpClients?: AdvisorMcpClientId[];
  /** Where each resolved value came from, so the GUI/CLI can show real runtime state. */
  sources: {
    enabled: "default" | "configured";
    model: "default" | "configured";
    effort: "default" | "configured";
    policy: "default" | "configured";
    contextSharingConsent: "default" | "configured";
  };
}

export const DEFAULT_ADVISOR_SETTINGS: Readonly<AdvisorSettings> = Object.freeze({
  enabled: false,
  model: "",
  fallbackModel: "",
  effort: "max",
  policy: "manual",
  contextMode: "context",
  timeoutMs: 600_000,
  maxConsultationsPerTask: 3,
  contextSharingConsent: null,
  // Writing into other tools' configuration is an explicit opt-in (AGENTS.md user-consent actions).
  autoMountMcp: false,
  sources: Object.freeze({
    enabled: "default",
    model: "default",
    effort: "default",
    policy: "default",
    contextSharingConsent: "default",
  }),
});

type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isValidAdvisorEffort(value: unknown): value is AdvisorEffort {
  return typeof value === "string" && (ADVISOR_EFFORTS as readonly string[]).includes(value);
}

export function isValidAdvisorPolicy(value: unknown): value is AdvisorPolicy {
  return typeof value === "string" && (ADVISOR_POLICIES as readonly string[]).includes(value);
}

export function isValidAdvisorTaskLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 3;
}

/** True only for the current context-sharing consent version. Anything else is not a grant. */
export function isCurrentAdvisorContextSharingConsent(
  value: unknown,
): value is typeof ADVISOR_CONTEXT_SHARING_CONSENT_VERSION {
  return value === ADVISOR_CONTEXT_SHARING_CONSENT_VERSION;
}

/**
 * Resolve advisor settings with conservative defaults for every absent or malformed field.
 * A malformed block resolves to fully disabled defaults rather than throwing: the advisor is
 * optional and must never take the request path down with it.
 */
export function resolveAdvisorSettings(config: Pick<OcxConfig, "advisor">): AdvisorSettings {
  const raw: unknown = config.advisor;
  if (!isRec(raw)) return { ...DEFAULT_ADVISOR_SETTINGS, sources: { ...DEFAULT_ADVISOR_SETTINGS.sources } };
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_ADVISOR_SETTINGS.enabled;
  const model = typeof raw.model === "string" ? raw.model.trim() : DEFAULT_ADVISOR_SETTINGS.model;
  const fallbackModel = typeof raw.fallbackModel === "string"
    ? raw.fallbackModel.trim()
    : DEFAULT_ADVISOR_SETTINGS.fallbackModel;
  const effort = isValidAdvisorEffort(raw.effort) ? raw.effort : DEFAULT_ADVISOR_SETTINGS.effort;
  const policy = isValidAdvisorPolicy(raw.policy) ? raw.policy : DEFAULT_ADVISOR_SETTINGS.policy;
  const timeoutRaw = raw.timeoutMs;
  const timeoutMs = typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 1_000
    ? Math.min(Math.floor(timeoutRaw), 1_800_000)
    : DEFAULT_ADVISOR_SETTINGS.timeoutMs;
  // A present but non-current value (stale version, wrong type) resolves as no consent.
  // The stored bytes are left untouched; this reader never writes an upgrade.
  const consentConfigured = Object.prototype.hasOwnProperty.call(raw, "contextSharingConsent");
  const contextSharingConsent = isCurrentAdvisorContextSharingConsent(raw.contextSharingConsent)
    ? raw.contextSharingConsent
    : null;
  const autoMountMcp = typeof raw.autoMountMcp === "boolean"
    ? raw.autoMountMcp
    : DEFAULT_ADVISOR_SETTINGS.autoMountMcp;
  const mcpClients = normalizeAdvisorMcpClients(raw.mcpClients);
  return {
    enabled,
    model,
    fallbackModel,
    effort,
    policy,
    contextMode: isValidAdvisorContextMode(raw.contextMode) ? raw.contextMode : DEFAULT_ADVISOR_SETTINGS.contextMode,
    timeoutMs,
    maxConsultationsPerTask: isValidAdvisorTaskLimit(raw.maxConsultationsPerTask)
      ? raw.maxConsultationsPerTask : DEFAULT_ADVISOR_SETTINGS.maxConsultationsPerTask,
    contextSharingConsent,
    autoMountMcp,
    ...(mcpClients !== undefined ? { mcpClients } : {}),
    sources: {
      enabled: typeof raw.enabled === "boolean" ? "configured" : "default",
      model: typeof raw.model === "string" && raw.model.trim() !== "" ? "configured" : "default",
      effort: isValidAdvisorEffort(raw.effort) ? "configured" : "default",
      policy: isValidAdvisorPolicy(raw.policy) ? "configured" : "default",
      contextSharingConsent: consentConfigured ? "configured" : "default",
    },
  };
}

/**
 * Whether a consultation may send task context. Requires the switch, a model, and the
 * current context-sharing consent. `enabled` is not consent. A miss fails closed for the
 * data transfer and leaves the worker request itself running.
 */
export function advisorRunnable(settings: AdvisorSettings): boolean {
  return settings.enabled
    && settings.model.trim() !== ""
    && settings.contextSharingConsent === ADVISOR_CONTEXT_SHARING_CONSENT_VERSION;
}

/**
 * Enabled, with a model, but without current consent. The management surface reports
 * `advisor_context_sharing_consent_required` and the runtime sends no task context.
 */
export function advisorContextSharingBlocked(settings: AdvisorSettings): boolean {
  return settings.enabled
    && settings.model.trim() !== ""
    && settings.contextSharingConsent !== ADVISOR_CONTEXT_SHARING_CONSENT_VERSION;
}

/** The routed worker a sidecar plan serves: the route's provider name and upstream model id. */
export interface AdvisorWorkerRoute {
  providerName?: string;
  modelId: string;
}

const normalizeModelRef = (value: string): string => value.trim().toLowerCase();

/**
 * Whether an Advisor model reference names the routed worker model.
 *
 * A whole-string match against the worker model id counts (a bare id, or an upstream id that
 * itself contains a slash). A `provider/model` reference also counts when its prefix equals
 * the route provider name and the remainder equals the model id. Comparison is trimmed and
 * case-insensitive. Aliases, combos and account-qualified native references are not resolved,
 * so they only match when they literally name the worker; anything else is treated as a
 * different model and is consulted as before.
 */
export function advisorModelMatchesWorker(ref: string, worker: AdvisorWorkerRoute): boolean {
  const advisor = normalizeModelRef(ref);
  const modelId = normalizeModelRef(worker.modelId);
  if (advisor === "" || modelId === "") return false;
  if (advisor === modelId) return true;
  const provider = normalizeModelRef(worker.providerName ?? "");
  const slash = advisor.indexOf("/");
  if (provider === "" || slash <= 0) return false;
  return advisor.slice(0, slash) === provider && advisor.slice(slash + 1) === modelId;
}

/**
 * The model a consultation for this worker should use: the primary model, or the secondary
 * model when the primary names the worker itself. Null when both name the worker (or no
 * usable secondary exists), meaning the Advisor is skipped for this request. `isWorkerModel`
 * defaults to the literal comparison; the runtime adds router-resolved destination matching.
 */
export function resolveEffectiveAdvisorModel(
  settings: AdvisorSettings,
  worker: AdvisorWorkerRoute,
  isWorkerModel: (ref: string) => boolean = ref => advisorModelMatchesWorker(ref, worker),
): string | null {
  const primary = settings.model.trim();
  if (primary === "") return null;
  if (!isWorkerModel(primary)) return primary;
  const fallback = settings.fallbackModel.trim();
  if (fallback === "" || isWorkerModel(fallback)) return null;
  return fallback;
}
