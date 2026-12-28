/**
 * GET / PUT /api/advisor/settings — the advisor sidecar's management surface.
 *
 * GET answers the RESOLVED settings (defaults applied, sources marked) plus availability, so the
 * GUI/CLI show real runtime state rather than stored fields. PUT is a strict partial patch:
 * unknown keys and wrong types are refused, values are validated against the same resolver the
 * runtime reads, and the patch persists through the locked config writer with the snapshot-
 * restore discipline used by PATCH /api/protocols/settings — a refused or failed write never
 * leaves the live config serving a state the file does not hold.
 */
import { isConfigWriteRefusal } from "../../config/write-refusal";
import { activateAdvisor } from "../../lib/advisor-activation";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { ConfigNewerVersionError } from "../../config/newer-version";
import { getConfigDir, getConfigPath, withConfigDirHardeningSettled } from "../../config/paths";
import { readConfigDiagnostics } from "../../config/diagnostics";
import { adoptPersistedAdvisor, armDetachedConfigBaseline } from "../../config/live-reconcile";
import {
  ADVISOR_CONTEXT_SHARING_CONSENT_VERSION,
  ADVISOR_EFFORTS,
  advisorContextSharingBlocked,
  advisorRunnable,
  isCurrentAdvisorContextSharingConsent,
  isValidAdvisorEffort,
  isValidAdvisorPolicy,
  isValidAdvisorContextMode,
  isValidAdvisorTaskLimit,
  normalizeAdvisorMcpClients,
  isAdvisorMcpClientId,
  resolveAdvisorSettings,
  type AdvisorEffort,
  type AdvisorMcpClientId,
  type AdvisorPolicy,
  type AdvisorContextMode,
} from "../../advisor/settings";
import { advisorActivityStore } from "../../advisor/activity";
import {
  listAdvisorMcpClientStatuses,
  syncAdvisorMcpClients,
  type AdvisorMcpSyncResult,
} from "../../advisor/client-mcp";
import { runExternalAdvisorConsult } from "../../advisor/external-consult";

const INVALID_BODY = Symbol("invalid-body");

interface AdvisorPatch {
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

type Rec = Record<string, unknown>;
function isRec(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Strict: unknown keys and wrong types are refused; messages name the field, never the value. */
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

function advisorInfo(config: ManagementContext["config"], mcpSync?: AdvisorMcpSyncResult): Record<string, unknown> {
  const settings = resolveAdvisorSettings(config);
  const warning = settings.enabled && settings.model.trim() === ""
    ? "advisor_enabled_without_model"
    : advisorContextSharingBlocked(settings)
      ? "advisor_context_sharing_consent_required"
      : undefined;
  return {
    settings,
    runnable: advisorRunnable(settings),
    mcpClients: mcpSync?.statuses ?? listAdvisorMcpClientStatuses(config),
    ...(mcpSync ? {
      mcpSync: {
        mounted: mcpSync.mounted,
        unmounted: mcpSync.unmounted,
        errors: mcpSync.errors,
      },
    } : {}),
    // Enabled without a model cannot consult. Enabled with a model but without current
    // consent must not send task context; the warning names that block.
    ...(warning ? { warning } : {}),
  };
}

function applyPatchInMemory(config: ManagementContext["config"], patch: AdvisorPatch): void {
  if (patch.reset) {
    delete config.advisor;
    return;
  }
  const current: Rec = isRec(config.advisor) ? { ...config.advisor } : {};
  if (patch.enabled !== undefined) current.enabled = patch.enabled;
  if (patch.model !== undefined) current.model = patch.model;
  if (patch.fallbackModel === "") delete current.fallbackModel;
  else if (patch.fallbackModel !== undefined) current.fallbackModel = patch.fallbackModel;
  if (patch.effort !== undefined) current.effort = patch.effort;
  if (patch.policy !== undefined) current.policy = patch.policy;
  if (patch.contextMode !== undefined) current.contextMode = patch.contextMode;
  if (patch.timeoutMs !== undefined) current.timeoutMs = patch.timeoutMs;
  if (patch.maxConsultationsPerTask !== undefined) current.maxConsultationsPerTask = patch.maxConsultationsPerTask;
  if (patch.contextSharingConsent === null) delete current.contextSharingConsent;
  else if (patch.contextSharingConsent !== undefined) current.contextSharingConsent = patch.contextSharingConsent;
  if (patch.autoMountMcp !== undefined) current.autoMountMcp = patch.autoMountMcp;
  if (patch.mcpClients === null) delete current.mcpClients;
  else if (patch.mcpClients !== undefined) current.mcpClients = patch.mcpClients;
  config.advisor = current as ManagementContext["config"]["advisor"];
}

function isConfigLockContention(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ((error as { code?: unknown }).code !== "CONFIG_MUTATION_LOCK_UNAVAILABLE") return false;
  return (error as { cause?: { code?: unknown } }).cause?.code === "SQLITE_BUSY";
}

export async function handleAdvisorRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { url, req, config } = ctx;
  if (url.pathname === "/api/advisor/activity" && req.method === "GET") {
    return jsonResponse({ entries: advisorActivityStore(config).snapshot(), retention: "process", limit: 100 }, 200, req, config);
  }
  if (url.pathname === "/api/advisor/consult" && req.method === "POST") {
    return postAdvisorConsult(ctx);
  }
  if (url.pathname !== "/api/advisor/settings") return null;

  if (req.method === "GET") return jsonResponse(advisorInfo(config), 200, req, config);
  if (req.method === "PUT") return putAdvisorSettings(ctx);
  return null;
}

async function postAdvisorConsult(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  const body = await readManagementJsonBodyOr(req, INVALID_BODY);
  if (body === INVALID_BODY) {
    return jsonResponse({ ok: false, error: { code: "invalid_json", message: "body must be valid JSON" } }, 400, req, config);
  }
  const result = await runExternalAdvisorConsult(config, body);
  return jsonResponse(result.body, result.status, req, config);
}

async function putAdvisorSettings(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;

  const body = await readManagementJsonBodyOr(req, INVALID_BODY);
  const parsed = body === INVALID_BODY
    ? { ok: false as const, code: "invalid_json", message: "body must be valid JSON" }
    : parseAdvisorSettingsPatch(body);
  if (!parsed.ok) return jsonResponse({ error: { code: parsed.code, message: parsed.message } }, 400, req, config);

  // Resolve the writer BEFORE touching the live config: a resolution failure must leave the
  // in-memory config exactly as it was, not rely on the snapshot restore below.
  // `deps.` first: route tests with an in-memory fixture must never write the real config.
  const persist = ctx.deps.saveConfigPreservingClaudeCode
    ?? (await import("../../config")).saveConfigPreservingClaudeCode;
  let published = false;
  try {
    return await withConfigDirHardeningSettled(getConfigDir(), () => {
      const disk = ctx.deps.saveConfigPreservingClaudeCode ? undefined : readConfigDiagnostics();
      if (disk?.newerVersion) throw new ConfigNewerVersionError(disk.newerVersion, getConfigPath());
      if (disk?.source === "fallback" || disk?.error) throw new Error("config_unavailable");
      const candidate = disk?.source === "file" ? disk.config : config;
      // This fresh authority owns no live socket. Arm the same object passed to the
      // saver so even new disk-only fields reconcile against its admitted read.
      if (candidate !== config) armDetachedConfigBaseline(candidate);
      const snapshot = isRec(config.advisor) ? { ...config.advisor } : undefined;
      applyPatchInMemory(candidate, parsed.patch);
      try { persist(candidate); }
      catch (error) {
        // Keep the rollback in the same synchronous phase as the live edit and save.
        if (snapshot === undefined) delete config.advisor;
        else config.advisor = snapshot as ManagementContext["config"]["advisor"];
        throw error;
      }
      published = true;
      adoptPersistedAdvisor(config, candidate.advisor);
      activateAdvisor(config);
      const mcpSync = ctx.deps.saveConfigPreservingClaudeCode ? undefined : syncAdvisorMcpClients(config);
      return jsonResponse(advisorInfo(config, mcpSync), 200, req, config);
    });
  } catch (error) {
    if (published || isConfigWriteRefusal(error)) throw error;
    return isConfigLockContention(error)
      ? jsonResponse({ error: { code: "config_busy", message: "Another process is saving the configuration. Try again in a moment." } }, 409, req, config)
      : jsonResponse({ error: { code: "write_failed", message: "The configuration could not be saved." } }, 500, req, config);
  }
}
