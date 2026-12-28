import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveAgyBinary } from "../../adapters/agy-acp/binary";
import { agyPoolStatus, poolProvider } from "../../adapters/agy-acp/pool";
import {
  agyAccountAuthority, completedLogin, defaultFileStorage, nextProfileName, profileNames, profileRoot, registeredProfileNames, removeProfile, selectedName, selectProfile, validProfileName,
} from "../../adapters/agy-acp/profiles";
import { activeRelogin, cancelRelogin, clearDeadRelogin, canRelogin, RELOGIN_TICKET_ENV, reserveRelogin } from "../../adapters/agy-acp/relogin";
import { peekAgyAccountQuota, readAgyAccountQuota, type AgyUsageDeps } from "../../adapters/agy-acp/usage";
import { getConfigDir } from "../../config/paths";
import { AGY_ACP_PROVIDER_ID, isAgyAcpProvider } from "../../config/schema/agy-acp-references";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import { emailMaskingEnabled } from "../../lib/privacy";
import { selfLaunchArgv } from "../../lib/self-launch-argv";
import type { UnifiedAccountQuota } from "../../providers/quota-unified/types";
import { shellQuote } from "../../service/definition";
import type { OcxProviderConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

/** Terminal starts with its own environment. Override either inherited storage choice. */
export function loginTerminalArgv(binary: string, name: string, ticket?: string): string[] {
  return ["/usr/bin/env", "HOME=" + homedir(), "OPENCODEX_HOME=" + getConfigDir(),
    "OPENCODEX_AGY_DEFAULT_FILE_STORAGE=" + (defaultFileStorage() ? "1" : "0"),
    "OPENCODEX_AGY_BIN=" + binary, ...(ticket ? [RELOGIN_TICKET_ENV + "=" + ticket] : []), process.execPath,
    ...selfLaunchArgv(["account", "agy", ticket ? "login" : "add", name], { sourceEntrypoint: join(import.meta.dir, "../../cli/index.ts") })];
}

// Open a short-lived, private Terminal document. The official CLI owns all login I/O.
// With a ticket it signs in again to an existing account, else it adds one.
async function openLoginTerminal(name: string, ticket?: string): Promise<void> {
  const binary = resolveAgyBinary();
  if (!binary) throw new Error("agy unavailable");
  const dir = await mkdtemp(join(tmpdir(), "ocx-agy-"));
  const file = join(dir, "Antigravity.command");
  try {
    const argv = loginTerminalArgv(binary, name, ticket);
    const script = ["#!/bin/sh", "/bin/rm -f " + shellQuote(file), "/bin/rmdir " + shellQuote(dir),
      "exec " + argv.map(shellQuote).join(" "), ""].join("\n");
    await writeFile(file, script, { flag: "wx", mode: 0o700 });
    await promisify(execFile)("/usr/bin/open", ["-b", "com.apple.Terminal", file], { timeout: 10000 });
  } catch (error) {
    await rm(dir, { force: true, recursive: true });
    throw error;
  }
}

/** Generated labels whose sign-in may still be open in Terminal, with the time each is free again. */
const generatedLabels = new Map<string, number>();
const SIGN_IN_WINDOW_MS = 10 * 60_000;

/** A free label for an account added without one. A label just handed out is held while its sign-in may still finish. */
function generateLabel(root: string, now = Date.now()): string {
  for (const [key, until] of generatedLabels) if (until <= now) generatedLabels.delete(key);
  const name = nextProfileName(root, candidate => generatedLabels.has(join(root, candidate)));
  generatedLabels.set(join(root, name), now + SIGN_IN_WINDOW_MS);
  return name;
}

/** Sign-ins this process opened for existing accounts, by profile directory. */
const relogins = new Map<string, { ticket: string; failedAt?: number }>();
/** The login each listed account had when it was last looked at, so a new one is noticed wherever the sign-in ran. */
const knownLogins = new Map<string, string | undefined>();

/** Where a sign-in to an existing account stands. `done` is reported once, when a new login is in place. */
function reloginState(name: string, root: string, now = Date.now()): "running" | "failed" | "done" | undefined {
  const key = join(root, name), login = agyAccountAuthority(name, getConfigDir(), root);
  if (!knownLogins.has(key)) knownLogins.set(key, login);
  if (activeRelogin(name, root)) return "running";
  clearDeadRelogin(name, getConfigDir(), root);
  const known = knownLogins.get(key);
  knownLogins.set(key, login);
  if (login !== undefined && login !== known && (name !== "default" || completedLogin(name, root))) {
    relogins.delete(key);
    return "done";
  }
  const opened = relogins.get(key);
  if (!opened) return undefined;
  opened.failedAt ??= now;
  if (now - opened.failedAt <= SIGN_IN_WINDOW_MS) return "failed";
  relogins.delete(key);
  return undefined;
}

/** A list request waits this long for a first reading, then answers `checking` while the probe goes on. */
const QUOTA_WAIT_MS = 3_000;

/**
 * The row whose strategy, proxy and polling settings apply: the one `?provider=` names, else the canonical
 * one, else the first on the same adapter. Undefined when the named row is not an Antigravity CLI one.
 */
function agyProviderRow(ctx: ManagementContext): [string, Partial<OcxProviderConfig>] | undefined {
  const rows = Object.entries(ctx.config.providers ?? {}).filter(([id, row]) => isAgyAcpProvider(id, row));
  const asked = ctx.url.searchParams.get("provider");
  if (asked !== null) return rows.find(([id]) => id === asked);
  return rows.find(([id]) => id === AGY_ACP_PROVIDER_ID) ?? rows[0] ?? [AGY_ACP_PROVIDER_ID, {}];
}

interface AccountReading { quota: UnifiedAccountQuota; /** A probe is still running, so a newer reading follows soon. */ checking?: true }

/** Quota of each listed account. `wait: 0` reads only what is already known, except for an account in `renewed`, which signed in again. */
async function accountQuotas(
  [providerName, provider]: [string, Partial<OcxProviderConfig>], names: readonly string[],
  options: { refresh: boolean; wait: number; maskEmails: boolean; renewed: ReadonlySet<string>; deps?: AgyUsageDeps },
): Promise<AccountReading[]> {
  return Promise.all(names.map(async account => {
    const request = { providerName, account, provider, maskEmails: options.maskEmails, deps: options.deps };
    const renewed = options.renewed.has(account);
    const checking = (): UnifiedAccountQuota => peekAgyAccountQuota(request)
      ?? { provider: providerName, accountId: account, source: "agy-cli", status: "unavailable", detail: "checking", groups: [], updatedAt: null, checkedAt: null, stale: false };
    // Without a credential there is nothing to probe, so the answer is known.
    if (agyAccountAuthority(account, getConfigDir(), options.deps?.profiles) === undefined) return { quota: await readAgyAccountQuota(request) };
    if (options.wait === 0 && !renewed) return { quota: checking() };
    const reading = readAgyAccountQuota(request, options.refresh || renewed);
    if (options.refresh) return { quota: await reading };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<AccountReading>(resolve => { timer = setTimeout(() => resolve({ quota: checking(), checking: true }), options.wait); });
    return Promise.race([reading.then(quota => ({ quota })), waited]).finally(() => clearTimeout(timer));
  }));
}

export async function handleAgyAccounts(
  ctx: ManagementContext, openTerminal: typeof openLoginTerminal = openLoginTerminal, root = profileRoot(),
  { platform = process.platform, ...usage }: { deps?: AgyUsageDeps; wait?: number; platform?: NodeJS.Platform } = {},
): Promise<Response> {
  const local = ctx.trustedLoopbackIngress && !hasDesktopForwardingHeaders(ctx.req)
    && desktopGuiOrigin(ctx.config, ctx.url.origin) === ctx.url.origin;
  if (!local || (ctx.principal !== "gui-session" && ctx.principal !== "admin-token")) return jsonResponse({ error: "local_only" }, 403);
  if (platform === "win32") return jsonResponse({ error: "posix_required" }, 400);
  const target = agyProviderRow(ctx);
  if (!target) return jsonResponse({ error: "unknown_provider" }, 404);
  const maskEmails = emailMaskingEnabled(ctx.config);
  const canOpenTerminal = platform === "darwin" && ctx.principal === "gui-session";
  const list = async (refresh = false, wait = 0) => {
    const asked = ["default", ...registeredProfileNames(root)];
    const relogin = new Map(asked.map(name => [name, reloginState(name, root)]));
    const renewed = new Set(asked.filter(name => relogin.get(name) === "done"));
    const readings = await accountQuotas(target, asked, { refresh, wait, maskEmails, renewed, deps: { profiles: root, ...usage.deps } });
    // An account deleted while the CLI answered must not come back.
    const left = new Set(["default", ...registeredProfileNames(root)]);
    const names = asked.filter(name => left.has(name));
    const [provider, row] = target;
    const { strategy, current, cooldowns } = agyPoolStatus({ provider: poolProvider(row), profiles: root });
    return {
      names, selected: selectedName(), canOpenTerminal, provider, strategy, ...(current ? { current } : {}),
      accounts: names.map(name => {
        const state = relogin.get(name);
        return {
          name, ...readings[asked.indexOf(name)]!, ...(cooldowns[name] ? { cooldownUntil: cooldowns[name] } : {}),
          ...(state && state !== "done" ? { relogin: state } : {}),
        };
      }),
    };
  };
  if (ctx.req.method === "GET") return jsonResponse(await list(ctx.url.searchParams.get("refresh") === "1", usage.wait ?? QUOTA_WAIT_MS));
  if (ctx.req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
  const body = await readManagementJsonBodyOr(ctx.req, null);
  if (!body || typeof body !== "object" || !("action" in body)) return jsonResponse({ error: "invalid_request" }, 400);
  const { action } = body;
  const name = "name" in body ? body.name : "";
  if (typeof name !== "string") return jsonResponse({ error: "invalid_request" }, 400);
  if (action === "remove") {
    if (!validProfileName(name)) return jsonResponse({ error: "invalid_request" }, 400);
    removeProfile(name, getConfigDir(), root);
    return jsonResponse(await list());
  }
  if (action === "use") {
    if (name !== "default" && (!validProfileName(name) || !profileNames(root).includes(name))) return jsonResponse({ error: "unknown_profile" }, 404);
    selectProfile(name, getConfigDir(), root);
    return jsonResponse(await list());
  }
  if (action === "relogin" || action === "cancel_relogin") {
    if (name !== "default" && !validProfileName(name)) return jsonResponse({ error: "invalid_request" }, 400);
    if (!canRelogin(name, root)) return jsonResponse({ error: "unknown_profile" }, 404);
    const key = join(root, name);
    if (action === "cancel_relogin") {
      await cancelRelogin(name, getConfigDir(), root);
      relogins.delete(key);
      return jsonResponse(await list());
    }
    if (!canOpenTerminal) return jsonResponse({ error: "terminal_unavailable" }, 403);
    if (!knownLogins.has(key)) knownLogins.set(key, agyAccountAuthority(name, getConfigDir(), root));
    const ticket = await reserveRelogin(name, getConfigDir(), root);
    if (!ticket) return jsonResponse({ error: "relogin_running" }, 409);
    relogins.set(key, { ticket });
    try { await openTerminal(name, ticket); }
    catch {
      if (relogins.get(key)?.ticket === ticket) relogins.delete(key);
      await cancelRelogin(name, getConfigDir(), root, ticket);
      return jsonResponse({ error: "terminal_unavailable" }, 503);
    }
    return jsonResponse(await list(), 202);
  }
  if (action !== "add" || (name !== "" && !validProfileName(name))) return jsonResponse({ error: "invalid_request" }, 400);
  if (!canOpenTerminal) return jsonResponse({ error: "terminal_unavailable" }, 403);
  if (registeredProfileNames(root).includes(name)) return jsonResponse({ error: "profile_exists" }, 409);
  const label = name || generateLabel(root);
  try { await openTerminal(label); }
  catch {
    if (!name) generatedLabels.delete(join(root, label));
    return jsonResponse({ error: "terminal_unavailable" }, 503);
  }
  return jsonResponse({ pending: label }, 202);
}

export async function handleAgyAccountRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname === "/api/antigravity-acp/accounts" && (ctx.req.method === "GET" || ctx.req.method === "POST")) {
    return handleAgyAccounts(ctx);
  }
  return null;
}
