/**
 * Lazy-loaded management API routes for `Mistral Vibe (ACP)` (`vibe-acp`):
 * - `GET /api/vibe-acp/accounts` — list isolated profiles with D18 labels, CLI-reported identities,
 *   sign-in markers, and live circuit-breaker state.
 * - `POST /api/vibe-acp/accounts` — add (with optional D18 blank label -> `account-2`, ...),
 *   select (`use`), rename (`label`), remove, or `clear-cooldown`.
 * - `GET /api/vibe-acp/settings` / `PUT /api/vibe-acp/settings` — read/update D7
 *   `restrictToLocalInteractive` opt-out, unified `poolStrategy` (`sticky-cache` | `round-robin` |
 *   `least-used` | `pinned`), and `pinnedProfile`.
 */
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import {
  clearVibeProfileCooldown,
  forgetVibeProfileRuntimeState,
  getVibeProfileCooldownUntil,
  isVibeProfileNeedsLogin,
  vibeSelectedProfile,
  noteVibePoolSelection,
} from "../../adapters/vibe-acp/pool";
import {
  VibeProfileError,
  createVibeProfile,
  listVibeProfileNames,
  readVibeProfilesMeta,
  removeVibeProfile,
  signedInVibeProfile,
  updateVibeProfileMeta,
  validVibeProfileName,
  vibeDisplayText,
  vibeProfileDisplayLabel,
  vibeProfileRoot,
  vibeProfileSignInCommand,
  vibeProfileStore,
} from "../../adapters/vibe-acp/profiles";
import {
  isValidVibePinnedProfile,
  readVibeAcpSettings,
  resolveVibeAcpDelegation,
  writeVibeAcpSettings,
} from "../../adapters/vibe-acp/settings";
import {
  collectProviderCircuitStates,
  deriveAccountCircuitState,
} from "../../providers/account-pool/unified-pool-contract";
import { emailMaskingEnabled } from "../../lib/privacy";
import { isAccountPoolStrategy } from "../../providers/account-pool/selector";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

function isLocalOperator(ctx: ManagementContext): boolean {
  const local = ctx.trustedLoopbackIngress
    && !hasDesktopForwardingHeaders(ctx.req)
    && desktopGuiOrigin(ctx.config, ctx.url.origin) === ctx.url.origin;
  return local && (ctx.principal === "gui-session" || ctx.principal === "admin-token");
}

function noStoreJson(body: unknown, status: number, ctx: ManagementContext): Response {
  const res = jsonResponse(body, status, ctx.req, ctx.config);
  res.headers.set("cache-control", "no-store");
  return res;
}

function buildAccountsSnapshot(config: ManagementContext["config"], configDir: string, root: string, now = Date.now()) {
  const names = listVibeProfileNames(root);
  const settings = readVibeAcpSettings(configDir);
  const selected = vibeSelectedProfile(configDir, settings);
  const metaMap = readVibeProfilesMeta(configDir);
  const delegation = resolveVibeAcpDelegation({ configDir });
  const { accountCircuitStates, circuitState } = collectProviderCircuitStates(
    config, "mistral-vibe-acp", "vibe-acp", now, { profileRoot: root, configDir },
  );

  const maskEmails = emailMaskingEnabled(config);
  const accounts = names.map(name => {
    const meta = metaMap[name];
    const cooldownUntil = getVibeProfileCooldownUntil(name, now, configDir);
    const needsReauth = isVibeProfileNeedsLogin(name, now, configDir);
    const signedIn = name === "default" ? true : signedInVibeProfile(join(root, name));
    const circuitState = deriveAccountCircuitState({ cooldownUntilMs: cooldownUntil, now });
    return {
      name,
      label: vibeProfileDisplayLabel(name, meta, maskEmails),
      ...(meta?.displayLabel ? { displayLabel: vibeDisplayText(meta.displayLabel, maskEmails) } : {}),
      ...(meta?.identity ? { identity: vibeDisplayText(meta.identity, maskEmails) } : {}),
      active: name === selected,
      signedIn,
      needsReauth,
      circuitState,
      ...(cooldownUntil !== null ? { cooldownUntil } : {}),
      ...(name !== "default" && !signedIn ? { signInCommand: vibeProfileSignInCommand(join(root, name)) } : {}),
    };
  });

  return {
    accounts,
    names,
    selected,
    settings,
    delegation,
    circuitState,
    accountCircuitStates,
  };
}

export async function handleVibeAcpManagement(
  ctx: ManagementContext,
  options: { configDir?: string; root?: string; now?: () => number } = {},
): Promise<Response | null> {
  const isSettings = ctx.url.pathname.endsWith("/settings");
  const isAccounts = ctx.url.pathname.endsWith("/accounts");
  if (!isSettings && !isAccounts) {
    return null;
  }
  if (!isLocalOperator(ctx)) {
    return noStoreJson({ error: "local_only" }, 403, ctx);
  }

  const configDir = options.configDir ?? getConfigDir();
  const root = options.root ?? vibeProfileRoot();
  const now = (options.now ?? Date.now)();

  if (isSettings) {
    if (ctx.req.method === "GET") {
      const snap = buildAccountsSnapshot(ctx.config, configDir, root, now);
      return noStoreJson({
        settings: snap.settings,
        delegation: snap.delegation,
        circuitState: snap.circuitState,
        accountCircuitStates: snap.accountCircuitStates,
      }, 200, ctx);
    }
    if (ctx.req.method !== "PUT") {
      return noStoreJson({ error: "method_not_allowed" }, 405, ctx);
    }
    const body = await readManagementJsonBodyOr(ctx.req, null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return noStoreJson({ error: "invalid_request" }, 400, ctx);
    }
    const raw = body as Record<string, unknown>;
    const patch: Parameters<typeof writeVibeAcpSettings>[0] = {};
    if ("restrictToLocalInteractive" in raw) {
      if (typeof raw.restrictToLocalInteractive !== "boolean") {
        return noStoreJson({ error: "invalid_restrict_to_local_interactive" }, 400, ctx);
      }
      patch.restrictToLocalInteractive = raw.restrictToLocalInteractive;
    }
    if ("poolStrategy" in raw) {
      const strategy = raw.poolStrategy;
      if (!isAccountPoolStrategy(strategy)) {
        return noStoreJson({ error: "invalid_pool_strategy" }, 400, ctx);
      }
      patch.poolStrategy = strategy;
    }
    if ("pinnedProfile" in raw) {
      if (raw.pinnedProfile === null) {
        patch.pinnedProfile = null;
      } else if (isValidVibePinnedProfile(raw.pinnedProfile)) {
        const names = listVibeProfileNames(root);
        if (!names.includes(raw.pinnedProfile)) {
          return noStoreJson({ error: "unknown_profile" }, 404, ctx);
        }
        patch.pinnedProfile = raw.pinnedProfile;
      } else {
        return noStoreJson({ error: "invalid_pinned_profile" }, 400, ctx);
      }
    }
    writeVibeAcpSettings(patch, configDir);
    const snap = buildAccountsSnapshot(ctx.config, configDir, root, now);
    return noStoreJson({
      settings: snap.settings,
      delegation: snap.delegation,
      circuitState: snap.circuitState,
      accountCircuitStates: snap.accountCircuitStates,
    }, 200, ctx);
  }

  // `/api/vibe-acp/accounts`
  if (ctx.req.method === "GET") {
    return noStoreJson(buildAccountsSnapshot(ctx.config, configDir, root, now), 200, ctx);
  }
  if (ctx.req.method !== "POST") {
    return noStoreJson({ error: "method_not_allowed" }, 405, ctx);
  }
  const body = await readManagementJsonBodyOr(ctx.req, null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return noStoreJson({ error: "invalid_request" }, 400, ctx);
  }
  const raw = body as Record<string, unknown>;
  const action = raw.action;
  if (typeof action !== "string") {
    return noStoreJson({ error: "invalid_request" }, 400, ctx);
  }

  if (action === "add") {
    if (raw.label !== undefined && typeof raw.label !== "string") {
      return noStoreJson({ error: "invalid_label" }, 400, ctx);
    }
    try {
      const created = await createVibeProfile({ label: raw.label, root, configDir });
      return noStoreJson({
        created: {
          name: created.name,
          ...(created.displayLabel ? { displayLabel: vibeDisplayText(created.displayLabel, emailMaskingEnabled(ctx.config)) } : {}),
          autoAssigned: created.autoAssigned,
          signInCommand: vibeProfileSignInCommand(created.profileDir),
        },
        ...buildAccountsSnapshot(ctx.config, configDir, root, now),
      }, 201, ctx);
    } catch (error) {
      if (error instanceof VibeProfileError) {
        const exists = error.message.includes("already exists");
        return noStoreJson({ error: exists ? "profile_exists" : "invalid_request" }, exists ? 409 : 400, ctx);
      }
      return noStoreJson({ error: "profile_create_failed" }, 500, ctx);
    }
  }

  const name = typeof raw.name === "string" ? raw.name : "";
  if (action === "use") {
    const names = listVibeProfileNames(root);
    if (name !== "default" && (!validVibeProfileName(name) || !names.includes(name))) {
      return noStoreJson({ error: "unknown_profile" }, 404, ctx);
    }
    const conflict = withConfigMutationLockSync(() => {
      const { poolStrategy, pinnedProfile } = readVibeAcpSettings(configDir, "mutation");
      if (poolStrategy === "pinned" && pinnedProfile && pinnedProfile !== name) return pinnedProfile;
      vibeProfileStore.selectProfile(name, configDir, root, false);
      noteVibePoolSelection(name, configDir);
    }, configDir);
    if (conflict) return noStoreJson({ error: "profile_pinned", selected: conflict }, 409, ctx);
    return noStoreJson(buildAccountsSnapshot(ctx.config, configDir, root, now), 200, ctx);
  }

  if (action === "remove") {
    if (!validVibeProfileName(name)) {
      return noStoreJson({ error: "invalid_request" }, 400, ctx);
    }
    try {
      removeVibeProfile(name, configDir, root, () => forgetVibeProfileRuntimeState(name, configDir));
    } catch {
      return noStoreJson({
        error: "profile_remove_failed",
        ...buildAccountsSnapshot(ctx.config, configDir, root, now),
      }, 500, ctx);
    }
    return noStoreJson(buildAccountsSnapshot(ctx.config, configDir, root, now), 200, ctx);
  }

  if (action === "label") {
    const names = listVibeProfileNames(root);
    if (name !== "default" && (!validVibeProfileName(name) || !names.includes(name))) {
      return noStoreJson({ error: "unknown_profile" }, 404, ctx);
    }
    if (raw.label !== null && typeof raw.label !== "string") {
      return noStoreJson({ error: "invalid_label" }, 400, ctx);
    }
    updateVibeProfileMeta(name, { displayLabel: raw.label === null ? null : raw.label }, configDir, now);
    return noStoreJson(buildAccountsSnapshot(ctx.config, configDir, root, now), 200, ctx);
  }

  if (action === "clear-cooldown") {
    const names = listVibeProfileNames(root);
    if (name !== "default" && (!validVibeProfileName(name) || !names.includes(name))) {
      return noStoreJson({ error: "unknown_profile" }, 404, ctx);
    }
    const cleared = clearVibeProfileCooldown(name, configDir);
    return noStoreJson({ ok: true, cleared, ...buildAccountsSnapshot(ctx.config, configDir, root, now) }, 200, ctx);
  }

  return noStoreJson({ error: "invalid_request" }, 400, ctx);
}

export async function handleVibeAcpRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (
    (ctx.url.pathname === "/api/vibe-acp/accounts" && (ctx.req.method === "GET" || ctx.req.method === "POST"))
    || (ctx.url.pathname === "/api/vibe-acp/settings" && (ctx.req.method === "GET" || ctx.req.method === "PUT"))
  ) {
    return handleVibeAcpManagement(ctx);
  }
  return null;
}
