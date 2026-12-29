/**
 * Management API routes for `Grok Build (ACP)` (`grok-acp`).
 *
 * - `GET  /api/grok-acp/accounts` — disk-only listing of `"default"` and isolated named
 *   `GROK_HOME` profiles with D18 optional user labels and `CURSOR_ACP_MIGRATION_METADATA`.
 * - `POST /api/grok-acp/accounts` — create (`add`), select (`use`), label (D18), or remove
 *   isolated named profiles. `add` also answers `created` with the sign-in command.
 * - `GET  /api/grok-acp/quota`    — 0-turn `grok usage --json` quota probe for `"default"`
 *   or an explicit named profile.
 */
import { join } from "node:path";
import {
  CURSOR_ACP_MIGRATION_METADATA,
  GROK_ACP_PROVIDER_ID,
  ProfileLabelError,
  grokProfileRoot,
  grokProfileStore,
  prepareGrokProfileDir,
  probeGrokAcpQuota,
  readGrokExecutable,
  readGrokProfileMetadata,
  removeGrokProfile,
  resolveGrokBinary,
  setGrokProfileLabel,
  signedInGrokProfile,
  validGrokProfileName,
  type GrokQuotaProbeDeps,
  type UnifiedGrokAcpQuota,
} from "../../adapters/grok-acp/index";
import { normalizeOptionalProfileLabel } from "../../adapters/acp-core/index";
import { getConfigDir } from "../../config/paths";
import { commandWithEnv } from "../../lib/env-command";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

export interface GrokAcpRouteDeps {
  configDir?: string;
  profileRoot?: string;
  resolveBinary?: () => string | undefined;
  probeQuota?: (options: GrokQuotaProbeDeps) => Promise<UnifiedGrokAcpQuota>;
}

function isLocalManagementCaller(ctx: ManagementContext): boolean {
  const local = ctx.trustedLoopbackIngress
    && !hasDesktopForwardingHeaders(ctx.req)
    && desktopGuiOrigin(ctx.config, ctx.url.origin) === ctx.url.origin;
  return local && (ctx.principal === "gui-session" || ctx.principal === "admin-token");
}

function readSelectedSafe(configDir: string): string {
  try {
    return grokProfileStore.selectedName(configDir);
  } catch {
    return "default";
  }
}

function listGrokProfilesSafe(root: string): string[] {
  try {
    return grokProfileStore.listProfiles(root);
  } catch {
    return [];
  }
}

function projectGrokAccounts(configDir: string, root: string, binaryAvailable: boolean) {
  const names = listGrokProfilesSafe(root);
  const selected = readSelectedSafe(configDir);
  const meta = readGrokProfileMetadata(configDir);
  return {
    profiles: [
      {
        name: "default",
        label: meta.default?.label ?? null,
        signedIn: null,
      },
      ...names.map(name => ({
        name,
        label: meta[name]?.label ?? null,
        signedIn: signedInGrokProfile(join(root, name)),
      })),
    ],
    selected,
    binaryAvailable,
    cursorAcpMigration: CURSOR_ACP_MIGRATION_METADATA,
  };
}

export async function handleGrokAcpAccounts(
  ctx: ManagementContext,
  deps: GrokAcpRouteDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }
  const configDir = deps.configDir ?? getConfigDir();
  const root = deps.profileRoot ?? grokProfileRoot();
  const resolveBinary = deps.resolveBinary ?? (() => resolveGrokBinary());
  const binary = resolveBinary();
  const binaryAvailable = Boolean(binary && readGrokExecutable(binary));

  if (ctx.req.method === "GET") {
    return jsonResponse(projectGrokAccounts(configDir, root, binaryAvailable));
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

  if (action === "add") {
    if (!validGrokProfileName(name)) {
      return jsonResponse({ error: "invalid_profile_name" }, 400);
    }
    let grokHome: string;
    try {
      if ("label" in rec && rec.label !== undefined) {
        // Validate D18 label before creating the profile directory so invalid input leaves no orphan.
        normalizeOptionalProfileLabel(rec.label);
      }
      if (grokProfileStore.listProfiles(root).includes(name)) {
        return jsonResponse({ error: "profile_exists" }, 409);
      }
      grokHome = await prepareGrokProfileDir(name, root, configDir);
      if ("label" in rec && rec.label !== undefined) {
        setGrokProfileLabel(name, rec.label, { configDir, root });
      }
    } catch (error) {
      if (error instanceof ProfileLabelError) {
        return jsonResponse({ error: error.message, code: "invalid_label" }, 400);
      }
      return jsonResponse({ error: "profile_create_failed" }, 400);
    }
    return jsonResponse({
      created: { name, signInCommand: commandWithEnv("GROK_HOME", grokHome, "grok login") },
      ...projectGrokAccounts(configDir, root, binaryAvailable),
    }, 201);
  }

  if (action === "use") {
    if (name !== "default" && (!validGrokProfileName(name) || !listGrokProfilesSafe(root).includes(name))) {
      return jsonResponse({ error: "unknown_profile" }, 404);
    }
    if (name !== "default" && !signedInGrokProfile(join(root, name))) {
      return jsonResponse({ error: "profile_signed_out" }, 409);
    }
    try {
      grokProfileStore.selectProfile(name, configDir, root);
    } catch {
      return jsonResponse({ error: "profile_signed_out" }, 409);
    }
    return jsonResponse(projectGrokAccounts(configDir, root, binaryAvailable));
  }

  if (action === "label") {
    if (name !== "default" && (!validGrokProfileName(name) || !listGrokProfilesSafe(root).includes(name))) {
      return jsonResponse({ error: "unknown_profile" }, 404);
    }
    try {
      setGrokProfileLabel(name, rec.label, { configDir, root });
    } catch (error) {
      if (error instanceof ProfileLabelError) {
        return jsonResponse({ error: error.message, code: "invalid_label" }, 400);
      }
      return jsonResponse({ error: "invalid_label" }, 400);
    }
    return jsonResponse(projectGrokAccounts(configDir, root, binaryAvailable));
  }

  if (action === "remove") {
    if (!validGrokProfileName(name)) {
      return jsonResponse({ error: "invalid_profile_name" }, 400);
    }
    try {
      removeGrokProfile(name, { configDir, root });
    } catch {
      return jsonResponse({ error: "profile_remove_failed" }, 400);
    }
    return jsonResponse(projectGrokAccounts(configDir, root, binaryAvailable));
  }

  return jsonResponse({ error: "invalid_request" }, 400);
}

export async function handleGrokAcpQuota(
  ctx: ManagementContext,
  deps: GrokAcpRouteDeps = {},
): Promise<Response> {
  if (!isLocalManagementCaller(ctx)) {
    return jsonResponse({ error: "local_only" }, 403);
  }
  if (ctx.req.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  const configDir = deps.configDir ?? getConfigDir();
  const root = deps.profileRoot ?? grokProfileRoot();
  const requested = ctx.url.searchParams.get("profile")?.trim();
  const profile = requested || readSelectedSafe(configDir);
  if (profile !== "default" && (!validGrokProfileName(profile) || !grokProfileStore.listProfiles(root).includes(profile))) {
    return jsonResponse({ error: "unknown_profile" }, 404);
  }

  const probe = deps.probeQuota ?? probeGrokAcpQuota;
  const result = await probe({
    profileName: profile,
    configDir,
    profileRoot: root,
    provider: ctx.config.providers[GROK_ACP_PROVIDER_ID],
    signal: ctx.req.signal,
  });
  const label = readGrokProfileMetadata(configDir)[profile]?.label ?? null;

  return jsonResponse({
    ...result,
    label,
  });
}

export async function handleGrokAcpRoutes(
  ctx: ManagementContext,
  deps: GrokAcpRouteDeps = {},
): Promise<Response | null> {
  if (ctx.url.pathname === "/api/grok-acp/accounts" && (ctx.req.method === "GET" || ctx.req.method === "POST")) {
    return handleGrokAcpAccounts(ctx, deps);
  }
  if (ctx.url.pathname === "/api/grok-acp/quota" && ctx.req.method === "GET") {
    return handleGrokAcpQuota(ctx, deps);
  }
  return null;
}
