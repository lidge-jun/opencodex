import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  LOCAL_ASIDE_SYNC_CAPABILITY_HEADER,
  LOCAL_ASIDE_SYNC_EXPECTED_PID_HEADER,
  LOCAL_ASIDE_SYNC_EXPIRES_AT_HEADER,
  LOCAL_ASIDE_SYNC_NONCE_HEADER,
  LOCAL_ASIDE_SYNC_PATH,
  parseExpectedLocalAsideSyncPid,
  verifyLocalAsideSyncCapability,
} from "../lib/local-aside-sync-contract";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { adminApiTokenFilePath, opencodeCatalogToken } from "../lib/admin-secrets";
import {
  LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER,
  LOCAL_MANAGEMENT_NONCE_HEADER,
  parseExpectedLocalManagementPid,
  verifyLocalManagementReadCapability,
} from "../lib/local-management-capability";
import {
  SYSTEM_RESTART_CAPABILITY_HEADER,
  SYSTEM_RESTART_EXPECTED_PID_HEADER,
  SYSTEM_RESTART_NONCE_HEADER,
  SYSTEM_RESTART_PATH,
  parseExpectedSystemRestartPid,
  verifySystemRestartCapability,
} from "../lib/system-restart-contract";
import {
  LOCAL_PROVIDER_RELOAD_CAPABILITY_HEADER,
  LOCAL_PROVIDER_RELOAD_EXPECTED_PID_HEADER,
  LOCAL_PROVIDER_RELOAD_EXPIRES_AT_HEADER,
  LOCAL_PROVIDER_RELOAD_NAME_HEADER,
  LOCAL_PROVIDER_RELOAD_NONCE_HEADER,
  LOCAL_PROVIDER_RELOAD_PATH,
  parseExpectedLocalProviderReloadPid,
  verifyLocalProviderReloadCapability,
} from "../lib/local-provider-reload-contract";
import {
  GUI_PAIR_BROWSER_ORIGIN_HEADER,
  GUI_PAIR_CAPABILITY_HEADER,
  GUI_PAIR_EXPECTED_PID_HEADER,
  GUI_PAIR_EXPIRES_AT_HEADER,
  GUI_PAIR_NONCE_HEADER,
  GUI_PAIR_PATH,
  DESKTOP_GUI_PAIR_PATH,
  parseExpectedGuiPairPid,
  verifyGuiPairCapability,
} from "../lib/gui-pair-capability";
import { forgetEphemeralSecretPath, forgetHardenedSecretPath, hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";
import type { OcxConfig } from "../types";
import {
  isConfiguredDataPlaneSecret,
} from "./auth-cors";
import {
  authorizeGuiSessionRequest,
  issueGuiSession as issueGuiSessionFromState,
  type GuiPairingGrantRecord,
  type GuiSessionBootstrap,
  type GuiSessionRecord,
  type GuiSessionRequestContext,
} from "./gui-session";
import { hasLocalDesktopSnapshotCapability } from "./local-desktop-snapshot-auth";
import { forgetGuiDevice, rememberGuiDevice, rememberedGuiSessionIsCurrent, resumeGuiDevice } from "./persistent-gui-session";
import { admitColabOperator } from "../lib/colab-operator";
import { hasLocalAccountSwitchCapability } from "./local-account-switch-auth";
import { authorizationCredential } from "../lib/authorization-scheme";
import { authorizeDesktopSession, desktopSessionAuthorized } from "./gui-desktop-authorization";
import { HUB_RELAY_TOKEN_PREFIX } from "../remote/hub-management-relay";
import { admitHubRelayRead } from "./hub-relay-auth";

export type { GuiSessionBootstrap, GuiSessionRequestContext } from "./gui-session";

const LOCAL_READ_REPLAY_LIMIT = 256;
const consumedLocalReadCapabilities = new Map<string, number>();
const admittedLocalReadRequests = new WeakSet<Request>();
const LOCAL_PROVIDER_RELOAD_REPLAY_LIMIT = 256;
const consumedLocalProviderReloadCapabilities = new Map<string, number>();
const admittedLocalProviderReloadRequests = new WeakSet<Request>();
const consumedLocalAsideSyncCapabilities = new Map<string, number>();
const admittedLocalAsideSyncRequests = new WeakSet<Request>();
const GUI_PAIR_REPLAY_LIMIT = 256;
const consumedGuiPairCapabilities = new Map<string, number>();
const admittedGuiPairRequests = new WeakSet<Request>();
const admittedManagementRequests = new WeakMap<Request, ManagementPrincipal>();

export type ManagementAuthState =
  | {
    available: true;
    token: string;
    source: "environment" | "file";
    sessions: Map<string, GuiSessionRecord>;
    pairingGrants: Map<string, GuiPairingGrantRecord>;
  }
  | { available: false; reason: string };

function fail(reason: string): ManagementAuthState {
  return { available: false, reason };
}

function assertSafeDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("management token directory is not a regular directory");
  chmodSync(path, 0o700);
  let hardened: { ok: boolean };
  try {
    hardened = hardenSecretDir(path, { required: true });
  } catch {
    // required:true hardening now fails closed on genuine ACL timeouts too;
    // keep the actionable guidance in the surfaced reason.
    hardened = { ok: false };
  }
  if (!hardened.ok) {
    throw new Error(
      "management token directory ACL hardening did not complete; set OPENCODEX_ADMIN_AUTH_TOKEN to use an environment token instead of a file-backed token",
    );
  }
}

function readExistingToken(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512) {
    throw new Error("management token path is not a regular secret file");
  }
  chmodSync(path, 0o600);
  let hardened: { ok: boolean };
  try {
    hardened = hardenSecretPath(path, { required: true });
  } catch {
    hardened = { ok: false };
  }
  if (!hardened.ok) {
    throw new Error(
      "management token file ACL hardening did not complete; set OPENCODEX_ADMIN_AUTH_TOKEN to use an environment token instead of a file-backed token",
    );
  }
  const token = readFileSync(path, "utf8").trim();
  if (!/^ocx_admin_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("management token file is invalid");
  return token;
}

export function removeManagementTokenPathBestEffort(
  path: string,
  remove: (path: string) => void = unlinkSync,
  options?: { ephemeral?: boolean },
): void {
  // Temps get the full ephemeral release (success + both timeout namespaces);
  // stable token paths drop only the success memo — destination-keyed timeout
  // memos are intentional anti-restall state.
  const forget = options?.ephemeral ? forgetEphemeralSecretPath : forgetHardenedSecretPath;
  try {
    remove(path);
    forget(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") forget(path);
    /* other failures retain fail-closed state for the caller */
  }
}

function createTokenFile(path: string): string {
  const directory = dirname(path);
  const token = `ocx_admin_${randomBytes(32).toString("base64url")}`;
  const temporary = join(directory, `.${randomUUID()}.admin-token.tmp`);
  let linked = false;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${token}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(temporary, 0o600);
    let temporaryHardened: { ok: boolean };
    try {
      // Destination-keyed timeout memo (the final token path), not the temp.
      temporaryHardened = hardenSecretPath(temporary, { required: true, timeoutMemoKey: path });
    } catch {
      temporaryHardened = { ok: false };
    }
    if (!temporaryHardened.ok) {
      throw new Error(
        "management token temporary ACL hardening did not complete; set OPENCODEX_ADMIN_AUTH_TOKEN to use an environment token instead of a file-backed token",
      );
    }
    try {
      linkSync(temporary, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return readExistingToken(path);
      throw error;
    }
    let finalHardened: { ok: boolean };
    try {
      finalHardened = hardenSecretPath(path, { required: true });
    } catch {
      finalHardened = { ok: false };
    }
    if (!finalHardened.ok) {
      throw new Error(
        "management token file ACL hardening did not complete; set OPENCODEX_ADMIN_AUTH_TOKEN to use an environment token instead of a file-backed token",
      );
    }
    return token;
  } catch (error) {
    if (linked) removeManagementTokenPathBestEffort(path);
    throw error;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    removeManagementTokenPathBestEffort(temporary, unlinkSync, { ephemeral: true });
  }
}

function ready(token: string, source: "environment" | "file", config: OcxConfig): ManagementAuthState {
  if (isConfiguredDataPlaneSecret(token, config)) {
    return fail("management credential conflicts with a data-plane credential");
  }
  return { available: true, token, source, sessions: new Map(), pairingGrants: new Map() };
}

export function initializeManagementAuthState(config: OcxConfig): ManagementAuthState {
  const environmentToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN?.trim();
  if (environmentToken) {
    return ready(environmentToken, "environment", config);
  }
  try {
    const path = adminApiTokenFilePath();
    assertSafeDirectory(dirname(path));
    let token: string;
    try {
      token = readExistingToken(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      token = createTokenFile(path);
    }
    return ready(token, "file", config);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "management token initialization failed");
  }
}

function equalSecret(actual: string, expected: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(actual);
  const right = encoder.encode(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function issueGuiSession(
  req: Request,
  config: OcxConfig,
  state: ManagementAuthState,
  context?: GuiSessionRequestContext,
): GuiSessionBootstrap | null {
  if (!state.available) return null;
  return resumeGuiDevice(req, config, state, context?.now) ?? issueGuiSessionFromState(req, config, state, context);
}

/** Returns the recorded issuance for the session that authorized this request. */
export function managementSessionIssuance(
  req: Request,
  state: ManagementAuthState,
): import("./gui-session").GuiSessionIssuance | null {
  if (!state.available) return null;
  const credential = requestManagementCredential(req);
  if (!credential || equalSecret(credential, state.token)) return null;
  return state.sessions.get(credential)?.issuance ?? null;
}

export interface ManagementSessionControl {
  rememberDevice?(req: Request, config: OcxConfig): ReturnType<typeof rememberGuiDevice>;
  forgetDevice?(req: Request, config: OcxConfig): string | null;
  canMutateLocalDesktop?(req: Request, config: OcxConfig): boolean;
  authorizeLocalDesktop?(req: Request, config: OcxConfig, grant: string): boolean;
  revokeCurrent(req: Request): boolean;
  /** Revalidate a long-lived request against current authority, without cached admission or renewal. */
  isCurrent(req: Request, config: OcxConfig): boolean;
  /** Prove that the current browser session came from the operator-mediated pairing flow. */
  isPaired(req: Request, config: OcxConfig): boolean;
  /** Revalidate independent session authority before disclosing stored data keys. */
  canRevealDataKeys?(req: Request, config: OcxConfig): boolean;
}

export function createManagementSessionControl(state: ManagementAuthState): ManagementSessionControl {
  function currentSession(req: Request, config: OcxConfig): GuiSessionRecord | null {
    if (!state.available) return null;
    const adminToken = state.token;
    const credential = requestManagementCredential(req);
    if (!credential || equalSecret(credential, adminToken)) return null;
    const session = state.sessions.get(credential);
    if (!session || !rememberedGuiSessionIsCurrent(req, config, state, session)) return null;
    // Reuse the full origin/expiry/CSRF predicate against the current record, but
    // isolate its sliding-expiry mutation: authority checks are not browser activity.
    return authorizeGuiSessionRequest(req, config, {
      sessions: new Map([[credential, { ...session }]]),
      pairingGrants: state.pairingGrants,
    }).ok ? session : null;
  }
  return {
    rememberDevice(req, config) { return state.available ? rememberGuiDevice(req, config, state) : null; },
    forgetDevice(req, config) { return state.available ? forgetGuiDevice(req, config, state) : null; },
    canMutateLocalDesktop(req, config): boolean {
      const session = state.available ? state.sessions.get(requestManagementCredential(req) ?? "") : undefined;
      return !!session && desktopSessionAuthorized(req, config, session) && currentSession(req, config) === session;
    },
    authorizeLocalDesktop(req, config, grant): boolean {
      const session = currentSession(req, config);
      return !!session && state.available && authorizeDesktopSession(req, config, state, session, grant);
    },
    isCurrent(req: Request, config: OcxConfig): boolean {
      if (!state.available) return false;
      const credential = requestManagementCredential(req);
      if (!credential) return false;
      if (equalSecret(credential, state.token)) return true;
      return currentSession(req, config) !== null;
    },
    isPaired(req: Request, config: OcxConfig): boolean {
      return currentSession(req, config)?.issuance === "pairing";
    },
    canRevealDataKeys(req: Request, config: OcxConfig): boolean {
      const issuance = currentSession(req, config)?.issuance;
      return issuance === "pairing" || issuance === "tailscale-identity";
    },
    revokeCurrent(req: Request): boolean {
      if (!state.available) return false;
      const credential = requestManagementCredential(req);
      if (!credential) return false;
      for (const token of state.sessions.keys()) {
        if (equalSecret(credential, token)) return state.sessions.delete(token);
      }
      return false;
    },
  };
}

/**
 * Which credential actually authorized a management request.
 *
 * `admin-token` is the raw token from disk/env: anything running as the user can
 * read it, including a coding agent. `gui-session` is a session token this process
 * minted for a browser, and it only authorizes a mutation after the origin and the
 * per-session CSRF token match. Consent-bearing routes must key off this value
 * rather than off request headers, which the token holder can forge freely.
 * The capability principals are process-scoped HMACs bound to the current process
 * PID and listening port. Local reads are accepted only for allowlisted GET paths;
 * snapshot, restart and provider reload use separate contracts for their exact POSTs.
 */
export type ManagementPrincipal =
  | "admin-token"
  | "hub-relay-read"
  | "opencode-catalog-token"
  | "gui-session"
  | "gui-pair-capability"
  | "local-read-capability"
  | "local-desktop-snapshot-capability"
  | "local-account-switch-capability"
  | "local-colab-operator"
  | "local-provider-reload-capability"
  | "local-aside-sync-capability"
  | "system-restart-capability";

export interface LocalManagementAuthContext {
  attestationSecret: string;
  pid: number;
  port: number;
}

function hasSystemRestartCapability(
  req: Request,
  local: LocalManagementAuthContext | undefined,
): boolean {
  if (!local || req.method !== "POST") return false;
  let path: string;
  try {
    path = new URL(req.url).pathname;
  } catch {
    return false;
  }
  if (path !== SYSTEM_RESTART_PATH) return false;
  const expectedPid = parseExpectedSystemRestartPid(
    req.headers.get(SYSTEM_RESTART_EXPECTED_PID_HEADER),
  );
  if (expectedPid.kind !== "present" || expectedPid.pid !== local.pid) return false;
  return verifySystemRestartCapability(
    local.attestationSecret,
    req.headers.get(SYSTEM_RESTART_NONCE_HEADER),
    req.method,
    path,
    local.pid,
    local.port,
    req.headers.get(SYSTEM_RESTART_CAPABILITY_HEADER),
  );
}

function hasLocalReadCapability(
  req: Request,
  local: LocalManagementAuthContext | undefined,
): boolean {
  // requireManagementAuth and managementPrincipal inspect the same Request in
  // sequence. Preserve that one admission without accepting a replayed request.
  if (admittedLocalReadRequests.has(req)) return true;
  if (!local || req.method !== "GET") return false;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  const expectedPid = parseExpectedLocalManagementPid(
    req.headers.get(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER),
  );
  if (expectedPid.kind !== "present" || expectedPid.pid !== local.pid) return false;
  const expiresAtRaw = req.headers.get(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER);
  if (!expiresAtRaw || !/^[1-9]\d*$/.test(expiresAtRaw)) return false;
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isSafeInteger(expiresAt)) return false;
  const capability = req.headers.get(LOCAL_MANAGEMENT_CAPABILITY_HEADER);
  const now = Date.now();
  if (!verifyLocalManagementReadCapability(
    local.attestationSecret,
    req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER),
    req.method,
    // The query is signed into the capability, so a grant for one range cannot be replayed
    // against another — the grant stays exactly as narrow as the request it was minted for.
    url.pathname + url.search,
    local.pid,
    local.port,
    expiresAt,
    capability,
    now,
  )) return false;
  for (const [consumed, retainedUntil] of consumedLocalReadCapabilities) {
    if (retainedUntil <= now) consumedLocalReadCapabilities.delete(consumed);
  }
  if (!capability || consumedLocalReadCapabilities.has(capability)) return false;
  if (consumedLocalReadCapabilities.size >= LOCAL_READ_REPLAY_LIMIT) return false;
  consumedLocalReadCapabilities.set(capability, expiresAt);
  admittedLocalReadRequests.add(req);
  return true;
}

function hasLocalProviderReloadCapability(
  req: Request,
  local: LocalManagementAuthContext | undefined,
): boolean {
  if (admittedLocalProviderReloadRequests.has(req)) return true;
  if (!local || req.method !== "POST") return false;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  if (url.pathname !== LOCAL_PROVIDER_RELOAD_PATH || url.search !== "") return false;
  const contentLength = req.headers.get("content-length");
  if (contentLength !== "0" || req.headers.has("transfer-encoding")) return false;
  const expectedPid = parseExpectedLocalProviderReloadPid(
    req.headers.get(LOCAL_PROVIDER_RELOAD_EXPECTED_PID_HEADER),
  );
  if (expectedPid.kind !== "present" || expectedPid.pid !== local.pid) return false;
  const expiresAtRaw = req.headers.get(LOCAL_PROVIDER_RELOAD_EXPIRES_AT_HEADER);
  if (!expiresAtRaw || !/^[1-9]\d*$/.test(expiresAtRaw)) return false;
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isSafeInteger(expiresAt)) return false;
  const name = req.headers.get(LOCAL_PROVIDER_RELOAD_NAME_HEADER);
  const capability = req.headers.get(LOCAL_PROVIDER_RELOAD_CAPABILITY_HEADER);
  const now = Date.now();
  if (!verifyLocalProviderReloadCapability(
    local.attestationSecret,
    req.headers.get(LOCAL_PROVIDER_RELOAD_NONCE_HEADER),
    req.method,
    url.pathname,
    name,
    local.pid,
    local.port,
    expiresAt,
    capability,
    now,
  )) return false;
  for (const [consumed, retainedUntil] of consumedLocalProviderReloadCapabilities) {
    if (retainedUntil <= now) consumedLocalProviderReloadCapabilities.delete(consumed);
  }
  if (!capability || consumedLocalProviderReloadCapabilities.has(capability)) return false;
  if (consumedLocalProviderReloadCapabilities.size >= LOCAL_PROVIDER_RELOAD_REPLAY_LIMIT) return false;
  consumedLocalProviderReloadCapabilities.set(capability, expiresAt);
  admittedLocalProviderReloadRequests.add(req);
  return true;
}

function hasLocalAsideSyncCapability(req: Request, local: LocalManagementAuthContext | undefined): boolean {
  if (admittedLocalAsideSyncRequests.has(req)) return true;
  if (!local || req.method !== "POST") return false;
  let url: URL;
  try { url = new URL(req.url); } catch { return false; }
  if (url.pathname !== LOCAL_ASIDE_SYNC_PATH || url.search !== "") return false;
  if (parseExpectedLocalAsideSyncPid(req.headers.get(LOCAL_ASIDE_SYNC_EXPECTED_PID_HEADER)) !== local.pid) return false;
  const expiresAt = Number(req.headers.get(LOCAL_ASIDE_SYNC_EXPIRES_AT_HEADER));
  if (!Number.isSafeInteger(expiresAt)) return false;
  const capability = req.headers.get(LOCAL_ASIDE_SYNC_CAPABILITY_HEADER);
  const now = Date.now();
  if (!verifyLocalAsideSyncCapability(local.attestationSecret, req.headers.get(LOCAL_ASIDE_SYNC_NONCE_HEADER), req.method, url.pathname, local.pid, local.port, expiresAt, capability, now)) return false;
  for (const [used, until] of consumedLocalAsideSyncCapabilities) if (until <= now) consumedLocalAsideSyncCapabilities.delete(used);
  if (!capability || consumedLocalAsideSyncCapabilities.has(capability) || consumedLocalAsideSyncCapabilities.size >= 256) return false;
  consumedLocalAsideSyncCapabilities.set(capability, expiresAt);
  admittedLocalAsideSyncRequests.add(req);
  return true;
}

function hasGuiPairCapability(
  req: Request,
  local: LocalManagementAuthContext | undefined,
): boolean {
  if (admittedGuiPairRequests.has(req)) return true;
  if (!local || req.method !== "POST") return false;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  if ((url.pathname !== GUI_PAIR_PATH && url.pathname !== DESKTOP_GUI_PAIR_PATH) || url.search !== "") return false;
  const contentLength = req.headers.get("content-length");
  if (contentLength !== "0" || req.headers.has("transfer-encoding")) return false;
  const expectedPid = parseExpectedGuiPairPid(req.headers.get(GUI_PAIR_EXPECTED_PID_HEADER));
  if (expectedPid.kind !== "present" || expectedPid.pid !== local.pid) return false;
  const expiresAtRaw = req.headers.get(GUI_PAIR_EXPIRES_AT_HEADER);
  if (!expiresAtRaw || !/^[1-9]\d*$/.test(expiresAtRaw)) return false;
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isSafeInteger(expiresAt)) return false;
  const capability = req.headers.get(GUI_PAIR_CAPABILITY_HEADER);
  const now = Date.now();
  if (!verifyGuiPairCapability(
    local.attestationSecret,
    req.headers.get(GUI_PAIR_NONCE_HEADER),
    req.method,
    url.pathname,
    req.headers.get(GUI_PAIR_BROWSER_ORIGIN_HEADER),
    local.pid,
    local.port,
    expiresAt,
    capability,
    now,
  )) return false;
  for (const [consumed, retainedUntil] of consumedGuiPairCapabilities) {
    if (retainedUntil <= now) consumedGuiPairCapabilities.delete(consumed);
  }
  if (!capability) return false;
  const capabilityDigest = createHash("sha256").update(capability).digest("base64url");
  if (consumedGuiPairCapabilities.has(capabilityDigest)) return false;
  if (consumedGuiPairCapabilities.size >= GUI_PAIR_REPLAY_LIMIT) return false;
  consumedGuiPairCapabilities.set(capabilityDigest, expiresAt);
  admittedGuiPairRequests.add(req);
  return true;
}

function requestManagementCredential(req: Request): string | null {
  return req.headers.get("x-opencodex-api-key")?.trim()
    || authorizationCredential(req.headers)
    || null;
}

function isOpencodeCatalogRequest(req: Request): boolean {
  if (req.method !== "GET") return false;
  try {
    const url = new URL(req.url);
    return url.pathname === "/api/models" && url.search === "";
  } catch {
    return false;
  }
}

function resolveManagementAdmission(
  req: Request,
  state: ManagementAuthState,
  config?: OcxConfig,
  local?: LocalManagementAuthContext,
): ManagementPrincipal | null {
  const actual = requestManagementCredential(req);
  if (actual?.startsWith(HUB_RELAY_TOKEN_PREFIX)) {
    return state.available && config && admitHubRelayRead(state, req, config, actual) ? "hub-relay-read" : null;
  }
  const cached = admittedManagementRequests.get(req);
  if (cached) return cached;
  let principal: ManagementPrincipal | null = null;
  if (hasSystemRestartCapability(req, local)) principal = "system-restart-capability";
  else if (hasLocalAsideSyncCapability(req, local)) principal = "local-aside-sync-capability";
  else if (hasLocalProviderReloadCapability(req, local)) principal = "local-provider-reload-capability";
  else if (hasLocalDesktopSnapshotCapability(req, local)) principal = "local-desktop-snapshot-capability";
  else if (hasLocalAccountSwitchCapability(req, local)) principal = "local-account-switch-capability";
  else if (hasLocalReadCapability(req, local)) principal = "local-read-capability";
  else if (hasGuiPairCapability(req, local)) principal = "gui-pair-capability";
  else if (state.available) {
    if (actual && equalSecret(actual, state.token)) {
      principal = admitColabOperator(req, local) ? "local-colab-operator" : "admin-token";
    }
    else if (actual && isOpencodeCatalogRequest(req) && equalSecret(actual, opencodeCatalogToken(state.token))) {
      principal = "opencode-catalog-token";
    }
    else if (config) {
      const admission = authorizeGuiSessionRequest(req, config, state);
      if (admission.ok && rememberedGuiSessionIsCurrent(req, config, state, admission.session, "logout")) principal = "gui-session";
    }
  }
  if (principal) admittedManagementRequests.set(req, principal);
  return principal;
}

/**
 * The principal for a request that already passed `requireManagementAuth`. Kept as a
 * separate resolution (rather than a changed return type) so every existing caller
 * keeps its `Response | null` contract. Browser and admin principals are derived
 * from the same session table and CSRF comparison the gate uses; the restart
 * principal is derived from the same process-scoped capability check.
 */
export function managementPrincipal(
  req: Request,
  state: ManagementAuthState,
  config?: OcxConfig,
  local?: LocalManagementAuthContext,
): ManagementPrincipal | null {
  return resolveManagementAdmission(req, state, config, local);
}

export function requireManagementAuth(
  req: Request,
  state: ManagementAuthState,
  config?: OcxConfig,
  local?: LocalManagementAuthContext,
): Response | null {
  if (resolveManagementAdmission(req, state, config, local)) return null;
  if (!state.available) {
    return Response.json({
      error: "management API unavailable",
      reason: state.reason,
      hint: "Set OPENCODEX_ADMIN_AUTH_TOKEN to bypass file-backed admin token ACL hardening",
    }, { status: 503 });
  }
  return Response.json({ error: "opencodex admin token required" }, { status: 401 });
}
