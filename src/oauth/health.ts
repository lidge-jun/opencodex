import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { MainAccountHardLockStatus } from "../codex/main-account-hard-lock";
import type { MainAccountExternalUsageWarning } from "../codex/main-account-external-usage";
import { getCodexAccountHealthSnapshot, type CodexCooldownSource } from "../codex/routing";
import { runPassiveReadSync } from "../lib/passive-read";
import { anthropicRoutingFor } from "./anthropic-routing";
import { genericAccountEffectiveCooldownSnapshot } from "./generic-account-health-store";
import { isAccountNeedsReauth } from "../codex/account-runtime-state";
import { getCodexAccountCredential, listCodexAccountIds, readCodexAccountRecord } from "../codex/account-store";
import { MAIN_CODEX_ACCOUNT_ID } from "../codex/main-account";
import { readRuntimePort } from "../config/process-state";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../lib/local-management-capability";
import { maskAccountId } from "../lib/privacy";
import { findLiveProxy } from "../server/proxy-liveness";
import { fetchBoundLocalManagementRead } from "../server/local-management-read-client";
import { accountNeedsReauthForStatus, loadAuthStore, peekAuthStore, peekOAuthRefreshIntent, readOAuthRefreshIntent } from "./store";
import type { CodexAccountCredentialRecord } from "../types";
import type { ProviderAccount } from "./types";

export type OAuthAccountHealth =
  | { status: "healthy" }
  | { status: "cooldown"; until: string; reason: "rate_limit" | "quota"; scope?: "account" | "family" }
  | { status: "reauth_required"; reason: OAuthReauthReason }
  | { status: "warning"; reason: "refresh_conflict" | "metadata_mismatch" | "stale_credentials" | "validation_pending" };

/** Why an OAuth account needs reauthentication. `verify_account` is distinct from a dead
 * credential: the grant is alive but the provider blocks the account until a human
 * verifies it, so a plain re-login without that verification will not help. */
export type OAuthReauthReason = "unauthorized" | "forbidden" | "refresh_failed" | "verify_account" | "tos_violation";

/**
 * Codex-pool health: the same shape minus the provider-verification cause, which only
 * the generic OAuth quarantine produces. Narrowing the return keeps Codex DTOs on
 * `CodexAccountReauthReason` without a lossy re-narrow at every consumer.
 */
export type CodexPoolAccountHealth =
  | { status: "healthy" }
  | { status: "cooldown"; until: string; reason: "rate_limit" | "quota" }
  | { status: "reauth_required"; reason: "unauthorized" | "forbidden" | "refresh_failed" }
  | { status: "warning"; reason: "refresh_conflict" | "metadata_mismatch" | "stale_credentials" | "validation_pending" };

export type OAuthHealthLabel =
  | "Healthy"
  | "Rate limited"
  | "Quota limited"
  | "Reauthentication required"
  | "Verification required"
  | "Account suspended"
  | "Refresh failed"
  | "Metadata mismatch"
  | "Credential conflict"
  | "Validation pending";

/** Shared masked-id fallback when `maskAccountId` returns nullish. */
export const MASKED_ACCOUNT_FALLBACK = "account-…????";

export type OAuthHealthEntry = {
  provider: string;
  accountId: string;
  health: OAuthAccountHealth;
  action?: string;
};

export type OAuthAccountHealthFields = {
  health: OAuthAccountHealth;
  healthLabel: OAuthHealthLabel;
  healthSummary: string;
  healthAction?: string;
};

export type CollectOAuthHealthOptions = {
  /** Skip chmod/backup side effects when reading credential files (doctor/status). */
  observeOnly?: boolean;
  /**
   * When true (default), include Codex entries from this process's in-memory maps.
   * CLI surfaces should prefer {@link collectOAuthHealthEntriesForCli} which queries the live proxy.
   */
  includeLocalCodex?: boolean;
};

type OAuthWarningReason = "refresh_conflict" | "metadata_mismatch" | "stale_credentials";

export function projectOAuthAccountHealth(input: {
  needsReauth?: boolean;
  reauthReason?: OAuthReauthReason;
  cooldownUntilMs?: number;
  cooldownReason?: "rate_limit" | "quota";
  cooldownScope?: "account" | "family";
  warningReason?: OAuthWarningReason;
  now?: number;
}): OAuthAccountHealth {
  const now = input.now ?? Date.now();
  if (input.needsReauth) {
    return { status: "reauth_required", reason: input.reauthReason ?? "refresh_failed" };
  }
  if (
    typeof input.cooldownUntilMs === "number"
    && Number.isFinite(input.cooldownUntilMs)
    && input.cooldownUntilMs > now
  ) {
    return {
      status: "cooldown",
      until: new Date(input.cooldownUntilMs).toISOString(),
      reason: input.cooldownReason ?? "quota",
      ...(input.cooldownScope ? { scope: input.cooldownScope } : {}),
    };
  }
  if (input.warningReason) {
    return { status: "warning", reason: input.warningReason };
  }
  return { status: "healthy" };
}

/** Codex pool accounts are not a public `ocx login` provider; reauth is dashboard-driven. */
export const CODEX_REAUTH_ACTION = "reauthenticate via the dashboard Codex account pool";

function actionFor(provider: string, health: OAuthAccountHealth): string | undefined {
  if (health.status === "warning" && health.reason === "validation_pending") {
    return "wait for quota recovery, then click Refresh quotas in the dashboard Codex account pool to finish validation";
  }
  if (health.status === "reauth_required") {
    if (provider === "codex") return CODEX_REAUTH_ACTION;
    if (health.reason === "tos_violation") {
      return `the provider suspended this account for a Terms of Service violation; appeal with the provider before running \`ocx login ${provider}\` again`;
    }
    if (health.reason === "verify_account") {
      return `verify the account with the provider in a browser, then run \`ocx login ${provider}\``;
    }
    return `run \`ocx login ${provider}\``;
  }
  if (health.status === "cooldown") {
    // Keep the transported deadline machine-readable (ISO); presentation layers localize/format.
    return `wait until ${health.until} or start a new session with another eligible account`;
  }
  if (health.status === "warning" && health.reason === "refresh_conflict") {
    return "re-run `ocx doctor` after ensuring only one proxy process writes the credential store";
  }
  return undefined;
}

export function oauthHealthLabel(health: OAuthAccountHealth): OAuthHealthLabel {
  switch (health.status) {
    case "healthy":
      return "Healthy";
    case "cooldown":
      return health.reason === "rate_limit" ? "Rate limited" : "Quota limited";
    case "reauth_required":
      if (health.reason === "refresh_failed") return "Refresh failed";
      if (health.reason === "verify_account") return "Verification required";
      if (health.reason === "tos_violation") return "Account suspended";
      return "Reauthentication required";
    case "warning":
      switch (health.reason) {
        case "validation_pending":
          return "Validation pending";
        case "refresh_conflict":
          return "Credential conflict";
        case "metadata_mismatch":
          return "Metadata mismatch";
        case "stale_credentials":
          return "Refresh failed";
      }
  }
}

function displayAccountForHealth(accountId: string): string {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) return "main account";
  return maskAccountId(accountId) ?? MASKED_ACCOUNT_FALLBACK;
}

export function oauthHealthSummary(
  provider: string,
  accountId: string,
  health: OAuthAccountHealth,
  action?: string,
): string {
  const masked = displayAccountForHealth(accountId);
  let summary: string;
  switch (health.status) {
    case "healthy":
      summary = `${provider} ${masked}: healthy`;
      break;
    case "cooldown": {
      const why = health.reason === "rate_limit" ? "rate limited" : "quota limited";
      summary = `${provider} ${masked}: ${why} until ${health.until}. Routing for this account is paused until then.`;
      break;
    }
    case "reauth_required":
      summary = `${provider} ${masked}: reauthentication required (${health.reason.replaceAll("_", " ")}).`;
      break;
    case "warning":
      summary = `${provider} ${masked}: ${health.reason.replaceAll("_", " ")}.`;
      break;
  }
  if (action && health.status !== "healthy") {
    return `${summary} Next: ${action}`;
  }
  return summary;
}

export function oauthAccountHealthFields(
  provider: string,
  accountId: string,
  health: OAuthAccountHealth,
): OAuthAccountHealthFields {
  const action = actionFor(provider, health);
  return {
    health,
    healthLabel: oauthHealthLabel(health),
    healthSummary: oauthHealthSummary(provider, accountId, health, action),
    ...(action ? { healthAction: action } : {}),
  };
}

export function projectStoredOAuthAccountHealth(
  provider: string,
  account: ProviderAccount,
  now = Date.now(),
  opts: { observeOnly?: boolean } = {},
): OAuthAccountHealth {
  return projectStoredOAuthAccountStatus(provider, account, now, opts).health;
}

/** A credential failure can take precedence in the health label without ending a circuit hold. */
export function projectStoredOAuthAccountStatus(
  provider: string,
  account: ProviderAccount,
  now = Date.now(),
  opts: { observeOnly?: boolean; genericCooldown?: ReturnType<typeof genericAccountEffectiveCooldownSnapshot> } = {},
): { health: OAuthAccountHealth; circuitState: "open" | "half-open" | "closed" } {
  const anthropicSnap = isAnthropicInstanceId(provider)
    ? anthropicRoutingFor(provider).getAnthropicAccountHealthSnapshot(account.id, now)
    : null;
  // An explicit null is a healthy snapshot. Only an absent snapshot needs a store read.
  let genericSnap = opts.genericCooldown;
  if (!anthropicSnap && genericSnap === undefined) {
    const read = () => genericAccountEffectiveCooldownSnapshot(provider, account.id, now);
    genericSnap = opts.observeOnly ? runPassiveReadSync(read) : read();
  }
  const needsReauth = accountNeedsReauthForStatus(provider, account, now);
  const cooldownUntilMs = anthropicSnap?.cooldownUntil ?? genericSnap?.cooldownUntil;
  const circuitState = typeof cooldownUntilMs === "number" && Number.isFinite(cooldownUntilMs) && cooldownUntilMs > now
    ? (genericSnap?.scope === "family" ? "half-open" : "open") : "closed";
  const health = projectOAuthAccountHealth({
    needsReauth,
    reauthReason: needsReauth
      ? (account.needsReauthCause === "tos_violation" ? "tos_violation" : account.needsReauthReason ?? "refresh_failed")
      : undefined,
    cooldownUntilMs,
    // Generic holds include explicit Muse rate-limit responses. Anthropic maps only
    // Retry-After to throttling and usage-window resets to spent quota.
    cooldownReason: anthropicSnap
      ? (anthropicSnap.cooldownSource === "retry-after" ? "rate_limit" : "quota")
      : genericSnap
        ? (["retry-after", "default", "observed-rate-limit"].includes(genericSnap.cooldownSource) ? "rate_limit" : "quota")
        : undefined,
    cooldownScope: genericSnap?.scope,
    warningReason: detectOAuthWarning(provider, account, opts.observeOnly === true, now),
    now,
  });
  return { health, circuitState };
}

export function projectCodexAccountHealth(input: {
  accountId: string;
  needsReauth: boolean;
  reauthReason?: "unauthorized" | "forbidden" | "refresh_failed";
  now?: number;
  storeRecord?: CodexAccountCredentialRecord | null;
}): CodexPoolAccountHealth {
  // One read serves every verdict below. Each lookup re-reads and re-hardens the whole store
  // file, and the main account lives in the native Codex auth file rather than the pool store,
  // so a lookup for it could only ever miss.
  const stored = input.accountId === MAIN_CODEX_ACCOUNT_ID ? null
    : input.storeRecord !== undefined ? input.storeRecord : readCodexAccountRecord(input.accountId);
  const record = stored?.deletedAt == null ? stored : null;

  // A successful quota read is not evidence that model authorization recovered.
  // Preserve this guidance until validation succeeds or reauthentication replaces it.
  const validationAuthFailed = record !== null
    && record.codexValidationPending === true
    && record.lastCodexValidationStatus === "failed"
    && (record.lastCodexValidationError === "http_status:401" || record.lastCodexValidationError === "http_status:403");

  // A persisted terminal verdict outranks the in-memory reauth flag rather than duplicating it:
  // the flag lives in this process and a revoked grant does not. Without it, an account whose
  // grant was revoked upstream keeps its login-time `lastCodexValidationStatus: "ok"` and every
  // surface reports it healthy until someone tries to use it (#4120). Only a re-login clears the
  // marker, so `reauth_required` is the accurate projection — and it is deliberately checked
  // ahead of any cooldown, because telling an operator to wait out a rate limit on a credential
  // that will never work again is a false promise.
  const terminalGrantFailure = record !== null
    && record.lastCodexValidationTerminal === true
    && record.lastCodexValidationStatus === "failed";

  const needsReauth = input.needsReauth || validationAuthFailed || terminalGrantFailure;

  // A stored verification failure carries its own cause. When the caller did not name a
  // reason, surface the persisted one instead of flattening every verdict into
  // `refresh_failed`.
  const storedVerificationFailed = validationAuthFailed || terminalGrantFailure;
  const storedFailureReason: "unauthorized" | "forbidden" | undefined = !storedVerificationFailed
    ? undefined
    : record?.lastCodexValidationError === "http_status:403" ? "forbidden"
      : record?.lastCodexValidationError === "http_status:401" ? "unauthorized"
      : undefined;

  // Deferred validation is only worth reporting while the credential itself is still viable. A
  // revoked grant needs a re-login, not a "Refresh quotas" click, so reauth is resolved first.
  if (!needsReauth && record?.codexValidationPending) {
    return { status: "warning", reason: "validation_pending" };
  }
  const now = input.now ?? Date.now();
  const snap = getCodexAccountHealthSnapshot(input.accountId, now);
  // Safe narrowing: every reason above is Codex-scoped (`verify_account` only enters
  // through the generic OAuth quarantine path), so the shared projector cannot
  // produce it here despite the wider return type.
  return projectOAuthAccountHealth({
    needsReauth,
    reauthReason: needsReauth ? (input.reauthReason ?? storedFailureReason ?? "refresh_failed") : undefined,
    cooldownUntilMs: snap?.cooldownUntil,
    cooldownReason: cooldownReasonFromSource(snap?.cooldownSource),
    now,
  }) as CodexPoolAccountHealth;
}

/**
 * Incomplete credentials warning. Kiro may intentionally store an empty refresh
 * when authenticated via KIRO_ACCESS_TOKEN or a pasted access-only token, as long
 * as the access token is still unexpired.
 */
export function detectOAuthWarning(
  provider: string,
  account: ProviderAccount,
  observeOnly = false,
  now = Date.now(),
): OAuthWarningReason | undefined {
  const intent = observeOnly
    ? peekOAuthRefreshIntent(provider, account.id)
    : readOAuthRefreshIntent(provider, account.id);
  if (intent?.uncertain) return "refresh_conflict";
  const cred = account.credential;
  if (!cred?.access) {
    // Copilot saves a rotated refresh token before it has a new access token. If the refresh then
    // fails, the next one can still succeed, so this account does not need a login.
    if (provider === "github-copilot" && cred?.refresh && cred.expires === 0) return undefined;
    return "stale_credentials";
  }
  if (!cred.refresh) {
    if (
      provider === "kiro"
      && typeof cred.expires === "number"
      && Number.isFinite(cred.expires)
      && cred.expires > now
    ) {
      return undefined;
    }
    return "stale_credentials";
  }
  return undefined;
}

function cooldownReasonFromSource(
  source: CodexCooldownSource | undefined,
): "rate_limit" | "quota" | undefined {
  if (!source) return undefined;
  return source === "retry-after" ? "rate_limit" : "quota";
}

function pushEntry(
  entries: OAuthHealthEntry[],
  provider: string,
  accountId: string,
  health: OAuthAccountHealth,
): void {
  const action = actionFor(provider, health);
  entries.push({
    provider,
    accountId,
    health,
    ...(action ? { action } : {}),
  });
}

function collectLocalCodexEntries(now: number): OAuthHealthEntry[] {
  const entries: OAuthHealthEntry[] = [];
  const codexIds = new Set(listCodexAccountIds());
  codexIds.add(MAIN_CODEX_ACCOUNT_ID);
  for (const accountId of codexIds) {
    const snap = getCodexAccountHealthSnapshot(accountId, now);
    const needsReauth = isAccountNeedsReauth(accountId);
    const hasPoolCredential = accountId !== MAIN_CODEX_ACCOUNT_ID && getCodexAccountCredential(accountId) !== null;
    if (!hasPoolCredential && !needsReauth && !snap) continue;

    // Call the projector rather than inlining a second copy of it. This collector serves the CLI
    // (`ocx status`, `ocx doctor`) while the dashboard DTO goes through projectCodexAccountHealth,
    // and the duplicated body is exactly how the CLI would have kept reporting a revoked account
    // as healthy after the dashboard stopped.
    const health = projectCodexAccountHealth({ accountId, needsReauth, now });
    pushEntry(entries, "codex", accountId, health);
  }
  return entries;
}

export function collectOAuthHealthEntries(
  now = Date.now(),
  opts: CollectOAuthHealthOptions = {},
): OAuthHealthEntry[] {
  const observeOnly = opts.observeOnly === true;
  const includeLocalCodex = opts.includeLocalCodex !== false;
  const entries: OAuthHealthEntry[] = [];
  const store = observeOnly ? peekAuthStore() : loadAuthStore();

  for (const [provider, set] of Object.entries(store)) {
    for (const account of set.accounts) {
      const health = projectStoredOAuthAccountHealth(provider, account, now, { observeOnly });
      pushEntry(entries, provider, account.id, health);
    }
  }

  if (includeLocalCodex) {
    for (const entry of collectLocalCodexEntries(now)) entries.push(entry);
  }

  return entries;
}

/** The aggregate policy projection; per-window detail stays on the settings and account-list surfaces. */
export type CodexMainAccountPolicyHealth = Omit<MainAccountHardLockStatus, "windows" | "recheck">
  & { externalUsage?: MainAccountExternalUsageWarning };

type ProxyCodexAccountHealth = {
  mainAccountHardLock?: unknown;
  id: string;
  health?: OAuthAccountHealth;
  needsReauth?: boolean;
};

const KNOWN_HEALTH_STATUSES = new Set(["healthy", "cooldown", "reauth_required", "warning"]);

function coerceRemoteAccountHealth(
  account: ProxyCodexAccountHealth,
): OAuthAccountHealth {
  const raw = account.health;
  if (raw && typeof raw === "object" && KNOWN_HEALTH_STATUSES.has((raw as { status?: string }).status ?? "")) {
    return raw;
  }
  return projectOAuthAccountHealth({ needsReauth: account.needsReauth === true });
}

type LiveProxyCodexHealthResult = {
  mainAccountHardLock?: CodexMainAccountPolicyHealth;
  source: CodexHealthSource;
  entries: OAuthHealthEntry[] | null;
};

/** Whitelisted projection: never forward account metadata or arbitrary management fields. */
export function projectMainAccountPolicyHealth(value: unknown): CodexMainAccountPolicyHealth | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const thresholds = raw.thresholds as { short?: unknown; long?: unknown } | undefined;
  const percent = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (typeof raw.enabled !== "boolean" || typeof raw.state !== "string"
    || !(raw.enabled ? ["unknown", "ready", "blocked"] : ["off"]).includes(raw.state)
    || !thresholds || !percent(thresholds.short) || !percent(thresholds.long)
    || !Number.isInteger(thresholds.short) || !Number.isInteger(thresholds.long)
    || thresholds.short < 80 || thresholds.short > thresholds.long) return undefined;
  const result: CodexMainAccountPolicyHealth = { enabled: raw.enabled,
    state: raw.state as MainAccountHardLockStatus["state"], thresholds: { short: thresholds.short, long: thresholds.long } };
  if (raw.window === "short" || raw.window === "long") result.window = raw.window;
  if (typeof raw.resetAt === "number" && Number.isFinite(raw.resetAt)) result.resetAt = raw.resetAt;
  const warning = raw.externalUsage as Partial<MainAccountExternalUsageWarning> | undefined;
  if (warning && (warning.window === "short" || warning.window === "long")
    && percent(warning.fromPercent) && percent(warning.toPercent)
    && typeof warning.observedAt === "number" && Number.isFinite(warning.observedAt)) {
    result.externalUsage = { window: warning.window, fromPercent: warning.fromPercent,
      toPercent: warning.toPercent, observedAt: warning.observedAt };
  }
  return result;
}

export async function fetchCodexHealthFromLiveProxy(
  fetchImpl: typeof fetch | undefined = undefined,
  findLiveProxyImpl: typeof findLiveProxy = findLiveProxy,
  readRuntimePortImpl: typeof readRuntimePort = readRuntimePort,
): Promise<LiveProxyCodexHealthResult> {
  const live = await findLiveProxyImpl();
  if (!live) return { source: "unavailable", entries: null };
  try {
    const read = await fetchBoundLocalManagementRead(
      live,
      LOCAL_MANAGEMENT_READ_PATHS.codexAccounts,
      { fetchImpl, readRuntime: readRuntimePortImpl, timeoutMs: 4_000 },
    );
    if (read.kind === "unavailable") {
      return { source: "management-api-unavailable", entries: null };
    }
    const res = read.response;
    if (res.status === 401 || res.status === 403) {
      return { source: "management-auth-failed", entries: null };
    }
    if (!res.ok) return { source: "management-api-unavailable", entries: null };
    const json = await res.json() as { accounts?: ProxyCodexAccountHealth[] };
    if (!Array.isArray(json.accounts)) return { source: "management-api-unavailable", entries: null };
    const entries: OAuthHealthEntry[] = [];
    for (const account of json.accounts) {
      if (!account?.id || typeof account.id !== "string") continue;
      pushEntry(entries, "codex", account.id, coerceRemoteAccountHealth(account));
    }
    const mainAccountHardLock = projectMainAccountPolicyHealth(
      json.accounts.find(account => account?.id === MAIN_CODEX_ACCOUNT_ID)?.mainAccountHardLock,
    );
    return { source: "management-api", entries, ...(mainAccountHardLock ? { mainAccountHardLock } : {}) };
  } catch {
    return { source: "management-api-unavailable", entries: null };
  }
}

/** How CLI/doctor obtained Codex cooldown/reauth (proxy memory only lives in the proxy). */
export type CodexHealthSource =
  | "management-api"
  | "unavailable"
  | "management-auth-failed"
  | "management-api-unavailable";

export type OAuthCliHealthReport = {
  mainAccountHardLock?: CodexMainAccountPolicyHealth;
  entries: OAuthHealthEntry[];
  codexHealthSource: CodexHealthSource;
};

/** Shown by `ocx status` / `ocx doctor` when the proxy management API is unreachable. */
export const CODEX_HEALTH_UNAVAILABLE_NOTE =
  "Codex health: unavailable (proxy not running; live cooldown/reauth requires the management API)";
export const CODEX_HEALTH_AUTH_FAILED_NOTE =
  "Codex health: unavailable (proxy running; management authentication failed)";
export const CODEX_HEALTH_MANAGEMENT_API_UNAVAILABLE_NOTE =
  "Codex health: unavailable (proxy running; management API did not return account health)";

/**
 * CLI/doctor collector: observe-only OAuth store reads, and Codex health only from the
 * running proxy management API. Never reads proxy process-local maps from the CLI process.
 */
export async function collectOAuthHealthEntriesForCli(
  now = Date.now(),
  deps: {
    fetchImpl?: typeof fetch;
    findLiveProxyImpl?: typeof findLiveProxy;
    readRuntimePortImpl?: typeof readRuntimePort;
  } = {},
): Promise<OAuthCliHealthReport> {
  const entries = collectOAuthHealthEntries(now, { observeOnly: true, includeLocalCodex: false });
  const remote = await fetchCodexHealthFromLiveProxy(
    deps.fetchImpl,
    deps.findLiveProxyImpl,
    deps.readRuntimePortImpl,
  );
  if (remote.entries) {
    for (const entry of remote.entries) entries.push(entry);
    return { entries, codexHealthSource: "management-api",
      ...(remote.mainAccountHardLock ? { mainAccountHardLock: remote.mainAccountHardLock } : {}) };
  }
  return { entries, codexHealthSource: remote.source };
}
