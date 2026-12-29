import { parseJsonStore } from "../state/format-guard";
import { readCredentialDocument, type CredentialDocument, type CredentialStoreAccess } from "../local-credentials/store-document";
import { OAuthStoreFields } from "./store-fields";
import { publishCredentialSync } from "../local-credentials/generation";
import { generationAlreadyReconciled, generationWriterIsStale } from "../lib/generation-fence";
import { notifyAuthStoreLoaded } from "../lib/decision-quota-sink";
import { isPassiveRead } from "../lib/passive-read";
import { holdWriterEpoch, withHomePublicationAuthority } from "../runtime/home-lease";
import {
  accountPauseDetailsSchema,
  accountPauseEvidenceSchema,
} from "../config/schema/account-auto-pause";
import {
  mergeOAuthOrganizationName,
  normalizeOAuthOrganizationName,
  normalizeOAuthPlan,
  mergeOAuthPlan,
  withMergedOAuthLabels,
} from "./plan";
import {
  anthropicOrganization,
  anthropicOrganizationsConflict,
  normalizeAnthropicIdentity,
  normalizeAnthropicOrganizationScope,
  mergeAnthropicIdentity,
} from "./anthropic-identity";
import {
  findAnthropicImportSlot,
  findAnthropicLoginSlot,
  observeAnthropicLoginContinuity,
  observeAnthropicSlotOrganizations,
} from "./anthropic-login-slot";
import { AccountSwitchRefusedError, LoginChangedDuringRemovalError, loginOnlyReservations, reservationOwnerGone } from "./store-login-only";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { normalizeWorkBuddyMetadata } from "../providers/workbuddy";
import { normalizeM365WebSession } from "../providers/m365-copilot-discovery";
import {
  findKiroAccountForLogin,
  withRetainedKiroUser,
} from "./kiro-account-identity";
import {
  isAnthropicInstanceId,
  type AnthropicInstanceId,
} from "../providers/anthropic-instance-id";
import {
  assertNoCrossAnthropicRegistration,
  assertAnthropicCredentialSource,
  assertAnthropicInstanceLoginConfig,
} from "./store-anthropic-instance";

import {
  errorCode,
  createOAuthFileLock,
  type OAuthFileLockGuard, type OAuthFileLockOptions,
} from "./refresh-intent";
export {
  getAuthRefreshIntentLockPath,
  getAuthRefreshIntentPath,
  readOAuthRefreshIntent,
  peekOAuthRefreshIntent,
  createOAuthFileLock,
  OAUTH_REFRESH_LOCK_WAIT_MS,
  createOAuthRefreshIntentLock,
  OAuthFileLockError,
} from "./refresh-intent";
export type {
  OAuthRefreshIntent,
  OAuthFileLockOptions,
  OAuthFileLockGuard,
} from "./refresh-intent";
/**
 * OAuth token store at ~/.opencodex/auth.json, keyed by provider name.
 *
 * Multiauth shape (260706): each provider value is a ProviderAccountSet
 * `{ activeAccountId, accounts: [{ id, credential, needsReauth?, addedAt? }] }`.
 * Legacy single-credential values (`{ access, refresh, expires, ... }`) normalize on load,
 * and the first new-shape persist writes a one-time `auth.json.pre-multiauth` backup so a
 * downgraded loader (which silently drops unknown shapes) cannot destroy refresh tokens.
 * Destructive mutations (logout, account deletion, provider deletion) remove the affected
 * provider's entry from that backup, and the file once nothing is left, so deleted
 * credentials are not retained while other providers keep their downgrade recovery.
 *
 * Exceptions:
 * - `chatgpt` stays single-slot (always replaced): codex-auth-api uses it as a scratch slot
 *   for Codex pool logins, which have their own ledger (codex-accounts.json).
 * - A login-only sign-in keeps every account, but a login never selects one: only the user switches.
 * - Credentials without identity (no accountId/email) replace the active slot on a normal
 *   login: their refresh tokens rotate, so a derived id would duplicate the same human on every
 *   re-login. An explicit add-account login instead preserves the prior slot and appends a
 *   distinct one. Kimi extracts JWT `user_id`/`sub` as accountId; Cursor extracts JWT `sub` —
 *   both append distinct identified accounts under multiauth.
 */
// A sibling row (Kimi (Responses)) addresses its owner's slot in every account-set API below.
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "./credential-siblings";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir, atomicWriteFile, hardenConfigDir, hardenExistingSecret, withConfigMutationLockSync, loadConfig } from "../config";
import { usedTokenDigest, withoutUsedTokenPause } from "./used-token-pause";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { recordOwnedConfigPath, registerOwnedConfigPath, type OwnedPathRegistration } from "../lib/config-ownership";
import { MAX_PENDING_OAUTH_MUTATIONS } from "../lib/translator-budget";
import { publishAccountSelection, publishOAuthAccountPauseChange, publishOAuthAccountRoutingPolicyChange } from "../lib/account-selection-events";
import {
  captureConfigGeneration,
  type GenerationContext,
} from "../lib/state-store-sweeper";
import { normalizeGithubCopilotHost, validateCopilotApiBaseUrl } from "./github-copilot-host";
import { validateDevinApiBaseUrl } from "./devin/api-base";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { withCredentialPublicationFenceAsync } from "../local-credentials/publication-fence";
import { mustNotSend } from "./credential-protocol/blocked";
import { isOlderOwnerGone } from "./credential-protocol/older-owner";
import { credentialGrant } from "./credential-protocol/grant";
import { credentialProviderPolicy } from "./credential-protocol/provider-class";
import { parseAnthropicAccountThreshold } from "./anthropic-account-threshold";
import { DEFAULT_ACCOUNT_PRIORITY, parseAccountPriority } from "./pool-kernel";
import type { OAuthAccountSelection, OAuthCredentialSource, OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";

export type AuthStore = Record<string, ProviderAccountSet>;

export type AuthStoreBufferSnapshot =
  | { readonly kind: "ready"; readonly store: AuthStore }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" };

const authStoreDecoder = new TextDecoder("utf-8", { fatal: true });
let lastReconciledGeneration = 0;
let liveOAuthAccountKeys = new Set<string>();

function oauthAccountKey(provider: string, accountId: string): string {
  return `${provider}\0${accountId}`;
}

export function reconcileOAuthReauthState(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  liveOAuthAccountKeys = new Set(context.oauthAccountKeys);
  lastReconciledGeneration = context.generation;
  return 0;
}

/** Test-only isolation for suites that exercise generation reconciliation. */
export function resetOAuthReauthReconcileStateForTests(): void {
  lastReconciledGeneration = 0;
  liveOAuthAccountKeys = new Set();
}

/** Providers whose account set is pinned to a single slot (see module doc). */
const SINGLE_SLOT_PROVIDERS = new Set(["chatgpt"]);

export function getAuthStorePath(): string {
  return join(getConfigDir(), "auth.json");
}
export function getAuthStoreLockPath(): string { return join(getConfigDir(), "auth.store.lock"); }
export function credentialGeneration(cred: OAuthCredentials): string {
  return createHash("sha256").update(JSON.stringify([cred.refresh, cred.access, cred.expires, ...(cred.workbuddy ? [cred.workbuddy] : []), ...(cred.m365 ? [cred.m365] : []), ...(cred.githubCopilotHost ? [cred.githubCopilotHost] : [])])).digest("hex");
}

function anthropicCredentialFingerprint(account: ProviderAccount): string {
  return JSON.stringify([credentialGeneration(account.credential), account.credential.source,
    account.credential.accountId, account.loginId, account.addedAt]);
}

/** Opaque ownership for evidence. The revision distinguishes replacements that restore identical bytes. */
export function anthropicCredentialEvidenceKey(account: ProviderAccount): string {
  return createHash("sha256").update(JSON.stringify([
    account.credentialRevision?.sequence, account.credentialRevision?.id, anthropicCredentialFingerprint(account),
  ])).digest("hex");
}

/** The observe-only buffer and peek APIs skip permission repair. */
function readAuthDocument(access: CredentialStoreAccess): CredentialDocument {
  const path = getAuthStorePath();
  hardenConfigDir();
  hardenExistingSecret(path);
  return readCredentialDocument("auth", path, access);
}

export function loadAuthStore(): AuthStore {
  // A passive ownership check (a Remote Link Child, #6959) must see an external replacement
  // without repairing, hardening, or publishing a roster. It cannot establish ownership of an
  // unreadable store, so a corrupt file reads as empty rather than being backed up here.
  if (isPassiveRead()) {
    try { return peekAuthStore(); } catch { return {}; }
  }
  let store: AuthStore;
  try { store = normalizeAuthStore(readAuthDocument("read").raw).store; }
  catch { store = {}; }
  notifyAuthStoreLoaded(store);
  return store;
}

/**
 * Pure normalization for auth-store bytes already read by another owner.
 * This function performs no filesystem consultation, hardening, backup, or persistence.
 */
export function normalizeAuthStoreBuffer(buffer: Uint8Array | null): AuthStoreBufferSnapshot {
  if (buffer === null) return { kind: "absent" };
  try {
    const parsed = parseJsonStore("auth", authStoreDecoder.decode(buffer));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "malformed" };
    }
    const { store } = normalizeAuthStore(parsed);
    if (Object.keys(parsed).length > 0 && Object.keys(store).length === 0) {
      return { kind: "malformed" };
    }
    return { kind: "ready", store };
  } catch {
    return { kind: "malformed" };
  }
}

/**
 * Observe-only auth store read for diagnostics (`ocx doctor` / status).
 * Does not chmod paths or backup invalid JSON — corrupt files are treated as empty.
 */
export function peekAuthStore(): AuthStore {
  const path = getAuthStorePath();
  if (!existsSync(path)) return {};
  const snapshot = normalizeAuthStoreBuffer(readFileSync(path));
  return snapshot.kind === "ready" ? snapshot.store : {};
}

/** Atomically write the auth store with owner-only permissions, then hand it to the opt-in decision-quota slot. */
function persist(store: AuthStore, document: CredentialDocument, fields: OAuthStoreFields, guard: OAuthFileLockGuard): void {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    try { chmodSync(dir, 0o700); } catch { /* best-effort on existing dir */ }
  }
  hardenConfigDir();
  const disk = fields.render(store);
  let releaseEpoch: (() => void) | undefined;
  try {
    withHomePublicationAuthority(dir, () => publishCredentialSync(() => atomicWriteFile(getAuthStorePath(), JSON.stringify(disk, null, 2) + "\n", undefined, {
      beforeRename: () => {
        if (!guard.isMine()) throw new OAuthMutationBusyError("auth.json was changed by another process meanwhile, try again");
        releaseEpoch = holdWriterEpoch(dir);
      },
      validateBeforeRename: document.validateBeforeRename,
      afterRename: () => { releaseEpoch?.(); },
    })));
  } finally {
    // Also after a failed rename. Releasing twice is harmless.
    releaseEpoch?.();
  }
  notifyAuthStoreLoaded(store);
}

/**
 * One-time downgrade safety net: the first time we persist the NEW shape over a file that
 * still contains legacy single-credential entries, keep a pristine copy. An older opencodex
 * would silently drop the new shape (normalizeCredential -> null) and then persist an empty
 * store, destroying refresh tokens; the backup makes that recoverable.
 */
function backupLegacyOnce(): void {
  const path = getAuthStorePath();
  const backup = `${path}.pre-multiauth`;
  // Any existing entry, including a dangling symlink existsSync would call absent, is left
  // alone, and the copy is exclusive, so credentials are never written through a link.
  if (!existsSync(path) || directoryEntryExists(backup)) return;
  // Register before creating, so no credential copy ever exists without its manifest entry. The
  // entry is checked absent above and the copy below is exclusive, so nothing existing is adopted.
  let registration: OwnedPathRegistration;
  try {
    registration = registerOwnedConfigPath(getConfigDir(), backup);
  } catch {
    // Uninstall in progress, or a busy ownership lock: defer the migration. The legacy store stays
    // as it is and the next mutation backs it up again.
    throw new Error("OAuth store migration deferred: its recovery backup could not be registered for uninstall; retry shortly.");
  }
  if (registration === "full") {
    // An owned home whose manifest is full: a copy made now would survive uninstall with the legacy
    // credentials in it. Migrate without the downgrade copy instead of blocking credential writes.
    console.warn("[oauth] Recovery backup skipped: the uninstall ownership manifest is full.");
    return;
  }
  try {
    publishCredentialSync(() => copyFileSync(path, backup, fsConstants.COPYFILE_EXCL));
    try { chmodSync(backup, 0o600); } catch { /* best-effort */ }
  } catch { return; /* best-effort */ }
  // An unowned home still needs downgrade recovery; it has no manifest to record the copy in.
  if (registration === "unowned") console.warn("[oauth] Recovery backup created, but uninstall ownership registration failed.");
}

/**
 * Destructive mutations (logout, account deletion, provider deletion) remove the affected
 * providers from the downgrade backup: it holds a copy of the very credentials the user
 * removed. Entries for other providers stay, so their downgrade recovery survives; the file
 * goes once nothing is left. Account deletion drops the provider's whole legacy entry, since
 * a refreshed token cannot be matched to the account it came from. A backup entry that is
 * not a regular file is never followed or rewritten; a symlink is removed, while a directory
 * is left in place with a warning. A regular backup is replaced atomically when providers
 * remain and removed when none do. Best-effort like the create path: this runs after
 * persist, so a failure must not report a failed logout for an account that is already
 * gone; it warns instead. A stale uninstall-manifest entry is harmless:
 * removeOwnedConfigState skips paths that no longer exist.
 */
function scrubLegacyBackup(providers: readonly string[]): void {
  const backup = `${getAuthStorePath()}.pre-multiauth`;
  try {
    const remaining = readLegacyBackupEntries(backup);
    for (const provider of providers) delete remaining[provider];
    publishCredentialSync(() => {
      if (Object.keys(remaining).length > 0) atomicWriteFileNoFollowUnclaimed(backup, `${JSON.stringify(remaining, null, 2)}\n`);
      else unlinkSync(backup);
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      console.warn(`[oauth] could not remove deleted credentials from the legacy credential backup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Provider entries of the backup; empty (so the file is removed) when unreadable or not a regular file. */
function readLegacyBackupEntries(backup: string): Record<string, unknown> {
  if (!lstatSync(backup).isFile()) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(backup, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

function directoryEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

function isCredentialSource(value: unknown): value is OAuthCredentialSource {
  return value === "oauth" || value === "local-cli" || value === "credential-file" || value === "environment" || value === "manual";
}

/** Registration values must survive store normalization unchanged. */
export function isStorableKiroClientPart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeCredential(cred: unknown): OAuthCredentials | null {
  if (!cred || typeof cred !== "object") return null;
  const candidate = cred as Partial<OAuthCredentials>;
  if (typeof candidate.access !== "string" || typeof candidate.refresh !== "string" || typeof candidate.expires !== "number") {
    return null;
  }
  const normalized: OAuthCredentials = {
    access: candidate.access,
    refresh: candidate.refresh,
    expires: candidate.expires,
  };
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
  if (candidate.organizationName !== undefined) {
    normalized.organizationName = normalizeOAuthOrganizationName(candidate.organizationName) ?? null;
  }
  if (isCredentialSource(candidate.source)) normalized.source = candidate.source;
  if (typeof candidate.projectId === "string" && candidate.projectId.length > 0) normalized.projectId = candidate.projectId;
  let copilotHost: string | undefined;
  if (candidate.githubCopilotHost !== undefined) {
    copilotHost = normalizeGithubCopilotHost(candidate.githubCopilotHost);
    // Fail closed: never strip an invalid persisted host and silently downgrade to github.com.
    if (!copilotHost) return null;
    normalized.githubCopilotHost = copilotHost;
  }
  if (typeof candidate.apiBaseUrl === "string" && candidate.apiBaseUrl.length > 0) {
    // Persist only allowlisted origins; drop anything else so auth.json cannot
    // become an SSRF springboard across reloads. Copilot and Devin are the two
    // providers whose host comes back from the network, and each owns its own
    // allowlist.
    const validated =
      (copilotHost !== undefined
        ? validateCopilotApiBaseUrl(candidate.apiBaseUrl, copilotHost)
        : validateCopilotApiBaseUrl(candidate.apiBaseUrl))
      ?? validateDevinApiBaseUrl(candidate.apiBaseUrl);
    if (validated) normalized.apiBaseUrl = validated;
  }
  if (candidate.kiro && typeof candidate.kiro === "object") {
    const kiro = candidate.kiro;
    const clean = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed && trimmed.length <= max && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : undefined;
    };
    const profileArn = clean(kiro.profileArn, 1024);
    const ssoRegion = clean(kiro.ssoRegion, 64);
    const apiRegion = clean(kiro.apiRegion, 64);
    const clientId = isStorableKiroClientPart(kiro.clientId) ? kiro.clientId : undefined;
    const clientSecret = isStorableKiroClientPart(kiro.clientSecret) ? kiro.clientSecret : undefined;
    if (profileArn || ssoRegion || apiRegion || clientId || clientSecret) {
      normalized.kiro = {
        ...(profileArn ? { profileArn } : {}),
        ...(ssoRegion ? { ssoRegion } : {}),
        ...(apiRegion ? { apiRegion } : {}),
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
    }
  }
  if (candidate.muse && typeof candidate.muse === "object") {
    const muse = candidate.muse;
    const cleanMuse = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed && trimmed.length <= max && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : undefined;
    };
    const oauthAccessToken = cleanMuse(muse.oauthAccessToken, 4096);
    const userId = cleanMuse(muse.userId, 128);
    const tierName = cleanMuse(muse.tierName, 128);
    const mintedAt = typeof muse.mintedAt === "number" && Number.isFinite(muse.mintedAt)
      ? muse.mintedAt
      : undefined;
    // oauthAccessToken is the only load-bearing member: without it there is nothing to
    // mint or probe with, and a row carrying only a tier label would be noise.
    if (oauthAccessToken) {
      normalized.muse = {
        oauthAccessToken,
        ...(userId ? { userId } : {}),
        ...(tierName ? { tierName } : {}),
        ...(mintedAt !== undefined ? { mintedAt } : {}),
      };
    }
  }
  return normalized;
}

/**
 * Stable collision-resistant account id. MUST be deterministic for a given credential:
 * legacy single-credential stores are re-normalized on EVERY load without being persisted,
 * so a time-salted id would differ between two loads (getAccountSet vs
 * getAccountCredential), surfacing as a spurious OAuthLoginRequiredError and making
 * refresh persists silently miss the account (rotated refresh token lost).
 *
 * Keep 128 bits of SHA-256 rather than the historical 32-bit prefix. Existing persisted
 * account ids are read as-is; only newly-derived ids and legacy normalization use this width.
 */
function newAccountId(cred: OAuthCredentials): string {
  const identity = cred.accountId ?? cred.email ?? cred.refresh;
  return createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

/**
 * An explicit login or reauthentication clears an AUTOMATIC pause (one that recorded
 * `pauseDetails`), because the evidence behind it described the replaced credential (#8398).
 * An operator pause carries no details and stays. Eligibility changed, so the selection revision
 * moves with a fresh pause revision, which also retires any auto-pause proposal captured before.
 */
function clearAutomaticPauseForLogin(set: ProviderAccountSet, account: ProviderAccount): boolean {
  if (account.paused !== true || !account.pauseDetails) return false;
  delete account.paused;
  delete account.pauseDetails;
  delete account.pauseEvidence;
  account.pauseRevision = randomUUID();
  advancePolicyRevision(set);
  return true;
}

/**
 * Advance the selection revision for a change that is not a new account choice (priority,
 * threshold, eligibility). A pending manual choice moves to the new revision so a restart still
 * honors it; otherwise a priority-owned revision stays priority-owned, so a restart does not read
 * the policy write as a manual choice of the current active account.
 */
function advancePolicyRevision(set: ProviderAccountSet, priorityWrite = false): void {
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
function distinctAccountId(cred: OAuthCredentials, accounts: readonly ProviderAccount[]): string {
  const base = newAccountId(cred);
  const occupied = new Set(accounts.map(account => account.id));
  if (!occupied.has(base)) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
}

function rotateLoginIdentity(provider: string, account: ProviderAccount): void {
  // A saved login predating registration IDs can already have jobs bound to its login ID.
  if (isLoginOnlyProviderId(provider)) account.loginOnlyRegistrationId ??= account.loginId ?? randomUUID();
  account.loginId = randomUUID();
}

function normalizeAccount(value: unknown): ProviderAccount | null {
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
    // Display-only and parsed on its own, so a malformed evidence row never costs the details.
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
  if (typeof candidate.loginId === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.loginId)) {
    account.loginId = candidate.loginId;
  }
  if (typeof candidate.loginOnlyRegistrationId === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.loginOnlyRegistrationId)) {
    account.loginOnlyRegistrationId = candidate.loginOnlyRegistrationId;
  }
  const revision = candidate.credentialRevision;
  if (revision && Number.isSafeInteger(revision.sequence) && revision.sequence > 0
    && typeof revision.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(revision.id)) {
    account.credentialRevision = { sequence: revision.sequence, id: revision.id };
  }
  if (candidate.loginOrigin === "kiro-device") account.loginOrigin = candidate.loginOrigin;
  return account;
}

/** Whether this version reads an entry of "accounts". It leaves the others out and keeps them in the file. */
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
    // When the saved account is opaque, use the same promotion order as logout.
    const active = present && accounts.some(account => account.id === selected)
      ? selected
      : (present ? accounts.find(account => !account.paused && !account.needsReauth)?.id : undefined) ?? accounts[0]!.id;
    const set: ProviderAccountSet = { activeAccountId: active, accounts };
    // A missing ID invalidates the old fence. An opaque account is still
    // present, so even readers using a fallback must observe its roster revision.
    if (present
      && typeof candidate.selectionRevision === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.selectionRevision)) {
      set.selectionRevision = candidate.selectionRevision;
      // The fallback never inherits a manual choice made for another account.
      if (active === selected) {
        if (candidate.priorityRevision === set.selectionRevision) set.priorityRevision = candidate.priorityRevision;
        if (candidate.manualSelectionRevision === set.selectionRevision) set.manualSelectionRevision = candidate.manualSelectionRevision;
      }
    }
    return { set, wasLegacy: false, parsed };
  }
  // Legacy single-credential value.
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

function normalizeAuthStore(raw: unknown, fields?: OAuthStoreFields): { store: AuthStore; hadLegacy: boolean } {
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

/**
 * In-process write serialization: every mutation runs load-modify-persist under this queue so
 * a guardian refresh persisting a non-active account cannot roll back a concurrent
 * active-account switch (lost update). Cross-process races are accepted (single proxy).
 */
const OAUTH_MUTATION_WAIT_MS = 30_000;
/** A lock left by a dead process is taken over after this age. */
const AUTH_STORE_LOCK_STALE_MS = 30_000;
/**
 * How long saving a refreshed token waits, first in the queue and then for the file lock. The
 * provider has already retired the old token, so giving up loses the login. This must be longer
 * than the stale age above; every other write keeps the 5-second file-lock default.
 */
export const REFRESHED_TOKEN_COMMIT_WAIT_MS = 35_000;
const oauthMutationEncoder = new TextEncoder();
let mutationTail: Promise<void> = Promise.resolve();
let pendingMutations = 0;
let mutationCurrentBytes = 0;
let mutationHighWaterBytes = 0;
interface QueuedOAuthMutation {
  started: boolean;
  settled: boolean;
  timeout?: ReturnType<typeof setTimeout>;
  run(): Promise<void>;
}
const mutationWaiters: QueuedOAuthMutation[] = [];
let mutationRunning = false;

export class OAuthMutationBusyError extends Error {
  readonly code = "oauth_mutation_busy";
  constructor(message = "OAuth mutation queue is busy") {
    super(message);
    this.name = "OAuthMutationBusyError";
  }
}

export function oauthMutationTailSnapshot(): { currentBytes: number; highWaterBytes: number; active: number } {
  return { currentBytes: mutationCurrentBytes, highWaterBytes: mutationHighWaterBytes, active: pendingMutations };
}

function retainedClosureStringBytes(values: readonly unknown[]): number {
  const visit = (value: unknown): number => {
    if (typeof value === "string") return oauthMutationEncoder.encode(value).byteLength;
    if (Array.isArray(value)) return value.reduce((sum, entry) => sum + visit(entry), 0);
    if (value && typeof value === "object") {
      return Object.entries(value as Record<string, unknown>)
        .reduce((sum, [key, entry]) => sum + oauthMutationEncoder.encode(key).byteLength + visit(entry), 0);
    }
    return 0;
  };
  return values.reduce<number>((sum, value) => sum + visit(value), 0);
}

function drainOAuthMutations(): void {
  if (mutationRunning) return;
  const next = mutationWaiters.shift();
  if (!next) return;
  if (next.settled) {
    drainOAuthMutations();
    return;
  }
  next.started = true;
  if (next.timeout) clearTimeout(next.timeout);
  mutationRunning = true;
  mutationTail = next.run().finally(() => {
    mutationRunning = false;
    drainOAuthMutations();
  });
}

function serializeMutation<T>(work: () => Promise<T>, retainedValues: readonly unknown[], waitMs = OAUTH_MUTATION_WAIT_MS): Promise<T> {
  if (pendingMutations >= MAX_PENDING_OAUTH_MUTATIONS) return Promise.reject(new OAuthMutationBusyError());
  pendingMutations += 1;
  const retainedBytes = retainedClosureStringBytes(retainedValues);
  mutationCurrentBytes += retainedBytes;
  mutationHighWaterBytes = Math.max(mutationHighWaterBytes, mutationCurrentBytes);

  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const entry: QueuedOAuthMutation = {
    started: false,
    settled: false,
    async run() {
      try {
        resolveResult(await work());
      } catch (error) {
        rejectResult(error);
      } finally {
        release();
      }
    },
  };
  const release = () => {
    if (entry.settled) return;
    entry.settled = true;
    pendingMutations -= 1;
    mutationCurrentBytes = Math.max(0, mutationCurrentBytes - retainedBytes);
  };
  entry.timeout = setTimeout(() => {
    if (entry.started || entry.settled) return;
    const index = mutationWaiters.indexOf(entry);
    if (index >= 0) mutationWaiters.splice(index, 1);
    release();
    rejectResult(new OAuthMutationBusyError("OAuth mutation queue wait timed out"));
  }, waitMs);
  // Only unref the long default wait. Short waitMs (tests) must stay ref'd:
  // on Windows Bun under `bun test --isolate`, an unref'd timer can fail to
  // fire while the head mutation holds an unresolved Promise, hanging the
  // waiter forever (#827 / full admission queue hang on windows-latest).
  if (waitMs >= OAUTH_MUTATION_WAIT_MS) entry.timeout.unref?.();
  mutationWaiters.push(entry);
  drainOAuthMutations();
  return result;
}
/** `now` and `sleep` are test seams. */
export type OAuthStoreLockOptions = Pick<OAuthFileLockOptions, "waitTimeoutMs" | "now" | "sleep">;
const accountTokenKey = (provider: string, account: ProviderAccount): string => JSON.stringify([provider, account.id, account.credential.refresh]);
const accountTokenKeys = (store: AuthStore): string[] => Object.entries(store).flatMap(([provider, set]) => set.accounts.map(account => accountTokenKey(provider, account)));

/**
 * A login can bring a token that is used up or on its way right now. The write that stores it also blocks it for
 * older versions, which know nothing about that. The end of the exchange, or the next start, lifts a needless block.
 */
function blockNewUsedTokens(store: AuthStore, known: ReadonlySet<string>): void {
  for (const [provider, set] of Object.entries(store)) {
    const policy = credentialProviderPolicy(provider);
    if (policy.class === "durable") continue;
    for (const account of set.accounts) {
      const { refresh } = account.credential;
      if (refresh === "" || account.usedTokenPause?.token === usedTokenDigest(refresh) || known.has(accountTokenKey(provider, account))) continue;
      if (mustNotSend(credentialGrant(policy.issuer, refresh))) account.usedTokenPause = { token: usedTokenDigest(refresh), at: Date.now() };
    }
  }
}

/**
 * The lock of auth.json. A writer of this version whose lock looks abandoned can still be suspended. It checks its
 * lock inside the publication fence before it replaces the file, and whoever takes a lock passes the fence once
 * before it reads. So such a writer is either finished by then or never publishes its old copy. Older versions check
 * nothing, so their lock is taken over only when their process is gone.
 */
async function lockAuthStore(options?: OAuthStoreLockOptions, purpose: "publish" | "registration" = "publish"): Promise<OAuthFileLockGuard> {
  const alive = new Map<string, number>();
  const guard = await createOAuthFileLock({
    ...options, path: getAuthStoreLockPath(), staleAfterMs: AUTH_STORE_LOCK_STALE_MS,
    // Registration can await a separate ledger write. Its owner must finish before takeover.
    mark: purpose === "publish" ? { fenced: 1 } : { registration: 1 },
    async mayRemove(bytes) {
      let content: { pid?: unknown; fenced?: unknown; registration?: unknown } = {};
      try { content = JSON.parse(bytes) ?? {}; } catch { /* half written: its owner had not read the file */ }
      if (content.registration === 1) return reservationOwnerGone(bytes);
      if (content.fenced === 1) return true;
      if ((alive.get(bytes) ?? 0) > performance.now()) return false;
      const gone = isOlderOwnerGone(content);
      if (!gone) alive.set(bytes, performance.now() + 5_000);
      return gone;
    },
  }).acquire();
  try { await withCredentialPublicationFenceAsync(getConfigDir(), async () => {}); }
  catch (error) { guard.release(); throw error; }
  return guard;
}

/** Returns once every write of auth.json that began before has ended or can no longer publish. */
export async function waitForAuthStoreWrites(): Promise<void> {
  (await lockAuthStore({ waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS })).release();
}

interface MutationOptions<T> {
  waitMs?: number;
  assertBeforePersist?: () => void;
  scrubLegacyBackup?: (result: T) => readonly string[];
  finalizeResult?: (result: T, store: AuthStore) => void;
  afterPersist?: (result: T) => void;
  withConfigLock?: boolean;
  lock?: OAuthStoreLockOptions;
}

export function mutateStore<T>(
  fn: (store: AuthStore) => T | Promise<T>, retainedValues: readonly unknown[] = [], options?: MutationOptions<T>,
): Promise<T> {
  return mutateAuthDocument(store => fn(store), retainedValues, options);
}

function mutateAuthDocument<T>(
  fn: (store: AuthStore, fields: OAuthStoreFields) => T | Promise<T>,
  retainedValues: readonly unknown[],
  options?: MutationOptions<T>,
  explicitLogin = false,
): Promise<T> {
  return serializeMutation(async () => {
    const guard = await lockAuthStore(options?.lock);
    try {
      const document = readAuthDocument(explicitLogin ? "login" : "write");
      const fields = new OAuthStoreFields();
      const { store, hadLegacy } = normalizeAuthStore(document.raw, fields);
      notifyAuthStoreLoaded(store);
      if (hadLegacy) backupLegacyOnce();
      const selections = new Map(Object.entries(store).map(([provider, set]) => [provider, {
        set,
        accountId: set.activeAccountId,
        revision: set.selectionRevision,
        accountIds: set.accounts.map(account => account.id),
        credentialRevisions: isAnthropicInstanceId(provider) ? new Map(set.accounts.map(account => [account.id, {
          fingerprint: anthropicCredentialFingerprint(account),
          revision: account.credentialRevision && { ...account.credentialRevision },
        }])) : undefined,
      }]));
      const knownTokens = new Set(accountTokenKeys(store));
      const result = await fn(store, fields);
      blockNewUsedTokens(store, knownTokens);
      // Only providers whose credentials this mutation actually removed leave the downgrade
      // backup; a no-op removal names none. The result decides, so it is read here.
      const scrubbedProviders = options?.scrubLegacyBackup?.(result) ?? [];
      if (!options?.withConfigLock) options?.assertBeforePersist?.();
      const changedProviders: string[] = [];
      for (const provider of new Set([...selections.keys(), ...Object.keys(store)])) {
        const before = selections.get(provider);
        const after = store[provider];
        if (!after) {
          if (before) {
            fields.advanceOpaqueSelection(provider, randomUUID());
            changedProviders.push(provider);
          }
          continue;
        }
        // A guarded removal may be waiting on the provider, outside the store lock. Renewals and
        // plan updates remain possible. A switch or a new survivor could invalidate the consent check.
        if (before && isLoginOnlyProviderId(provider) &&
            (before.accountId !== after.activeAccountId || (before.accountIds.length === 1 && after.accounts.length > 1))) {
          await checkRemoval(provider);
        }
        const replaced = before?.set !== after;
        if (isAnthropicInstanceId(provider)) {
          for (const account of after.accounts) {
            const previous = before?.credentialRevisions?.get(account.id);
            // Only this lock assigns revisions. A restored snapshot cannot reinstate an old proof.
            if (!replaced && previous?.fingerprint === anthropicCredentialFingerprint(account)) {
              account.credentialRevision = previous.revision;
            } else {
              const sequence = (previous?.revision?.sequence ?? 0) + 1;
              if (!Number.isSafeInteger(sequence)) throw new Error("OAuth credential revision exhausted");
              account.credentialRevision = { sequence, id: randomUUID() };
            }
          }
        }
        // An intentional revision (including pause and priority policy) must
        // survive reload. A revision synthesized below for deleting another
        // row must not overwrite a newer client's opaque selection.
        if (before?.revision !== after.selectionRevision) fields.acceptSelection(provider);
        const removed = fields.removedOpaqueAccount(provider)
          || before?.accountIds.some(id => !after.accounts.some(account => account.id === id));
        if (replaced || removed || before?.accountId !== after.activeAccountId) {
          // Replacement/rollback must never restore a previous generation. A common
          // selection commit already assigned its revision before forming its result.
          if (replaced || before?.revision === after.selectionRevision) after.selectionRevision = randomUUID();
          if (after.selectionRevision) fields.advanceOpaqueSelection(provider, after.selectionRevision);
        }
        if (!before || before.accountId !== after.activeAccountId || before.revision !== after.selectionRevision) {
          changedProviders.push(provider);
        }
      }
      // Receipt-producing mutations need the revision assigned by the bookkeeping above, not the
      // provisional value visible inside their callback. Finalization cannot await or mutate disk.
      options?.finalizeResult?.(result, store);
      const publish = () => { if (options?.withConfigLock) options.assertBeforePersist?.(); persist(store, document, fields, guard); };
      if (options?.withConfigLock) withConfigMutationLockSync(publish); else publish();
      if (scrubbedProviders.length > 0) scrubLegacyBackup(scrubbedProviders);
      // A committed observer may establish ordering before the generic selection
      // publication, but its failure can never turn a durable write into a reported failure.
      try { options?.afterPersist?.(result); } catch { /* The authoritative write already committed. */ }
      for (const provider of changedProviders) publishAccountSelection(provider, "oauth");
      return result;
    } finally { guard.release(); }
  }, retainedValues, options?.waitMs);
}

/** The ACTIVE account's credential for a provider (what requests should use). */
export function getCredential(provider: string): OAuthCredentials | null {
  const set = loadAuthStore()[oauthCredentialSlot(provider)];
  if (!set) return null;
  return set.accounts.find(a => a.id === set.activeAccountId)?.credential ?? null;
}

/**
 * Persist a credential as the ACTIVE account. Identity-matching (accountId ?? email) upserts
 * the same human's slot; a new identity appends a new account. Credentials without identity
 * (rotating refresh tokens would fabricate duplicates) and single-slot providers replace the
 * active slot / whole set instead. An explicit add-account login can preserve the legacy slot;
 * an identity-less credential then gets its deterministic refresh-derived account id.
 */
export interface OAuthCredentialWriteReceipt {
  provider: string;
  accountId: string;
  credentialGeneration: string;
  selectionRevision: string | undefined;
  previousActiveAccountId: string | undefined;
  previousAccount: ProviderAccount | undefined;
}

/** Recheck B immediately before persist, including writes queued behind another mutation. */
function registrationPersistGuard(provider: string, assertBeforePersist?: () => void): (() => void) | undefined {
  if (provider !== "anthropic2") return assertBeforePersist;
  return () => {
    assertBeforePersist?.();
    assertAnthropicInstanceLoginConfig(loadConfig(), provider);
  };
}

/** Both credentials are store-normalized. A write of the same bearer can keep its exchange proof. */
function retainAnthropicExchangeScope(fresh: OAuthCredentials, previous?: OAuthCredentials): OAuthCredentials {
  const retained = previous?.access === fresh.access ? previous.anthropicOrganizationScope : undefined;
  return retained && !fresh.anthropicOrganizationScope ? { ...fresh, anthropicOrganizationScope: retained } : fresh;
}

/** The caller holds the auth-store writer lock. Each slot refreshes its own grant. */
function assertAnthropicRefreshTokenOwnership(accounts: readonly ProviderAccount[], accountId: string, refresh: string): void {
  if (refresh && accounts.some(account => account.id !== accountId && account.credential.refresh === refresh)) {
    throw new Error("This Anthropic refresh token already belongs to another slot. Try signing in again.");
  }
}

export async function saveCredentialWithReceipt(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void; explicitLogin?: boolean } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return null;
  // Network reads stay outside the store lock; the answers are bound to bearers rechecked inside.
  const anthropicAccounts = isAnthropicInstanceId(provider) ? getAccountSet(provider)?.accounts ?? [] : undefined;
  const [anthropicOrganizations, anthropicContinuity] = anthropicAccounts ? await Promise.all([
    observeAnthropicSlotOrganizations(anthropicAccounts, safe),
    observeAnthropicLoginContinuity(anthropicAccounts, safe),
  ]) : [];
  // A login that clears an automatic pause publishes it once the write commits (#8398).
  let pauseCleared = false;
  const receipt = await mutateAuthDocument(store => {
    pauseCleared = false;
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const previousActiveAccountId = set?.activeAccountId;
    const previousSelectionRevision = set?.selectionRevision;
    const previousAccounts = new Map(
      set?.accounts.map(account => [account.id, structuredClone(account)]) ?? [],
    );
    // Login explicitly selects an account, including a re-login to the same slot.
    if (set) set.selectionRevision = randomUUID();
    const identity = safe.accountId ?? safe.email;
    let accountId: string;
    if (!set || SINGLE_SLOT_PROVIDERS.has(provider)) {
      const id = newAccountId(safe);
      store[provider] = { activeAccountId: id, accounts: [{ id, credential: safe, addedAt: Date.now() }] };
      accountId = id;
    } else if (provider === "anthropic" && safe.source === "local-cli") {
      const existing = findAnthropicImportSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId);
      if (existing) {
        const identity = mergeAnthropicIdentity(safe, existing.credential);
        existing.credential = { ...safe, ...identity, plan: mergeOAuthPlan(safe, existing.credential),
          organizationName: mergeOAuthOrganizationName({ ...safe, ...identity }, existing.credential),
          accountId: safe.accountId ?? existing.credential.accountId, email: safe.email ?? existing.credential.email };
        set.selectionRevision = previousSelectionRevision;
        delete existing.needsReauth;
        delete existing.needsReauthReason;
        delete existing.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, existing)) pauseCleared = true;
        accountId = existing.id;
      } else {
        const id = distinctAccountId(safe, set.accounts);
        set.accounts.push({ id, credential: safe, addedAt: Date.now() });
        set.activeAccountId = id;
        accountId = id;
      }
    } else if (identity) {
      // Kiro: a shared organization profile ARN is not a user, so its identity also carries the
      // same-session whoami email (#6641); the helper never guesses between identified users.
      const existing = provider === "kiro"
        ? findKiroAccountForLogin(set.accounts, safe)
        : isAnthropicInstanceId(provider)
          ? findAnthropicLoginSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId, anthropicContinuity)
          : set.accounts.find(a => (a.credential.accountId ?? a.credential.email) === identity);
      if (existing) {
        const incoming = provider === "kiro" ? withRetainedKiroUser(safe, existing.credential) : safe;
        // Same identity: a login whose tier read failed keeps the stored label (plan absent),
        // while an observed unknown (plan null) still clears it.
        existing.credential = withMergedOAuthLabels(incoming, existing.credential);
        delete existing.needsReauth;
        delete existing.needsReauthReason;
        delete existing.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, existing)) pauseCleared = true;
        if (existing.paused !== true) set.activeAccountId = existing.id;
        accountId = existing.id;
      } else {
        // Keep the historical upgrade of an active pre-identity row. Scoped Anthropic email
        // logins require a matching slot, including when recovering an account UUID.
        const active = set.accounts.find(a => a.id === set.activeAccountId);
        const scopedAnthropicEmail = isAnthropicInstanceId(provider) && Boolean(safe.email)
          && anthropicOrganization(safe) !== undefined;
        // Kiro rows of one organization differ only by user: while another row shares the profile,
        // an unmatched Kiro login claims an identity-less slot only as the same CLI session (#6641).
        const legacyUpgrade = active !== undefined && active.credential.accountId === undefined
          && active.credential.email === undefined
          && !scopedAnthropicEmail
          && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))
          && (provider !== "kiro" || (Boolean(safe.refresh) && active.credential.refresh === safe.refresh)
            || !set.accounts.some(a => safe.accountId !== undefined && a.credential.accountId === safe.accountId));
        if (!opts.preserveIdentityless && active && legacyUpgrade) {
          active.credential = safe;
          delete active.needsReauth;
          delete active.needsReauthReason;
          delete active.refreshAttentionGeneration;
          if (clearAutomaticPauseForLogin(set, active)) pauseCleared = true;
          accountId = active.id;
        } else {
          const id = distinctAccountId(safe, set.accounts);
          set.accounts.push({ id, credential: safe, addedAt: Date.now() });
          set.activeAccountId = id;
          accountId = id;
        }
      }
    } else if (opts.preserveIdentityless) {
      const id = distinctAccountId(safe, set.accounts);
      set.accounts.push({ id, credential: safe, addedAt: Date.now() });
      set.activeAccountId = id;
      accountId = id;
    } else {
      // Without account identity, reuse the active slot unless both grants prove different organizations.
      const active = set.accounts.find(a => a.id === set.activeAccountId);
      if (active && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))) {
        active.credential = safe;
        delete active.needsReauth;
        delete active.needsReauthReason;
        delete active.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, active)) pauseCleared = true;
        accountId = active.id;
      } else {
        const id = distinctAccountId(safe, set.accounts);
        set.accounts.push({ id, credential: safe, addedAt: Date.now() });
        set.activeAccountId = id;
        accountId = id;
      }
    }
    const updatedSet = store[provider];
    const savedAccount = updatedSet?.accounts.find(account => account.id === accountId);
    if (savedAccount && isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(updatedSet.accounts, accountId, safe.refresh);
      savedAccount.credential = retainAnthropicExchangeScope(savedAccount.credential, previousAccounts.get(accountId)?.credential);
    }
    const activeAccount = updatedSet?.accounts.find(account => account.id === updatedSet.activeAccountId);
    // A login that cleared this account's automatic pause hands it a selection still parked on a
    // paused row (the local-cli import branch does not select on its own), as reauth does below.
    if (pauseCleared && updatedSet && savedAccount && savedAccount.paused !== true && savedAccount.needsReauth !== true
      && activeAccount?.id !== accountId && (!activeAccount || activeAccount.paused === true || activeAccount.needsReauth === true)) {
      updatedSet.activeAccountId = accountId;
    }
    if (savedAccount?.paused === true
      && (!activeAccount || activeAccount.paused === true || activeAccount.needsReauth === true)) {
      const fallback = updatedSet.accounts.find(account => account.id !== accountId
        && account.paused !== true && account.needsReauth !== true);
      if (fallback) updatedSet.activeAccountId = fallback.id;
    }
    if (updatedSet && previousActiveAccountId !== undefined && isLoginOnlyProviderId(provider)) updatedSet.activeAccountId = previousActiveAccountId;
    // Every explicit login, including an in-place legacy slot upgrade, starts new evidence.
    rotateLoginIdentity(provider, savedAccount!);
    return {
      provider,
      accountId,
      credentialGeneration: credentialGeneration(safe),
      selectionRevision: store[provider]?.selectionRevision,
      previousActiveAccountId,
      previousAccount: previousAccounts.get(accountId),
    };
  }, [provider, safe], {
    withConfigLock: isLoginOnlyProviderId(provider) && !!opts.assertBeforePersist,
    assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist),
    finalizeResult: (receipt, store) => {
      receipt.selectionRevision = store[provider]?.selectionRevision;
    },
  }, opts.explicitLogin);
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  // An explicit login retires that account's failover evidence: a cooldown recorded
  // against the old grant must not hold out the fresh credential. Dynamic import
  // keeps the store free of a static edge into the failover module, which reads the
  // store itself.
  try {
    const { clearGenericFailoverHealthForAccount } = await import("./generic-account-failover");
    clearGenericFailoverHealthForAccount(provider, receipt.accountId);
  } catch {
    // The credential write has already committed. A cleanup failure must not
    // surface as a failed login, or the Kiro path rolls the new grant back.
  }
  return receipt;
}

/** Ordinary callers do not acquire rollback authority merely by saving a credential. */
export async function saveCredential(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void; explicitLogin?: boolean } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  provider = oauthCredentialSlot(provider);
  return await saveCredentialWithReceipt(provider, cred, opts);
}

/**
 * Record the same-session whoami user on a Kiro row saved before whoami named it (#6641).
 * Applies only while the row still holds the proven session's refresh token and profile ARN
 * and has no user yet; tokens, routing, plan and health are left exactly as stored.
 */
export async function bindKiroAccountUserEmail(
  accountId: string,
  proof: { profileArn: string; refresh: string; email: string },
): Promise<boolean> {
  return await mutateStore(store => {
    const account = store.kiro?.accounts.find(candidate => candidate.id === accountId);
    const credential = account?.credential;
    if (!credential || credential.email !== undefined) return false;
    if (credential.accountId !== proof.profileArn || credential.refresh !== proof.refresh) return false;
    credential.email = proof.email;
    return true;
  }, [accountId, proof]);
}

/** Native device approval always gets a new slot; no unverified identity can replace one. */
export async function appendKiroAccountFromDeviceLogin(
  cred: OAuthCredentials,
  opts: { assertBeforePersist?: () => void } = {},
): Promise<{ receipt: OAuthCredentialWriteReceipt; warning?: "duplicate_profile_arn" }> {
  const safe = normalizeCredential(cred);
  if (!safe || !safe.access || !safe.refresh) throw new Error("Invalid Kiro device credential");
  if (safe.kiro?.clientId || safe.kiro?.clientSecret) {
    if (!isStorableKiroClientPart(cred.kiro?.clientId) || !isStorableKiroClientPart(cred.kiro?.clientSecret)) {
      throw new Error("Invalid Kiro client registration");
    }
  }
  return await mutateAuthDocument(store => {
    const set = store.kiro;
    const id = distinctAccountId(safe, set?.accounts ?? []);
    const warning = safe.kiro?.profileArn && set?.accounts.some(a => a.credential.kiro?.profileArn === safe.kiro?.profileArn
      && (!safe.email || !a.credential.email || a.credential.email.toLowerCase() === safe.email.toLowerCase()))
      ? "duplicate_profile_arn" as const : undefined;
    const account: ProviderAccount = { id, credential: safe, addedAt: Date.now(), loginId: randomUUID(), loginOrigin: "kiro-device" };
    if (set) set.accounts.push(account);
    else store.kiro = { activeAccountId: id, accounts: [account] };
    const receipt: OAuthCredentialWriteReceipt = {
      provider: "kiro", accountId: id, credentialGeneration: credentialGeneration(safe),
      selectionRevision: store.kiro.selectionRevision,
      previousActiveAccountId: set?.activeAccountId, previousAccount: undefined,
    };
    return { receipt, ...(warning ? { warning } : {}) };
  }, [safe], {
    assertBeforePersist: opts.assertBeforePersist,
    finalizeResult: (result, store) => { result.receipt.selectionRevision = store.kiro?.selectionRevision; },
  }, true);
}

/** Compensate one owned login write without deleting or selecting over concurrent work. */
export async function rollbackCredentialWriteIfMatch(
  receipt: OAuthCredentialWriteReceipt,
): Promise<"rolled-back" | "stale"> {
  return await mutateStore(store => {
    const set = store[receipt.provider];
    const index = set?.accounts.findIndex(account => account.id === receipt.accountId) ?? -1;
    if (!set || index < 0) return "stale" as const;
    const current = set.accounts[index]!;
    if (credentialGeneration(current.credential) !== receipt.credentialGeneration) return "stale" as const;
    // A later explicit selection of the same account owns that choice. Do not remove or rewrite
    // the selected slot underneath it; the failed login can report failure without erasing newer state.
    if (set.activeAccountId === receipt.accountId
      && set.selectionRevision !== receipt.selectionRevision) return "stale" as const;

    if (receipt.previousAccount) set.accounts[index] = structuredClone(receipt.previousAccount);
    else set.accounts.splice(index, 1);
    if (set.accounts.length === 0) {
      delete store[receipt.provider];
      return "rolled-back" as const;
    }
    if (set.activeAccountId === receipt.accountId) {
      const previousStillExists = receipt.previousActiveAccountId
        && set.accounts.some(account => account.id === receipt.previousActiveAccountId);
      set.activeAccountId = previousStillExists ? receipt.previousActiveAccountId! : set.accounts[0]!.id;
    }
    return "rolled-back" as const;
  }, [receipt]);
}

/**
 * Atomically insert or replace an identity-bearing credential and report the disposition.
 * Importers use this instead of a read-then-save pair so duplicate detection and persistence
 * happen inside the existing serialized temp-then-rename store mutation.
 */
export async function upsertCredentialByIdentity(
  provider: string,
  cred: OAuthCredentials,
): Promise<"inserted" | "updated"> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe || (!safe.accountId && !safe.email)) {
    throw new Error("Refusing to persist OAuth credential without verified identity");
  }
  return await mutateStore(store => {
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const matchesEmailOnly = (account: ProviderAccount): boolean => {
      if (account.credential.accountId) return false;
      return Boolean(
        safe.email
        && account.credential.email
        && account.credential.email.trim().toLowerCase() === safe.email.trim().toLowerCase(),
      );
    };
    const existing = safe.accountId
      ? set?.accounts.find(account => account.credential.accountId === safe.accountId)
        ?? set?.accounts.find(matchesEmailOnly)
      : set?.accounts.find(matchesEmailOnly);
    if (existing && set) {
      existing.credential = safe;
      delete existing.needsReauth;
      delete existing.needsReauthReason;
      delete existing.refreshAttentionGeneration;
      set.activeAccountId ??= existing.id;
      return "updated";
    }
    const id = newAccountId(safe);
    const account: ProviderAccount = { id, credential: safe, addedAt: Date.now() };
    if (set) {
      set.accounts.push(account);
      set.activeAccountId ??= id;
    } else {
      store[provider] = { activeAccountId: id, accounts: [account] };
    }
    return "inserted";
  }, [provider, safe], { assertBeforePersist: registrationPersistGuard(provider) });
}

/**
 * Remove the ACTIVE account; promote the first usable survivor when available.
 *
 * Returns what actually happened, which a caller cannot otherwise know. A read-then-remove
 * preflight is not equivalent: `mutateStore` serializes mutations, so between a caller's
 * `getAccountSet` check and its `removeCredential` call another process can remove the same
 * account, and both callers would then report a removal that only one of them performed.
 * Deciding inside the mutation is the only place the answer is true when it is returned.
 */
export async function removeCredential(provider: string): Promise<"removed" | "not-found"> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const set = store[provider];
    if (!set) return "not-found" as const;
    set.accounts = set.accounts.filter(a => a.id !== set.activeAccountId);
    if (set.accounts.length === 0) {
      delete store[provider];
      return "removed" as const;
    }
    set.activeAccountId = set.accounts.find(account => account.paused !== true && account.needsReauth !== true)?.id
      ?? set.accounts[0]!.id;
    return "removed" as const;
  }, [provider], { scrubLegacyBackup: result => result === "removed" ? [provider] : [] });
}

// ---------------------------------------------------------------------------
// Multi-account API
// ---------------------------------------------------------------------------

export function getAccountSet(provider: string): ProviderAccountSet | null {
  return loadAuthStore()[oauthCredentialSlot(provider)] ?? null;
}

export function listAccounts(provider: string): ProviderAccount[] {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts ?? [];
}

export function listLiveOAuthAccountKeys(
  providerNames: ReadonlySet<string>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [provider, accountSet] of Object.entries(loadAuthStore())) {
    // A login-only account never has a config row, so it is live as long as it is stored.
    if (!providerNames.has(provider) && !isLoginOnlyProviderId(provider)
      && !oauthCredentialSiblingsOf(provider).some(row => providerNames.has(row))) continue;
    for (const account of accountSet.accounts) keys.add(`${provider}\0${account.id}`);
  }
  return keys;
}

export function getAccountCredential(provider: string, accountId: string): OAuthCredentials | null {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts.find(a => a.id === accountId)?.credential ?? null;
}

/**
 * Credential plus the account's reauth flag, from ONE store read.
 *
 * A caller that checks `needsReauth` separately pays a second `loadAuthStore`, which
 * chmods and re-parses the whole credential file. Returning both together lets an
 * account-scoped resolver reject a revoked account without that extra read.
 */
export function getAccountCredentialWithStatus(
  provider: string,
  accountId: string,
): { credential: OAuthCredentials; needsReauth: boolean; paused: boolean; loginId?: string; addedAt?: number } | null {
  provider = oauthCredentialSlot(provider);
  const account = loadAuthStore()[provider]?.accounts.find(a => a.id === accountId);
  if (!account?.credential) return null;
  return {
    credential: account.credential,
    needsReauth: account.needsReauth === true,
    paused: account.paused === true,
    // The login incarnation of this same snapshot, for results attributed to the credential read here.
    ...(account.loginId !== undefined ? { loginId: account.loginId } : {}),
    ...(account.addedAt !== undefined ? { addedAt: account.addedAt } : {}),
  };
}

/**
 * Persist an explicit login/reauth credential for one account; runtime rotations use
 * mergeAccountCredential. Resolves false when nothing was written (the account is gone).
 */
export async function saveAccountCredential(
  provider: string,
  accountId: string,
  cred: OAuthCredentials,
  /**
   * `clearAutomaticPause`: only an operator's explicit reauthentication of this account may clear a
   * pause auto-pause recorded (#8398); other writers (Kiro's pre-login identity binding) leave it.
   * `assertAccounts`: re-checks a caller's decision against the rows this writer loaded, under the
   * lock and before the row changes; throwing aborts the write.
   */
  opts: {
    assertBeforePersist?: () => void; rotateLoginId?: boolean; clearAutomaticPause?: boolean;
    assertAccounts?: (accounts: readonly ProviderAccount[]) => void;
  } = {},
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return false;
  let written = false;
  let pauseCleared = false;
  await mutateStore(store => {
    written = false;
    pauseCleared = false;
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const account = set?.accounts.find(a => a.id === accountId);
    if (!set || !account) return;
    opts.assertAccounts?.(set.accounts);
    if (isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(set.accounts, accountId, safe.refresh);
      account.credential = retainAnthropicExchangeScope(safe, account.credential);
    } else {
      account.credential = safe;
    }
    written = true;
    if (opts.rotateLoginId) rotateLoginIdentity(provider, account);
    delete account.needsReauth;
    delete account.needsReauthReason;
    delete account.refreshAttentionGeneration;
    if (opts.clearAutomaticPause === true && clearAutomaticPauseForLogin(set, account)) pauseCleared = true;
    // A pause that found no usable fallback leaves the active id on a paused row. Once this
    // reauthentication makes an unpaused account usable, hand the selection to it.
    const active = set.accounts.find(a => a.id === set.activeAccountId);
    if (active?.paused === true && account.paused !== true && account.id !== active.id) {
      set.activeAccountId = account.id;
      set.selectionRevision = randomUUID();
    }
  }, [provider, accountId, safe], {
    withConfigLock: isLoginOnlyProviderId(provider) && !!opts.assertBeforePersist,
    assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist),
  });
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  return written;
}

function accountSelection(set: ProviderAccountSet): OAuthAccountSelection {
  return {
    accountId: set.activeAccountId,
    ...(set.selectionRevision !== undefined ? { revision: set.selectionRevision } : {}),
  };
}

export function captureOAuthAccountSelection(provider: string): OAuthAccountSelection | null {
  const set = getAccountSet(provider);
  return set ? accountSelection(set) : null;
}

/**
 * Revisions this process created by moving the active account automatically, each with the revision
 * its line of automatic moves started from. A manual choice, a pause, a policy edit, a removal and
 * another process create revisions that are not in here, so each of them starts a new line.
 */
const automaticSelectionLines = new Map<string, string>();
const MAX_AUTOMATIC_SELECTION_LINES = 1024;
const selectionLine = (provider: string, revision: string | undefined): string =>
  revision === undefined ? `unset:${provider}` : automaticSelectionLines.get(revision) ?? revision;

/**
 * Whether only automatic rotation lies between two selections. The pool moves the active account for
 * every conversation it places, so a request whose own account is still usable must not lose it, or
 * its proposal, because another request was placed in the meantime.
 */
export function sameAutomaticSelectionLine(provider: string, left: OAuthAccountSelection, right: OAuthAccountSelection): boolean {
  if (left.revision === right.revision) return left.accountId === right.accountId;
  provider = oauthCredentialSlot(provider);
  return selectionLine(provider, left.revision) === selectionLine(provider, right.revision);
}

/**
 * Shared manual/automatic selection owner. An expected snapshot marks an automatic
 * proposal: validating an unchanged selection preserves its revision. An unconditional
 * (manual) selection always advances it, even when reselecting the current account.
 */
export async function commitOAuthAccountSelection(
  provider: string,
  accountId: string,
  options: SelectionOptions = {},
): Promise<OAuthAccountSelection | null> {
  return writeSelection(provider, accountId, options);
}

interface SelectionOptions {
  expectedSelection?: OAuthAccountSelection;
  /** Accept a selection that other requests moved automatically since `expectedSelection` was read. */
  allowAutomaticMoves?: boolean;
  expectedCredentialGeneration?: string;
  requireUsableAccount?: boolean;
}

/** Capture the prior choice under the same writer. Never use the roster shown before a prompt. */
export async function setActiveAccountWithPrevious(provider: string, accountId: string): Promise<{ previousActiveAccountId: string } | null> {
  const receipt = { previousActiveAccountId: "" };
  return await writeSelection(provider, accountId, {}, receipt) ? receipt : null;
}

async function writeSelection(
  provider: string, accountId: string, options: SelectionOptions, receipt?: { previousActiveAccountId: string },
): Promise<OAuthAccountSelection | null> {
  provider = oauthCredentialSlot(provider);
  // Snapshot caller-owned options before waiting for the serialized writer.
  const expected = options.expectedSelection ? { ...options.expectedSelection } : undefined;
  const { expectedCredentialGeneration, requireUsableAccount, allowAutomaticMoves } = options;
  const valid = (set: ProviderAccountSet): boolean => {
    if (expected && (set.activeAccountId !== expected.accountId || set.selectionRevision !== expected.revision)
      && !(allowAutomaticMoves && sameAutomaticSelectionLine(provider, expected, accountSelection(set)))) return false;
    const account = set.accounts.find(account => account.id === accountId);
    if (!account || account.paused === true || (requireUsableAccount && account.needsReauth === true)) return false;
    return expectedCredentialGeneration === undefined || credentialGeneration(account.credential) === expectedCredentialGeneration;
  };
  // A dispatch on the active account consumes a pending manual choice once; that takes the writer.
  const pendingManual = (set: ProviderAccountSet | null | undefined) =>
    set?.manualSelectionRevision !== undefined && set.manualSelectionRevision === set.selectionRevision;
  const unchanged = allowAutomaticMoves ? getAccountSet(provider)?.activeAccountId : expected?.accountId;
  if (expected && unchanged === accountId && !pendingManual(getAccountSet(provider))) {
    // Ordinary admission is one synchronous read/validation, with no await, writer
    // queue, or persistence. A changed selection must still take the guarded writer.
    const set = getAccountSet(provider);
    return set && valid(set) ? accountSelection(set) : null;
  }
  return await mutateStore(store => {
    const set = store[provider];
    if (!set || !valid(set)) return null;
    if (receipt) receipt.previousActiveAccountId = set.activeAccountId;
    if (expected && set.activeAccountId === accountId) {
      delete set.manualSelectionRevision;
      return accountSelection(set);
    }
    if (!expected || set.activeAccountId !== accountId) {
      const line = selectionLine(provider, set.selectionRevision);
      set.activeAccountId = accountId;
      set.selectionRevision = randomUUID();
      if (expected) {
        automaticSelectionLines.set(set.selectionRevision, line);
        if (automaticSelectionLines.size > MAX_AUTOMATIC_SELECTION_LINES) automaticSelectionLines.delete(automaticSelectionLines.keys().next().value!);
      }
      delete set.priorityRevision;
      // Only an operator's choice (no expected selection) is a pending manual choice. Only the
      // Anthropic pool restores one after a restart, so other providers never carry the marker.
      if (expected || !isAnthropicInstanceId(provider)) delete set.manualSelectionRevision;
      else set.manualSelectionRevision = set.selectionRevision;
    }
    return accountSelection(set);
  }, [provider, accountId, expected, expectedCredentialGeneration]);
}

export async function setActiveAccount(provider: string, accountId: string): Promise<boolean> {
  return (await commitOAuthAccountSelection(provider, accountId)) !== null;
}

export async function setAccountAlias(provider: string, accountId: string, alias: string | undefined): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return false;
    if (alias) account.alias = alias;
    else delete account.alias;
    return true;
  }, [provider, accountId, alias]);
}

export type SetAccountPausedResult =
  | { status: "updated"; activeAccountId: string; activeAccountChanged: boolean }
  | { status: "unchanged"; activeAccountId: string; activeAccountChanged: boolean }
  /** A guarded resume found the pause or credential replaced since its health check. */
  | { status: "changed" }
  | { status: "not-found" };

/** Serialize policy with refresh/removal; stale pre-wait selection proposals must retry. */
export async function setAnthropicAccountThreshold(
  accountId: string,
  threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  return setAnthropicAccountThresholdForInstance("anthropic", accountId, threshold, options);
}

export async function setAnthropicAccountThresholdForInstance(
  instance: AnthropicInstanceId, accountId: string, threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  const normalizedThreshold = threshold === null ? null : parseAnthropicAccountThreshold(threshold);
  if (threshold !== null && normalizedThreshold === null) {
    throw new Error("threshold must be an integer 0-100 or null");
  }
  const result = await mutateStore(store => {
    const set = store[instance];
    const account = set?.accounts.find(row => row.id === accountId);
    if (!set || !account) return { status: "not-found" as const };
    if ((account.autoSwitchThresholdOverride ?? null) === normalizedThreshold) return { status: "unchanged" as const };
    const before = accountSelection(set);
    if (normalizedThreshold === null) delete account.autoSwitchThresholdOverride;
    else account.autoSwitchThresholdOverride = normalizedThreshold;
    advancePolicyRevision(set);
    return { status: "updated" as const, before, after: accountSelection(set) };
  }, [instance, accountId, normalizedThreshold], { assertBeforePersist: options.assertBeforePersist, afterPersist: result => {
    if (result.status !== "updated") return;
    // Publish the policy-owned transition before the generic selection event. This
    // preserves an exact previous-revision manual intent without opening an ABA gap.
    publishOAuthAccountRoutingPolicyChange(Object.freeze({
      provider: instance,
      before: Object.freeze(result.before),
      after: Object.freeze(result.after),
    }));
  } });
  return result.status !== "not-found";
}

/**
 * Persist one Anthropic account's selection order. The default is stored as absence. Like the
 * threshold above this is routing policy on the account row, so it shares the auth-store lock
 * and publishes the same policy transition; it never moves the active pointer by itself.
 */
export async function setAnthropicAccountPriorityForInstance(
  instance: AnthropicInstanceId, accountId: string, priority: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  const parsed = priority === null ? DEFAULT_ACCOUNT_PRIORITY : parseAccountPriority(priority);
  if (parsed === null) throw new Error("priority must be an integer -100..100 or null");
  const stored = parsed === DEFAULT_ACCOUNT_PRIORITY ? undefined : parsed;
  const result = await mutateStore(store => {
    const set = store[instance];
    const account = set?.accounts.find(row => row.id === accountId);
    if (!set || !account) return { status: "not-found" as const };
    if (account.priority === stored) return { status: "unchanged" as const };
    const before = accountSelection(set);
    if (stored === undefined) delete account.priority;
    else account.priority = stored;
    advancePolicyRevision(set, true);
    return { status: "updated" as const, before, after: accountSelection(set) };
  }, [instance, accountId, stored ?? null], { assertBeforePersist: options.assertBeforePersist, afterPersist: result => {
    if (result.status !== "updated") return;
    publishOAuthAccountRoutingPolicyChange(Object.freeze({
      provider: instance,
      before: Object.freeze(result.before),
      after: Object.freeze(result.after),
    }));
  } });
  return result.status !== "not-found";
}

/** Persist an operator pause and move an active account to the next usable unpaused slot when available. */
export async function setAccountPaused(
  provider: string,
  accountId: string,
  paused: boolean,
  automatic?: { generation: string; pauseRevision?: string; details: import("../types/account-auto-pause").AccountPauseDetails; evidence?: import("../types/account-auto-pause").AccountPauseEvidence; isCurrent?: () => boolean; assertPolicyBeforePersist?: () => void },
  /** Resume only while the pause and credential are the ones a health check observed (#8398). */
  resumeGuard?: { generation: string; pauseRevision: string | undefined },
): Promise<SetAccountPausedResult> {
  provider = oauthCredentialSlot(provider);
  const result = await mutateStore(store => {
    const set = store[provider];
    const account = set?.accounts.find(candidate => candidate.id === accountId);
    if (!set || !account) return { status: "not-found" } as const;
    if (automatic && (automatic.isCurrent?.() === false || credentialGeneration(account.credential) !== automatic.generation
      || account.pauseRevision !== automatic.pauseRevision)) return { status: "not-found" } as const;
    if (resumeGuard && (paused || account.paused !== true || account.pauseRevision !== resumeGuard.pauseRevision
      || credentialGeneration(account.credential) !== resumeGuard.generation)) return { status: "changed" } as const;
    if (paused && account.paused === true) {
      return { status: "unchanged", activeAccountId: set.activeAccountId, activeAccountChanged: false } as const;
    }

    if (paused) account.paused = true;
    else delete account.paused;
    account.pauseRevision = randomUUID();
    if (automatic) account.pauseDetails = automatic.details;
    else delete account.pauseDetails;
    if (automatic?.evidence) account.pauseEvidence = automatic.evidence;
    else delete account.pauseEvidence;
    // Pause is part of selection eligibility even when the operator changes a non-active
    // account. Bump the provider selection revision so observers receive the existing
    // post-persistence roster invalidation and stale automatic proposals cannot commit.
    advancePolicyRevision(set);

    let activeAccountChanged = false;
    if (paused && set.activeAccountId === accountId) {
      const start = set.accounts.findIndex(candidate => candidate.id === accountId);
      const ring = [...set.accounts.slice(start + 1), ...set.accounts.slice(0, start)];
      const fallback = ring.find(candidate => candidate.paused !== true && candidate.needsReauth !== true
        && !(provider === "anthropic" && candidate.credential.source === "local-cli"
          && candidate.credential.expires <= Date.now() + REFRESH_SKEW_MS));
      if (fallback) {
        set.activeAccountId = fallback.id;
        set.selectionRevision = randomUUID();
        activeAccountChanged = true;
      }
    } else if (!paused) {
      // If all accounts had been paused, the active id still points at a paused
      // slot. Resuming the first usable account must restore a usable selection.
      const active = set.accounts.find(candidate => candidate.id === set.activeAccountId);
      if ((!active || active.paused === true || active.needsReauth === true) && account.needsReauth !== true) {
        set.activeAccountId = accountId;
        set.selectionRevision = randomUUID();
        activeAccountChanged = true;
      }
    }

    return {
      status: "updated",
      activeAccountId: set.activeAccountId,
      activeAccountChanged,
    } as const;
  }, [provider, accountId, paused], { withConfigLock: !!automatic, assertBeforePersist: () => {
    automatic?.assertPolicyBeforePersist?.();
    if (automatic?.isCurrent?.() === false) throw new Error("Account auto-pause policy changed before persistence");
  } });
  if (result.status === "updated") publishOAuthAccountPauseChange(provider);
  return result;
}

export { AccountSwitchRefusedError, LoginChangedDuringRemovalError };
const { checkRemoval, withLoginOnlyAdmission, reserveLoginOnlyRemoval } = loginOnlyReservations({
  getAccountSet, lockWriter: () => lockAuthStore(undefined, "registration"),
  busy: () => new OAuthMutationBusyError("An account removal is in progress or its reservation is unavailable."),
});
export { withLoginOnlyAdmission, reserveLoginOnlyRemoval };

/** Remove by id. Check consent under the writer lock before promoting a survivor. */
export async function removeAccount(
  provider: string, accountId: string, preventSwitch = false,
  expected?: Pick<ProviderAccount, "loginId" | "loginOnlyRegistrationId">,
  beforeAutomaticSwitch?: () => void,
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  let promoting = false;
  const removed = await mutateAuthDocument((store, fields) => {
    const removedOpaque = fields.removeOpaqueAccount(provider, accountId);
    const set = store[provider];
    if (!set) return removedOpaque;
    const before = set.accounts.length;
    if (expected) {
      const current = set.accounts.find(account => account.id === accountId);
      if (!current) return false;
      if (current.loginId !== expected.loginId || current.loginOnlyRegistrationId !== expected.loginOnlyRegistrationId) {
        throw new LoginChangedDuringRemovalError();
      }
    }
    if (preventSwitch && before > 1 && set.activeAccountId === accountId) throw new AccountSwitchRefusedError();
    set.accounts = set.accounts.filter(a => a.id !== accountId);
    if (set.accounts.length === before) return removedOpaque;
    if (set.accounts.length === 0) {
      delete store[provider];
      return true;
    }
    if (set.activeAccountId === accountId) {
      const next = set.accounts.find(account => account.paused !== true && account.needsReauth !== true)
        ?? set.accounts[0]!;
      promoting = true;
      set.activeAccountId = next.id;
    }
    return true;
  }, [provider, accountId, expected], {
    scrubLegacyBackup: removed => removed ? [provider] : [],
    withConfigLock: !!beforeAutomaticSwitch,
    assertBeforePersist: () => { if (promoting) beforeAutomaticSwitch?.(); },
  });
  return removed;
}

/** Replacing a set also scrubs the downgrade backup if any prior account was removed. */
export async function replaceProviderAccountSet(
  provider: string,
  set: ProviderAccountSet | null,
): Promise<void> {
  provider = oauthCredentialSlot(provider);
  await mutateAuthDocument((store, fields) => {
    if (!set || set.accounts.length === 0) {
      const cleared = store[provider] !== undefined || fields.hasOpaqueProvider(provider);
      fields.clearProvider(provider);
      delete store[provider];
      return cleared;
    }
    const removed = store[provider]?.accounts.some(old => !set.accounts.some(row => row.id === old.id));
    // Copy the snapshot without reconstructing its rows. Only the locked
    // bookkeeping above may assign selection and credential proof revisions.
    const next = structuredClone(set);
    delete next.selectionRevision;
    delete next.priorityRevision;
    delete next.manualSelectionRevision;
    for (const row of next.accounts) {
      delete row.credentialRevision;
      // Restoring a snapshot starts a new registration. It cannot reopen prior jobs.
      if (isLoginOnlyProviderId(provider)) row.loginOnlyRegistrationId = randomUUID();
    }
    store[provider] = next;
    return removed;
  }, [provider, set], { scrubLegacyBackup: cleared => cleared ? [provider] : [] });
}

export type ProviderCredentialRekeyOutcome = "moved" | "absent" | "conflict";

/**
 * Clear `provider`'s login slot unless `retain()` reports that a remaining row still signs in
 * through it. `retain` runs inside the serialized store write, so a row published while this
 * release waited is seen before the credential is removed. Returns whether a slot was cleared.
 */
export async function releaseProviderAccountSetUnlessRetained(
  provider: string,
  retain: () => boolean,
): Promise<"released" | "retained"> {
  provider = oauthCredentialSlot(provider);
  return mutateAuthDocument<"released" | "retained">((store, fields) => {
    if (retain()) return "retained";
    fields.clearProvider(provider);
    delete store[provider];
    return "released";
  }, [provider], { scrubLegacyBackup: outcome => outcome === "released" ? [provider] : [] });
}

/**
 * Move a provider's whole account set to a different provider key.
 *
 * Used by provider-id merge migrations (e.g. devin-cli -> devin): the
 * credential itself stays valid under the canonical id, only the slot name is
 * stale. The move goes through mutateStore so it takes the same file lock and
 * revision bookkeeping as every other auth.json write.
 *
 * Both slots occupied is a REFUSAL, not a merge: two account sets may belong
 * to different humans, and picking a survivor is a user decision, so the
 * outcome is reported and both are left in place.
 *
 * Orphaned auth.refresh.<provider>.<hash>.json intent files are not moved.
 * They are keyed by provider name plus an account-id hash, so a file left
 * under the old id simply never matches a lookup again — harmless litter, and
 * rewriting them would have to guess at an intent's in-flight state anyway.
 */
export async function rekeyProviderCredentials(
  from: string,
  to: string,
): Promise<ProviderCredentialRekeyOutcome> {
  return await mutateAuthDocument((store, fields) => {
    const source = store[from];
    if (!source) return "absent";
    if (store[to] || fields.hasOpaqueProvider(to)) return "conflict";
    store[to] = source;
    delete store[from];
    return "moved";
  }, [from, to], { scrubLegacyBackup: result => result === "moved" ? [from] : [] });
}

/** A suspension is stored as a verify hold plus its cause, so older builds keep the hold. */
function applyReauthReason(account: ProviderAccount, reason: "verify_account" | "tos_violation" | undefined): void {
  if (reason === undefined) return;
  account.needsReauthReason = "verify_account";
  if (reason === "tos_violation") account.needsReauthCause = "tos_violation";
}

export async function markAccountNeedsReauth(
  provider: string,
  accountId: string,
  needsReauth: boolean,
  reason?: "verify_account" | "tos_violation",
  writerGeneration = captureConfigGeneration(),
): Promise<void> {
  provider = oauthCredentialSlot(provider);
  if (generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveOAuthAccountKeys.has(oauthAccountKey(provider, accountId)))) return;
  await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return;
    if (needsReauth) {
      account.needsReauth = true;
      applyReauthReason(account, reason);
    } else {
      delete account.needsReauth;
      delete account.needsReauthReason;
      delete account.needsReauthCause;
    }
  }, [provider, accountId]);
}

/**
 * `refreshedToken` marks a credential the provider just issued; see REFRESHED_TOKEN_COMMIT_WAIT_MS.
 * `spentRefreshToken` is the token it was issued for. The provider has retired that token, so a row
 * that still holds it is older than this credential, whatever its generation, and is replaced.
 */
export async function mergeAccountCredential(
  provider: string,
  accountId: string,
  credential: OAuthCredentials,
  opts: {
    expectedGeneration?: string;
    afterPrePersistRead?: () => void | Promise<void>;
    assertOwnership?: (store: AuthStore) => void;
    assertBeforePersist?: () => void;
    /** Set when the row had no reauthentication mark as the refresh started. */
    keepReauthMarkedAfterDispatch?: boolean;
    refreshedToken?: boolean;
    spentRefreshToken?: string;
    /** The credential has a new refresh token but no access token yet; the refresh is not finished. */
    interim?: boolean;
    storeLock?: OAuthStoreLockOptions;
  } = {},
): Promise<{ superseded: false; saved?: OAuthCredentials } | { superseded: true; stored: OAuthCredentials }> {
  provider = oauthCredentialSlot(provider);
  const safe = normalizeCredential(credential);
  if (!safe) throw new Error("Refusing to persist invalid OAuth credential");
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, safe);
  return await mutateStore(async store => {
    await opts.afterPrePersistRead?.();
    const account = store[provider]?.accounts.find(x => x.id === accountId);
    if (!account) throw new Error(`OAuth account disappeared before persist: ${provider}`);
    const previous = account.credential;
    const changed = opts.expectedGeneration !== undefined && credentialGeneration(previous) !== opts.expectedGeneration;
    const holdsSpentToken = Boolean(opts.spentRefreshToken) && previous.refresh === opts.spentRefreshToken;
    if (changed && !holdsSpentToken) return { superseded: true, stored: previous };
    opts.assertOwnership?.(store);
    // Another process finished a refresh meanwhile. Its access token works until it expires, so an
    // unfinished save takes only its dead refresh token away.
    const keepAccess = opts.interim === true && changed && previous.access !== "" && previous.expires > Date.now() + REFRESH_SKEW_MS;
    const saved = keepAccess
      ? { ...safe, access: previous.access, expires: previous.expires, ...(previous.apiBaseUrl ? { apiBaseUrl: previous.apiBaseUrl } : {}) }
      : safe;
    account.credential = saved;
    delete account.refreshAttentionGeneration;
    // A mark that landed during the refresh is newer than it and stays. The exception is a row that
    // still holds the spent token: another process sent that token again and was refused, which says
    // nothing about the token this refresh received for it. Only a finished refresh clears a mark
    // that was there before. A verification hold always stays.
    const keepMark = account.needsReauthReason === "verify_account"
      || (opts.keepReauthMarkedAfterDispatch ? !holdsSpentToken : opts.interim === true);
    if (!keepMark) {
      delete account.needsReauth;
      delete account.needsReauthReason;
    }
    return { superseded: false, saved };
  }, [provider, accountId, safe, opts.expectedGeneration], opts.refreshedToken
    ? { assertBeforePersist: opts.assertBeforePersist, waitMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, lock: { waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, ...opts.storeLock } }
    : { lock: opts.storeLock });
}
export interface ExchangedCredentialUpdate {
  provider: string;
  accountId: string;
  loginId?: string;
  expectedGeneration: string;
  /** Builds the new credential from the stored one. Undefined if the account changed in a way that no generation shows. */
  credential(stored: OAuthCredentials): OAuthCredentials | undefined;
  /** No access token yet: the account keeps its marks. */
  partial: boolean;
  /** A mark from before the exchange is answered by it. A newer mark stays, and so does a verification hold. */
  clearMark: boolean;
  /** The provider ended the session together with this answer. */
  needsLogin?: boolean;
}

/** Store the result of one token exchange in every account that held the token, in one write. */
/** Pause accounts for older versions, or lift that pause. An account that changed since is left alone. */
export async function setUsedTokenPauses(changes: readonly { provider: string; accountId: string; generation: string; paused: boolean }[]): Promise<void> {
  await mutateStore(store => {
    for (const change of changes) {
      const account = store[oauthCredentialSlot(change.provider)]?.accounts.find(entry => entry.id === change.accountId);
      if (!account || credentialGeneration(account.credential) !== change.generation) continue;
      if (change.paused) account.usedTokenPause = { token: usedTokenDigest(account.credential.refresh), at: Date.now() };
      else delete account.usedTokenPause;
    }
  });
}

export async function commitExchangedCredentials(updates: readonly ExchangedCredentialUpdate[]): Promise<void> {
  await mutateStore(store => {
    for (const update of updates) {
      const provider = oauthCredentialSlot(update.provider);
      const account = store[provider]?.accounts.find(entry => entry.id === update.accountId);
      if (!account || account.loginId !== update.loginId || credentialGeneration(account.credential) !== update.expectedGeneration) continue;
      const updated = update.credential(account.credential);
      if (!updated) continue;
      const credential = normalizeCredential(updated);
      if (!credential) throw new Error("Refusing to persist invalid OAuth credential");
      if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, credential);
      // The provider kept the refresh token, so it may be sent again.
      if (credential.refresh === account.credential.refresh) delete account.usedTokenPause;
      account.credential = credential;
      delete account.refreshAttentionGeneration;
      if (update.clearMark && !update.partial && account.needsReauthReason !== "verify_account") {
        delete account.needsReauth;
        delete account.needsReauthReason;
      }
      if (update.needsLogin) account.needsReauth = true;
    }
  }, [], { waitMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, lock: { waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS } });
}
// A late refresh failure must not change an operator-paused account's health. Check under
// the mutation lock, not before awaiting it, so a concurrent pause cannot be overwritten.
export async function markAccountNeedsReauthIfGeneration(provider:string,accountId:string,generation:string,writerGeneration=captureConfigGeneration(),reason?:"verify_account"|"tos_violation",isCurrent?:(store:AuthStore)=>boolean):Promise<boolean>{provider=oauthCredentialSlot(provider);const key=oauthAccountKey(provider,accountId);if(generationWriterIsStale(writerGeneration, lastReconciledGeneration,() => liveOAuthAccountKeys.has(key)))return false;return await mutateStore(store=>{const account=store[provider]?.accounts.find(x=>x.id===accountId);if(!account?.credential||account.paused||credentialGeneration(account.credential)!==generation)return false;if(generationWriterIsStale(writerGeneration, lastReconciledGeneration,() => liveOAuthAccountKeys.has(key)))return false;if(isCurrent&&!isCurrent(store))return false;account.needsReauth=true;applyReauthReason(account,reason);return true;},[provider,accountId,generation]);}

/** Attention is projected only; refresh selection continues to use the stored terminal flag. */
export function accountNeedsReauthForStatus(provider: string, account: ProviderAccount, now = Date.now()): boolean {
  return account.needsReauth === true || (provider === "kiro" && account.credential.expires <= now
    && account.refreshAttentionGeneration === credentialGeneration(account.credential));
}

/** Record refresh evidence under the same generation/config/pause fences as terminal health. */
export async function markAccountRefreshAttentionIfGeneration(
  provider: string, accountId: string, generation: string, writerGeneration = captureConfigGeneration(),
): Promise<boolean> {
  if (provider !== "kiro") return false;
  const key = oauthAccountKey(provider, accountId);
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account || account.paused || credentialGeneration(account.credential) !== generation) return false;
    if (generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveOAuthAccountKeys.has(key))) return false;
    account.refreshAttentionGeneration = generation;
    return true;
  }, [provider, accountId, generation]);
}
