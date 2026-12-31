import { createHash, randomUUID } from "node:crypto";
import { accountPauseDetailsSchema, accountPauseEvidenceSchema } from "../config/schema/account-auto-pause";
import { normalizeM365WebSession } from "../providers/m365-copilot-discovery";
import { normalizeWorkBuddyMetadata } from "../providers/workbuddy";
import { parseJsonStore } from "../state/format-guard";
import { parseAnthropicAccountThreshold } from "./anthropic-account-threshold";
import { normalizeAnthropicIdentity, normalizeAnthropicOrganizationScope } from "./anthropic-identity";
import { validateDevinApiBaseUrl } from "./devin/api-base";
import { normalizeGithubCopilotHost, validateCopilotApiBaseUrl } from "./github-copilot-host";
import { normalizeOAuthOrganizationName, normalizeOAuthPlan } from "./plan";
import { DEFAULT_ACCOUNT_PRIORITY, parseAccountPriority } from "./pool-kernel";
import type { OAuthStoreFields } from "./store-fields";
import type { OAuthCredentialSource, OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";
import { withoutUsedTokenPause } from "./used-token-pause";

export type AuthStore = Record<string, ProviderAccountSet>;

export type AuthStoreBufferSnapshot =
  | { readonly kind: "ready"; readonly store: AuthStore }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" };

const authStoreDecoder = new TextDecoder("utf-8", { fatal: true });
/** Providers whose account set is pinned to a single slot. */
export const SINGLE_SLOT_PROVIDERS = new Set(["chatgpt"]);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function credentialGeneration(cred: OAuthCredentials): string {
  return createHash("sha256").update(JSON.stringify([
    cred.refresh, cred.access, cred.expires,
    ...(cred.workbuddy ? [cred.workbuddy] : []),
    ...(cred.m365 ? [cred.m365] : []),
    ...(cred.githubCopilotHost ? [cred.githubCopilotHost] : []),
  ])).digest("hex");
}

export function anthropicCredentialFingerprint(account: ProviderAccount): string {
  return JSON.stringify([
    credentialGeneration(account.credential), account.credential.source,
    account.credential.accountId, account.loginId, account.addedAt,
  ]);
}

/** Opaque ownership for evidence. The revision distinguishes replacements that restore identical bytes. */
export function anthropicCredentialEvidenceKey(account: ProviderAccount): string {
  return createHash("sha256").update(JSON.stringify([
    account.credentialRevision?.sequence, account.credentialRevision?.id, anthropicCredentialFingerprint(account),
  ])).digest("hex");
}

function isCredentialSource(value: unknown): value is OAuthCredentialSource {
  return value === "oauth" || value === "local-cli" || value === "credential-file"
    || value === "environment" || value === "manual";
}

function cleanBoundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : undefined;
}

/** Registration values must survive store normalization unchanged. */
export function isStorableKiroClientPart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeKiroCredential(raw: unknown): OAuthCredentials["kiro"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const kiro = raw as NonNullable<OAuthCredentials["kiro"]>;
  const profileArn = cleanBoundedString(kiro.profileArn, 1024);
  const ssoRegion = cleanBoundedString(kiro.ssoRegion, 64);
  const apiRegion = cleanBoundedString(kiro.apiRegion, 64);
  const clientId = isStorableKiroClientPart(kiro.clientId) ? kiro.clientId : undefined;
  const clientSecret = isStorableKiroClientPart(kiro.clientSecret) ? kiro.clientSecret : undefined;
  if (!profileArn && !ssoRegion && !apiRegion && !clientId && !clientSecret) return undefined;
  return {
    ...(profileArn ? { profileArn } : {}),
    ...(ssoRegion ? { ssoRegion } : {}),
    ...(apiRegion ? { apiRegion } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
  };
}

function normalizeMuseCredential(raw: unknown): OAuthCredentials["muse"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const muse = raw as NonNullable<OAuthCredentials["muse"]>;
  const oauthAccessToken = cleanBoundedString(muse.oauthAccessToken, 4096);
  if (!oauthAccessToken) return undefined;
  const userId = cleanBoundedString(muse.userId, 128);
  const tierName = cleanBoundedString(muse.tierName, 128);
  const mintedAt = typeof muse.mintedAt === "number" && Number.isFinite(muse.mintedAt) ? muse.mintedAt : undefined;
  return {
    oauthAccessToken,
    ...(userId ? { userId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(mintedAt !== undefined ? { mintedAt } : {}),
  };
}

export function normalizeCredential(cred: unknown): OAuthCredentials | null {
  if (!cred || typeof cred !== "object") return null;
  const candidate = cred as Partial<OAuthCredentials>;
  if (typeof candidate.access !== "string" || typeof candidate.refresh !== "string" || typeof candidate.expires !== "number") {
    return null;
  }
  const normalized: OAuthCredentials = { access: candidate.access, refresh: candidate.refresh, expires: candidate.expires };
  if (typeof candidate.email === "string" && candidate.email.length > 0) normalized.email = candidate.email;
  if (typeof candidate.accountId === "string" && candidate.accountId.length > 0) normalized.accountId = candidate.accountId;
  const workbuddy = normalizeWorkBuddyMetadata(candidate.workbuddy);
  if (workbuddy) normalized.workbuddy = workbuddy;
  const m365 = normalizeM365WebSession(candidate.m365);
  if (m365 && m365.accountId.toLowerCase() === normalized.accountId?.toLowerCase()) normalized.m365 = m365;
  const identity = normalizeAnthropicIdentity(candidate.anthropicIdentity, candidate.access);
  if (identity) normalized.anthropicIdentity = identity;
  const organizationScope = normalizeAnthropicOrganizationScope(candidate.anthropicOrganizationScope, candidate.access);
  if (organizationScope) normalized.anthropicOrganizationScope = organizationScope;
  if (candidate.plan !== undefined) normalized.plan = normalizeOAuthPlan(candidate.plan) ?? null;
  if (candidate.organizationName !== undefined) normalized.organizationName = normalizeOAuthOrganizationName(candidate.organizationName) ?? null;
  if (isCredentialSource(candidate.source)) normalized.source = candidate.source;
  if (typeof candidate.projectId === "string" && candidate.projectId.length > 0) normalized.projectId = candidate.projectId;
  let copilotHost: string | undefined;
  if (candidate.githubCopilotHost !== undefined) {
    copilotHost = normalizeGithubCopilotHost(candidate.githubCopilotHost);
    if (!copilotHost) return null;
    normalized.githubCopilotHost = copilotHost;
  }
  if (typeof candidate.apiBaseUrl === "string" && candidate.apiBaseUrl.length > 0) {
    const validated = (copilotHost !== undefined
      ? validateCopilotApiBaseUrl(candidate.apiBaseUrl, copilotHost)
      : validateCopilotApiBaseUrl(candidate.apiBaseUrl)) ?? validateDevinApiBaseUrl(candidate.apiBaseUrl);
    if (validated) normalized.apiBaseUrl = validated;
  }
  const kiro = normalizeKiroCredential(candidate.kiro);
  if (kiro) normalized.kiro = kiro;
  const muse = normalizeMuseCredential(candidate.muse);
  if (muse) normalized.muse = muse;
  return normalized;
}

/** Deterministic 128-bit SHA-256 account id so unpersisted legacy stores stay stable across loads. */
export function newAccountId(cred: OAuthCredentials): string {
  const identity = cred.accountId ?? cred.email ?? cred.refresh;
  return createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

/** Explicit login/reauth clears an automatic pause (carrying pauseDetails); operator pauses stay. */
export function clearAutomaticPauseForLogin(set: ProviderAccountSet, account: ProviderAccount): boolean {
  if (account.paused !== true || !account.pauseDetails) return false;
  delete account.paused;
  delete account.pauseDetails;
  delete account.pauseEvidence;
  account.pauseRevision = randomUUID();
  advancePolicyRevision(set);
  return true;
}

export function clearAccountReauthMarks(account: ProviderAccount): void {
  delete account.needsReauth;
  delete account.needsReauthReason;
  delete account.refreshAttentionGeneration;
}

export const isUsableAccount = (account: ProviderAccount): boolean => account.paused !== true && account.needsReauth !== true;

export function pickUsableFallbackAccount(accounts: readonly ProviderAccount[], excludeId?: string): ProviderAccount | undefined {
  return accounts.find(account => (excludeId === undefined || account.id !== excludeId) && isUsableAccount(account));
}

/** Advance selectionRevision for policy/eligibility changes while preserving pending manual or priority ownership. */
export function advancePolicyRevision(set: ProviderAccountSet, priorityWrite = false): void {
  const previous = set.selectionRevision;
  set.selectionRevision = randomUUID();
  if (previous !== undefined && set.manualSelectionRevision === previous) {
    set.manualSelectionRevision = set.selectionRevision;
    delete set.priorityRevision;
    return;
  }
  delete set.manualSelectionRevision;
  if (priorityWrite || (previous !== undefined && set.priorityRevision === previous)) set.priorityRevision = set.selectionRevision;
  else delete set.priorityRevision;
}

/** Allocate a persisted slot id without reusing any existing account's ownership key. */
export function distinctAccountId(cred: OAuthCredentials, accounts: readonly ProviderAccount[]): string {
  const base = newAccountId(cred);
  const occupied = new Set(accounts.map(account => account.id));
  if (!occupied.has(base)) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
}

export function normalizeAccount(value: unknown): ProviderAccount | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<ProviderAccount>;
  if (typeof entry.id !== "string" || entry.id.length === 0) return null;
  const credential = normalizeCredential(entry.credential);
  if (!credential) return null;
  const candidate = withoutUsedTokenPause(entry, credential.refresh);
  const account: ProviderAccount = { id: entry.id, credential };
  if (candidate.usedTokenPause) account.usedTokenPause = candidate.usedTokenPause;
  if (typeof candidate.alias === "string" && candidate.alias.trim()) account.alias = candidate.alias.trim();
  if (candidate.needsReauth === true) account.needsReauth = true;
  if (candidate.refreshAttentionGeneration === credentialGeneration(credential)) {
    account.refreshAttentionGeneration = candidate.refreshAttentionGeneration;
  }
  if (candidate.paused === true) {
    account.paused = true;
    const details = accountPauseDetailsSchema.safeParse(candidate.pauseDetails);
    if (details.success) account.pauseDetails = details.data;
    const evidence = details.success ? accountPauseEvidenceSchema.safeParse(candidate.pauseEvidence) : undefined;
    if (evidence?.success) account.pauseEvidence = evidence.data;
  }
  if (typeof candidate.pauseRevision === "string") account.pauseRevision = candidate.pauseRevision;
  const threshold = parseAnthropicAccountThreshold(candidate.autoSwitchThresholdOverride);
  if (threshold !== null) account.autoSwitchThresholdOverride = threshold;
  const priority = parseAccountPriority(candidate.priority);
  if (priority !== null && priority !== DEFAULT_ACCOUNT_PRIORITY) account.priority = priority;
  if (candidate.needsReauth === true && candidate.needsReauthReason === "verify_account") {
    account.needsReauthReason = "verify_account";
    if (candidate.needsReauthCause === "tos_violation") account.needsReauthCause = "tos_violation";
  }
  if (typeof candidate.addedAt === "number") account.addedAt = candidate.addedAt;
  if (typeof candidate.loginId === "string" && UUID_RE.test(candidate.loginId)) account.loginId = candidate.loginId;
  if (typeof candidate.loginOnlyRegistrationId === "string" && UUID_RE.test(candidate.loginOnlyRegistrationId)) {
    account.loginOnlyRegistrationId = candidate.loginOnlyRegistrationId;
  }
  const revision = candidate.credentialRevision;
  if (revision && Number.isSafeInteger(revision.sequence) && revision.sequence > 0
    && typeof revision.id === "string" && UUID_RE.test(revision.id)) {
    account.credentialRevision = { sequence: revision.sequence, id: revision.id };
  }
  if (candidate.loginOrigin === "kiro-device") account.loginOrigin = candidate.loginOrigin;
  return account;
}

export const isReadableAccount = (entry: unknown): boolean => normalizeAccount(entry) !== null;

function normalizeAccountSet(raw: unknown): { set: ProviderAccountSet | null; wasLegacy: boolean; parsed?: (ProviderAccount | null)[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { set: null, wasLegacy: false };
  const candidate = raw as Partial<ProviderAccountSet>;
  if (Array.isArray(candidate.accounts)) {
    const parsed = candidate.accounts.map(normalizeAccount);
    const accounts = parsed.filter((a): a is ProviderAccount => a !== null);
    if (accounts.length === 0) return { set: null, wasLegacy: false, parsed };
    const selected = candidate.activeAccountId;
    const present = typeof selected === "string" && selected.length > 0 && candidate.accounts.some(row => row?.id === selected);
    const active = present && accounts.some(account => account.id === selected)
      ? selected
      : (present ? pickUsableFallbackAccount(accounts)?.id : undefined) ?? accounts[0]!.id;
    const set: ProviderAccountSet = { activeAccountId: active, accounts };
    if (present && typeof candidate.selectionRevision === "string" && UUID_RE.test(candidate.selectionRevision)) {
      set.selectionRevision = candidate.selectionRevision;
      if (active === selected) {
        if (candidate.priorityRevision === set.selectionRevision) set.priorityRevision = candidate.priorityRevision;
        if (candidate.manualSelectionRevision === set.selectionRevision) set.manualSelectionRevision = candidate.manualSelectionRevision;
      }
    }
    return { set, wasLegacy: false, parsed };
  }
  const cred = normalizeCredential(raw);
  if (!cred) return { set: null, wasLegacy: false };
  const id = newAccountId(cred);
  return { set: { activeAccountId: id, accounts: [{ id, credential: cred }] }, wasLegacy: true };
}

export function countLocalOAuthCredentialSlots(raw: Record<string, unknown> | null): number {
  if (raw === null) return 0;
  let count = 0;
  for (const value of Object.values(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OAuth provider row");
    const row = value as Record<string, unknown>;
    if (Object.hasOwn(row, "accounts")) {
      if (!Array.isArray(row.accounts) || typeof row.activeAccountId !== "string") throw new Error("Invalid OAuth account set");
      const ids = new Set<string>();
      for (const entry of row.accounts) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid OAuth account");
        const account = entry as Record<string, unknown>;
        if (typeof account.id !== "string" || !account.id || ids.has(account.id)
          || !normalizeCredential(account.credential)) throw new Error("Invalid OAuth credential slot");
        ids.add(account.id);
        count += 1;
      }
    } else {
      if (!normalizeCredential(row)) throw new Error("Invalid legacy OAuth credential");
      count += 1;
    }
  }
  return count;
}

export function normalizeAuthStore(raw: unknown, fields?: OAuthStoreFields): { store: AuthStore; hadLegacy: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { store: {}, hadLegacy: false };
  const normalized: AuthStore = Object.create(null);
  let hadLegacy = false;
  for (const [provider, value] of Object.entries(raw)) {
    const { set, wasLegacy, parsed } = normalizeAccountSet(value);
    fields?.capture(provider, value, set, parsed);
    if (set) normalized[provider] = set;
    if (wasLegacy) hadLegacy = true;
  }
  return { store: normalized, hadLegacy };
}

export function normalizeAuthStoreBuffer(buffer: Uint8Array | null): AuthStoreBufferSnapshot {
  if (buffer === null) return { kind: "absent" };
  try {
    const parsed = parseJsonStore("auth", authStoreDecoder.decode(buffer));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "malformed" };
    const { store } = normalizeAuthStore(parsed);
    if (Object.keys(parsed).length > 0 && Object.keys(store).length === 0) return { kind: "malformed" };
    return { kind: "ready", store };
  } catch {
    return { kind: "malformed" };
  }
}
