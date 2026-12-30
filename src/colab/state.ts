import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { getColabStatePath } from "./file-policy";
import { hardenExistingSecret } from "../config";
import { atomicWriteFile, isMissingPathError } from "../config/atomic-write";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../config/mutation-lock";
import { getConfigDir } from "../config/paths";
import {
  googleProjectNumber, isGoogleClientId, isGoogleClientSecret, resolveGoogleClient, sameGoogleClient,
  type GoogleOAuthClient, type ResolvedGoogleClient,
} from "../oauth/google-client";
import { getAccountSet, getAuthStorePath, normalizeAuthStoreBuffer, peekAuthStore } from "../oauth/store";
import type { OAuthCredentials } from "../oauth/types";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";

export const COLAB_CLIENT_FILE_MAX_BYTES = 64 * 1024;

const STATE_VERSION = 1;

const messages = {
  settings_damaged: "colab.json in the OpenCodex home is damaged. Restore a valid copy or remove inactive accounts in the dashboard first, then sign out the active account with ocx logout google-colab. Check Manage sessions in Colab. Only then move the damaged file aside and configure Colab again.",
  settings_missing: "colab.json is missing while Google Colab is signed in. Restore your limits and agent settings or remove inactive accounts in the dashboard first, then sign out the active account with ocx logout google-colab. Check Manage sessions in Colab. Configure Colab again before signing in.",
  settings_unreadable: "colab.json in the OpenCodex home could not be opened. Another program may be using it, so try again. If that does not help, check the permissions of the file. On Windows, ocx doctor can repair them.",
  settings_not_saved: "colab.json in the OpenCodex home could not be saved. Check that the file and its folder are not read-only and that the disk is not full.",
  settings_busy: "Another OpenCodex process is saving settings right now. Try again.",
  ledger_damaged: "colab-runtimes.json in the OpenCodex home is damaged, so OpenCodex cannot tell which Colab runtimes it created. Stop those named \"ocx-...\" in Colab, then move the file away.",
  ledger_unreadable: "colab-runtimes.json in the OpenCodex home could not be opened. Another program may be using it, so try again. If that does not help, check the permissions of the file.",
  ledger_not_saved: "colab-runtimes.json in the OpenCodex home could not be saved. Check that the file and its folder are not read-only and that the disk is not full.",
  signed_in: "The Google client cannot change while an account is saved for Google Colab, because only this client can renew its sign-in. Sign out of every saved account first with: ocx logout google-colab",
  client_file_too_large: "This file is too large to be a Google client file.",
  client_file_not_json: "This file is not valid JSON. Use the client file downloaded from Google Cloud.",
  client_file_web: "This is a Google client of type \"Web application\". Create one of type \"Desktop app\" and import its file.",
  client_file_wrong_kind: "This is a Google credential file, but not an OAuth client. Create an OAuth client of type \"Desktop app\" and import its file.",
  client_file_not_desktop: "This is not a Google OAuth client file of type \"Desktop app\": it has no \"installed\" section.",
  client_id_invalid: "The client file has no valid client_id. Download it again from Google Cloud.",
  client_secret_missing: "The client file has no valid client_secret. Google shows the secret only when it is created: add a new secret to the client, then download the file again.",
} as const;

export type ColabSettingsErrorCode = keyof typeof messages;

export class ColabSettingsError extends Error {
  readonly httpStatus: 400 | 409;

  constructor(readonly code: ColabSettingsErrorCode) {
    super(messages[code]);
    this.name = "ColabSettingsError";
    this.httpStatus = code.startsWith("client_") ? 400 : 409;
  }
}

export interface ColabLimits {
  maxRuntimes?: number;
  maxRuntimeMinutes?: number;
}

const LIMIT_NAMES = ["maxRuntimes", "maxRuntimeMinutes"] as const satisfies readonly (keyof ColabLimits)[];

export interface ColabState {
  client: GoogleOAuthClient | null;
  agentAccess: boolean;
  limits: ColabLimits;
}

let lastRead: { path: string; client: GoogleOAuthClient | null; grants: Set<string> } | undefined;

function observedAccounts() {
  try { return peekAuthStore()[GOOGLE_COLAB_PROVIDER_ID]?.accounts ?? []; }
  catch { return []; }
}

function rememberClient(path: string, client: GoogleOAuthClient | null): void {
  const accounts = observedAccounts();
  lastRead = { path, client, grants: new Set(accounts.flatMap(row => row.loginId ? [row.loginId] : [])) };
}

export function prepareColabGrant(client: GoogleOAuthClient): (id: string, issued: OAuthCredentials) => void {
  const path = getColabStatePath();
  const state = readSettings(true);
  if (!sameGoogleClient(resolveGoogleClient(GOOGLE_COLAB_PROVIDER_ID, state.client).client, client)) {
    throw new ColabSettingsError("signed_in");
  }
  const imported = state.client ? client : null;
  const grants = new Set(lastRead?.path === path ? lastRead.grants : []);
  return (id, issued) => {
    if (path !== getColabStatePath()) return;
    const row = observedAccounts().find(account => account.id === id);
    if (!row?.loginId || row.credential.accountId !== issued.accountId || row.credential.refresh !== issued.refresh
      || row.credential.access !== issued.access || row.credential.expires !== issued.expires) return;
    if (lastRead?.path === path && sameGoogleClient(lastRead.client, imported)) {
      for (const grant of lastRead.grants) grants.add(grant);
    }
    grants.add(row.loginId);
    lastRead = { path, client: imported, grants };
  };
}

function cachedSignedInClient(path: string): GoogleOAuthClient | null | undefined {
  const cached = lastRead;
  if (cached?.path !== path) return undefined;
  const accounts = observedAccounts();
  if (!accounts.length || !accounts.every(row => row.loginId && cached.grants.has(row.loginId))) {
    lastRead = undefined;
    return undefined;
  }
  return cached.client;
}

export { getColabStatePath };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validClient(value: Record<string, unknown>): GoogleOAuthClient | ColabSettingsErrorCode {
  const { client_id: clientId, client_secret: clientSecret } = value;
  if (!isGoogleClientId(clientId)) return "client_id_invalid";
  if (!isGoogleClientSecret(clientSecret)) return "client_secret_missing";
  return { clientId, clientSecret };
}

function validLimits(value: unknown): ColabLimits | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const limits: ColabLimits = {};
  for (const key of LIMIT_NAMES) {
    const limit = value[key];
    if (limit === undefined) continue;
    if (!Number.isSafeInteger(limit) || (limit as number) < 1) return null;
    limits[key] = limit as number;
  }
  return limits;
}

export function readColabState(): ColabState {
  return readSettings(false);
}

function readSettings(initializeForLogin: boolean): ColabState {
  const path = getColabStatePath();
  hardenExistingSecret(path);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) {
      let auth;
      try { auth = normalizeAuthStoreBuffer(readFileSync(getAuthStorePath())); }
      catch (cause) {
        if (!isMissingPathError(cause)) throw new ColabSettingsError("settings_unreadable");
      }
      if (auth?.kind === "malformed") throw new ColabSettingsError("settings_unreadable");
      if (auth?.kind === "ready" && auth.store[GOOGLE_COLAB_PROVIDER_ID]) throw new ColabSettingsError("settings_missing");
      const defaults = { client: null, agentAccess: false, limits: {} };
      if (initializeForLogin) writeColabState(defaults);
      return defaults;
    }
    throw new ColabSettingsError("settings_unreadable");
  }
  const stored = parseJson(text, "settings_damaged");
  if (!isRecord(stored) || stored.version !== STATE_VERSION || typeof stored.agentAccess !== "boolean") {
    throw new ColabSettingsError("settings_damaged");
  }
  const limits = validLimits(stored.limits);
  const client = stored.client === undefined ? cachedSignedInClient(path) ?? null : isRecord(stored.client) ? validClient(stored.client) : "client_id_invalid";
  if (limits === null || typeof client === "string") throw new ColabSettingsError("settings_damaged");
  if (stored.client !== undefined || !client) rememberClient(path, client);
  return { client, agentAccess: stored.agentAccess, limits };
}

function parseJson(text: string, failure: ColabSettingsErrorCode): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new ColabSettingsError(failure);
  }
}

function writeColabState(state: ColabState): void {
  const dir = getConfigDir();
  const text = `${JSON.stringify({
    version: STATE_VERSION,
    ...(state.client ? { client: { client_id: state.client.clientId, client_secret: state.client.clientSecret } } : {}),
    agentAccess: state.agentAccess,
    limits: state.limits,
  }, null, 2)}\n`;
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(getColabStatePath(), text);
    if (lastRead?.path !== getColabStatePath() || !sameGoogleClient(lastRead.client, state.client)) {
      lastRead = { path: getColabStatePath(), client: state.client, grants: new Set() };
    }
  } catch {
    throw new ColabSettingsError("settings_not_saved");
  }
}

export function pauseForColabPromotion(): void {
  const state = readColabState();
  if (state.agentAccess) writeColabState({ ...state, agentAccess: false });
}

function mutateColabState(change: (state: ColabState) => ColabState | null): boolean {
  try {
    return withConfigMutationLockSync(() => {
      const next = change(readColabState());
      if (next) writeColabState(next);
      return next !== null;
    });
  } catch (error) {
    if (!(error instanceof ConfigMutationLockError)) throw error;
    const busy = (error.cause as { code?: unknown } | undefined)?.code === "SQLITE_BUSY";
    throw new ColabSettingsError(busy ? "settings_busy" : "settings_not_saved");
  }
}

export interface ColabClientSummary {
  source: ResolvedGoogleClient["source"];
  projectNumber: string | null;
}

export function summarizeColabClient(imported: GoogleOAuthClient | null): ColabClientSummary {
  const { source, client } = resolveGoogleClient(GOOGLE_COLAB_PROVIDER_ID, imported);
  return { source, projectNumber: client ? googleProjectNumber(client) : null };
}

export function readColabClient(): GoogleOAuthClient | null {
  return readColabState().client;
}

export function readColabRenewalClient(): GoogleOAuthClient | null {
  try {
    return readColabState().client;
  } catch (error) {
    if (!(error instanceof ColabSettingsError)) throw error;
    const cached = cachedSignedInClient(getColabStatePath());
    if (cached === undefined && error.code === "settings_missing") return null;
    if (cached === undefined) throw error;
    return cached;
  }
}

export function parseColabClientFile(text: string): GoogleOAuthClient {
  if (Buffer.byteLength(text, "utf8") > COLAB_CLIENT_FILE_MAX_BYTES) throw new ColabSettingsError("client_file_too_large");
  const file = parseJson(text, "client_file_not_json");
  if (!isRecord(file)) throw new ColabSettingsError("client_file_not_desktop");
  if (!isRecord(file.installed)) {
    if (isRecord(file.web)) throw new ColabSettingsError("client_file_web");
    throw new ColabSettingsError(typeof file.type === "string" ? "client_file_wrong_kind" : "client_file_not_desktop");
  }
  const client = validClient(file.installed);
  if (typeof client === "string") throw new ColabSettingsError(client);
  return client;
}

function assertSignedOut(): void {
  if (getAccountSet(GOOGLE_COLAB_PROVIDER_ID)) throw new ColabSettingsError("signed_in");
}

export function importColabClient(text: string): boolean {
  const client = parseColabClientFile(text);
  return mutateColabState(state => {
    if (sameGoogleClient(state.client, client)) return null;
    assertSignedOut();
    return { ...state, client };
  });
}

export interface ColabSettingsChange {
  agentAccess?: boolean;
  limits?: { [Limit in keyof ColabLimits]?: number | null };
}

export function parseColabSettingsChange(value: unknown): ColabSettingsChange | undefined {
  if (!isRecord(value) || Object.keys(value).some(key => key !== "agentAccess" && key !== "limits")) return undefined;
  const { agentAccess, limits = {} } = value;
  if (agentAccess !== undefined && typeof agentAccess !== "boolean") return undefined;
  if (!isRecord(limits) || Object.keys(limits).some(key => !LIMIT_NAMES.includes(key as keyof ColabLimits))) return undefined;
  const given = Object.fromEntries(Object.entries(limits).filter(([, limit]) => limit !== null));
  return validLimits(given) ? { agentAccess, limits: limits as ColabSettingsChange["limits"] } : undefined;
}

export function updateColabSettings({ agentAccess, limits = {} }: ColabSettingsChange): Pick<ColabState, "agentAccess" | "limits"> {
  mutateColabState(state => {
    const next = { ...state.limits };
    for (const name of LIMIT_NAMES) {
      const limit = limits[name];
      if (limit === null) delete next[name];
      else if (limit !== undefined) next[name] = limit;
    }
    return { ...state, agentAccess: agentAccess ?? state.agentAccess, limits: next };
  });
  const { agentAccess: access, limits: current } = readColabState();
  return { agentAccess: access, limits: current };
}

export function removeColabClient(): boolean {
  return mutateColabState(state => {
    if (!state.client) return null;
    assertSignedOut();
    return { ...state, client: null };
  });
}
