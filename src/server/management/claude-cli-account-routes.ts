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
  ClaudeProfileChangingError,
  ClaudeProfilePinnedError,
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
import { computeCanonicalClaudeIdentityKey, isClaudeProfileCurrent } from "../../adapters/claude-cli/profile-identity";
import { ClaudeProfileInUseError } from "../../adapters/claude-cli/profile-leases";
import { getConfigDir } from "../../config/paths";
import { emailMaskingEnabled, projectEmailsInText } from "../../lib/privacy";
import { currentClaudeIdentityKey } from "../../adapters/claude-cli/usage-admission";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import {
  claudeProfileUsageStatePath,
  clearClaudeProfileUsageSnapshot,
  type ClaudeProfileUsageObservation,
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

/**
 * The account signed in to each profile whose files do not name it, as with a macOS Keychain sign-in.
 * Read only for a profile with a saved reading or cooldown, which may belong to an earlier account.
 */
async function signedInAccountKeys(deps: ClaudeCliAccountRoutesDeps): Promise<Map<string, string>> {
  const quotaMap = readClaudeCliProfileQuotaMap({ statePath: deps.profileStatePath });
  const keys = new Map<string, string>();
  await Promise.all(listClaudeCliProfiles(deps.storeOptions).map(async profile => {
    if (profile.accountKey) return;
    const health = getClaudeProfileRuntimeHealth(profile.name, Date.now(), deps.profileStatePath);
    if (!quotaMap[profile.name] && !health.cooldownUntil && !health.authUnavailableUntil) return;
    const key = await currentClaudeIdentityKey(true, profile);
    if (key) keys.set(profile.authority, key);
  }));
  return keys;
}

/** What a check found, such as a missing sign-in, when there was no account to read usage for. */
function signInProblem(
  name: string,
  recorded: ClaudeProfileUsageObservation | undefined,
): Pick<ClaudeProfileUsageObservation, "status" | "detail" | "checkedAt"> | undefined {
  if (!recorded || recorded.status === "ok" || recorded.status === "quota_exhausted") return undefined;
  if (recorded.identity !== computeCanonicalClaudeIdentityKey(`profile:${name}`)) return undefined;
  return { status: recorded.status, detail: recorded.detail, checkedAt: recorded.checkedAt };
}

/**
 * The fields of an account or probe row that can repeat its login address, following
 * `privacy.maskEmails`. Anthropic names a personal organization after the address.
 */
function projectAddresses<T extends { identity?: ClaudeCliAccountProfile["identity"]; displayLabel?: string; label?: string; detail?: string }>(
  ctx: ManagementContext,
  row: T,
): T {
  const mask = emailMaskingEnabled(ctx.config);
  const text = (value: string | undefined) => value === undefined ? undefined : projectEmailsInText(value, mask, row.identity?.email);
  return {
    ...row,
    ...(row.identity ? { identity: { ...row.identity, email: text(row.identity.email), organizationName: text(row.identity.organizationName) } } : {}),
    ...(row.displayLabel === undefined ? {} : { displayLabel: text(row.displayLabel) }),
    ...(row.label === undefined ? {} : { label: text(row.label) }),
    ...(row.detail === undefined ? {} : { detail: text(row.detail) }),
  };
}

async function accountsPayload(
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps,
): Promise<Record<string, unknown>> {
  const accountKeys = await signedInAccountKeys(deps);
  const configDir = deps.storeOptions?.configDir ?? getConfigDir();
  const settings = readClaudeCliSettings(configDir);
  const profiles = listClaudeCliProfiles(deps.storeOptions);
  const quotaMap = readClaudeCliProfileQuotaMap({ statePath: deps.profileStatePath });
  const canOpenTerminal = process.platform === "darwin" && ctx.principal === "gui-session";
  const now = Date.now();

  const accounts = profiles.map(profile => {
    // Usage is shown only for the account it was read from, so none is shown without a readable sign-in.
    const accountKey = profile.accountKey ?? accountKeys.get(profile.authority);
    const recorded = quotaMap[profile.name];
    const obs = accountKey && recorded?.identity === accountKey ? recorded : undefined;
    const problem = obs ?? (accountKey ? undefined : signInProblem(profile.name, recorded));
    const health = getClaudeProfileRuntimeHealth(profile.name, now, deps.profileStatePath, undefined, accountKey);
    return projectAddresses(ctx, {
      name: profile.name,
      isDefault: profile.isDefault,
      ...(profile.configDir ? { configDir: profile.configDir } : {}),
      ...(profile.label ? { label: profile.label } : {}),
      displayLabel: profile.displayLabel,
      identity: profile.identity,
      hasLocalCredentials: profile.hasLocalCredentials,
      selected: settings.selected === profile.name,
      status: problem?.status ?? (profile.hasLocalCredentials ? "ok" : "unknown"),
      ...(obs?.quota ? { quota: obs.quota } : {}),
      ...(problem?.checkedAt !== undefined ? { checkedAt: problem.checkedAt } : {}),
      ...(obs?.refusalUntil !== undefined ? { refusalUntil: obs.refusalUntil } : {}),
      ...(problem?.detail ? { detail: problem.detail } : {}),
      ...(health.cooldownUntil !== undefined ? { cooldownUntil: health.cooldownUntil } : {}),
      ...(health.authUnavailableUntil !== undefined ? { authUnavailableUntil: health.authUnavailableUntil } : {}),
    });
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
      clearClaudeProfileHealth(profile.name, result.identityKey);
    }
    probed.push(result);
  }
  return { status: 200, probed };
}

/** The 409 answer for an account that cannot be changed in its present state. */
function accountConflict(err: unknown): Response {
  const error = err instanceof ClaudeProfileInUseError || err instanceof ClaudeProfileChangingError ? "profile_in_use"
    : err instanceof ClaudeProfilePinnedError ? "profile_pinned"
    : err instanceof ClaudeKeychainRemovalError ? "keychain_cleanup_failed"
    : undefined;
  if (!error) throw err;
  return jsonResponse({ error, message: (err as Error).message }, 409);
}

async function applySettings(
  body: Record<string, unknown>,
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps,
): Promise<Response> {
  const { error, patch } = parseSettingsPatch(body);
  if (error) return jsonResponse({ error }, 400);
  try {
    updateClaudeCliSettings(patch, deps.storeOptions?.configDir ?? getConfigDir());
  } catch (err) {
    return accountConflict(err);
  }
  return jsonResponse(await accountsPayload(ctx, deps));
}

async function removeAccount(
  name: string,
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps,
): Promise<Response> {
  try {
    await removeClaudeCliProfile(name, deps.storeOptions);
  } catch (err) {
    return accountConflict(err);
  }
  clearClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(deps.profileStatePath), name);
  forgetClaudeProfile(name);
  return jsonResponse(await accountsPayload(ctx, deps));
}

export async function handleClaudeCliAccounts(
  ctx: ManagementContext,
  deps: ClaudeCliAccountRoutesDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }

  const pathname = ctx.url.pathname;

  if (pathname === "/api/claude-cli/accounts/settings" && ctx.req.method === "PUT") {
    const body = await readManagementJsonBodyOr(ctx.req, null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    return applySettings(body as Record<string, unknown>, ctx, deps);
  }

  if (pathname === "/api/claude-cli/accounts/refresh-quota" && ctx.req.method === "POST") {
    const body = await readManagementJsonBodyOr(ctx.req, {});
    const targetName = body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).name === "string"
      ? ((body as Record<string, unknown>).name as string)
      : undefined;
    const refreshed = await runRefreshQuota(targetName, deps);
    if (refreshed.status === 404) return jsonResponse({ error: refreshed.error }, 404);
    return jsonResponse({ probed: refreshed.probed.map(row => projectAddresses(ctx, row)), ...await accountsPayload(ctx, deps) });
  }

  if (pathname === "/api/claude-cli/accounts" && ctx.req.method === "GET") {
    return jsonResponse(await accountsPayload(ctx, deps));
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
        { created: projectAddresses(ctx, created), loginCommand, terminalOpened, ...await accountsPayload(ctx, deps) },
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
      try {
        selectClaudeCliProfile(name, deps.storeOptions);
      } catch (err) {
        return accountConflict(err);
      }
      return jsonResponse(await accountsPayload(ctx, deps));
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
      return jsonResponse({ probed: refreshed.probed.map(row => projectAddresses(ctx, row)), ...await accountsPayload(ctx, deps) });
    }

    if (action === "settings") return applySettings(rec, ctx, deps);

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
