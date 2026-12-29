/**
 * Management API routes for the standalone `Codex (App Server)` (`codex-app-server`) provider.
 *
 * - `GET  /api/codex-app-server/accounts` — fast disk-only listing of isolated named profiles
 *   with D18 optional display labels and observed `account/read` email/planType metadata.
 * - `POST /api/codex-app-server/accounts` — create, select (`use`), label (D18), or remove
 *   isolated named profiles while strictly enforcing the D8 SIWC no-account-rotation guard.
 *   `add` also answers `created` with the sign-in command for the new profile.
 * - `GET  /api/codex-app-server/quota`    — 0-turn `account/read` + `account/rateLimits/read`
 *   probe for a single explicitly selected profile, persisting real email/planType metadata.
 */
import {
  CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
  ensureCodexAppServerProfile,
  evaluateSiwcRotationPolicy,
  getCodexAppServerProfile,
  getSelectedCodexAppServerProfile,
  listCodexAppServerProfiles,
  probeCodexAppServerUsage,
  readCodexAppServerExecutable,
  readCodexAppServerProfileIdentity,
  readCodexAppServerProfileMetadata,
  recordCodexAppServerProfileAccountInfo,
  removeCodexAppServerProfile,
  resolveCodexAppServerBinary,
  resolveProfilesRoot,
  selectCodexAppServerProfile,
  setCodexAppServerProfileLabel,
  validCodexAppServerProfileName,
  type CodexAppServerSelectionMode,
  type CodexAppServerSelectionTrigger,
  type CodexAppServerUsageResult,
  type ProbeCodexAppServerUsageOptions,
} from "../../adapters/codex-app-server/index";
import { ProfileLabelError, normalizeOptionalProfileLabel } from "../../adapters/acp-core/index";
import { getConfigDir } from "../../config/paths";
import { commandWithEnv } from "../../lib/env-command";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import { emailMaskingEnabled, projectEmail } from "../../lib/privacy";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

export interface CodexAppServerRouteDeps {
  configDir?: string;
  profilesRoot?: string;
  resolveBinary?: () => string | undefined;
  probeUsage?: (options: ProbeCodexAppServerUsageOptions) => Promise<CodexAppServerUsageResult>;
}

const SELECTION_MODES = new Set<CodexAppServerSelectionMode>([
  "manual",
  "auto_rotate",
  "pool_failover",
  "round_robin",
  "least_used",
]);

const SELECTION_TRIGGERS = new Set<CodexAppServerSelectionTrigger>([
  "user_selected",
  "quota_exhausted",
  "rate_limit",
  "error_failover",
]);

function isLocalManagementCaller(ctx: ManagementContext): boolean {
  const local = ctx.trustedLoopbackIngress
    && !hasDesktopForwardingHeaders(ctx.req)
    && desktopGuiOrigin(ctx.config, ctx.url.origin) === ctx.url.origin;
  return local && (ctx.principal === "gui-session" || ctx.principal === "admin-token");
}

function projectProfileList(ctx: ManagementContext, configDir: string, profilesRoot: string, binaryAvailable: boolean) {
  const maskEmails = emailMaskingEnabled(ctx.config);
  const meta = readCodexAppServerProfileMetadata({ configDir });
  let profiles: ReturnType<typeof listCodexAppServerProfiles> = [];
  try {
    profiles = listCodexAppServerProfiles({ configDir, profilesRoot });
  } catch {
    profiles = [];
  }
  let selected: string | null = null;
  try {
    selected = getSelectedCodexAppServerProfile({ configDir }) ?? null;
  } catch {
    selected = null;
  }
  return {
    profiles: profiles.map(profile => {
      const m = meta[profile.name];
      const showSiwcIdentity = profile.authKind === "siwc";
      return {
        name: profile.name,
        label: m?.label ?? null,
        authKind: profile.authKind,
        email: showSiwcIdentity && m?.email ? projectEmail(m.email, maskEmails) : null,
        planType: showSiwcIdentity ? (m?.planType ?? null) : null,
        emailObservedAtMs: showSiwcIdentity ? (m?.emailObservedAtMs ?? null) : null,
      };
    }),
    selected,
    selectionMode: "manual" as const,
    siwcRotationBlocked: true as const,
    binaryAvailable,
  };
}

function parseSelectionMode(value: unknown): CodexAppServerSelectionMode {
  if (typeof value === "string" && SELECTION_MODES.has(value as CodexAppServerSelectionMode)) {
    return value as CodexAppServerSelectionMode;
  }
  return value === undefined ? "manual" : "auto_rotate";
}

function parseSelectionTrigger(value: unknown): CodexAppServerSelectionTrigger | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && SELECTION_TRIGGERS.has(value as CodexAppServerSelectionTrigger)) {
    return value as CodexAppServerSelectionTrigger;
  }
  return "error_failover";
}

export async function handleCodexAppServerAccounts(
  ctx: ManagementContext,
  deps: CodexAppServerRouteDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }
  const configDir = deps.configDir ?? getConfigDir();
  const profilesRoot = deps.profilesRoot ?? resolveProfilesRoot(configDir);
  const resolveBinary = deps.resolveBinary ?? (() => resolveCodexAppServerBinary());
  const binary = resolveBinary();
  const binaryAvailable = Boolean(binary && readCodexAppServerExecutable(binary));

  if (ctx.req.method === "GET") {
    return jsonResponse(projectProfileList(ctx, configDir, profilesRoot, binaryAvailable));
  }
  if (ctx.req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const body = await readManagementJsonBodyOr(ctx.req, null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const rec = body as Record<string, unknown>;
  const action = typeof rec.action === "string" ? rec.action : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";

  // Enforce D8 SIWC no-account-rotation guard unconditionally before any selection/dispatch action.
  const selectionMode = parseSelectionMode(rec.selectionMode);
  const triggeredBy = parseSelectionTrigger(rec.triggeredBy);
  const candidateProfiles = Array.isArray(rec.candidateProfiles)
    ? rec.candidateProfiles.filter((item): item is string => typeof item === "string")
    : undefined;
  const allowOpenAiCodexPoolFallback = rec.allowOpenAiCodexPoolFallback === true;

  if (
    action === "rotate"
    || action === "failover"
    || selectionMode !== "manual"
    || (triggeredBy !== undefined && triggeredBy !== "user_selected")
    || (candidateProfiles !== undefined && candidateProfiles.length > 1)
    || allowOpenAiCodexPoolFallback
  ) {
    const verdict = evaluateSiwcRotationPolicy({
      authKind: "siwc",
      selectionMode: action === "rotate" ? "auto_rotate" : action === "failover" ? "pool_failover" : selectionMode,
      profileName: name || undefined,
      candidateProfiles,
      triggeredBy,
      allowOpenAiCodexPoolFallback,
    });
    if (!verdict.allowed) {
      return jsonResponse({ error: verdict.message, code: verdict.code, retryable: false }, verdict.status);
    }
    return jsonResponse({
      error: "Automatic account rotation and pool failover are disabled for Codex (App Server) SIWC profiles.",
      code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
      retryable: false,
    }, 403);
  }

  if (!validCodexAppServerProfileName(name)) {
    return jsonResponse({ error: "invalid_profile_name" }, 400);
  }

  if (action === "add") {
    let codexHome: string;
    try {
      if ("label" in rec && rec.label !== undefined) {
        // Validate D18 label before creating the profile directory so invalid input leaves no orphan.
        normalizeOptionalProfileLabel(rec.label);
      }
      const existing = listCodexAppServerProfiles({ configDir, profilesRoot });
      if (existing.some(p => p.name === name)) {
        return jsonResponse({ error: "profile_exists" }, 409);
      }
      ({ codexHome } = await ensureCodexAppServerProfile(name, { configDir, profilesRoot }));
      if ("label" in rec && rec.label !== undefined) {
        setCodexAppServerProfileLabel(name, rec.label, { configDir, profilesRoot });
      }
    } catch (error) {
      if (error instanceof ProfileLabelError) {
        return jsonResponse({ error: error.message, code: "invalid_label" }, 400);
      }
      return jsonResponse({ error: "profile_create_failed" }, 400);
    }
    return jsonResponse({
      created: { name, signInCommand: commandWithEnv("CODEX_HOME", codexHome, "codex login") },
      ...projectProfileList(ctx, configDir, profilesRoot, binaryAvailable),
    }, 201);
  }

  if (action === "use") {
    let profile;
    try {
      profile = getCodexAppServerProfile(name, { configDir, profilesRoot });
    } catch {
      return jsonResponse({ error: "unknown_profile" }, 404);
    }
    const verdict = evaluateSiwcRotationPolicy({
      authKind: profile.authKind,
      selectionMode: "manual",
      profileName: profile.name,
      triggeredBy: "user_selected",
      allowOpenAiCodexPoolFallback: false,
    });
    if (!verdict.allowed) {
      return jsonResponse({ error: verdict.message, code: verdict.code, retryable: false }, verdict.status);
    }
    selectCodexAppServerProfile(profile.name, { configDir, profilesRoot });
    return jsonResponse(projectProfileList(ctx, configDir, profilesRoot, binaryAvailable));
  }

  if (action === "label") {
    try {
      getCodexAppServerProfile(name, { configDir, profilesRoot });
    } catch {
      return jsonResponse({ error: "unknown_profile" }, 404);
    }
    try {
      setCodexAppServerProfileLabel(name, rec.label, { configDir, profilesRoot });
    } catch (error) {
      if (error instanceof ProfileLabelError) {
        return jsonResponse({ error: error.message, code: "invalid_label" }, 400);
      }
      return jsonResponse({ error: "invalid_label" }, 400);
    }
    return jsonResponse(projectProfileList(ctx, configDir, profilesRoot, binaryAvailable));
  }

  if (action === "remove") {
    try {
      removeCodexAppServerProfile(name, { configDir, profilesRoot });
    } catch {
      return jsonResponse({ error: "profile_remove_failed" }, 400);
    }
    return jsonResponse(projectProfileList(ctx, configDir, profilesRoot, binaryAvailable));
  }

  return jsonResponse({ error: "invalid_request" }, 400);
}

export async function handleCodexAppServerQuota(
  ctx: ManagementContext,
  deps: CodexAppServerRouteDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }
  if (ctx.req.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const configDir = deps.configDir ?? getConfigDir();
  const profilesRoot = deps.profilesRoot ?? resolveProfilesRoot(configDir);
  const requestedMode = ctx.url.searchParams.get("selectionMode");
  const requestedRotate = ctx.url.searchParams.get("rotate");
  if ((requestedMode && requestedMode !== "manual") || requestedRotate === "1" || requestedRotate === "true") {
    const verdict = evaluateSiwcRotationPolicy({
      authKind: "siwc",
      selectionMode: requestedMode ? parseSelectionMode(requestedMode) : "auto_rotate",
      profileName: ctx.url.searchParams.get("profile") ?? undefined,
    });
    return jsonResponse({
      error: verdict.allowed ? "SIWC rotation blocked" : verdict.message,
      code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
      retryable: false,
    }, 403);
  }

  const queryProfile = ctx.url.searchParams.get("profile")?.trim();
  let selectedProfile: string | undefined;
  try {
    selectedProfile = queryProfile || getSelectedCodexAppServerProfile({ configDir });
  } catch {
    selectedProfile = undefined;
  }

  let profile;
  if (selectedProfile && validCodexAppServerProfileName(selectedProfile)) {
    try {
      profile = getCodexAppServerProfile(selectedProfile, { configDir, profilesRoot });
    } catch {
      return jsonResponse({ error: "unknown_profile" }, 404);
    }
  }

  const verdict = evaluateSiwcRotationPolicy({
    authKind: profile?.authKind ?? "unknown",
    selectionMode: "manual",
    profileName: selectedProfile,
    triggeredBy: "user_selected",
    allowOpenAiCodexPoolFallback: false,
  });
  if (!verdict.allowed) {
    return jsonResponse({ error: verdict.message, code: verdict.code, retryable: false }, verdict.status);
  }
  if (!profile) {
    return jsonResponse({ error: "unknown_profile" }, 404);
  }

  const expectedIdentity = readCodexAppServerProfileIdentity(profile.codexHome);
  const probe = deps.probeUsage ?? probeCodexAppServerUsage;
  const result = await probe({
    profile,
    provider: ctx.config.providers["codex-app-server"],
    configDir,
    signal: ctx.req.signal,
  });

  const effectiveAuthKind = result.authKind ?? profile.authKind;
  if (effectiveAuthKind === "api_key" || effectiveAuthKind === "none" || result.status === "needs_login") {
    recordCodexAppServerProfileAccountInfo(
      profile.name,
      { clearIdentity: true, expectedIdentity },
      { configDir },
    );
  } else if (result.email || result.planType) {
    recordCodexAppServerProfileAccountInfo(
      profile.name,
      { email: result.email, planType: result.planType, observedAtMs: result.updatedAt, expectedIdentity },
      { configDir },
    );
  }

  const meta = readCodexAppServerProfileMetadata({ configDir })[profile.name];
  const maskEmails = emailMaskingEnabled(ctx.config);
  const showSiwcIdentity = effectiveAuthKind === "siwc";
  const email = showSiwcIdentity ? (result.email ?? meta?.email) : undefined;

  return jsonResponse({
    provider: "codex-app-server",
    profile: profile.name,
    label: meta?.label ?? null,
    authKind: effectiveAuthKind,
    status: result.status,
    email: email ? projectEmail(email, maskEmails) : null,
    planType: showSiwcIdentity ? (result.planType ?? meta?.planType ?? null) : null,
    fiveHour: result.fiveHour ?? null,
    weekly: result.weekly ?? null,
    monthly: result.monthly ?? null,
    credits: result.credits ?? null,
    quota: result.quota,
    failureCode: result.failureCode ?? null,
    updatedAt: result.updatedAt,
  });
}

export async function handleCodexAppServerRoutes(
  ctx: ManagementContext,
  deps: CodexAppServerRouteDeps = {},
): Promise<Response | null> {
  if (ctx.url.pathname === "/api/codex-app-server/accounts" && (ctx.req.method === "GET" || ctx.req.method === "POST")) {
    return handleCodexAppServerAccounts(ctx, deps);
  }
  if (ctx.url.pathname === "/api/codex-app-server/quota" && ctx.req.method === "GET") {
    return handleCodexAppServerQuota(ctx, deps);
  }
  return null;
}
