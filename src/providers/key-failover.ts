/**
 * Multi-key 429 failover for non-OpenAI providers.
 *
 * When a provider's upstream returns 429, this module picks the next available key
 * from `apiKeyPool`, puts the exhausted key into cooldown (respecting Retry-After),
 * and returns a fresh provider config with the swapped key. If all keys are in
 * cooldown, returns null so the caller surfaces the 429 to the client.
 *
 * Modelled after src/codex/routing.ts cooldown logic but scoped to plain API-key pools.
 */
import { isKeyInCooldown, getKeyCooldownUntil, setKeyCooldown } from "./api-key-cooldowns";
export {
  clearKeyCooldowns,
  getKeyCooldownUntil,
  sweepExpiredApiKeyCooldowns,
} from "./api-key-cooldowns";
import { affinitySelectionIsCurrent, commitProviderApiKeySelection, providerApiKeySelectionIsCurrent, providerApiKeySelectionOwnsFailure } from "./api-key-selection";
import { currentCacheAffinityIdentity } from "./cache-affinity-identity";
import { carryProviderResponseProvenance, providerRequestPacingStatus, REQUEST_PACING_MAX_QUEUE_AGE_MS, RequestPacingQueueOverloadError } from "./request-pacing";
import { isCanonicalOpenAiForwardProvider } from "./openai-tiers-destination";
import { isCanonicalMistralChat } from "./mistral-transport";
import { isMistralKeyScopeRefusal } from "./mistral-key-scope-refusal";
import type { ProviderApiKeySelection } from "../types/provider";
import { routedProviderConfig } from "./routed-config";
import { getProviderRegistryEntry } from "./registry";
import { isCanonicalCommandCodeBaseUrl, normalizedBaseUrl } from "./quota/vendor-probes-key";
import type { OcxConfig, OcxProviderConfig, RateLimitRetryPolicy, ResetReplayPolicy, TransientRetryPolicy } from "../types";
import { OPENCODE_GO_SESSION_HEADER } from "./opencode-go-transport";
import { resolveProviderTransport, type OcxProviderTransport } from "./xai-transport";
import { sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import { cacheAffinityApplies, consultProviderCacheAffinity, releaseProviderCacheAffinity } from "./cache-affinity";
import { ProviderApiKeyPausedError } from "./api-key-pause-state";
// quota-key-accounts imports only node:crypto, the key store and the quota types -- NOT
// providers/quota.ts -- so the cached reader reaches the dispatch path without dragging the
// probe machinery onto it.
import { cachedApiKeyQuota } from "./quota-key-accounts";
import { isDisplayOnlyQuota } from "./quota-types";
import { turnReplayRefusal } from "../lib/turn-replay-gate";
import { CONCURRENT_LIMIT_COOLDOWN_MS, isConcurrentRequestLimit } from "../routing/concurrent-limit";

// ---- cooldown state (api-key-cooldowns.ts; a running server persists it until expiry) ----

const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 10 * 60_000; // cap at 10 min for api-key rotation
/**
 * Anthropic credit-balance refusal (#6958). An empty prepaid balance is account state, not a
 * rate signal: it clears only when someone buys credits or auto-reload fires, so the
 * ten-minute credential cap would hand a dead key back to rotation six times an hour. One hour
 * keeps it out of replacement and proactive selection while a funded sibling exists, and still
 * notices a top-up without a restart. When every key is held, requests keep using the active
 * key and return Anthropic's original refusal. The hold survives a restart until it expires
 * while the key is unchanged; dashboard key management clears it.
 */
export const ANTHROPIC_BILLING_COOLDOWN_MS = 60 * 60_000;

/**
 * Cap for a cooldown the upstream itself dated, as opposed to one we inferred.
 *
 * `MAX_COOLDOWN_MS` is deliberately short because an undated 429 is a guess: ten
 * minutes bounds how long a transient limit can park a working key. A free-tier
 * quota is not a guess — OpenRouter replies `Weekly/Monthly Limit Exhausted ...
 * will reset at <date>`, and until that date the key cannot serve anything. Held
 * for ten minutes instead, it comes back, takes a 429, and rotates again, every
 * ten minutes for the rest of the week (#4024).
 *
 * 32 days rather than unbounded. The wording this parses is
 * `Weekly/Monthly Limit Exhausted`, so the cap has to clear a monthly window —
 * 31 days plus a day of slack for timezone and month length. An earlier 8-day
 * cap looked generous against the weekly case in the issue and silently clamped
 * every monthly reset to ~23 days early, which puts the key back into exactly
 * the 429 loop this exists to stop. Caught by the cap's own test.
 *
 * Bounded at all because the date is upstream-controlled input: a malformed or
 * hostile `reset at 2999-01-01` must not park a working key past any horizon an
 * operator would think to look at.
 */
const MAX_QUOTA_COOLDOWN_MS = 32 * 24 * 60 * 60_000;
const QUOTA_RESET_PEEK_TIMEOUT_MS = 250;

interface QuotaResetReadOptions {
  now?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function rebuiltResponse(response: Response, body: ReadableStream<Uint8Array>): Response {
  return carryProviderResponseProvenance(response, new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  }));
}

function replayOnlyResponse(response: Response, chunks: readonly Uint8Array[]): Response {
  return rebuiltResponse(response, new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }));
}

/**
 * Read a bounded prefix of a 429 body and pull the upstream's declared reset instant.
 *
 * The returned response replays the bounded prefix and any boundary-chunk overflow
 * before streaming the unread remainder. A rotation storm must not be gated on
 * reading N full error payloads. Any failure — no body, already consumed, slow,
 * malformed — returns undefined and leaves the `Retry-After` path in charge.
 * `text` is the decoded prefix, so a caller can classify the refusal without a second read.
 */
export async function readQuotaResetAt(
  response: Response,
  nowOrOptions: number | QuotaResetReadOptions = {},
): Promise<{ at: number | undefined; response: Response; text: string }> {
  if (!response.body) return { at: undefined, response, text: "" };
  const options = typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? Date.now();
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    return { at: undefined, response, text: "" };
  }
  const chunks: Uint8Array[] = [];
  let transferred = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new AbortController();
  const timeoutReason = new DOMException("Quota reset body peek timed out", "TimeoutError");
  try {
    const decoder = new TextDecoder();
    let seen = 0;
    let text = "";
    timer = setTimeout(() => deadline.abort(timeoutReason), options.timeoutMs ?? QUOTA_RESET_PEEK_TIMEOUT_MS);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    while (seen < QUOTA_RESET_SCAN_BYTES) {
      const read = reader.read();
      let rejectAbort: ((reason: unknown) => void) | undefined;
      const onAbort = () => rejectAbort?.(signal.reason);
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      // Derived from the reader rather than named directly: Bun's lib types
      // `ReadableStreamDefaultReader.read()` as returning
      // `ReadableStreamDefaultReadResult`, which is not assignable to the
      // `ReadableStreamReadResult` alias.
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await Promise.race([read, aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      const { done, value } = result;
      if (done) break;
      const remaining = QUOTA_RESET_SCAN_BYTES - seen;
      const prefix = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      const overflow = value.byteLength > remaining ? value.subarray(remaining) : undefined;
      chunks.push(prefix);
      if (overflow?.byteLength) chunks.push(overflow);
      seen += prefix.byteLength;
      text += decoder.decode(prefix, { stream: true });
    }
    // Hand back a Response carrying the bytes already pulled followed by whatever
    // is left, so the caller can still read or cancel it. `response.clone()` is
    // NOT usable here: it tees, and with the original branch undrained the tee
    // stalls once its buffer fills — a 5MB error body hangs the rotation path,
    // which is worse than the unbounded read this replaced.
    const rest = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            reader.releaseLock();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
          reader.releaseLock();
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    });
    transferred = true;
    return { at: parseQuotaResetAt(text, now), response: rebuiltResponse(response, rest), text };
  } catch (error) {
    const clientAborted = options.signal?.aborted === true;
    void reader.cancel(error).catch(() => {}).finally(() => {
      try { reader.releaseLock(); } catch { /* already released */ }
    });
    if (clientAborted) throw options.signal!.reason ?? error;
    return { at: undefined, response: replayOnlyResponse(response, chunks), text: "" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (!transferred) {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }
}

/**
 * How much of a 429 body is read and scanned for the reset instant.
 *
 * Bounds the READ, not just the parse: this runs on the rotation path, once per
 * rotated key under a rate-limit storm, and the body is upstream-controlled.
 * OpenRouter's rate_limit_error JSON is a few hundred bytes.
 */
const QUOTA_RESET_SCAN_BYTES = 4_096;

/**
 * Reset instant an upstream declared in a 429 *body*, in epoch ms.
 *
 * Only the body carries this: OpenRouter sends no `Retry-After` for a quota
 * exhaustion, so the header path (`parseRetryAfterMs`) sees nothing and falls
 * back to `DEFAULT_COOLDOWN_MS`. Returns undefined for anything it cannot read
 * as a date, so an unparsable body keeps today's behaviour exactly.
 */
/**
 * Whether `YYYY-MM-DD…` names a day that exists.
 *
 * `Date.parse` does NOT reject an out-of-range day: measured on Bun,
 * `2026-02-30T00:00:00Z` yields March 2 and `2026-04-31T00:00:00Z` yields
 * May 1, so a malformed upstream body would park a key past the instant it
 * actually named. Only the month is rejected outright (`2026-13-01` is NaN).
 *
 * Checked on the date text alone rather than by round-tripping the parsed
 * instant, because a value carrying an explicit offset (`…T23:00+05:30`)
 * legitimately lands on a different UTC day than the one written.
 */
function isRealCalendarDate(value: string): boolean {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1]!;
}

export function parseQuotaResetAt(body: string | null | undefined, now = Date.now()): number | undefined {
  const text = body?.slice(0, QUOTA_RESET_SCAN_BYTES);
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const error = (parsed as { error?: unknown }).error;
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  const message = (error as { message?: unknown }).message;
  if ((code !== "rate_limit_error" && code !== 429) || typeof message !== "string") return undefined;
  if (!/^(?:Weekly|Monthly) Limit Exhausted\b/i.test(message.trim())) return undefined;
  // `will reset at 2026-09-09 03:30:06` / `... at 2026-09-09T03:30:06Z` / `resets at <date>`
  const match = /reset[s]?\s+at\s+([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?)/i.exec(message);
  if (!match) return undefined;
  // Pin a bare `YYYY-MM-DD hh:mm:ss` to UTC explicitly.
  //
  // ECMA-262 says a date-TIME form with no offset is LOCAL time, and Node follows
  // that: `Date.parse("2026-09-09 03:30:06")` differs from the UTC reading by the
  // host offset (7h on a PDT box, measured). Bun currently returns the UTC value
  // for the same string, so on this runtime the normalisation is a no-op today —
  // which is exactly why it is written out rather than relied upon. If Bun ever
  // conforms, an un-normalised parse would silently shift every park-until by the
  // operator's offset, and the early direction resumes the 429 loop.
  //
  // A consequence worth knowing: no Bun test can observe this branch being
  // removed. The explicit-zone case below is the part the suite can pin.
  const raw = match[1].includes("T") || /(?:Z|[+-][0-9]{2}:?[0-9]{2})$/.test(match[1])
    ? match[1]
    : `${match[1].replace(" ", "T")}Z`;
  if (!isRealCalendarDate(match[1])) return undefined;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return undefined;
  // Already past, or beyond the cap: not usable as a park-until instant.
  if (at <= now) return undefined;
  return Math.min(at, now + MAX_QUOTA_COOLDOWN_MS);
}

/**
 * Default same-target 429 retry policy used when a provider opts in via a bare
 * `retryOn429: {}` (presence = opt-in with these defaults).
 */
const DEFAULT_RATE_LIMIT_RETRY = {
  enabled: true,
  attempts: 3,
  intervalMs: 5_000,
  maxIntervalMs: 60_000,
  respectRetryAfter: true,
} as const satisfies Required<RateLimitRetryPolicy>;

/**
 * Patient same-target 429 fallback for the OpenCode Go destination
 * (https://opencode.ai/zen/go/v1), which serves subscription traffic such as Muse Spark.
 * Single-key pools cannot fail over, so without this a burst 429 surfaces immediately and
 * the client retry budget aborts the goal. Six 10s-paced attempts absorb a short burst
 * window (effective replays are additionally bounded by the shared per-request send
 * budget); Retry-After is still honored and capped. An explicit `retryOn429` (including
 * `enabled: false`) always overrides this fallback.
 */
const OPENCODE_GO_RATE_LIMIT_RETRY = {
  enabled: true,
  attempts: 6,
  intervalMs: 10_000,
  maxIntervalMs: 60_000,
  respectRetryAfter: true,
} as const satisfies Required<RateLimitRetryPolicy>;

/** True when the provider row points at the OpenCode Go destination. */
export function isOpenCodeGoDestination(
  provider: Partial<Pick<OcxProviderConfig, "baseUrl" | "authMode">>,
): boolean {
  const raw = typeof provider.baseUrl === "string" ? provider.baseUrl : "";
  if (!raw.trim()) return false;
  // Endpoint identity, not adapter identity: the runtime adapter is already overridden
  // per model by the time the recovery loop runs (muse-spark rides `openai-responses`
  // while the preset declares `openai-chat`), so an adapter-strict lookup misses it.
  // Canonicalize with the shared quota-probe normalizer so host case and explicit
  // default ports compare equal; userinfo, query, and fragment never match
  // (follow-up to the review on #5067).
  const endpoint = normalizedBaseUrl(raw.trim());
  if (!endpoint) return false;
  const entry = getProviderRegistryEntry("opencode-go");
  if (!entry) return false;
  const candidates = [entry.baseUrl, ...(entry.destinationAliases ?? []).map(alias => alias.baseUrl)];
  return candidates.some(url => normalizedBaseUrl(url.trim()) === endpoint);
}

/**
 * Default transient-5xx retry used when a provider opts in with a bare
 * `transientRetryOn5xx: {}`. `attempts` is a TOTAL send budget, not extra retries.
 */
const DEFAULT_TRANSIENT_RETRY = {
  enabled: true,
  attempts: 3,
  holdMaxMs: 10_000,
} as const satisfies ResolvedTransientRetryPolicy;

/**
 * Default used when a provider opts in with a bare `retryOnReset: {}`: one replacement for
 * the whole logical request. `replacements` counts duplicate inferences the operator accepts,
 * not retries and not sends.
 */
const DEFAULT_RESET_REPLAY = {
  enabled: true,
  replacements: 1,
} as const satisfies Required<ResetReplayPolicy>;

/** Map<`${providerName}\0${keyId}`, KeyCooldown> */

/**
 * Parse an upstream `Retry-After` header: numeric seconds (including `0`) or an HTTP-date.
 * Returns a bounded delay in ms (1..MAX_COOLDOWN_MS), or undefined when the value is
 * malformed. An HTTP-date already in the past yields an immediate (1 ms) retry.
 */
function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.max(Math.ceil(seconds * 1000), 1), MAX_COOLDOWN_MS);
    }
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  const delay = timestamp - now;
  // A valid HTTP-date whose retry time has already passed is an immediate retry, exactly like
  // numeric `Retry-After: 0` — never a malformed-header fallback to the fixed interval.
  return Math.min(Math.max(delay, 1), MAX_COOLDOWN_MS);
}

/**
 * True while the given key is inside its 429 cooldown window (lazily evicting the entry once the
 * window expires). Used to skip keys that the upstream just rate-limited during failover.
 */
// ---- public API ----

/**
 * Check whether a provider has multiple keys available for failover.
 * Returns true only for key-auth providers with 2+ pool entries.
 */
export function hasKeyPoolFailover(provider: OcxProviderConfig): boolean {
  if (provider.authMode === "oauth" || provider.authMode === "forward") return false;
  return (provider.apiKeyPool?.length ?? 0) >= 2;
}

/**
 * Process-local round-robin cursor per provider, deliberately parallel to `keyCooldowns`
 * rather than borrowing the Codex pool-rotation state: an API key is not an OAuth account
 * and must not share a quota scope key. Multi-process desync is the same accepted limit
 * the cooldown map already carries.
 */
const keyRotationCursor = new Map<string, string>();

/**
 * Forget a provider's cursor so an operator's manual key selection is not second-guessed.
 *
 * Optional name, mirroring `clearKeyCooldowns`, because the batch provider PUT rewrites the
 * entire roster: a cursor that survives a reorder still names a real id, so round-robin
 * resumes after the pre-edit position and can skip the first eligible key in the new pool.
 */
export function forgetApiKeyRotationCursor(providerName?: string): void {
  if (!providerName) {
    keyRotationCursor.clear();
    dispatchKeyCursor.clear();
    return;
  }
  keyRotationCursor.delete(providerName);
  dispatchKeyCursor.delete(providerName);
}

/** The pool entry shape is inline on OcxProviderConfig; name it once rather than re-spelling it. */
type ApiKeyPoolEntry = NonNullable<OcxProviderConfig["apiKeyPool"]>[number];

/**
 * Remaining headroom for one key, or null when nothing current measures it.
 *
 * Same definition as `headroomOf` on the OAuth side, so the two pools cannot disagree about
 * what "more room" means. `creditsUsd` is deliberately excluded: it is a currency amount, not
 * a percentage, and ranking one against the other produces an order that means nothing.
 */
function keyHeadroom(providerName: string, provider: OcxProviderConfig, entry: ApiKeyPoolEntry): number | null {
  const quota = cachedApiKeyQuota(providerName, provider, entry.id, entry.key);
  if (!quota || isDisplayOnlyQuota(quota)) return null;
  const percents = [
    quota.fiveHourPercent,
    quota.weeklyPercent,
    quota.monthlyPercent,
    ...(quota.customWindows ?? []).map((window: { percent?: number }) => window.percent),
  ].filter((value): value is number => typeof value === "number");
  if (percents.length === 0) return null;
  return 100 - Math.max(...percents);
}

/**
 * Order eligible keys best-first, in the same three buckets `rankAccountsByHeadroom` uses:
 * measured-with-headroom, then unmeasured, then measured-and-spent. Ties keep the roster order.
 *
 * An unmeasured key is NOT assumed spent, and not assumed fresh either -- it sits between the
 * two, which is the only honest position for a key nothing has looked at. A provider that
 * publishes no per-key differentiation (DeepSeek reports every key at the same percent) ties
 * across the board and falls through to the roster order, which is exactly today's behaviour.
 */
function rankKeysByHeadroom(
  providerName: string,
  provider: OcxProviderConfig,
  eligible: readonly ApiKeyPoolEntry[],
): ApiKeyPoolEntry[] {
  return eligible
    .map((entry, index) => {
      const headroom = keyHeadroom(providerName, provider, entry);
      const bucket = headroom === null ? 1 : headroom <= 0 ? 2 : 0;
      return { entry, bucket, headroom: headroom ?? 0, index };
    })
    .sort((left, right) => (left.bucket - right.bucket)
      || (right.headroom - left.headroom)
      || (left.index - right.index))
    .map(row => row.entry);
}

/**
 * Pick a better key BEFORE the first attempt when the committed one is already cooling.
 *
 * This is intentionally narrow. It never overrides a healthy key: if the committed
 * `apiKey` is not in cooldown it returns null, so an operator's manual selection stands
 * and no config write happens. It only acts when the committed key is known-cooled (or
 * missing from the pool), which is exactly the case where the first request would
 * otherwise be spent earning a 429 the runtime could already predict.
 *
 * Returning null is the common path, so the persisted-selection transaction is not on
 * the per-request hot path.
 *
 * Like `rotateKeyAfterFailure`, the returned object is a snapshot of the PERSISTED config
 * and carries none of the registry backfills `routedProviderConfig` merges in at request
 * time. A request path must not assign it to an active route wholesale -- for a built-in
 * provider stored in its valid minimal form that would drop the adapter id, the base URL and
 * the static headers, so `resolveAdapter()` throws `Unknown adapter: undefined` and a
 * hand-built URL dereferences a missing `baseUrl`. Use
 * `selectProactiveApiKeyTransport`, the pre-dispatch twin of `rotateProviderTransportOn429`.
 */
export function selectProactiveApiKey(
  config: OcxConfig,
  providerName: string,
  now = Date.now(),
): OcxProviderConfig | null {
  const provider = config.providers?.[providerName];
  if (!provider) return null;
  if (!hasKeyPoolFailover(provider)) return null;
  const pool = provider.apiKeyPool ?? [];

  const activeEntry = pool.find(entry => entry.key === provider.apiKey && !entry.disabled)
    ?? pool.find(entry => entry.key === provider.apiKey);
  const activeDisabled = Boolean(activeEntry?.disabled || (!provider.apiKey && pool.some(entry => entry.disabled)));
  const strategy = provider.apiKeyPoolStrategy ?? (activeDisabled ? "fill-first" : undefined);
  if (!strategy) return null;
  // A healthy committed key wins, whether the operator chose it or a previous rotation did.
  if (activeEntry && !activeEntry.disabled && !isKeyInCooldown(providerName, activeEntry.id, now)) return null;

  const eligible = pool.filter(entry => !entry.disabled && !isKeyInCooldown(providerName, entry.id, now));
  if (eligible.length === 0) return null;

  let chosen = eligible[0]!;
  if (strategy === "round-robin") {
    const lastId = keyRotationCursor.get(providerName);
    const lastIndex = lastId ? pool.findIndex(entry => entry.id === lastId) : -1;
    for (let offset = 1; offset <= pool.length; offset += 1) {
      const candidate = pool[(lastIndex + offset) % pool.length]!;
      if (candidate.disabled || isKeyInCooldown(providerName, candidate.id, now)) continue;
      chosen = candidate;
      break;
    }
  } else if (strategy === "quota") {
    // else-if, deliberately. `fill-first` is not a named branch here -- it is the eligible[0]
    // default above, so replacing that default would silently retarget it.
    chosen = rankKeysByHeadroom(providerName, provider, eligible)[0] ?? chosen;
  }
  if (chosen.key === provider.apiKey) return null;

  const outcome = commitProviderApiKeySelection<string | null>(config, providerName, freshProvider => {
    const freshPool = freshProvider.apiKeyPool ?? [];
    const target = freshPool.find(entry => entry.id === chosen.id);
    if (!target || target.disabled) return { changed: false, value: null };
    if (freshProvider.apiKey === target.key) return { changed: false, value: null };
    const freshActive = freshPool.find(entry => entry.key === freshProvider.apiKey && !entry.disabled)
      ?? freshPool.find(entry => entry.key === freshProvider.apiKey);
    // Re-check under the lock: a concurrent manual selection may have landed a healthy key.
    if (freshActive && !freshActive.disabled && !isKeyInCooldown(providerName, freshActive.id, now)) {
      return { changed: false, value: null };
    }
    freshProvider.apiKey = target.key;
    return { changed: true, value: target.id };
  });
  if (outcome.status !== "committed" || outcome.value === null) return null;

  keyRotationCursor.set(providerName, outcome.value);
  const committed = structuredClone(outcome.provider);
  config.providers[providerName] = committed;
  return structuredClone(committed);
}

/** Conversation context for the cache-affinity preference inside proactive selection. */
export interface ProactiveKeyAffinityContext {
  /** Explicit session lane of the request; absent lanes never bind or consult. */
  lane?: string;
  model?: string;
  /** The request continues the lane's in-progress turn (tool results being returned). */
  continuation?: boolean;
  /** Decision sink (the request log context); only bounded enum strings are written. */
  log?: {
    cacheAffinity?: string;
    cacheAffinityReason?: string;
    cacheAffinityApplicable?: boolean;
    affinityModel?: string;
    affinityKeptEntryId?: string;
  };
}

/**
 * Whether the bound entry is pacing-limited right now: its per-key
 * concurrency bucket is full, or its next permitted start (minimum interval
 * or per-minute cap, as the pacer computes it) is further out than the send
 * queue tolerates before expiring a waiter. Below that bound, queueing is
 * pacing working as designed — ordinary selection queues too — so affinity
 * stands. Only the provider-level keys rule is consulted here; per-model
 * caps still apply at the send queue exactly as they do for ordinary
 * selection.
 */
function affinityPacingSaturated(
  providerName: string,
  configured: OcxProviderConfig,
  entryId: string,
  now: number,
): boolean {
  const pacing = configured.requestPacing;
  if (!pacing?.enabled) return false;
  const key = providerRequestPacingStatus(providerName, configured, now).keys
    ?.find(candidate => candidate.id === entryId);
  if (!key) return false;
  if (key.nextSlotInMs > REQUEST_PACING_MAX_QUEUE_AGE_MS) return true;
  const cap = pacing.keys?.maxConcurrentRequests;
  return cap !== undefined && cap > 0 && key.inFlight >= cap;
}

/**
 * Pre-dispatch twin of `rotateProviderTransportOn429`: pick a warm key, then rebuild the
 * active route from the committed row through the same seam the 429 path uses, so the
 * registry backfills survive and only explicit runtime transport state (`fetch` and a
 * generated OpenCode session header) is carried over from the route being replaced.
 *
 * Every request path that assigns the result to a live route must call THIS, not
 * `selectProactiveApiKey`, which answers with a persisted snapshot.
 */
export function selectProactiveApiKeyTransport(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  promptCacheKey?: string,
  now = Date.now(),
  affinity?: ProactiveKeyAffinityContext,
): OcxProviderTransport | null {
  const configured = config.providers[providerName];
  // Cache affinity first: a conversation stays on the credential whose upstream
  // prompt cache it built, while that credential is still eligible. The
  // preference never commits a global selection — it rebuilds this request's
  // transport only — and it yields to every eligibility rule the normal paths
  // enforce (entry removed or disabled releases the binding; a cooling or
  // pacing-saturated entry falls through to ordinary selection, and whoever
  // ultimately serves is who the binding is refreshed to at finalization).
  if (affinity?.lane && configured) {
    if (affinity.log) {
      affinity.log.cacheAffinityApplicable = cacheAffinityApplies(configured);
      affinity.log.affinityModel = affinity.model;
    }
    const hit = consultProviderCacheAffinity({
      lane: affinity.lane,
      providerName,
      provider: configured,
      model: affinity.model ?? "",
      continuation: affinity.continuation === true,
      now,
    });
    if (hit) {
      const entry = configured.apiKeyPool?.find((candidate) => candidate.id === hit.entryId);
      if (!entry || entry.disabled) {
        releaseProviderCacheAffinity(affinity.lane, providerName, hit.entryId);
      } else if (
        !isKeyInCooldown(providerName, entry.id, now) &&
        !affinityPacingSaturated(providerName, configured, entry.id, now) &&
        !(configured.apiKeyPoolStrategy === "quota" &&
          (keyHeadroom(providerName, configured, entry) ?? 1) <= 0 &&
          configured.apiKeyPool?.some(candidate => !candidate.disabled &&
            !isKeyInCooldown(providerName, candidate.id, now) &&
            (keyHeadroom(providerName, configured, candidate) ?? 0) > 0))
      ) {
        if (affinity.log) {
          affinity.log.cacheAffinity = "kept";
          affinity.log.cacheAffinityReason = hit.reason;
          affinity.log.affinityKeptEntryId = entry.id;
        }
        const affinityTransport = applyRotatedTransport(
          providerName,
          routedProvider,
          { ...configured, apiKey: entry.key },
          promptCacheKey,
        );
        // Mark the pick as request-local affinity so selection re-reads keep it
        // while the entry stays live, without committing a global selection.
        affinityTransport._apiKeyAttempt = {
          ...affinityTransport._apiKeyAttempt!,
          cacheAffinity: true,
          cacheAffinityGeneration: currentCacheAffinityIdentity(providerName, configured, entry.id),
          distributed: configured.requestPacing?.enabled === true && configured.requestPacing.keySelection === "round-robin",
        };
        return affinityTransport;
      }
    }
  }
  if (
    configured?.requestPacing?.enabled &&
    configured.requestPacing.keySelection === "round-robin" &&
    hasKeyPoolFailover(configured)
  ) {
    return applyRotatedTransport(
      providerName,
      routedProvider,
      allocateDistributedKey(providerName, configured, now),
      promptCacheKey,
    );
  }
  const committed = selectProactiveApiKey(config, providerName, now);
  if (!committed) return null;
  return applyRotatedTransport(providerName, routedProvider, committed, promptCacheKey);
}

const dispatchKeyCursor = new Map<string, string>();
function allocateDistributedKey(providerName: string, provider: OcxProviderConfig, now: number): OcxProviderConfig {
  const pool = (provider.apiKeyPool ?? []).filter(entry => !entry.disabled).filter((entry, index, all) => all.findIndex(other => other.key === entry.key) === index);
  if (pool.length === 0) throw new ProviderApiKeyPausedError();
  const previous = dispatchKeyCursor.get(providerName);
  const start = pool.findIndex(entry => entry.id === previous);
  for (let offset = 1; offset <= pool.length; offset++) {
    const entry = pool[(start + offset) % pool.length]!;
    if (isKeyInCooldown(providerName, entry.id, now)) continue;
    dispatchKeyCursor.set(providerName, entry.id);
    return { ...provider, apiKey: entry.key, _apiKeyAttempt: {
      entryId: entry.id, reference: entry.key, revision: provider.apiKeySelectionRevision, distributed: true,
    } };
  }
  const next = pool.length ? Math.min(...pool.map(entry => getKeyCooldownUntil(providerName, entry.id, now) ?? now + 1000)) : now + 1000;
  throw new RequestPacingQueueOverloadError(providerName, "keys_exhausted", Math.max(1, Math.ceil((next - now) / 1000)));
}

/**
 * Normalize a provider's `retryOn429` policy. An explicit object always wins (including
 * `enabled: false` to opt out). When the knob is absent, the OpenCode Go destination
 * (subscription traffic such as Muse Spark) falls back to a patient same-key policy so a
 * burst 429 waits and replays instead of surfacing to the client and aborting a long
 * session; key-auth Command Code at its canonical endpoints gets the same fallback (#5180), and
 * canonical Mistral Chat uses a slower fallback; other destinations stay fail-fast.
 * OAuth/forward/local credentials are never replayed on the same token. The returned
 * policy is fully defaulted so callers never re-check fields.
 */
export function rateLimitRetryPolicyFor(
  provider: Pick<OcxProviderConfig, "retryOn429" | "authMode"> &
    Partial<Pick<OcxProviderConfig, "baseUrl" | "adapter">>,
): Required<RateLimitRetryPolicy> | null {
  const policy = provider.retryOn429;
  if (policy) {
    if (policy.enabled === false) return null;
    // Fail closed: only explicit key auth or the documented omitted-default (undefined == key for
    // custom API-key providers) may use same-key replays. OAuth/forward are never replayed on the
    // same token, local runtimes have no remote key to preserve, and unknown/custom values are
    // rejected rather than guessed at.
    if (provider.authMode !== undefined && provider.authMode !== "key") return null;
    return {
      enabled: policy.enabled ?? DEFAULT_RATE_LIMIT_RETRY.enabled,
      attempts: policy.attempts ?? DEFAULT_RATE_LIMIT_RETRY.attempts,
      intervalMs: policy.intervalMs ?? DEFAULT_RATE_LIMIT_RETRY.intervalMs,
      maxIntervalMs: policy.maxIntervalMs ?? DEFAULT_RATE_LIMIT_RETRY.maxIntervalMs,
      respectRetryAfter: policy.respectRetryAfter ?? DEFAULT_RATE_LIMIT_RETRY.respectRetryAfter,
    };
  }
  // No explicit knob: destination-specific fallbacks, never OAuth or local credentials.
  if (provider.authMode !== undefined && provider.authMode !== "key") return null;
  // Mistral's token-throughput and temporary capacity refusals both use HTTP 429.
  // Keep relays and other wire adapters opt-in, and reuse the existing send budget.
  if (typeof provider.baseUrl === "string" && typeof provider.adapter === "string" && isCanonicalMistralChat({
    adapter: provider.adapter, authMode: provider.authMode, baseUrl: provider.baseUrl,
  })) {
    return { ...DEFAULT_RATE_LIMIT_RETRY, attempts: 6, intervalMs: 10_000 };
  }
  if (isOpenCodeGoDestination(provider)) return { ...OPENCODE_GO_RATE_LIMIT_RETRY };
  // Command Code's Provider API rate-limits long muse-spark turns the same way (#5180): a single
  // key cannot fail over, and the Codex client does not retry a 429, so the turn aborts. The key
  // endpoint gets the same patient same-key policy. A row repointed at a custom relay is not the
  // canonical endpoint and keeps fail-fast unless it sets `retryOn429`.
  if (typeof provider.baseUrl === "string" && isCanonicalCommandCodeBaseUrl(provider.baseUrl.trim())) {
    return { ...OPENCODE_GO_RATE_LIMIT_RETRY };
  }
  return null;
}

type ResolvedTransientRetryPolicy = Required<Pick<TransientRetryPolicy, "enabled" | "attempts" | "holdMaxMs">>
  & Pick<TransientRetryPolicy, "overloadBackoff">;

/** Configured total sends for key-auth OpenAI adapters and explicitly opted-in ChatGPT subscriptions. */
export function transientRetryPolicyFor(provider: OcxProviderConfig): ResolvedTransientRetryPolicy | null {
  const policy = provider.transientRetryOn5xx;
  if (!policy || policy.enabled === false) {
    return null;
  }
  // Keep the adapter allowlist aligned with the lanes that consume this policy.
  // Responses passthrough and native compact read it alongside Chat Completions (#4893).
  if (provider.adapter !== "openai-chat" && provider.adapter !== "openai-responses") {
    return null;
  }
  // Like retryOn429, auth fails closed: explicit key or the documented omitted key default.
  // The only exception is canonical ChatGPT forward auth with an explicit total. An empty
  // block must not activate the hold or change the historical Pool allowance.
  if (provider.authMode !== undefined && provider.authMode !== "key"
    && (policy.attempts === undefined || !isCanonicalOpenAiForwardProvider(provider))) {
    return null;
  }
  return {
    enabled: policy.enabled ?? DEFAULT_TRANSIENT_RETRY.enabled,
    attempts: policy.attempts ?? DEFAULT_TRANSIENT_RETRY.attempts,
    holdMaxMs: policy.holdMaxMs ?? DEFAULT_TRANSIENT_RETRY.holdMaxMs,
    ...(policy.overloadBackoff === "extended" && policy.attempts !== undefined && isCanonicalOpenAiForwardProvider(provider)
      ? { overloadBackoff: policy.overloadBackoff } : {}),
  };
}

/**
 * Normalize a provider's `retryOnReset` policy, or return null when it is absent or explicitly
 * disabled.
 *
 * No auth-mode gate: the canonical ChatGPT backend is `forward` auth and is the send this
 * policy exists for. Whether a given REQUEST may be replaced is a per-body decision made in
 * src/server/responses/reset-replay.ts, and how many replacements the request gets is the
 * shared allowance on its execution budget. This function only reads the operator's intent.
 */
export function resetReplayPolicyFor(
  provider: Pick<OcxProviderConfig, "retryOnReset">,
): Required<ResetReplayPolicy> | null {
  const policy = provider.retryOnReset;
  if (!policy || policy.enabled === false) return null;
  return {
    enabled: policy.enabled ?? DEFAULT_RESET_REPLAY.enabled,
    replacements: policy.replacements ?? DEFAULT_RESET_REPLAY.replacements,
  };
}

/**
 * Wait before the next same-target replay: upstream Retry-After (seconds or HTTP-date) when
 * `respectRetryAfter` is on and the header parses, capped at `maxIntervalMs`; otherwise the
 * fixed `intervalMs`, also capped at `maxIntervalMs` (a single wait never exceeds the cap).
 * Malformed headers fall back to the fixed interval.
 */
export function rateLimitRetryDelayMs(
  policy: Required<RateLimitRetryPolicy>,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
): number {
  const raw = retryAfterHeader?.trim();
  if (policy.respectRetryAfter && raw) {
    const parsed = parseRetryAfterMs(raw, now);
    if (parsed !== undefined) return Math.min(parsed, policy.maxIntervalMs);
  }
  return Math.min(policy.intervalMs, policy.maxIntervalMs);
}

/**
 * Record a 429 for the current key and attempt to switch to the next available one.
 *
 * @returns A new OcxProviderConfig with the swapped key (and mutated config on disk),
 *          or `null` when no alternative key is available (all in cooldown or pool < 2).
 *
 * The returned object is a snapshot of the PERSISTED config — it carries none of the
 * registry backfills `routedProviderConfig` merges in at request time. Request paths must
 * not assign it to an active route wholesale; use `rotateProviderTransportOn429`, which
 * rebuilds from this committed row, reapplies registry metadata, and retains only explicit
 * runtime transport state (`fetch` and generated OpenCode session affinity).
 */
/** Record a request-local key failure without selecting or sending a replacement. */
export function recordDistributedKeyFailure(
  config: OcxConfig, providerName: string, selection: ProviderApiKeySelection | undefined,
  status: 401 | 429 | "billing", now = Date.now(), retryAfter?: string | null, quotaResetAt?: number,
  quotaExhausted = false, concurrentLimit = false,
): boolean {
  const provider = config.providers[providerName];
  if (!selection?.distributed || !provider || provider.authMode === "oauth" || provider.authMode === "forward") return false;
  if (selection.cacheAffinity && (!cacheAffinityApplies(provider) || !affinitySelectionIsCurrent(providerName, provider, selection))) return false;
  const failed = provider.apiKeyPool?.find(entry => entry.id === selection.entryId && entry.key === selection.reference);
  if (!failed || failed.disabled || (!selection.cacheAffinity && provider.apiKeySelectionRevision !== selection.revision)) return false;
  const effectiveQuotaExhausted = !concurrentLimit && (status === "billing" || quotaExhausted);
  const delay = status === "billing" ? ANTHROPIC_BILLING_COOLDOWN_MS : status === 401 ? MAX_COOLDOWN_MS
    : !concurrentLimit && quotaResetAt !== undefined ? Math.max(1, quotaResetAt - now)
      : parseRetryAfterMs(retryAfter, now) ?? (concurrentLimit ? CONCURRENT_LIMIT_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
  for (const entry of provider.apiKeyPool ?? []) if (entry.key === failed.key) {
    setKeyCooldown(providerName, entry.id, now + delay, effectiveQuotaExhausted, entry.key);
  }
  sweepExpiredOnWrite(now);
  return true;
}

function rotateKeyAfterFailure(
  config: OcxConfig,
  providerName: string,
  failureStatus: 401 | 429 | "billing",
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  attemptedKey?: string,
  attemptedSelection?: ProviderApiKeySelection,
  quotaResetAt?: number,
  acceptsFreshProvider?: (provider: OcxProviderConfig) => boolean,
  /** The refusal body proved the key's quota spent. A credit refusal (`billing`) always does. */
  quotaExhausted = false,
  /** A transient in-flight concurrency cap (403/429) clears in seconds and is never quota spent. */
  concurrentLimit = false,
): OcxProviderConfig | null {
  const provider = config.providers[providerName];
  if (!provider) return null;
  if (provider.authMode === "oauth" || provider.authMode === "forward") return null;

  if (attemptedSelection?.distributed) {
    if (acceptsFreshProvider && !acceptsFreshProvider(provider)) return null;
    if (!recordDistributedKeyFailure(config, providerName, attemptedSelection, failureStatus, now, retryAfterHeader, quotaResetAt, quotaExhausted, concurrentLimit)) return null;
    if (attemptedSelection.requestLocal) return null; // The scope walk owns the next pick, not the shared cursor.
    if (!(provider.apiKeyPool ?? []).some(entry => !entry.disabled && !isKeyInCooldown(providerName, entry.id, now))) return null;
    return allocateDistributedKey(providerName, provider, now);
  }

  const failedKey = attemptedSelection?.reference ?? attemptedKey ?? provider.apiKey;
  type Rotation =
    | { failedId?: string; candidateId?: string }
    | { exhaustedCount: number; failedId?: string };
  const outcome = commitProviderApiKeySelection<Rotation | null>(config, providerName, freshProvider => {
    // Run on every persisted transaction attempt, including a freshness rebase.
    if (acceptsFreshProvider) {
      try { if (!acceptsFreshProvider(freshProvider)) return { changed: false, value: null }; }
      catch { return { changed: false, value: null }; }
    }
    const pool = freshProvider.apiKeyPool;
    if (!pool || pool.length < 2) return { changed: false, value: null };

    // The callback can be rerun after rebasing, so identify the failed key here but
    // defer the in-memory cooldown side effect until persistence has succeeded.
    const failedEntry = attemptedSelection?.entryId
      ? pool.find(entry => entry.id === attemptedSelection.entryId && entry.key === failedKey)
      : pool.find(entry => entry.key === failedKey);

    // A scope hop can land on the saved key. Record its failure without publishing
    // a sibling as the global preference, even if the saved key is now cooling.
    if (attemptedSelection?.requestLocal) return { changed: false, value: { failedId: failedEntry?.id } };
    if (freshProvider.apiKey !== failedKey) {
      const activeEntry = pool.find(entry => entry.key === freshProvider.apiKey && !entry.disabled)
        ?? pool.find(entry => entry.key === freshProvider.apiKey);
      if (activeEntry && !activeEntry.disabled && !isKeyInCooldown(providerName, activeEntry.id, now)) {
        return {
          changed: false,
          value: { failedId: failedEntry?.id },
        };
      }
    }

    const currentIndex = failedEntry ? pool.indexOf(failedEntry) : -1;
    const candidateCount = failedEntry ? pool.length - 1 : pool.length;
    for (let offset = 1; offset <= candidateCount; offset += 1) {
      const candidate = pool[(currentIndex + offset) % pool.length]!;
      if (candidate.disabled || isKeyInCooldown(providerName, candidate.id, now)) continue;
      freshProvider.apiKey = candidate.key;
      return {
        changed: true,
        value: {
          failedId: failedEntry?.id,
          candidateId: candidate.id,
        },
      };
    }
    return { changed: false, value: { exhaustedCount: pool.length, failedId: failedEntry?.id } };
  }, attemptedSelection, { memoryForNewerFile: true });
  if (outcome.status === "unavailable") return null;
  if (outcome.status === "superseded") {
    if (attemptedSelection?.cacheAffinity || attemptedSelection?.requestLocal) return null;
    // Billing authority is bound to the sent selection; a newer manual choice grants no replay.
    if (acceptsFreshProvider) return null;
    // A newer manual selection (including A→B→A) owns subsequent dispatch. Reusing the
    // same failed key here would loop forever; preserve its original failure instead.
    return outcome.provider.apiKey !== failedKey ? structuredClone(outcome.provider) : null;
  }
  if (outcome.value === null) return null;
  if (outcome.value.failedId) {
    // A 401 is a verdict about the credential itself, not a timing signal: the key is rejected
    // until an operator replaces it, and upstreams send no Retry-After for it. Hold it for the
    // full cap instead of the 429 default so a dead key is not re-tried once a minute.
    const effectiveQuotaExhausted = !concurrentLimit && (failureStatus === "billing" || quotaExhausted);
    const cooldownMs = failureStatus === "billing"
      ? ANTHROPIC_BILLING_COOLDOWN_MS
      : failureStatus === 401
      ? MAX_COOLDOWN_MS
      // A reset instant the upstream dated outranks both the header and the
      // default: it is the only one of the three that knows when the quota
      // actually returns (#4024).
      : !concurrentLimit && quotaResetAt !== undefined
        ? Math.max(quotaResetAt - now, 1)
        : parseRetryAfterMs(retryAfterHeader, now) ?? (concurrentLimit ? CONCURRENT_LIMIT_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
    setKeyCooldown(providerName, outcome.value.failedId, now + cooldownMs, effectiveQuotaExhausted, failedKey);
    sweepExpiredOnWrite(now);
  }
  if ("exhaustedCount" in outcome.value) {
    console.warn(`[key-failover] ${providerName}: all ${outcome.value.exhaustedCount} keys in cooldown after ${failureLabel(failureStatus)}; returning the upstream status to the client`);
    return null;
  }

  const committed = structuredClone(outcome.provider);
  config.providers[providerName] = committed;
  if (outcome.value.candidateId) {
    console.warn(
      // Log ids only — labels are user-supplied free text and could carry secret material.
      `[key-failover] ${providerName}: ${failureLabel(failureStatus)} on key ${outcome.value.failedId ?? "?"}; rotating to key ${outcome.value.candidateId}`,
    );
  }
  return structuredClone(committed);
}

function failureLabel(failureStatus: 401 | 429 | "billing"): string {
  return failureStatus === "billing" ? "credit-balance refusal" : String(failureStatus);
}

export function rotateKeyOn429(
  config: OcxConfig,
  providerName: string,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  attemptedKey?: string,
  attemptedSelection?: ProviderApiKeySelection,
  quotaResetAt?: number,
  quotaExhausted?: boolean,
  concurrentLimit?: boolean,
): OcxProviderConfig | null {
  return rotateKeyAfterFailure(config, providerName, 429, retryAfterHeader, now, attemptedKey, attemptedSelection, quotaResetAt,
    undefined, quotaExhausted, concurrentLimit);
}

/**
 * Record a 401 for the current key and attempt to switch to the next available one.
 *
 * A static key pool can recover a credential-scoped 401 without abandoning the provider: one
 * revoked or mistyped key in a pool of several says nothing about its siblings. OAuth and
 * forward providers never reach here — they refresh or re-authenticate instead, and
 * `rotateKeyAfterFailure` rejects both auth modes outright.
 */
export function rotateKeyOn401(
  config: OcxConfig,
  providerName: string,
  now = Date.now(),
  attemptedKey?: string,
  attemptedSelection?: ProviderApiKeySelection,
): OcxProviderConfig | null {
  return rotateKeyAfterFailure(config, providerName, 401, null, now, attemptedKey, attemptedSelection);
}

interface RotateProviderTransportOptions {
  retryAfter?: string | null;
  /** Epoch ms from `parseQuotaResetAt`, when the upstream dated the reset in its body. */
  quotaResetAt?: number;
  /** The 429 body proved the key's quota or credit spent, so a quota-only Combo may leave the pool. */
  quotaExhausted?: boolean;
  /** Bounded upstream refusal body used to identify transient in-flight concurrency caps. */
  errorBody?: string;
  now?: number;
  attemptedKey?: string;
  attemptedSelection?: ProviderApiKeySelection;
  promptCacheKey?: string;
  /** Resolved keys already attempted on this request; preserved across request-local hops. */
  excludedKeys?: ReadonlySet<string>;
}

/**
 * Rotate a failed key and re-apply provider-specific transport metadata to the replacement.
 *
 * Route the authoritative committed row again so concurrent provider edits take effect, then
 * restore only transport-only state that can never come from persisted configuration.
 */
export function rotateProviderTransportOn429(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  options: RotateProviderTransportOptions = {},
): OcxProviderTransport | null {
  // A rotated key exists to send the same turn again; a sealed turn may not be sent again.
  if (turnReplayRefusal() !== undefined) return null;
  const attemptedSelection = options.attemptedSelection ?? routedProvider._apiKeyAttempt;
  const concurrentLimit = isConcurrentRequestLimit(429, options.errorBody);
  const rotated = rotateKeyOn429(
    config,
    providerName,
    options.retryAfter,
    options.now,
    options.attemptedKey,
    attemptedSelection,
    concurrentLimit ? undefined : options.quotaResetAt,
    concurrentLimit ? false : options.quotaExhausted,
    concurrentLimit,
  );
  return resolveRotatedOrRequestLocalTransport(config, providerName, routedProvider, rotated, attemptedSelection, options);
}

/**
 * Rotate a key after an HTTP 403/429 in-flight concurrency cap (e.g. Kimi Code's 403
 * `access_terminated_error` "concurrent request limit"). Uses a short transient cooldown and
 * never marks the key quota-exhausted. Returns null unless the body proves a concurrency cap.
 */
export function rotateProviderTransportOnConcurrentLimit(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  status: number,
  errorBody: string,
  options: Omit<RotateProviderTransportOptions, "quotaResetAt" | "quotaExhausted" | "errorBody"> = {},
): OcxProviderTransport | null {
  if (!isConcurrentRequestLimit(status, errorBody)) return null;
  if (turnReplayRefusal() !== undefined) return null;
  const attemptedSelection = options.attemptedSelection ?? routedProvider._apiKeyAttempt;
  const rotated = rotateKeyOn429(
    config,
    providerName,
    options.retryAfter,
    options.now,
    options.attemptedKey,
    attemptedSelection,
    undefined,
    false,
    true,
  );
  return resolveRotatedOrRequestLocalTransport(config, providerName, routedProvider, rotated, attemptedSelection, options);
}

function selectNextRequestLocalKeyTransport(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  options: {
    now?: number;
    attemptedKey?: string;
    attemptedSelection?: ProviderApiKeySelection;
    promptCacheKey?: string;
    excludedKeys?: ReadonlySet<string>;
    requireCanonicalMistral?: boolean;
    allowCoolingAttempt?: boolean;
    queued?: boolean;
  },
): OcxProviderTransport | null {
  const configured = config.providers[providerName];
  if (!configured || configured.disabled || !hasKeyPoolFailover(configured)) return null;
  const ownsAttempt = options.allowCoolingAttempt
    ? providerApiKeySelectionOwnsFailure(config, providerName, routedProvider)
    : providerApiKeySelectionIsCurrent(config, providerName, routedProvider);
  if (routedProvider._apiKeyAttempt && !ownsAttempt) return null;
  const pool = configured.apiKeyPool ?? [];
  const now = options.now ?? Date.now();
  const attemptedSelection = options.attemptedSelection ?? routedProvider._apiKeyAttempt;
  const attemptedKey = options.attemptedKey ?? routedProvider.apiKey;
  const failedEntry = attemptedSelection?.entryId
    ? pool.find(entry => entry.id === attemptedSelection.entryId && entry.key === attemptedSelection.reference)
    : pool.find(entry => entry.key === (attemptedSelection?.reference ?? attemptedKey));
  const startIndex = failedEntry ? pool.indexOf(failedEntry) : -1;
  const candidateCount = failedEntry ? pool.length - 1 : pool.length;
  const distributed = configured.requestPacing?.enabled === true && configured.requestPacing.keySelection === "round-robin";
  for (let offset = 1; offset <= candidateCount; offset += 1) {
    const candidate = pool[(startIndex + offset) % pool.length]!;
    if (!candidate.id || !candidate.key || candidate.disabled || isKeyInCooldown(providerName, candidate.id, now)) continue;
    const rotated = applyRotatedTransport(
      providerName,
      routedProvider,
      {
        ...configured,
        apiKey: candidate.key,
        _apiKeyAttempt: {
          entryId: candidate.id,
          reference: candidate.key,
          revision: configured.apiKeySelectionRevision,
          requestLocal: true,
          ...(distributed ? { distributed: true } : {}),
        },
      },
      options.promptCacheKey,
    );
    if ((options.requireCanonicalMistral && !isCanonicalMistralChat(rotated)) || !rotated.apiKey
      || rotated.apiKey === attemptedKey || options.excludedKeys?.has(rotated.apiKey)) continue;
    return rotated;
  }
  if (options.queued) throw new QueuedMistralKeysExhaustedError("No eligible Mistral key remains after pacing");
  return null;
}

/** Only an owned, cooling selection can reach exhaustion. A stale selection returns null above. */
export class QueuedMistralKeysExhaustedError extends Error {}

/** A queued scope hop may lose its key to another request's cooldown. Recheck its
 * revision and destination, keeping the same exclusions without recording a send. */
export function reselectQueuedMistralKey(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  excludedKeys: ReadonlySet<string>,
  promptCacheKey?: string,
): OcxProviderTransport | null {
  const attempt = routedProvider._apiKeyAttempt;
  if (!attempt?.requestLocal || !attempt.entryId || !isKeyInCooldown(providerName, attempt.entryId)
    || turnReplayRefusal() !== undefined) return null;
  return selectNextRequestLocalKeyTransport(config, providerName, routedProvider, {
    excludedKeys, promptCacheKey, requireCanonicalMistral: true, allowCoolingAttempt: true, queued: true,
  });
}

/** After a scope hop, keep walking eligible siblings even when the failure changes to 401/429.
 * The saved selection can already be excluded and must never replace the request-local walk. */
function resolveRotatedOrRequestLocalTransport(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  rotated: OcxProviderConfig | null,
  attemptedSelection: ProviderApiKeySelection | undefined,
  options: Pick<RotateProviderTransportOptions, "now" | "attemptedKey" | "promptCacheKey" | "excludedKeys">,
): OcxProviderTransport | null {
  if (!attemptedSelection?.requestLocal) {
    return rotated ? applyRotatedTransport(providerName, routedProvider, rotated, options.promptCacheKey) : null;
  }
  // Static pools return the confirmed provider even for a cooldown-only update.
  // A null result leaves no authority to walk the old pool. Distributed hops skip that transaction.
  if (!attemptedSelection.distributed && !rotated) return null;
  return selectNextRequestLocalKeyTransport(config, providerName, routedProvider, {
    ...options,
    attemptedSelection,
    requireCanonicalMistral: true,
    allowCoolingAttempt: true,
  });
}

/**
 * Request-local key-pool hop for Mistral's HTTP 403 `APIKeyScope.*` model-scope refusal.
 *
 * A scoped key (for example `APIKeyScope.vibe`) stays valid for models inside its scope and must
 * neither be cooled globally nor replaced as the saved active key. Walks remaining enabled,
 * non-cooling pool entries for this request only, skipping resolved keys already tried here.
 */
export function rotateProviderTransportOnMistralKeyScope(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  status: number,
  errorBody: string,
  options: Omit<RotateProviderTransportOptions, "retryAfter" | "quotaResetAt" | "quotaExhausted" | "errorBody"> = {},
): OcxProviderTransport | null {
  if (!isMistralKeyScopeRefusal(routedProvider, status, errorBody)) return null;
  if (turnReplayRefusal() !== undefined) return null;
  return selectNextRequestLocalKeyTransport(config, providerName, routedProvider, {
    ...options,
    requireCanonicalMistral: true,
  });
}

/** 401 counterpart of `rotateProviderTransportOn429`; shares its transport-rebuild rules. */
export function rotateProviderTransportOn401(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  options: Omit<RotateProviderTransportOptions, "retryAfter"> = {},
): OcxProviderTransport | null {
  if (turnReplayRefusal() !== undefined) return null;
  const attemptedSelection = options.attemptedSelection ?? routedProvider._apiKeyAttempt;
  const rotated = rotateKeyOn401(config, providerName, options.now, options.attemptedKey, attemptedSelection);
  return resolveRotatedOrRequestLocalTransport(config, providerName, routedProvider, rotated, attemptedSelection, options);
}

/** Exact Anthropic billing refusal: cool the key for ANTHROPIC_BILLING_COOLDOWN_MS. */
export function rotateProviderTransportOnAnthropicBilling(
  config: OcxConfig,
  providerName: string,
  routedProvider: OcxProviderTransport,
  options: Omit<RotateProviderTransportOptions, "retryAfter"> = {},
): OcxProviderTransport | null {
  if (routedProvider.adapter !== "anthropic"
    || (routedProvider.authMode !== undefined && routedProvider.authMode !== "key")
    || !hasKeyPoolFailover(routedProvider)) return null;
  const headerShape = (provider: OcxProviderConfig) => JSON.stringify(Object.entries(provider.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  const sentHeaders = headerShape(routedProvider);
  const acceptsFreshProvider = (fresh: OcxProviderConfig): boolean => fresh.adapter === routedProvider.adapter
    && (fresh.authMode === undefined || fresh.authMode === "key") && hasKeyPoolFailover(fresh)
    && (fresh.apiKeyTransport ?? "x-api-key") === (routedProvider.apiKeyTransport ?? "x-api-key")
    && headerShape(fresh) === sentHeaders
    && providerApiKeySelectionIsCurrent({ ...config, providers: { ...config.providers, [providerName]: fresh } },
      providerName, routedProvider);
  const rotated = rotateKeyAfterFailure(config, providerName, "billing", null, options.now,
    options.attemptedKey, options.attemptedSelection ?? routedProvider._apiKeyAttempt, undefined, acceptsFreshProvider);
  return rotated ? applyRotatedTransport(providerName, routedProvider, rotated, options.promptCacheKey) : null;
}

function applyRotatedTransport(
  providerName: string,
  routedProvider: OcxProviderTransport,
  rotated: OcxProviderConfig,
  promptCacheKey?: string,
): OcxProviderTransport {
  const committedRoute = routedProviderConfig(providerName, rotated);
  const routedSession = routedProvider.headers?.[OPENCODE_GO_SESSION_HEADER];
  const retryProvider: OcxProviderTransport = {
    ...committedRoute,
    ...(routedProvider.fetch !== undefined ? { fetch: routedProvider.fetch } : {}),
    ...(routedSession !== undefined
      ? {
          headers: {
            ...(committedRoute.headers ?? {}),
            [OPENCODE_GO_SESSION_HEADER]: routedSession,
          },
        }
      : {}),
  };
  return resolveProviderTransport(providerName, retryProvider, promptCacheKey);
}
