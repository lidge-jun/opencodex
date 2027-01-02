import {
  DEFAULT_MAX_FAILOVERS, MODEL_FAMILIES, QUOTA_WINDOWS, SIGN_IN_VERDICT_TTL_MS, STRATEGIES,
  createDefaultCircuitConfig, decOk, decodeEnum, decodeOptEnum, decodeOptStr, decodeOptU64,
  errEnvelope, errFrom, invalidJson, isNonNegInt, isSafeU64, isU32, normalizeFraction,
  okEnvelope, requireObj, type AbiError, type AbiResponse, type AccountRefusal, type CircuitBreakerConfig,
  type CircuitBreakerSnapshot, type DecodeResult, type FailOverAfter429Result, type PoolAccount,
  type PoolSelectionDecision, type PoolSelectionRequest, type QuotaBucket, type QuotaTarget,
  type QuotaWindow, type SelectionReason, type SelectionStrategy, type SkipReason,
  type SkippedAccount, type UnifiedAccountQuota,
} from "./ocx-wasm-contract";
import { decodeUnifiedQuota } from "./ocx-wasm-quota";
import {
  decodeCircuitConfig, decodeCircuitSnapshot, peekCircuitAvailability, validateCircuitConfig,
  validateCircuitSnapshot,
} from "./ocx-wasm-circuit";

const TARGET_KEYS = new Set(["family", "window"]);
const ACCOUNT_KEYS = new Set(["id", "quota", "cooldownUntilMs", "circuit"]);
const POOL_REQ_KEYS = new Set([
  "strategy", "nowMs", "target", "accounts", "stickyAccountId", "lastAccountId",
  "pinnedAccountId", "conversationAccountId", "attemptedAccountIds", "maxFailovers", "circuitConfig",
]);
const OPTIONAL_ACCOUNT_ID_KEYS = [
  "stickyAccountId", "lastAccountId", "pinnedAccountId", "conversationAccountId",
] as const;

const UNSAFE_TS_ERR: AbiError = { code: "unsafe_integer", message: "timestamp exceeds JavaScript MAX_SAFE_INTEGER" };
const BAD_CIRCUIT_ERR: AbiError = { code: "invalid_circuit_config", message: "circuitConfig or account circuit snapshot is invalid" };

export type NormalizedPoolRequest =
  Required<Pick<PoolSelectionRequest, "strategy" | "nowMs" | "target" | "accounts" | "attemptedAccountIds" | "maxFailovers">>
  & Omit<PoolSelectionRequest, "strategy" | "nowMs" | "target" | "accounts" | "attemptedAccountIds" | "maxFailovers" | "circuitConfig">
  & { circuitConfig?: CircuitBreakerConfig };

function decodePoolTarget(raw: unknown): DecodeResult<QuotaTarget> {
  const checked = requireObj(raw, TARGET_KEYS, "target must be an object");
  if (!checked.ok) return checked;
  const family = decodeEnum(checked.value.family, MODEL_FAMILIES, "target.family is invalid");
  if (!family.ok) return family;
  const window = decodeOptEnum(checked.value.window, QUOTA_WINDOWS, "target.window is invalid");
  if (!window.ok) return window;
  return decOk({ family: family.value, ...(window.value !== undefined ? { window: window.value } : {}) });
}

function decodePoolAccount(raw: unknown): DecodeResult<PoolAccount> {
  const checked = requireObj(raw, ACCOUNT_KEYS, "account must be an object");
  if (!checked.ok) return checked;
  const a = checked.value;
  if (typeof a.id !== "string") return invalidJson("account.id must be a string");
  const cooldownUntilMs = decodeOptU64(a, "cooldownUntilMs");
  if (!cooldownUntilMs.ok) return cooldownUntilMs;
  let quota: UnifiedAccountQuota | undefined;
  if (a.quota !== undefined && a.quota !== null) {
    const q = decodeUnifiedQuota(a.quota);
    if (!q.ok) return q;
    quota = q.value;
  }
  let circuit: CircuitBreakerSnapshot | undefined;
  if (a.circuit !== undefined && a.circuit !== null) {
    const c = decodeCircuitSnapshot(a.circuit);
    if (!c.ok) return c;
    circuit = c.value;
  }
  return decOk({
    id: a.id,
    ...(quota !== undefined ? { quota } : {}),
    ...(cooldownUntilMs.value !== undefined ? { cooldownUntilMs: cooldownUntilMs.value } : {}),
    ...(circuit !== undefined ? { circuit } : {}),
  });
}

export function decodePoolRequest(raw: unknown): DecodeResult<NormalizedPoolRequest> {
  const checked = requireObj(raw, POOL_REQ_KEYS, "pool request must be a JSON object");
  if (!checked.ok) return checked;
  const obj = checked.value;
  const strategy = decodeEnum(obj.strategy === undefined ? "sticky_cache" : obj.strategy, STRATEGIES, "invalid selection strategy");
  if (!strategy.ok) return strategy;
  if (!isNonNegInt(obj.nowMs)) return invalidJson("nowMs must be a non-negative integer");
  const target = decodePoolTarget(obj.target);
  if (!target.ok) return target;
  if (!Array.isArray(obj.accounts)) return invalidJson("accounts must be an array");
  const accounts: PoolAccount[] = [];
  for (const a of obj.accounts) {
    const dec = decodePoolAccount(a);
    if (!dec.ok) return dec;
    accounts.push(dec.value);
  }
  const idFields: Partial<Record<(typeof OPTIONAL_ACCOUNT_ID_KEYS)[number], string>> = {};
  for (const key of OPTIONAL_ACCOUNT_ID_KEYS) {
    const decoded = decodeOptStr(obj, key);
    if (!decoded.ok) return decoded;
    if (decoded.value !== undefined) idFields[key] = decoded.value;
  }
  let attemptedAccountIds: string[] = [];
  if (obj.attemptedAccountIds !== undefined) {
    if (!Array.isArray(obj.attemptedAccountIds) || !obj.attemptedAccountIds.every(x => typeof x === "string")) {
      return invalidJson("attemptedAccountIds must be an array of strings");
    }
    attemptedAccountIds = [...obj.attemptedAccountIds];
  }
  const maxFailovers = obj.maxFailovers === undefined ? DEFAULT_MAX_FAILOVERS : obj.maxFailovers;
  if (!isU32(maxFailovers)) return invalidJson("maxFailovers must be a u32 integer");
  let circuitConfig: CircuitBreakerConfig | undefined;
  if (obj.circuitConfig !== undefined && obj.circuitConfig !== null) {
    const cfg = decodeCircuitConfig(obj.circuitConfig);
    if (!cfg.ok) return cfg;
    circuitConfig = cfg.value;
  }
  return decOk({
    strategy: strategy.value,
    nowMs: obj.nowMs,
    target: target.value,
    accounts,
    ...idFields,
    attemptedAccountIds,
    maxFailovers,
    ...(circuitConfig !== undefined ? { circuitConfig } : {}),
  });
}

/** Why the account cannot serve until a person acts, while that answer is recent enough to trust. */
function signInRefusal(account: PoolAccount, nowMs: number): "needs_login" | "not_eligible" | undefined {
  const quota = account.quota;
  if (!quota || (quota.status !== "needs_login" && quota.status !== "not_eligible")) return undefined;
  return nowMs - quota.checkedAtMs < SIGN_IN_VERDICT_TTL_MS ? quota.status : undefined;
}

/** Active target buckets: earlier groups take precedence per named window, expired resets refill. */
function currentBuckets(account: PoolAccount, target: QuotaTarget, nowMs: number): QuotaBucket[] {
  const quota = account.quota;
  if (!quota || quota.status === "needs_login" || quota.status === "not_eligible") return [];
  const out: QuotaBucket[] = [];
  const seen = new Set<QuotaWindow>();
  for (const group of quota.groups) {
    if (group.family !== target.family || group.informational === true) continue;
    const earlier = new Set(seen);
    for (const bucket of group.buckets) {
      if (bucket.window !== "other" && earlier.has(bucket.window)) continue;
      seen.add(bucket.window);
      if (target.window !== undefined && bucket.window !== target.window) continue;
      if (bucket.resetAtMs === undefined ? !quota.stale : bucket.resetAtMs > nowMs) out.push(bucket);
    }
  }
  return out;
}

function refusalAt(quota: UnifiedAccountQuota, nowMs: number): AccountRefusal | undefined {
  const refused = quota.refused;
  if (!refused) return undefined;
  return refused.untilMs === undefined || refused.untilMs > nowMs ? refused : undefined;
}

function accountExhaustedUntil(
  account: PoolAccount,
  target: QuotaTarget,
  nowMs: number,
): { exhausted: false } | { exhausted: true; resetAtMs?: number } {
  const quota = account.quota;
  if (!quota || quota.status === "needs_login" || quota.status === "not_eligible") return { exhausted: false };
  const resets: Array<number | undefined> = currentBuckets(account, target, nowMs)
    .filter(b => normalizeFraction(b.remainingFraction) <= 0)
    .map(b => b.resetAtMs);
  const activeRefusal = refusalAt(quota, nowMs);
  if (activeRefusal) resets.push(activeRefusal.untilMs);
  if (resets.length === 0) return { exhausted: false };
  let resetAtMs = resets[0];
  for (let i = 1; i < resets.length; i++) {
    const nextReset = resets[i];
    if (resetAtMs === undefined || nextReset === undefined) { resetAtMs = undefined; break; }
    resetAtMs = Math.max(resetAtMs, nextReset);
  }
  return { exhausted: true, ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

function accountRemaining(account: PoolAccount, target: QuotaTarget, nowMs: number): number | undefined {
  const fractions = currentBuckets(account, target, nowMs).map(b => normalizeFraction(b.remainingFraction));
  return fractions.length === 0 ? undefined : fractions.reduce((min, value) => Math.min(min, value));
}

function hasUnsafeQuotaTimestamp(quota: UnifiedAccountQuota): boolean {
  if (!isSafeU64(quota.checkedAtMs)) return true;
  if (quota.refused?.untilMs !== undefined && !isSafeU64(quota.refused.untilMs)) return true;
  return quota.groups.some(g => g.buckets.some(b => b.resetAtMs !== undefined && !isSafeU64(b.resetAtMs)));
}

function validatePoolAccounts(candidates: PoolAccount[]): AbiError | null {
  if (candidates.some(a => a.id.length === 0)) return { code: "empty_account_id", message: "an account id is empty" };
  if (new Set(candidates.map(a => a.id)).size !== candidates.length) {
    return { code: "duplicate_account_id", message: "two accounts have the same id" };
  }
  for (const account of candidates) {
    if (account.cooldownUntilMs !== undefined && !isSafeU64(account.cooldownUntilMs)) return UNSAFE_TS_ERR;
    if (account.quota && hasUnsafeQuotaTimestamp(account.quota)) return UNSAFE_TS_ERR;
    if (account.circuit && validateCircuitSnapshot(account.circuit)) return BAD_CIRCUIT_ERR;
  }
  return null;
}

function evaluatePoolCandidate(
  account: PoolAccount,
  request: NormalizedPoolRequest,
  circuitConfig: CircuitBreakerConfig,
  only: boolean,
): DecodeResult<SkippedAccount | null> {
  const cooldown = account.cooldownUntilMs !== undefined && account.cooldownUntilMs > request.nowMs
    ? account.cooldownUntilMs : undefined;
  let circuitState: "not_blocked" | "open_until" | "unknown_eta" = "not_blocked";
  let circuitUntil: number | undefined;
  if (account.circuit) {
    const avail = peekCircuitAvailability(account.circuit, circuitConfig, request.nowMs);
    if (!avail.ok || !avail.data) return { ok: false, error: BAD_CIRCUIT_ERR };
    if (!avail.data.available) {
      if (avail.data.effectiveState === "open" && avail.data.retryAtMs !== undefined) {
        circuitState = "open_until";
        circuitUntil = avail.data.retryAtMs;
      } else {
        circuitState = "unknown_eta";
      }
    }
  }
  const exhausted = accountExhaustedUntil(account, request.target, request.nowMs);
  const refusal = signInRefusal(account, request.nowMs);
  let reason: SkipReason | undefined;
  if (request.attemptedAccountIds.includes(account.id)) reason = "attempted";
  else if (refusal !== undefined && !only) reason = refusal;
  else if (circuitState !== "not_blocked") reason = "circuit_open";
  else if (cooldown !== undefined && !only) reason = "cooldown";
  else if (exhausted.exhausted && !only) reason = "quota_exhausted";
  if (!reason) return decOk(null);
  let retryAtMs: number | undefined;
  if (only && reason === "circuit_open") {
    // Only the circuit blocks an only account that was not tried yet, so its other readings do not delay it.
    retryAtMs = circuitUntil;
  } else if (
    refusal === undefined
    && circuitState !== "unknown_eta"
    && !(exhausted.exhausted && exhausted.resetAtMs === undefined)
  ) {
    const bounds = [
      ...(cooldown !== undefined ? [cooldown] : []),
      ...(circuitState === "open_until" && circuitUntil !== undefined ? [circuitUntil] : []),
      ...(exhausted.exhausted && exhausted.resetAtMs !== undefined ? [exhausted.resetAtMs] : []),
    ];
    if (bounds.length > 0) retryAtMs = Math.max(...bounds);
  }
  return decOk({ accountId: account.id, reason, ...(retryAtMs !== undefined ? { retryAtMs } : {}) });
}

function chooseLeastUsed(request: PoolSelectionRequest, usable: PoolAccount[]): { account: PoolAccount; reason: SelectionReason } | undefined {
  if (usable.length === 0) return undefined;
  let best = usable[0]!;
  let bestRem = accountRemaining(best, request.target, request.nowMs);
  for (let i = 1; i < usable.length; i++) {
    const candidate = usable[i]!;
    const rem = accountRemaining(candidate, request.target, request.nowMs);
    if (rem !== undefined && (bestRem === undefined || rem > bestRem)) { best = candidate; bestRem = rem; }
  }
  return { account: best, reason: "least_used" };
}

function chooseCandidate(
  request: PoolSelectionRequest & { strategy: SelectionStrategy },
  usable: PoolAccount[],
): { account: PoolAccount; reason: SelectionReason } | undefined {
  if (usable.length === 0) return undefined;
  const at = (id: string | undefined): number => request.accounts.findIndex(a => a.id === id);
  /** The first usable account at or after `from` in stored order, wrapping once. */
  const nextFrom = (from: number): PoolAccount => usable.find(a => at(a.id) >= from) ?? usable[0]!;
  if (request.strategy === "sticky_cache") {
    const account = nextFrom(at(request.stickyAccountId));
    return { account, reason: account.id === request.stickyAccountId ? "sticky" : "next_in_order" };
  }
  if (request.strategy === "pinned") return { account: usable[0]!, reason: "pinned" };
  // A conversation stays where its session is, except under sticky, where the current account decides.
  const conversation = usable.find(a => a.id === request.conversationAccountId);
  if (conversation) return { account: conversation, reason: "conversation" };
  if (request.strategy === "round_robin") return { account: nextFrom(at(request.lastAccountId) + 1), reason: "round_robin" };
  return chooseLeastUsed(request, usable);
}

export function selectNormalizedPoolAccount(request: NormalizedPoolRequest): AbiResponse<PoolSelectionDecision> {
  if (!isSafeU64(request.nowMs)) return errFrom(UNSAFE_TS_ERR);
  const circuitConfig = request.circuitConfig ?? createDefaultCircuitConfig();
  if (validateCircuitConfig(circuitConfig)) return errFrom(BAD_CIRCUIT_ERR);
  const invalid = validatePoolAccounts(request.accounts);
  if (invalid) return errFrom(invalid);
  // Stored order decides rotation and ties, as in providers/account-pool/selector.ts.
  let filtered = request.accounts;
  if (request.strategy === "pinned") {
    if (request.pinnedAccountId === undefined) {
      return errEnvelope("missing_pinned_account_id", "the pinned strategy needs pinnedAccountId");
    }
    filtered = request.accounts.filter(a => a.id === request.pinnedAccountId);
    if (filtered.length === 0) return errEnvelope("unknown_pinned_account_id", "pinnedAccountId is not in accounts");
  }
  const usable: PoolAccount[] = [];
  const skipped: SkippedAccount[] = [];
  // With nothing to switch to, readings do not decide: the provider answers for that account itself.
  const only = filtered.length === 1;
  for (const account of filtered) {
    const evaluated = evaluatePoolCandidate(account, request, circuitConfig, only);
    if (!evaluated.ok) return errFrom(evaluated.error);
    if (evaluated.value === null) usable.push(account);
    else skipped.push(evaluated.value);
  }
  const limitReached = filtered.length > 1 && new Set(request.attemptedAccountIds).size > request.maxFailovers;
  const chosen = limitReached ? undefined : chooseCandidate(request, usable);
  if (chosen) return okEnvelope({ accountId: chosen.account.id, reason: chosen.reason, skipped });
  const retries = skipped.map(s => s.retryAtMs).filter((ms): ms is number => ms !== undefined);
  const earliestRetry = retries.length > 0 ? Math.min(...retries) : undefined;
  return okEnvelope({
    accountId: null,
    reason: limitReached ? "failover_limit" : "no_usable_account",
    skipped,
    ...(earliestRetry !== undefined ? { retryAtMs: earliestRetry } : {}),
  });
}

export function selectPoolAccount(request: PoolSelectionRequest): AbiResponse<PoolSelectionDecision> {
  const dec = decodePoolRequest(request);
  return dec.ok ? selectNormalizedPoolAccount(dec.value) : errFrom(dec.error);
}

export function failOverPoolAfter429(
  request: PoolSelectionRequest,
  failedAccountId: string,
  cooldownUntilMs: number,
): AbiResponse<FailOverAfter429Result> {
  const dec = decodePoolRequest(request);
  if (!dec.ok) return errFrom(dec.error);
  if (typeof failedAccountId !== "string" || !isNonNegInt(cooldownUntilMs)) {
    return errEnvelope("invalid_json", "fail_over_after_429 requires string failedAccountId and integer cooldownUntilMs");
  }
  if (!isSafeU64(cooldownUntilMs)) return errFrom(UNSAFE_TS_ERR);
  const normalized = dec.value;
  const target = normalized.accounts.find(a => a.id === failedAccountId);
  if (!target) return errEnvelope("unknown_failed_account_id", "the failed account is not in accounts");
  target.cooldownUntilMs = target.cooldownUntilMs === undefined
    ? cooldownUntilMs
    : Math.max(target.cooldownUntilMs, cooldownUntilMs);
  if (!normalized.attemptedAccountIds.includes(failedAccountId)) {
    normalized.attemptedAccountIds.push(failedAccountId);
  }
  const decision = selectNormalizedPoolAccount(normalized);
  if (!decision.ok || !decision.data) {
    return errEnvelope(decision.error?.code ?? "pool_request_error", decision.error?.message ?? "selection failed");
  }
  return okEnvelope({ decision: decision.data, request: normalized });
}
