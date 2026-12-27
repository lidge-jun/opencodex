/**
 * Management API routes for `Claude Code (SDK)` (`claude-cli`) multi-account profiles,
 * 0-turn quota refresh, pool strategy, auto-quota-probe toggle, and delegation opt-out.
 *
 * Lazy-loaded from `src/server/management-api.ts` on `/api/claude-cli/accounts` so unrelated
 * management requests never pull adapter or child-process modules onto the hot path.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_CLAUDE_CLI_PROFILE_NAME,
  VALID_CLAUDE_CLI_DELEGATION_MODES,
  VALID_CLAUDE_CLI_STRATEGIES,
  createClaudeCliProfile,
  listClaudeCliProfiles,
  readClaudeCliSettings,
  removeClaudeCliProfile,
  resolveClaudeCliProfile,
  selectClaudeCliProfile,
  updateClaudeCliSettings,
  validClaudeCliProfileName,
  type ClaudeCliAccountProfile,
  type ClaudeCliDelegationMode,
  type ClaudeCliPoolStrategy,
  type ClaudeCliProfileStoreOptions,
} from "../../adapters/claude-cli/account-profiles";
import {
  clearClaudeProfileHealth,
  forgetClaudeProfile,
  getClaudeProfileRuntimeHealth,
} from "../../adapters/claude-cli/account-pool";
import { findClaudeCliBinary } from "../../adapters/claude-cli/adapter";
import { isClaudeCliDelegationOpen, readClaudeDelegationEnvState } from "../../adapters/claude-cli/delegation";
import {
  probeClaudeProfileQuota,
  type ClaudeProfileProbeDeps,
  type ClaudeProfileProbeResult,
} from "../../adapters/claude-cli/quota-probe";
import { claudeLoginCommand } from "../../adapters/claude-cli/login-command";
import { ClaudeKeychainRemovalError } from "../../adapters/claude-cli/named-keychain";
import { isClaudeProfileCurrent } from "../../adapters/claude-cli/profile-identity";
import { ClaudeProfileInUseError } from "../../adapters/claude-cli/profile-leases";
import { getConfigDir } from "../../config/paths";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import {
  claudeProfileUsageStatePath,
  clearClaudeProfileUsageSnapshot,
} from "../../providers/claude-cli-usage-state";
import { readClaudeCliProfileQuotaMap } from "../../providers/quota/claude-cli";
import { shellQuote } from "../../service/definition";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

export interface ClaudeCliAccountRoutesDeps {
  storeOptions?: ClaudeCliProfileStoreOptions;
  profileStatePath?: string;
  probeDeps?: ClaudeProfileProbeDeps;
  openLoginTerminal?: (profile: ClaudeCliAccountProfile) => Promise<void>;
  probeProfile?: (profile: ClaudeCliAccountProfile, deps?: ClaudeProfileProbeDeps) => Promise<ClaudeProfileProbeResult>;
}

/** Open a short-lived private Terminal script so the user signs in directly via `claude`. */
async function openClaudeLoginTerminal(profile: ClaudeCliAccountProfile): Promise<void> {
  const binary = findClaudeCliBinary("claude");
  if (!binary) throw new Error("claude CLI unavailable");
  const dir = await mkdtemp(join(tmpdir(), "ocx-claude-login-"));
  const file = join(dir, "ClaudeCodeLogin.command");
  try {
    const envArgs = ["/usr/bin/env", `HOME=${homedir()}`];
    if (!profile.isDefault && profile.configDir) {
      envArgs.push(`CLAUDE_CONFIG_DIR=${profile.configDir}`);
    }
    const script = [
      "#!/bin/sh",
      "/bin/rm -f " + shellQuote(file),
      "/bin/rmdir " + shellQuote(dir),
      "exec " + [...envArgs, binary].map(shellQuote).join(" "),
      "",
    ].join("\n");
    await writeFile(file, script, { flag: "wx", mode: 0o700 });
    await promisify(execFile)("/usr/bin/open", ["-b", "com.apple.Terminal", file], { timeout: 10_000 });
  } catch (error) {
    await rm(dir, { force: true, recursive: true }).catch(() => {});
    throw error;
  }
}

function isLocalManagementCaller(ctx: ManagementContext): boolean {
  const local = ctx.trustedLoopbackIngress
    && !hasDesktopForwardingHeaders(ctx.req)
    && desktopGuiOrigin(ctx.config, ctx.url.origin) === ctx.url.origin;
  return local && (ctx.principal === "gui-session" || ctx.principal === "admin-token");
}

function buildAccountsPayload(
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps,
): Record<string, unknown> {
  const configDir = deps.storeOptions?.configDir ?? getConfigDir();
  const settings = readClaudeCliSettings(configDir);
  const profiles = listClaudeCliProfiles(deps.storeOptions);
  const quotaMap = readClaudeCliProfileQuotaMap({ statePath: deps.profileStatePath });
  const canOpenTerminal = process.platform === "darwin" && ctx.principal === "gui-session";
  const now = Date.now();

  const accounts = profiles.map(profile => {
    const obs = quotaMap[profile.name];
    const health = getClaudeProfileRuntimeHealth(profile.name, now, deps.profileStatePath, undefined, profile.accountKey);
    return {
      name: profile.name,
      isDefault: profile.isDefault,
      ...(profile.configDir ? { configDir: profile.configDir } : {}),
      ...(profile.label ? { label: profile.label } : {}),
      displayLabel: profile.displayLabel,
      identity: profile.identity,
      hasLocalCredentials: profile.hasLocalCredentials,
      selected: settings.selected === profile.name,
      status: obs?.status ?? (profile.hasLocalCredentials ? "ok" : "unknown"),
      ...(obs?.quota ? { quota: obs.quota } : {}),
      ...(obs?.checkedAt !== undefined ? { checkedAt: obs.checkedAt } : {}),
      ...(obs?.refusalUntil !== undefined ? { refusalUntil: obs.refusalUntil } : {}),
      ...(obs?.detail ? { detail: obs.detail } : {}),
      ...(health.cooldownUntil !== undefined ? { cooldownUntil: health.cooldownUntil } : {}),
      ...(health.authUnavailableUntil !== undefined ? { authUnavailableUntil: health.authUnavailableUntil } : {}),
    };
  });

  return {
    accounts,
    selected: settings.selected,
    strategy: settings.strategy,
    delegationMode: settings.delegationMode,
    delegationEffectiveOpen: isClaudeCliDelegationOpen(configDir),
    delegationEnvState: readClaudeDelegationEnvState(),
    autoQuotaProbe: settings.autoQuotaProbe,
    canOpenTerminal,
  };
}

function parseSettingsPatch(body: Record<string, unknown>): {
  error?: string;
  patch: {
    selected?: string;
    strategy?: ClaudeCliPoolStrategy;
    delegationMode?: ClaudeCliDelegationMode;
    autoQuotaProbe?: boolean;
    profileLabels?: Record<string, string | null>;
  };
} {
  const patch: {
    selected?: string;
    strategy?: ClaudeCliPoolStrategy;
    delegationMode?: ClaudeCliDelegationMode;
    autoQuotaProbe?: boolean;
    profileLabels?: Record<string, string | null>;
  } = {};

  if ("strategy" in body && body.strategy !== undefined) {
    if (typeof body.strategy !== "string" || !VALID_CLAUDE_CLI_STRATEGIES.has(body.strategy as ClaudeCliPoolStrategy)) {
      return { error: "invalid_strategy", patch };
    }
    patch.strategy = body.strategy as ClaudeCliPoolStrategy;
  }
  if ("delegationMode" in body && body.delegationMode !== undefined) {
    if (typeof body.delegationMode !== "string" || !VALID_CLAUDE_CLI_DELEGATION_MODES.has(body.delegationMode as ClaudeCliDelegationMode)) {
      return { error: "invalid_delegation_mode", patch };
    }
    patch.delegationMode = body.delegationMode as ClaudeCliDelegationMode;
  }
  if ("autoQuotaProbe" in body && body.autoQuotaProbe !== undefined) {
    if (typeof body.autoQuotaProbe !== "boolean") {
      return { error: "invalid_auto_quota_probe", patch };
    }
    patch.autoQuotaProbe = body.autoQuotaProbe;
  }
  if ("profileLabels" in body && body.profileLabels !== undefined) {
    if (!body.profileLabels || typeof body.profileLabels !== "object" || Array.isArray(body.profileLabels)) {
      return { error: "invalid_profile_labels", patch };
    }
    const labels: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(body.profileLabels as Record<string, unknown>)) {
      if (k !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(k)) {
        return { error: "invalid_profile_name", patch };
      }
      if (v !== null && typeof v !== "string") {
        return { error: "invalid_profile_labels", patch };
      }
      labels[k] = v;
    }
    patch.profileLabels = labels;
  }
  return { patch };
}

async function runRefreshQuota(
  targetName: string | undefined,
  deps: ClaudeCliAccountRoutesDeps,
): Promise<{ status: 200; probed: ClaudeProfileProbeResult[] } | { status: 404; error: string }> {
  const probeFn = deps.probeProfile ?? probeClaudeProfileQuota;
  const configDir = deps.storeOptions?.configDir ?? getConfigDir();
  const probeDeps: ClaudeProfileProbeDeps = {
    configDir,
    ...(deps.profileStatePath ? { profileStatePath: deps.profileStatePath } : {}),
    ...(deps.probeDeps ?? {}),
  };
  let targets: ClaudeCliAccountProfile[];
  if (targetName !== undefined && targetName.trim() !== "") {
    const profile = resolveClaudeCliProfile(targetName.trim(), deps.storeOptions);
    if (!profile) return { status: 404, error: "unknown_profile" };
    targets = [profile];
  } else {
    targets = listClaudeCliProfiles(deps.storeOptions);
  }
  const probed: ClaudeProfileProbeResult[] = [];
  for (const profile of targets) {
    const result = await probeFn(profile, probeDeps);
    if (result.status === "ok" && isClaudeProfileCurrent(profile)) {
      clearClaudeProfileHealth(profile.name);
    }
    probed.push(result);
  }
  return { status: 200, probed };
}

async function removeAccount(
  name: string,
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps,
): Promise<Response> {
  try {
    await removeClaudeCliProfile(name, deps.storeOptions);
  } catch (err) {
    const error = err instanceof ClaudeProfileInUseError
      ? "profile_in_use"
      : err instanceof ClaudeKeychainRemovalError ? "keychain_cleanup_failed" : undefined;
    if (!error) throw err;
    return jsonResponse({ error, message: (err as Error).message }, 409);
  }
  clearClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(deps.profileStatePath), name);
  forgetClaudeProfile(name);
  return jsonResponse(buildAccountsPayload(ctx, deps));
}

export async function handleClaudeCliAccounts(
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }

  const configDir = deps.storeOptions?.configDir ?? getConfigDir();
  const pathname = ctx.url.pathname;

  if (pathname === "/api/claude-cli/accounts/settings" && ctx.req.method === "PUT") {
    const body = await readManagementJsonBodyOr(ctx.req, null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    const { error, patch } = parseSettingsPatch(body as Record<string, unknown>);
    if (error) return jsonResponse({ error }, 400);
    updateClaudeCliSettings(patch, configDir);
    return jsonResponse(buildAccountsPayload(ctx, deps));
  }

  if (pathname === "/api/claude-cli/accounts/refresh-quota" && ctx.req.method === "POST") {
    const body = await readManagementJsonBodyOr(ctx.req, {});
    const targetName = body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).name === "string"
      ? ((body as Record<string, unknown>).name as string)
      : undefined;
    const refreshed = await runRefreshQuota(targetName, deps);
    if (refreshed.status === 404) return jsonResponse({ error: refreshed.error }, 404);
    return jsonResponse({ probed: refreshed.probed, ...buildAccountsPayload(ctx, deps) });
  }

  if (pathname === "/api/claude-cli/accounts" && ctx.req.method === "GET") {
    return jsonResponse(buildAccountsPayload(ctx, deps));
  }

  if (pathname === "/api/claude-cli/accounts" && ctx.req.method === "DELETE") {
    let name = ctx.url.searchParams.get("name")?.trim();
    if (!name) {
      const body = await readManagementJsonBodyOr(ctx.req, null);
      if (body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).name === "string") {
        name = ((body as Record<string, unknown>).name as string).trim();
      }
    }
    if (!name || !validClaudeCliProfileName(name)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    return removeAccount(name, ctx, deps);
  }

  if (pathname === "/api/claude-cli/accounts" && ctx.req.method === "POST") {
    const body = await readManagementJsonBodyOr(ctx.req, null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    const rec = body as Record<string, unknown>;
    const action = typeof rec.action === "string" ? rec.action.trim() : "";

    if (action === "add") {
      // Both `name` and `label` are optional.
      const name = typeof rec.name === "string" ? rec.name : undefined;
      const label = typeof rec.label === "string" ? rec.label : undefined;
      let created: ClaudeCliAccountProfile;
      try {
        created = await createClaudeCliProfile({ name, label }, deps.storeOptions);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to create Claude Code profile.";
        if (err instanceof ClaudeKeychainRemovalError) {
          return jsonResponse({ error: "keychain_cleanup_failed", message }, 409);
        }
        const status = /already exists/i.test(message) ? 409 : 400;
        return jsonResponse({ error: status === 409 ? "profile_exists" : "invalid_request", message }, status);
      }
      const canOpenTerminal = process.platform === "darwin" && ctx.principal === "gui-session";
      let terminalOpened = false;
      if (rec.openTerminal === true && canOpenTerminal) {
        try {
          await (deps.openLoginTerminal ?? openClaudeLoginTerminal)(created);
          terminalOpened = true;
        } catch {
          terminalOpened = false;
        }
      }
      const loginCommand = claudeLoginCommand(created.configDir);
      return jsonResponse(
        { created, loginCommand, terminalOpened, ...buildAccountsPayload(ctx, deps) },
        201,
      );
    }

    if (action === "select" || action === "use") {
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name || (name !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(name))) {
        return jsonResponse({ error: "invalid_request" }, 400);
      }
      if (!resolveClaudeCliProfile(name, deps.storeOptions)) {
        return jsonResponse({ error: "unknown_profile" }, 404);
      }
      selectClaudeCliProfile(name, deps.storeOptions);
      return jsonResponse(buildAccountsPayload(ctx, deps));
    }

    if (action === "delete" || action === "remove") {
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name || !validClaudeCliProfileName(name)) {
        return jsonResponse({ error: "invalid_request" }, 400);
      }
      return removeAccount(name, ctx, deps);
    }

    if (action === "refresh-quota") {
      const targetName = typeof rec.name === "string" ? rec.name : undefined;
      const refreshed = await runRefreshQuota(targetName, deps);
      if (refreshed.status === 404) return jsonResponse({ error: refreshed.error }, 404);
      return jsonResponse({ probed: refreshed.probed, ...buildAccountsPayload(ctx, deps) });
    }

    if (action === "settings") {
      const { error, patch } = parseSettingsPatch(rec);
      if (error) return jsonResponse({ error }, 400);
      updateClaudeCliSettings(patch, configDir);
      return jsonResponse(buildAccountsPayload(ctx, deps));
    }

    return jsonResponse({ error: "invalid_request" }, 400);
  }

  return jsonResponse({ error: "method_not_allowed" }, 405);
}

export async function handleClaudeCliAccountRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (
    ctx.url.pathname === "/api/claude-cli/accounts"
    && (ctx.req.method === "GET" || ctx.req.method === "POST" || ctx.req.method === "DELETE")
  ) {
    return handleClaudeCliAccounts(ctx);
  }
  if (ctx.url.pathname === "/api/claude-cli/accounts/settings" && ctx.req.method === "PUT") {
    return handleClaudeCliAccounts(ctx);
  }
  if (ctx.url.pathname === "/api/claude-cli/accounts/refresh-quota" && ctx.req.method === "POST") {
    return handleClaudeCliAccounts(ctx);
  }
  return null;
}
