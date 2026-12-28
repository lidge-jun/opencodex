import { formatClientRetryAfter } from "../lib/client-retry-after";
import { ConfigMutationLockError } from "../config";
import { formatErrorResponse, formatUsageLimitReachedResponse } from "../bridge";
import { markProxyError } from "../lib/client-error-body";
import { maskAccountId } from "../lib/privacy";
import {
  CodexCredentialGenerationConflictError,
  CodexCredentialRefreshBusyError,
  CodexCredentialRefreshLockTimeoutError,
  CodexCredentialRefreshStaleError,
  TokenRefreshError,
} from "./account-store";
import { poolCreditRecoveryRetryAt } from "./pool-credit-policy";
import { nextQuotaQueryDelay } from "./quota-query-backoff";
import {
  MAIN_CODEX_ACCOUNT_ID,
  MainAccountTokenRefreshError,
  MainAuthJsonChangedDuringRefreshError,
} from "./main-account";
import { NativeProfileError } from "./native-profile-types";
import { nativeMainStartupGateSnapshot, type NativeMainStartupBlockReason } from "./native-profile-startup";
import { resolveMainAccountHardLockThresholds } from "./main-account-hard-lock";
import { formatMainHardLockMessage, type MainHardLockRefusalDetails } from "./main-account-hard-lock-message";
import { mainHardLockRetryAt } from "./main-hard-lock-retry";
import { CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE } from "./loopback-target";
import type { CodexCooldownSource, CodexQuotaScope } from "./routing";
import { isValidDateTimestampMs } from "./quota-types";

export class CodexAuthContextError extends Error {
  accountId: string;

  constructor(accountId: string, cause: unknown) {
    super("Codex pool account auth failed", { cause });
    this.name = "CodexAuthContextError";
    this.accountId = accountId;
  }
}

/** A local first-placement refusal, before any upstream send. */
type CodexPoolPlacementFailure = "health" | "quota" | "policy" | "credential";

export class CodexPoolAuthenticationError extends Error {
  readonly quarantinedMain: boolean;
  readonly placement?: CodexPoolPlacementFailure;
  constructor(message = "OpenAI account pool has no usable account credential", options?: {
    quarantinedMain?: boolean;
    placement?: CodexPoolPlacementFailure;
  }) {
    super(message);
    this.name = "CodexPoolAuthenticationError";
    this.quarantinedMain = options?.quarantinedMain === true;
    this.placement = options?.placement;
  }
}

export type CodexModelAvailabilityReason = "unsupported" | "temporarily_unavailable";

/** A model/account compatibility failure is not a credential failure. */
export class CodexModelAvailabilityError extends CodexPoolAuthenticationError {
  reason: CodexModelAvailabilityReason;

  constructor(reason: CodexModelAvailabilityReason, message: string) {
    super(message);
    this.name = "CodexModelAvailabilityError";
    this.reason = reason;
  }
}

export class CodexAccountValidationPendingError extends CodexPoolAuthenticationError {
  constructor() {
    super("Codex account validation is pending; refresh quota after recovery to validate it");
    this.name = "CodexAccountValidationPendingError";
  }
}

export const CODEX_MAIN_PROFILE_MAINTENANCE_MESSAGE =
  "OpenCodex local native-main profile maintenance is active; retry this request";

export class CodexMainProfileDrainingError extends Error {
  /**
   * Which startup-gate state fenced this request, when one did. Undefined means the
   * fence came from somewhere other than the startup gate — the turn-drain claim race
   * throws this same error while the gate reads `ready`, and inventing a reason there
   * would point the next report at a gate that never closed.
   *
   * Captured here rather than at the throw sites because this is the last moment it is
   * both in scope and still true: every catch site has already lost it, and re-reading
   * the gate later can observe a recovery that completed in between (#2108).
   */
  readonly reason?: NativeMainStartupBlockReason;

  constructor() {
    super(CODEX_MAIN_PROFILE_MAINTENANCE_MESSAGE);
    this.name = "CodexMainProfileDrainingError";
    const gate = nativeMainStartupGateSnapshot();
    if (gate.status !== "blocked") return;
    this.reason = gate.reason;
    reportNativeMainFenceReason(gate.reason);
  }
}

/**
 * #2108: a reboot could leave this fence closed until `ocx restart`, and the report was
 * unactionable because the settled reason was never written anywhere. It cannot ride the
 * message (claude-messages.ts matches that string exactly to keep the fence a 503 rather
 * than an Anthropic 529) and it cannot ride a header (/api/logs reads only error.message
 * from the body, and the Claude surface rebuilds its response headers from scratch), so
 * stdout is the one surface that covers every path this fence fires on.
 *
 * Deduped per distinct reason: the original report shows three 503s in eleven seconds and
 * a real client retries harder than that, so a per-request line would bury the signal.
 * Only the reason is emitted; the snapshot's homeId is derived from a profile directory.
 */
const reportedFenceReasons = new Set<NativeMainStartupBlockReason>();

function reportNativeMainFenceReason(reason: NativeMainStartupBlockReason): void {
  if (reportedFenceReasons.has(reason)) return;
  reportedFenceReasons.add(reason);
  console.warn(
    `native-main admission is fenced (reason: ${reason}); native model requests return 503 until it clears`,
  );
}

/**
 * Test-only reset for the dedup set above.
 *
 * The dedup is process-lifetime module state, so it is order-sensitive across test files
 * sharing one Bun process: whichever file constructs this error first consumes the one-shot
 * warn, and a later file asserting on it would see nothing and pass vacuously. Any test that
 * asserts on the warn must call this first — an `afterEach` in the asserting file is not
 * enough on its own, because the consuming file may not be the asserting one.
 */
export function __resetNativeMainFenceReasonLog(): void {
  reportedFenceReasons.clear();
}

export function codexMainProfileDrainingResponse(): Response {
  const response = formatErrorResponse(503, "server_busy", CODEX_MAIN_PROFILE_MAINTENANCE_MESSAGE);
  const headers = new Headers(response.headers);
  headers.set("Retry-After", "1");
  return new Response(response.body, { status: response.status, headers });
}

export class CodexDirectAuthenticationError extends Error {
  constructor() {
    super("Codex Direct requires a caller Authorization bearer token");
    this.name = "CodexDirectAuthenticationError";
  }
}

export function hasCallerCodexBearer(headers: Headers): boolean {
  return /^Bearer\s+\S+/i.test(headers.get("authorization")?.trim() ?? "");
}

export class CodexAccountCooldownError extends Error {
  accountId: string;
  cooldownUntil: number;
  cooldownSource?: CodexCooldownSource;
  quotaScope?: CodexQuotaScope;

  constructor(
    accountId: string,
    cooldownUntil: number,
    cooldownSource?: CodexCooldownSource,
    quotaScope?: CodexQuotaScope,
  ) {
    super("Selected Codex account is cooling down");
    this.name = "CodexAccountCooldownError";
    this.accountId = accountId;
    this.cooldownUntil = cooldownUntil;
    this.cooldownSource = cooldownSource;
    this.quotaScope = quotaScope;
  }
}

export class CodexMainAccountHardLockError extends CodexAccountCooldownError {
  resetAt?: number;
  /**
   * Earliest known recovery of another stored pool account, set only when an unpinned pool
   * selection reached main (#7046). A hint for the client's retry time; never routing input.
   */
  poolRecoveryAt?: number;
  details: MainHardLockRefusalDetails;
  constructor(resetAt?: number, thresholds = resolveMainAccountHardLockThresholds(undefined), details?: MainHardLockRefusalDetails) {
    const validResetAt = isValidDateTimestampMs(resetAt) ? resetAt : undefined;
    super(MAIN_CODEX_ACCOUNT_ID, validResetAt ?? 0);
    this.name = "CodexMainAccountHardLockError";
    this.resetAt = validResetAt;
    this.details = details ?? { windows: [{ kind: "short", period: "short", threshold: thresholds.short, resetAt: validResetAt }], mode: "direct", recheck: "not-needed" };
    this.message = formatMainHardLockMessage(this.details, Date.now());
  }
}

/** A stored pool account's spending policy is independent of account selection. */
export class CodexPoolAccountCreditsOffError extends CodexAccountCooldownError {
  readonly resetAt: number;

  constructor(accountId: string, resetAt: number, creditRecovery = false, quotaScope?: CodexQuotaScope) {
    // Keep the included reset; a metadata hint neither admits nor clears an upstream hold.
    super(accountId, creditRecovery ? poolCreditRecoveryRetryAt(accountId, resetAt, quotaScope) : resetAt);
    this.name = "CodexPoolAccountCreditsOffError";
    this.resetAt = resetAt;
    this.message = creditRecovery
      ? "The selected Codex account reached its usage limit and needs a fresh credit observation. Retry later; spending remains blocked until fresh spendable credits are observed."
      : "The selected Codex account reached its usage limit, and spending credits is off or no fresh spendable balance is available."
      + " Wait for the limit to reset, choose another account, or explicitly allow credits for this account in Codex Auth.";
  }
}

/** The main login may not spend credits and one of its usage windows is full (#6334). */
export class CodexMainAccountCreditsOffError extends CodexAccountCooldownError {
  readonly resetAt?: number;

  constructor(resetAt?: number, creditRecovery = false) {
    // Keep the included reset as policy evidence, but let consented callers retry within the base metadata recovery interval even when backoff grows longer.
    super(MAIN_CODEX_ACCOUNT_ID, creditRecovery
      ? Math.min(resetAt ?? Infinity, Date.now() + nextQuotaQueryDelay()) : resetAt ?? 0);
    this.name = "CodexMainAccountCreditsOffError";
    this.resetAt = resetAt;
    this.message = "Codex main account reached its usage limit, and spending ChatGPT credits is off or no fresh spendable balance is available."
      + " Choose another account, wait for the limit to reset, or allow the main account under \"Use credits\" in Codex Auth.";
  }
}

export class CodexReserveUnavailableError extends CodexAccountCooldownError {
  constructor() {
    super(MAIN_CODEX_ACCOUNT_ID, 0);
    this.name = "CodexReserveUnavailableError";
    this.message = "Codex Reserve is unavailable for this main credential."
      + " Use the stored main login or its matching caller credential, and retry when OpenAI grants Reserve access."
      + " Reserve compatibility requires the local Reserve setting (codexReserveEnabled); it cannot switch accounts automatically.";
  }
}

/** A local unsupported-helper refusal; retain Reserve policy error mapping on delayed sends. */
export class CodexReserveHelperUnsupportedError extends CodexReserveUnavailableError {
  constructor() {
    super();
    this.name = "CodexReserveHelperUnsupportedError";
    this.message = CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE;
  }
}

/**
 * Every account bound to this conversation is held after upstream failures, the recovery
 * budget for this window is spent, and there is no detour left -- so this request is refused
 * BEFORE any upstream I/O (#4701).
 *
 * This is not a quota cooldown, and the message below says so. It subclasses
 * {@link CodexAccountCooldownError} for one reason: the deadline-carrying refusal has exactly
 * one representation in this codebase, and roughly a dozen transports already map it to a 429
 * with `Retry-After` and treat it as an expected terminal answer rather than a credential
 * fault. Introducing a parallel type would mean either re-deriving that handling in every one
 * of them or silently falling through to a 500 in the ones that were missed.
 *
 * What must NOT be inherited is the quota wording -- "cooling down", `ocx account
 * clear-cooldown` -- because none of it describes a 5xx hold and following it would do
 * nothing. {@link cooldownErrorMessage} therefore returns this class's own message verbatim,
 * the same escape hatch {@link CodexMainAccountHardLockError} and
 * {@link CodexReserveUnavailableError} already use.
 *
 * `cooldownUntil` carries the limiter's own change point, which is strictly in the future:
 * either the moment the held account may next be probed or the moment the recovery window
 * moves, whichever is later. A refusal that answered `now` would busy-loop the caller into
 * the same load it just declined.
 */
export class CodexRecoveryWithheldError extends CodexAccountCooldownError {
  /** The sibling still remembered for this thread, when one exists but is itself unusable. */
  readonly detourAccountId?: string;

  constructor(accountId: string, retryAt: number, detourAccountId?: string) {
    super(accountId, retryAt);
    this.name = "CodexRecoveryWithheldError";
    this.detourAccountId = detourAccountId;
    this.message = `Codex account (${cooldownAccountLabel(accountId)}) is held after repeated upstream`
      + ` failures and the pool's recovery budget for this window is spent, so nothing was sent`
      + ` upstream. Retry after ${new Date(retryAt).toISOString()}.`
      + " This clears on its own as the account recovers; no cooldown to lift and no account to switch.";
  }
}

/**
 * Human-readable account label for a client-visible error. NEVER the raw id: the proxy
 * supports non-loopback binds (auth-cors.ts `isApiAuthRequired` requires a token there
 * rather than refusing), so data-plane bodies can reach remote authenticated clients.
 * The main login has no secret id, so it renders as the literal alias users type.
 */
export function cooldownAccountLabel(accountId: string): string {
  return accountId === MAIN_CODEX_ACCOUNT_ID ? "main" : maskAccountId(accountId) ?? "account-…????";
}

/**
 * Actionable message for a cooled-down account: until when, why, and how to escape.
 * Shared by every transport so the WebSocket surface (Codex Desktop) says the same thing
 * as HTTP. The bare "cooling down" string left users with no route but commenting out the
 * injected `openai_base_url` in config.toml.
 */
export function cooldownErrorMessage(err: CodexAccountCooldownError, accountSelector?: string): string {
  if (err instanceof CodexMainAccountHardLockError) return formatMainHardLockMessage(err.details, Date.now());
    // A credits-off refusal is a configuration policy, not a cooldown: clearing a cooldown
    // cannot lift it, so its own wording (wait for the reset or allow credits) is the remedy.
  if (err instanceof CodexMainAccountCreditsOffError
    || err instanceof CodexPoolAccountCreditsOffError
    || err instanceof CodexReserveUnavailableError
    // A transient-hold refusal is not a quota cooldown. Its own wording is the only accurate
    // one, and the quota recovery advice below would send the operator after a cooldown that
    // does not exist (#4701).
    || err instanceof CodexRecoveryWithheldError) return err.message;
  const until = new Date(err.cooldownUntil).toISOString();
  const scopeLabels: Record<CodexQuotaScope, string> = {
    shared: "shared native quota", reserve: "Reserve quota",
  };
  const scope = err.quotaScope ? scopeLabels[err.quotaScope] : null;
  const selected = accountSelector
    ? `Selected Codex account selector (${accountSelector})`
    : `Selected Codex account (${cooldownAccountLabel(err.accountId)})`;
  const recovery = accountSelector
    ? " This request is pinned to that selector and will not switch accounts; choose another account-qualified model or retry later."
    : " Run 'ocx account list openai' to find the id, then"
      + " 'ocx account clear-cooldown openai <id>' to lift it, or switch accounts with 'ocx account use openai <id>'.";
  return `${selected}${scope ? ` ${scope} is` : " is"} cooling down until ${until}`
    + ` (source: ${err.cooldownSource ?? "default"}).${recovery}`;
}

/** HTTP form of {@link cooldownErrorMessage}, carrying Retry-After for well-behaved clients. */
export function cooldownErrorResponse(
  err: CodexAccountCooldownError,
  now = Date.now(),
  accountSelector?: string,
): Response {
  if (err instanceof CodexMainAccountHardLockError) {
    // A local policy refusal with a known horizon, not a transient throttle (#7046): Codex keeps
    // a Goal active and sleeps through `rate_limit_exceeded` for the whole Retry-After, but
    // stops on `usage_limit_reached` and shows the reset. The guard itself is unchanged.
    const retryAt = mainHardLockRetryAt(err, now);
    return markProxyError(formatUsageLimitReachedResponse(cooldownErrorMessage(err, accountSelector), retryAt,
      retryAt === null ? 60 : Math.max(1, Math.ceil((retryAt - now) / 1000))), "hard_lock", "usage_limit_reached");
  }
  const res = formatErrorResponse(429, "rate_limit_error", cooldownErrorMessage(err, accountSelector));
  const headers = new Headers(res.headers);
  if (!(err instanceof CodexReserveUnavailableError)) {
    const advice = formatClientRetryAfter(Math.max(1, Math.ceil((err.cooldownUntil - now) / 1000)));
    if (advice !== undefined) headers.set("Retry-After", advice);
  }
  return new Response(res.body, { status: res.status, headers });
}

export class CodexThreadAffinityExpiredError extends Error {
  accountId: string;

  constructor(accountId: string) {
    super("Codex thread account affinity expired");
    this.name = "CodexThreadAffinityExpiredError";
    this.accountId = accountId;
  }
}

export function shouldMarkAccountNeedsReauthForCodexAuthFailure(cause: unknown): boolean {
  return !(cause instanceof CodexMainAccountHardLockError)
    && !(cause instanceof CodexMainAccountCreditsOffError)
    && !(cause instanceof CodexPoolAccountCreditsOffError)
    && !(cause instanceof CodexAccountValidationPendingError)
    && !(cause instanceof CodexReserveUnavailableError)
    && !(cause instanceof CodexCredentialGenerationConflictError)
    && !(cause instanceof CodexCredentialRefreshLockTimeoutError)
    && !(cause instanceof CodexCredentialRefreshBusyError)
    && !(cause instanceof CodexCredentialRefreshStaleError)
    // The token endpoint was unavailable or unclear. That says nothing about the account.
    && !(cause instanceof TokenRefreshError && cause.reason === "unknown")
    && !(cause instanceof MainAuthJsonChangedDuringRefreshError)
    && !(cause instanceof MainAccountTokenRefreshError)
    && !(cause instanceof NativeProfileError && cause.retryable)
    && !(cause instanceof DOMException && cause.name === "AbortError")
    && !(cause instanceof ConfigMutationLockError);
}
