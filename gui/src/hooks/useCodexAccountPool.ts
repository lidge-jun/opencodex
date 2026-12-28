import { confirmedResume, resumeFailure } from "../account-resume";
import type { TKey } from "../i18n/shared";
import { parseHardLockOverrides, parseHardLockWindows } from "../main-hard-lock-parse";
import { readUsageResponseJson, usageSummary30dResourceKey } from "../usage-summary-resource";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createBoundedFetch } from "../bounded-fetch";
import { startVisibilityPoll } from "../visibility-poll";
import { useQuotaPollingCadence } from "../quota/use-quota-clock";
import { normalizeAccountPriority } from "../account-priority";
import { useKeyedClientResource } from "../client-resource";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "../api";
import { useRenderTargetCapture } from "../use-render-target-capture";
import { extractAutoSwitchThresholdPayload } from "../codex-auto-switch";
import { quotaAutoRefreshAvailability, type AccountQuota } from "../codex-quota-utils";
import { accountNeedsReauth } from "../oauth-health-display";
import {
  codexAccountMutationCompletion,
  type CodexAccountMutationCompletion,
} from "../codex-account-mutation";

/**
 * Codex account pool DATA layer (WP3 / 030_account_state_lift.md).
 *
 * Ownership rule: exactly one caller instantiates this hook (Providers.tsx), and every
 * surface that shows Codex accounts — the Providers Overview tab and the Accounts tab —
 * reads the SAME controller. Mounting CodexAccountPool twice used to fork the state, so
 * an action on one surface was invisible to the other.
 *
 * Q6 boundary: this hook owns list/active/loading/switching plus the mutating actions.
 * Modals, toasts, prompts and popovers stay in the presentation layer.
 */

export interface MainAccountHardLockStatus {
  configIssues?: string[];
  windows?: { kind: "short" | "long"; period: "short" | "weekly" | "monthly"; state: "ready" | "blocked" | "unknown" | "reset-passed" | "unlocked"; percent?: number; threshold: number; resetAt?: number; unlockedBy?: "override" | "use-remaining" | "credits" }[];
  overrides?: { window: "short" | "long"; resetAt?: number; expiresAt: number; suspended?: true }[];
  recheck?: true;
  thresholds?: { short: number; long: number };
  window?: "short" | "long";
  externalUsage?: { window: "short" | "long"; fromPercent: number; toPercent: number; observedAt: number };
  enabled: boolean;
  state: "off" | "unknown" | "ready" | "blocked";
  /** Server timestamp in milliseconds; not a client-side unlock instruction. */
  resetAt?: number;
}

/** The server defaults, used whenever the management payload does not carry a usable pair. */
export const DEFAULT_MAIN_HARD_LOCK_THRESHOLDS = { short: 98, long: 98 } as const;

/**
 * The thresholds as UI copy may show them. The management API is trusted for shape but not
 * relied on: anything other than two finite percentages falls back to the server defaults,
 * so translated strings never render "undefined" or a non-number.
 */
export function hardLockThresholds(value: unknown): { short: number; long: number } {
  const pair = value && typeof value === "object" ? value as { short?: unknown; long?: unknown } : undefined;
  const percent = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (pair && percent(pair.short) && percent(pair.long)) return { short: pair.short, long: pair.long };
  return { ...DEFAULT_MAIN_HARD_LOCK_THRESHOLDS };
}

export interface CodexCredits {
  hasCredits?: boolean;
  unlimited?: boolean;
  overageLimitReached?: boolean;
  balance?: string;
  approxLocalMessages?: [number, number];
  approxCloudMessages?: [number, number];
}

export interface CodexAccountEntry {
  id: string;
  upstreamAccountKey?: string;
  email: string;
  alias?: string;
  /** Stable non-PII identity shared with Logs and per-account usage aggregation. */
  logLabel?: string;
  plan?: string;
  ultraFast?: { allowed: boolean; models?: string[] };
  /** Required, not optional: the API always distinguishes the app-login row. */
  isMain: boolean;
  /** Persisted routing exclusion. Paused accounts remain visible but cannot be selected. */
  paused: boolean;
  pauseDetails?: { reason: string; pausedAt: number };
  /** Selection order; higher is used earlier. Always present, 0 when unset. */
  priority: number;
  /** Null inherits global threshold; 0 disables usage-driven switching for this account. */
  autoSwitchThresholdOverride: number | null;
  /**
   * True lets the account keep serving from ChatGPT credits once a usage window is full. Absent or
   * false switches it out at 100% until the reset, which is the default.
   */
  creditsAfterLimit?: boolean;
  useRemainingQuota?: boolean;
  hasCredential: boolean;
  quota: AccountQuota | null;
  /** Live weekly windows this account reported in contradiction (#8574); display only. */
  weeklyQuotaConflicts?: unknown;
  /** Display-only observation; never used for account selection. */
  credits?: CodexCredits;
  quotaAutoRefresh: {
    fiveHourAvailable: boolean;
    weeklyAvailable: boolean;
    fiveHourEnabled: boolean;
    weeklyEnabled: boolean;
  };
  mainAccountHardLock?: MainAccountHardLockStatus;
  needsReauth?: boolean;
  selectionExcludedReason?: "plan_excluded";
  selectionExcludedPlan?: string;
  health?: { status: "healthy" | "cooldown" | "reauth_required" | "warning"; reason?: string; until?: string };
  healthLabel?: string;
  healthSummary?: string;
  healthAction?: string;
  usage30d?: {
    totalTokens: number;
    estimatedCostUsd?: number;
    usageCoverageRatio: number;
  };
}

export type CodexAccountLoadState = "loading" | "ready" | "error";

export type CodexAccountActionResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  /**
   * `stale` means the dashboard target changed while the mutation was in flight. The
   * request may have reached the old server; its result belongs there, so callers must
   * not announce or apply it on the new target.
   */
  | { ok: false; reason: "busy" | "request" | "reload" | "pin_changed" | "stale" };

/**
 * The auto-switch threshold arrives on the same /active response as the account list.
 * The presentation layer owns that setting's UI state, so it subscribes here instead of
 * passing an observer into load(): background polls have no caller to pass one, and two
 * delivery paths would notify the same observer twice per explicit load.
 */
export interface CodexAccountLoadObserver {
  beginActiveRead(): number;
  acceptActiveRead(value: unknown, startedRevision: number): void;
  rejectActiveRead(): void;
}

/** Opaque lease. Two callers pausing for the same reason must not cancel each other. */
export type PauseToken = { readonly __brand: "codex-pool-pause" };

/**
 * One in-flight mutation's claim on a gate.
 *
 * The object identity is the release token: a completion may clear the gate only if the ref
 * still holds this exact lease, so an older target's response cannot release a newer target's
 * mutation. The epoch scopes the claim to the target that issued it; a lease from another
 * epoch is not "in flight" here, because its result cannot apply to this target and blocking
 * on it would strand every action behind a re-pair.
 */
interface MutationLease {
  epoch: number;
}

function leaseHeld(lease: MutationLease | null, epoch: number): boolean {
  return lease !== null && lease.epoch === epoch;
}

export interface CodexAccountPoolController {
  accounts: CodexAccountEntry[];
  activeId: string | null;
  loadState: CodexAccountLoadState;
  /**
   * True while any load is in flight, including the forced quota refresh. `loadState` stays
   * `ready` during a refresh so rows survive; this is what makes that wait visible.
   */
  refreshing: boolean;
  /**
   * The most recent account read failed. The rows it could not replace are still on screen, so
   * this is the only thing that tells a surface they are no longer known to be current.
   */
  refreshFailed: boolean;
  /** True until the first load attempt settles, whether it succeeds or fails. */
  initialLoading: boolean;
  switchingId: string | null;
  pauseUpdatingId: string | null;
  priorityUpdatingId: string | null;
  autoSwitchUpdatingId: string | null;
  creditsAfterLimitUpdatingId: string | null;
  pausingExhausted: boolean;
  activeNeedsReauth: boolean;
  /**
   * The account carrying the pin, which is not always the active one: under round-robin
   * and fill-first the pin caps selection at its own tier while the cursor moves inside
   * that tier. Drives the badge so it stays on the account the operator chose.
   */
  activePinnedId: string | null;

  load(refreshQuota?: boolean, options?: { validatePending?: boolean }): Promise<boolean>;
  switchAccount(id: string | null, options?: { expectedPinnedAccountId: string }): Promise<CodexAccountActionResult<{ activeId: string | null }>>;
  setAccountPaused(id: string, paused: boolean, ifHealthy?: boolean): Promise<CodexAccountActionResult<{ unchanged?: boolean }> | { ok: false; reason: "guard"; message: TKey }>;
  /** `null` resets the account to the default order. Accepts the `__main__` sentinel. */
  setAccountPriority(id: string, priority: number | null): Promise<CodexAccountActionResult>;
  /** `null` restores global inheritance. Accepts the `__main__` sentinel. */
  setAccountAutoSwitchThreshold(id: string, threshold: number | null): Promise<CodexAccountActionResult>;
  /** Accepts the `__main__` sentinel. */
  setAccountCreditsAfterLimit(id: string, enabled: boolean): Promise<CodexAccountActionResult>;
  /** The global switch: true allows every account, false clears them all. */
  setAllCreditsAfterLimit(enabled: boolean): Promise<CodexAccountActionResult>;
  pauseExhaustedAccounts(): Promise<CodexAccountActionResult<{ pausedCount: number }>>;
  saveAlias(id: string, alias: string): Promise<CodexAccountActionResult>;
  removeAccount(id: string): Promise<CodexAccountActionResult<CodexAccountMutationCompletion>>;
  syncAfterAccountAdded(): Promise<CodexAccountActionResult>;

  pauseRefresh(): PauseToken;
  resumeRefresh(token: PauseToken): void;
  subscribeLoadObserver(observer: CodexAccountLoadObserver): () => void;
  /** Last threshold an actual /active read returned; undefined before the first success. */
  readLastThreshold(): unknown;
  /** Full last /active payload (strategy + threshold); undefined before first success. */
  readLastActive(): unknown;
}

const REFRESH_INTERVAL_MS = 30_000;
interface CodexAccountUsageRow {
  accountLogLabel: string;
  totalTokens: number;
  estimatedCostUsd?: number;
  usageCoverageRatio: number;
}

interface CodexAccountUsageSummary {
  accounts?: CodexAccountUsageRow[];
}

/** In-memory last-good snapshot (not sessionStorage — accounts carry emails/ids). */
const lastGoodByBase = new Map<string, { accounts: CodexAccountEntry[]; activeId: string | null }>();

function normalizeAccountAutoSwitchThreshold(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
    ? value
    : null;
}

export function useCodexAccountPool(apiBase: string, enabled = true, targetKey?: string): CodexAccountPoolController {
  const seedKey = targetKey ?? apiBase;
  // The hook's render owns the target for its loads and actions; a module target change
  // that has not re-rendered this hook cannot retarget a stale read or mutation.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const seed = lastGoodByBase.get(seedKey);
  const [accounts, setAccounts] = useState<CodexAccountEntry[]>(() => seed?.accounts ?? []);
  const usage30d = useKeyedClientResource<CodexAccountUsageSummary>(
    usageSummary30dResourceKey(apiBase, "codex", seedKey),
    [apiBase, seedKey],
    async (signal) => {
      const response = await fetch(`${apiBase}/api/usage?range=30d&surface=codex`, { signal });
      return readUsageResponseJson<CodexAccountUsageSummary>(response, "account usage load failed");
    },
    { enabled },
  );
  const [activeId, setActiveId] = useState<string | null>(() => seed?.activeId ?? null);
  const [loadState, setLoadState] = useState<CodexAccountLoadState>(() => (seed != null ? "ready" : "loading"));
  // Deliberately beside `loadState` rather than inside it. `loadState` answers what the surface
  // can draw, and a warm refresh failure keeps the rows drawable — folding the failure in would
  // mean either flashing the cold skeleton over good data or, as before, saying nothing at all.
  // Saying nothing is the defect: the rows on screen are the ones from before the refresh, so an
  // account the user has just added is simply absent while the older ones look current (#5261).
  // `refreshing` already set the precedent that a fact about the read lives next to loadState.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [pauseUpdatingId, setPauseUpdatingId] = useState<string | null>(null);
  const [priorityUpdatingId, setPriorityUpdatingId] = useState<string | null>(null);
  const [autoSwitchUpdatingId, setAutoSwitchUpdatingId] = useState<string | null>(null);
  const [creditsAfterLimitUpdatingId, setCreditsAfterLimitUpdatingId] = useState<string | null>(null);
  const [pausingExhausted, setPausingExhausted] = useState(false);
  const [activePinnedId, setActivePinnedId] = useState<string | null>(null);
  // A counter, not a boolean: the initial load, the 30s poll, quota-fill retries and explicit
  // actions can all be in flight together, and an older one settling must not clear the
  // indicator while a newer forced refresh is still running.
  const [inflightCount, setInflightCount] = useState(0);
  // "First attempt still pending", not "never succeeded": a failed first attempt settles this so
  // the surface can show its error instead of an endless skeleton.
  const [firstAttemptSettled, setFirstAttemptSettled] = useState(() => seed != null);
  // Pause leases live in a ref: pausing must not re-render, and the effect below reads
  // the live set rather than a captured snapshot.
  const [pauseCount, setPauseCount] = useState(0);
  const pauseTokensRef = useRef<Set<PauseToken> | null>(null);
  if (pauseTokensRef.current === null) pauseTokensRef.current = new Set();
  // Which apiBase this instance has already kicked its initial load for. StrictMode double-invokes
  // the mount effect, and the deferred load is deliberately uncancellable, so the guard has to live
  // here rather than in the effect's cleanup.
  const initialLoadKeyRef = useRef<string | null>(null);
  const loadGenerationRef = useRef(0);
  // Set by switchAccount so a background load already in flight cannot roll the active
  // id back to a value the server had not yet committed when that request was issued.
  const pendingActiveIdRef = useRef<{ id: string | null; staleReadsRemaining: number } | null>(null);
  const observersRef = useRef<Set<CodexAccountLoadObserver> | null>(null);
  if (observersRef.current === null) observersRef.current = new Set();
  // Last /active payload an actual read returned. Surfaces that mount after a
  // load already finished read it to seed their UI instead of waiting a poll interval.
  // Keyed by the target that answered: a payload from another target seeds nothing.
  const lastActiveRef = useRef<{ key: string; value: unknown } | null>(null);
  const switchingRef = useRef<MutationLease | null>(null);
  const hasAccountsRef = useRef(Boolean(seed?.accounts.length));
  // Distinct from hasAccountsRef: empty successful loads still count as loaded so soft
  // polls do not flip the UI back to the cold skeleton.
  const hasLoadedRef = useRef(seed != null);
  // A logical target change must not leave the previous target's rows looking ready.
  const previousSeedKeyRef = useRef(seedKey);
  // The rows clear while rendering, so the new target never paints the previous target's
  // accounts for a frame. The refs below move in an effect: they are read by in-flight
  // loads, and a render-phase ref write is what the compiler rejects.
  const [syncedSeedKey, setSyncedSeedKey] = useState(seedKey);
  // Which reset the in-flight counter belongs to. The seed key alone cannot say: A -> B -> A
  // returns to the same key, and a read issued before the first A must not give back an
  // increment the clear already discarded.
  const [targetEpoch, setTargetEpoch] = useState(0);
  if (syncedSeedKey !== seedKey) {
    setSyncedSeedKey(seedKey);
    setTargetEpoch(targetEpoch + 1);
    setAccounts([]);
    setActiveId(null);
    setLoadState("loading");
    setRefreshFailed(false);
    setActivePinnedId(null);
    setFirstAttemptSettled(false);
    setInflightCount(0);
    // A mutation still running for the previous target is not this target's busy state, and
    // its gate is not this target's gate. The lease refs keep their own claim; this is what
    // the new target paints until its own mutation takes one.
    setSwitchingId(null);
    setPauseUpdatingId(null);
    setPriorityUpdatingId(null);
    setAutoSwitchUpdatingId(null);
    setCreditsAfterLimitUpdatingId(null);
    setPausingExhausted(false);
  }
  // The target identity this render owns, readable by an in-flight load's continuation.
  // A layout effect is early enough: a superseded read settles in a microtask after the
  // commit's layout phase but before its passive effects, so a passive ref write would
  // still name the old target when the response lands.
  const seedKeyRef = useRef(seedKey);
  const targetEpochRef = useRef(targetEpoch);
  useLayoutEffect(() => {
    seedKeyRef.current = seedKey;
    targetEpochRef.current = targetEpoch;
    // Both belong to the target that produced them. A pending switch left behind would
    // spend its one reconciliation on the new target's first /active read, and the last
    // payload would seed the new target's threshold and strategy with the old one's.
    pendingActiveIdRef.current = null;
    lastActiveRef.current = null;
  }, [seedKey, targetEpoch]);
  useEffect(() => {
    if (previousSeedKeyRef.current === seedKey) return;
    previousSeedKeyRef.current = seedKey;
    loadGenerationRef.current += 1;
    hasAccountsRef.current = false;
    hasLoadedRef.current = false;
    initialLoadKeyRef.current = null;
  }, [seedKey]);
  const pauseMutationRef = useRef<MutationLease | null>(null);
  // Its own gate, deliberately not the pause one: re-ordering one account and pausing
  // another are independent writes, and a shared ref would make either reject the other.
  const priorityMutationRef = useRef<MutationLease | null>(null);
  const autoSwitchMutationRef = useRef<MutationLease | null>(null);
  const creditsAfterLimitMutationRef = useRef<MutationLease | null>(null);
  // A standalone embedded surface names its server with the apiBase prop, so a prop change
  // is a target change even though the module-level topology never moved.
  const apiBaseRef = useRef(apiBase);
  useLayoutEffect(() => { apiBaseRef.current = apiBase; }, [apiBase]);
  /** May this action still apply its result here? A ref read keeps this callback stable. */
  const captureIsCurrent = useCallback((capture: ApiTargetCapture) =>
    isApiTargetCaptureCurrent(capture) && capture.apiBase === apiBaseRef.current, []);

  const subscribeLoadObserver = useCallback((observer: CodexAccountLoadObserver) => {
    observersRef.current!.add(observer);
    // Subscribing stays silent. `acceptActiveRead` means "a read that started at this
    // revision came back", and useCodexAutoSwitch / CodexPoolStrategySetting decide their
    // editing and saving disposition from that. Synthesising one on subscribe can overwrite
    // an in-flight draft or arm a spurious post-save refresh. Late surfaces seed themselves
    // from readLastThreshold()/readLastActive(), which apply only while uninitialized.
    return () => { observersRef.current!.delete(observer); };
  }, []);

  /** Last threshold an actual read returned, or undefined when none has succeeded yet. */
  const readLastThreshold = useCallback(
    () => (lastActiveRef.current?.key === seedKey
      ? extractAutoSwitchThresholdPayload(lastActiveRef.current.value)
      : undefined),
    [seedKey],
  );

  /** Full last /active payload, or undefined when none has succeeded yet. */
  const readLastActive = useCallback(
    () => (lastActiveRef.current?.key === seedKey ? lastActiveRef.current.value : undefined),
    [seedKey],
  );

  const load = useCallback(async (refreshQuota = false, options: { validatePending?: boolean } = {}): Promise<boolean> => {
    const capture = renderCapture;
    const targetSeedKey = seedKey;
    const epoch = targetEpoch;
    // A callback captured by an earlier render can still be invoked after this surface moved
    // (a poll timer armed for A, say). Its request belongs to the target that render owned, so
    // it must not start here at all: the counter and the first-attempt flag it would touch are
    // the new target's.
    if (!captureIsCurrent(capture) || seedKeyRef.current !== targetSeedKey) return false;
    const generation = ++loadGenerationRef.current;
    const validatePending = options.validatePending === true;
    /**
     * May this read still write the surface? The generation alone is not enough: the render
     * that clears the rows bumps it in a passive effect, so a response that lands between the
     * target's commit and that flush still matches. The captured target is what moved.
     */
    const loadIsCurrent = () => loadGenerationRef.current === generation
      && captureIsCurrent(capture)
      && seedKeyRef.current === targetSeedKey;
    // Validation can include token recovery, WHAM and two 30s model attempts.
    // Budget per known row (conservatively ignoring server parallelism), plus
    // native-main lookup time. Ordinary reads retain their short polling deadline.
    const knownAccounts = lastGoodByBase.get(seedKey)?.accounts.length ?? 0;
    const bounded = createBoundedFetch(validatePending ? 30_000 + 120_000 * Math.max(1, knownAccounts) : 20_000);
    // A periodic read must not supersede this longer-running explicit operation.
    const validationLease = validatePending ? {} as PauseToken : null;
    if (validationLease) {
      pauseTokensRef.current!.add(validationLease);
      setPauseCount(pauseTokensRef.current!.size);
    }
    setInflightCount(count => count + 1);
    // The try opens immediately after the increment so even a synchronous throw in the
    // observer snapshot below cannot leave the counter stuck above zero.
    try {
      // Snapshot subscribers so an unsubscribe mid-flight cannot desync begin/accept pairs.
      const observers = [...observersRef.current!];
      const revisions = new Map<CodexAccountLoadObserver, number>();
      for (const observer of observers) revisions.set(observer, observer.beginActiveRead());
      // Soft refresh when boxes are already on screen — avoid full-page loading flash.
      if (!refreshQuota && !hasLoadedRef.current) setLoadState("loading");

      let nextAccounts: CodexAccountEntry[] | null = null;
      let nextActiveId: string | null | undefined;

      const accountsTask = (async (): Promise<boolean> => {
        try {
          const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts${validatePending ? "/refresh" : refreshQuota ? "?refresh=1" : ""}`, {
            method: validatePending ? "POST" : "GET",
            signal: bounded.signal,
          });
          if (!response.ok) throw new Error("account load failed");
          const payload = await response.json();
          if (loadIsCurrent()) {
            // Selection order is required downstream (badge, select). Normalizing here keeps
            // a payload without it from rendering a NaN order on every card.
            nextAccounts = ((payload.accounts ?? []) as CodexAccountEntry[]).map(account => {
              const logLabel = account.isMain ? "main" : account.logLabel;
              const available = quotaAutoRefreshAvailability(account.quota);
              return {
                ...account,
                ...(account.mainAccountHardLock ? { mainAccountHardLock: { ...account.mainAccountHardLock, windows: parseHardLockWindows(account.mainAccountHardLock.windows), overrides: parseHardLockOverrides(account.mainAccountHardLock.overrides) } } : {}),
                ...(logLabel ? { logLabel } : {}),
                priority: normalizeAccountPriority(account.priority),
                autoSwitchThresholdOverride: normalizeAccountAutoSwitchThreshold(
                  account.autoSwitchThresholdOverride,
                ),
                quotaAutoRefresh: account.quotaAutoRefresh ?? {
                  ...available,
                  fiveHourEnabled: false,
                  weeklyEnabled: false,
                },
              };
            });
            setAccounts(nextAccounts);
            hasAccountsRef.current = nextAccounts.length > 0;
            hasLoadedRef.current = true;
            // Progressive: paint account/quota boxes as soon as /accounts returns.
            setLoadState("ready");
            // Cleared here rather than at the settle below, because the rows it qualifies are
            // painted here. Waiting for /active to finish would leave the just-replaced rows
            // labelled as pre-refresh ones for as long as that read's budget allows.
            setRefreshFailed(false);
          }
          return true;
        } catch {
          return false;
        }
      })();

      const activeTask = (async (): Promise<boolean> => {
        try {
          const response = await targetFetch(capture, `${apiBase}/api/codex-auth/active`, { signal: bounded.signal });
          if (!response.ok) throw new Error("active account load failed");
          const active = await response.json();
          if (loadIsCurrent()) {
            const serverActiveId = active.activeCodexAccountId ?? null;
            const pending = pendingActiveIdRef.current;
            if (pending && pending.staleReadsRemaining > 0 && serverActiveId !== pending.id) {
              // Allow one eventually-consistent response to preserve the accepted value,
              // but ensure a repeated mismatch can reconcile legitimate routing changes.
              pending.staleReadsRemaining -= 1;
            } else {
              pendingActiveIdRef.current = null;
              nextActiveId = serverActiveId;
              setActiveId(serverActiveId);
            }
            lastActiveRef.current = { key: targetSeedKey, value: active };
            setActivePinnedId(typeof active.pinnedAccountId === "string" ? active.pinnedAccountId : null);
            for (const observer of observers) {
              observer.acceptActiveRead(active, revisions.get(observer)!);
            }
          }
          return true;
        } catch {
          if (loadIsCurrent()) {
            for (const observer of observers) observer.rejectActiveRead();
          }
          return false;
        }
      })();

      const [accountsOk, activeOk] = await Promise.all([accountsTask, activeTask]);
      // A newer load, or a target change this read predates, owns the surface now.
      if (!loadIsCurrent()) return false;
      if (accountsOk) {
        setLoadState("ready");
        hasLoadedRef.current = true;
        const prior = lastGoodByBase.get(seedKey);
        lastGoodByBase.set(seedKey, {
          accounts: nextAccounts ?? prior?.accounts ?? [],
          activeId: nextActiveId !== undefined ? nextActiveId : (prior?.activeId ?? null),
        });
        return activeOk;
      }
      // A cold failure has nothing to show, so it replaces the surface. A warm one keeps its rows
      // — flashing the skeleton on a soft poll miss is its own defect — and says so instead of
      // continuing to present them as current.
      if (!hasLoadedRef.current) setLoadState("error");
      setRefreshFailed(true);
      return false;
    } finally {
      bounded.clear();
      if (validationLease) {
        pauseTokensRef.current!.delete(validationLease);
        setPauseCount(pauseTokensRef.current!.size);
      }
      // The counter belongs to the reset that created it. A read from before that reset must not
      // give back an increment the render-phase clear already discarded, while a read superseded
      // by a newer read on the same target still has to release its own. The first-attempt flag
      // belongs to the newest read only.
      if (targetEpochRef.current === epoch) setInflightCount(count => Math.max(0, count - 1));
      if (loadIsCurrent()) setFirstAttemptSettled(true);
    }
  // oxlint-disable-next-line react/react-compiler -- preserve existing callback dependency semantics during Oxlint migration
  }, [apiBase, seedKey, targetEpoch, renderCapture, captureIsCurrent]);

  // Initial load plus background refresh. Owned here so mounting or unmounting a surface
  // never changes the request count.
  // Initial load. Deliberately independent of `pauseCount`: previously every pause
  // transition re-ran this effect and enqueued a fetch while supposedly paused.
  useEffect(() => {
    // `enabled` is false for the inert instance a nested consumer still has to create
    // (hooks cannot be called conditionally). Without this guard, embedding
    // CodexAccountPool under a page that already owns a controller would start a second
    // poll loop and issue duplicate requests on every mount.
    if (!enabled) return;
    // Deferred by a microtask, not a timer. A timer had to be cancelled in cleanup, which meant a
    // fast tab hop issued no request at all and the pool waited a whole poll interval before
    // trying again — the account list simply looked empty in the meantime. A microtask still keeps
    // the state update out of the effect body (cascading renders), but nothing cancels it, so the
    // request always goes out.
    //
    // Guarded per identity because StrictMode runs this effect twice on mount: without the guard
    // the uncancellable microtask fires two identical loads, doubling /accounts and /active.
    if (initialLoadKeyRef.current === seedKey) return;
    initialLoadKeyRef.current = seedKey;
    void Promise.resolve().then(() => { void load(); });
  }, [apiBase, seedKey, enabled, load]);

  // Soft /accounts returns before background WHAM finishes. Re-poll cheaply until
  // credentialed rows have quota (or the user navigates away). Keyed on the boolean so
  // intermediate paints don't reset the timer chain.
  const needsQuotaFill = accounts.some((account) => account.hasCredential && !account.quota);
  useEffect(() => {
    if (!enabled || !needsQuotaFill || pauseCount > 0) return;
    const timers = [350, 900, 2000].map((delayMs) => (
      window.setTimeout(() => { if (pauseTokensRef.current!.size === 0) void load(false); }, delayMs)
    ));
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [enabled, needsQuotaFill, pauseCount, load]);

  // Background refresh, suspended while any pause lease is held, honoring `QuotaLiveRefreshSetting`
  // with a 30s safety floor, and fully paused (no timer, no traffic) while the tab is hidden.
  const pollIntervalMs = useQuotaPollingCadence({ floorSeconds: Math.round(REFRESH_INTERVAL_MS / 1000) });
  useEffect(() => {
    if (!enabled || pauseCount > 0) return;
    if (pollIntervalMs === undefined) return;
    return startVisibilityPoll(() => { if (pauseTokensRef.current!.size === 0) void load(); }, pollIntervalMs);
  }, [enabled, load, pauseCount, pollIntervalMs]);

  const pauseRefresh = useCallback((): PauseToken => {
    const token = {} as PauseToken;
    pauseTokensRef.current!.add(token);
    setPauseCount(pauseTokensRef.current!.size);
    return token;
  }, []);

  const resumeRefresh = useCallback((token: PauseToken) => {
    if (!pauseTokensRef.current!.delete(token)) return;
    setPauseCount(pauseTokensRef.current!.size);
  }, []);

  const switchAccount = useCallback(async (id: string | null, options?: { expectedPinnedAccountId: string }) => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    // A callback captured by an earlier render belongs to the target that render owned. Its
    // request may not take this target's gate, and its result may not release it.
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    if (options?.expectedPinnedAccountId
      && !accounts.some(account => account.id === options.expectedPinnedAccountId
        || (options.expectedPinnedAccountId === "__main__" && account.isMain))) {
      return { ok: false, reason: "pin_changed" } as const;
    }
    // Cross-gated with the order write, not just with itself: both PUTs move the pin,
    // and in opposite directions, so letting them overlap lets the client settle on
    // the inverse of the server's final pin until a reload happens to correct it.
    if (leaseHeld(switchingRef.current, epoch) || leaseHeld(priorityMutationRef.current, epoch)) {
      return { ok: false, reason: "busy" } as const;
    }
    const lease: MutationLease = { epoch };
    switchingRef.current = lease;
    setSwitchingId(id ?? "__main__");
    let failure: "request" | "pin_changed" = "request";
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/active`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: id, ...(options ? { expectedPinnedAccountId: options.expectedPinnedAccountId } : {}) }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({})) as { code?: unknown };
        if (error.code === "account_pin_changed") failure = "pin_changed";
        throw new Error("account switch failed");
      }
      // The accepted write belongs to the target it was sent to. After a switch, its
      // active id, pin and reload must not be applied to the new target's rows.
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      const result = await response.json().catch(() => ({})) as { activeCodexAccountId?: string | null };
      const selectedId = result.activeCodexAccountId ?? id;
      pendingActiveIdRef.current = {
        id: selectedId ?? null,
        staleReadsRemaining: 1,
      };
      setActiveId(selectedId ?? null);
      // A manual selection pins its target until the account drains or routing moves off
      // it. The badge follows the id, not /active's `pinned` boolean, so a same-tier
      // sibling's turn does not make the operator's choice look released. A null request
      // is the unpin path — the server cleared the pin, so nothing is marked.
      setActivePinnedId(selectedId ?? null);
      // Reconcile in the background: the switch is already accepted upstream, so a slow
      // reload must not hold the caller's confirmation dialog open.
      void load();
      return { ok: true, activeId: selectedId ?? null } as const;
    } catch {
      if (id === null && captureIsCurrent(capture)) {
        // A lost reply or unconfirmed publication can already have changed the saved pin.
        // Observe /active before feedback; do not let an older optimistic pick mask it.
        pendingActiveIdRef.current = null;
        await load();
      }
      return { ok: false, reason: failure } as const;
    } finally {
      // Only this lease may release the gate; a newer target's mutation must not be
      // cancelled by an older completion.
      if (switchingRef.current === lease) {
        switchingRef.current = null;
        setSwitchingId(null);
      }
    }
  }, [accounts, apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  const saveAlias = useCallback(async (id: string, alias: string) => {
    const capture = renderCapture;
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts/alias`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, alias: alias.trim() }),
      });
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      await load();
      return { ok: true } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    }
  }, [apiBase, captureIsCurrent, load, renderCapture]);

  const setAccountPaused = useCallback(async (id: string, paused: boolean, ifHealthy = false) => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    if (leaseHeld(pauseMutationRef.current, epoch)) return { ok: false, reason: "busy" } as const;
    const lease: MutationLease = { epoch };
    pauseMutationRef.current = lease;
    setPauseUpdatingId(id);
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts/pause`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, paused, ...(!paused && ifHealthy ? { ifHealthy: true } : {}) }),
      });
      const raw = await response.json().catch(() => null);
      if (targetEpochRef.current !== epoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      if (ifHealthy && (!response.ok || !confirmedResume(raw, id))) {
        void load();
        return { ok: false, reason: "guard", message: resumeFailure(response.status, raw) } as const;
      }
      if (!response.ok) return { ok: false, reason: "request" } as const;
      // A no-op observed an earlier state. Only the roster can confirm a later pause.
      if (ifHealthy && raw.unchanged === true) {
        void load();
        return { ok: true, unchanged: true } as const;
      }
      const result = (raw && typeof raw === "object" ? raw : {}) as { activeCodexAccountId?: string | null };
      const affected = new Set<string>(Array.isArray(raw?.affectedAccountIds) ? raw.affectedAccountIds : []);
      affected.add(id);
      setAccounts(current => current.map(account => (
        affected.has(account.isMain ? "__main__" : account.id)
          ? { ...account, paused, ...(!paused ? { pauseDetails: undefined } : {}) }
          : account
      )));
      if (Object.prototype.hasOwnProperty.call(result, "activeCodexAccountId")) {
        const nextActiveId = result.activeCodexAccountId ?? null;
        pendingActiveIdRef.current = {
          id: nextActiveId,
          staleReadsRemaining: 1,
        };
        setActiveId(nextActiveId);
      }
      // Deliberately NOT cross-gated against the switch and order writes, even though
      // pausing the pinned account also releases the pin. This edge is conditional on
      // the pin still naming `id`, which makes it order-robust: whichever response
      // lands last, the client agrees with the server.
      if (paused) setActivePinnedId(current => current === id ? null : current);
      void load();
      return { ok: true } as const;
    } catch {
      if (targetEpochRef.current !== epoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      if (ifHealthy) void load();
      return { ok: false, reason: "request" } as const;
    } finally {
      if (pauseMutationRef.current === lease) {
        pauseMutationRef.current = null;
        setPauseUpdatingId(null);
      }
    }
  }, [apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  const setAccountPriority = useCallback(async (id: string, priority: number | null) => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    // The other half of the cross-gate in switchAccount: an order write clears the
    // pin that a switch sets, so the two cannot be in flight together.
    if (leaseHeld(priorityMutationRef.current, epoch) || leaseHeld(switchingRef.current, epoch)) {
      return { ok: false, reason: "busy" } as const;
    }
    const lease: MutationLease = { epoch };
    priorityMutationRef.current = lease;
    setPriorityUpdatingId(id);
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts/priority`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, priority }),
      });
      // A rejected write leaves the row alone, so the card snaps back to the last
      // confirmed order instead of showing a value the server never accepted.
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      const raw = await response.json().catch(() => ({}));
      const result = (raw && typeof raw === "object" ? raw : {}) as { priority?: unknown };
      const stored = normalizeAccountPriority(result.priority ?? priority);
      setAccounts(current => current.map(account => (
        account.id === id || (id === "__main__" && account.isMain)
          ? { ...account, priority: stored }
          : account
      )));
      // Every accepted order write releases the manual pin, even when the numeric
      // value was unchanged. Do not depend on the follow-up read to hide the badge.
      setActivePinnedId(null);
      // A pending marker left over from an earlier switch has to go. It exists to
      // hold the accepted account until a matching `/active` read arrives, and any
      // read that disagrees is treated as stale — which never clears the marker.
      // This write is newer than the switch: it releases the pin the switch set, so
      // the account the switch named is no longer the one routing has to agree with.
      // The switch's own in-flight reload cannot win the race either —
      // `loadGenerationRef` discards a response from any generation but the latest.
      pendingActiveIdRef.current = null;
      void load();
      return { ok: true } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    } finally {
      if (priorityMutationRef.current === lease) {
        priorityMutationRef.current = null;
        setPriorityUpdatingId(null);
      }
    }
  }, [apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  const setAccountAutoSwitchThreshold = useCallback(async (
    id: string,
    threshold: number | null,
  ) => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    if (leaseHeld(autoSwitchMutationRef.current, epoch)) return { ok: false, reason: "busy" } as const;
    const lease: MutationLease = { epoch };
    autoSwitchMutationRef.current = lease;
    setAutoSwitchUpdatingId(id);
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/auto-switch`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, threshold }),
      });
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      const raw = await response.json().catch(() => ({}));
      const result = (raw && typeof raw === "object" ? raw : {}) as {
        autoSwitchThresholdOverride?: unknown;
      };
      const stored = Object.prototype.hasOwnProperty.call(result, "autoSwitchThresholdOverride")
        ? normalizeAccountAutoSwitchThreshold(result.autoSwitchThresholdOverride)
        : threshold;
      setAccounts(current => current.map(account => (
        account.id === id || (id === "__main__" && account.isMain)
          ? { ...account, autoSwitchThresholdOverride: stored }
          : account
      )));
      void load();
      return { ok: true } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    } finally {
      if (autoSwitchMutationRef.current === lease) {
        autoSwitchMutationRef.current = null;
        setAutoSwitchUpdatingId(null);
      }
    }
  }, [apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  // One writer for the per-account and the global switch: they edit the same list, so a second
  // write while one is in flight is refused rather than raced.
  const writeCreditsAfterLimit = useCallback(async (
    updatingId: string,
    body: { id: string; creditsAfterLimit: boolean } | { all: boolean },
    apply: (account: CodexAccountEntry) => CodexAccountEntry,
  ) => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    if (leaseHeld(creditsAfterLimitMutationRef.current, epoch)) return { ok: false, reason: "busy" } as const;
    const lease: MutationLease = { epoch };
    creditsAfterLimitMutationRef.current = lease;
    setCreditsAfterLimitUpdatingId(updatingId);
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts/credits`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      setAccounts(current => current.map(apply));
      void load();
      return { ok: true } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    } finally {
      if (creditsAfterLimitMutationRef.current === lease) {
        creditsAfterLimitMutationRef.current = null;
        setCreditsAfterLimitUpdatingId(null);
      }
    }
  }, [apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  const setAccountCreditsAfterLimit = useCallback((id: string, enabled: boolean) => writeCreditsAfterLimit(
    id,
    { id, creditsAfterLimit: enabled },
    account => (account.id === id || (id === "__main__" && account.isMain) ? { ...account, creditsAfterLimit: enabled } : account),
  ), [writeCreditsAfterLimit]);

  const setAllCreditsAfterLimit = useCallback((enabled: boolean) => writeCreditsAfterLimit(
    "*",
    { all: enabled },
    account => ({ ...account, creditsAfterLimit: enabled }),
  ), [writeCreditsAfterLimit]);

  const pauseExhaustedAccounts = useCallback(async () => {
    const capture = renderCapture;
    const epoch = targetEpochRef.current;
    if (epoch !== targetEpoch || !captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
    if (leaseHeld(pauseMutationRef.current, epoch)) return { ok: false, reason: "busy" } as const;
    const lease: MutationLease = { epoch };
    pauseMutationRef.current = lease;
    setPausingExhausted(true);
    try {
      const response = await targetFetch(capture, `${apiBase}/api/codex-auth/accounts/pause-exhausted`, { method: "PUT" });
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      const raw = await response.json().catch(() => ({}));
      const result = (raw && typeof raw === "object" ? raw : {}) as {
        pausedAccountIds?: string[];
        pausedCount?: number;
        activeCodexAccountId?: string | null;
      };
      const pausedIds = new Set(result.pausedAccountIds ?? []);
      setAccounts(current => current.map(account => (
        pausedIds.has(account.id) || (pausedIds.has("__main__") && account.isMain)
          ? { ...account, paused: true }
          : account
      )));
      if (Object.prototype.hasOwnProperty.call(result, "activeCodexAccountId")) {
        const nextActiveId = result.activeCodexAccountId ?? null;
        pendingActiveIdRef.current = {
          id: nextActiveId,
          staleReadsRemaining: 1,
        };
        setActiveId(nextActiveId);
      }
      // Conditional for the same reason as the single-account pause above: clearing
      // outright would race the switch and order writes.
      setActivePinnedId(current => current !== null && pausedIds.has(current) ? null : current);
      void load();
      return { ok: true, pausedCount: result.pausedCount ?? pausedIds.size } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    } finally {
      if (pauseMutationRef.current === lease) {
        pauseMutationRef.current = null;
        setPausingExhausted(false);
      }
    }
  }, [apiBase, captureIsCurrent, load, renderCapture, targetEpoch]);

  const removeAccount = useCallback(async (id: string) => {
    const capture = renderCapture;
    try {
      const response = await targetFetch(capture,
        `${apiBase}/api/codex-auth/accounts?id=${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      if (!response.ok) return { ok: false, reason: "request" } as const;
      if (!captureIsCurrent(capture)) return { ok: false, reason: "stale" } as const;
      const completion = codexAccountMutationCompletion(
        await response.json().catch(() => ({})),
      );
      await load();
      return { ok: true, ...completion } as const;
    } catch {
      return { ok: false, reason: "request" } as const;
    }
  }, [apiBase, captureIsCurrent, load, renderCapture]);

  const syncAfterAccountAdded = useCallback(async () => {
    const ok = await load();
    return ok ? ({ ok: true } as const) : ({ ok: false, reason: "reload" } as const);
  }, [load]);

  const activePoolAccount = activeId && activeId !== "__main__"
    ? accounts.find(a => a.id === activeId)
    : null;
  const mainAccount = accounts.find(a => a.isMain);
  // Include health-only reauth so Providers overview attention matches row CTAs.
  const activeAccount = activePoolAccount ?? mainAccount;
  const activeNeedsReauth = !activeAccount?.paused && accountNeedsReauth(activeAccount);
  const accountsWithUsage = useMemo(() => {
    const usageByLabel = new Map(
      (usage30d.data?.accounts ?? []).map(row => [row.accountLogLabel, row] as const),
    );
    return accounts.map(account => {
      const logLabel = account.isMain ? "main" : account.logLabel;
      const accountUsage = logLabel ? usageByLabel.get(logLabel) : undefined;
      return accountUsage ? { ...account, usage30d: accountUsage } : account;
    });
  }, [accounts, usage30d.data]);

  return {
    accounts: accountsWithUsage,
    activeId,
    loadState,
    refreshing: inflightCount > 0,
    refreshFailed,
    initialLoading: !firstAttemptSettled,
    switchingId,
    pauseUpdatingId,
    priorityUpdatingId,
    autoSwitchUpdatingId,
    creditsAfterLimitUpdatingId,
    pausingExhausted,
    activeNeedsReauth,
    activePinnedId,
    load,
    switchAccount,
    setAccountPaused,
    setAccountPriority,
    setAccountAutoSwitchThreshold,
    setAccountCreditsAfterLimit,
    setAllCreditsAfterLimit,
    pauseExhaustedAccounts,
    saveAlias,
    removeAccount,
    syncAfterAccountAdded,
    pauseRefresh,
    resumeRefresh,
    subscribeLoadObserver,
    readLastThreshold,
    readLastActive,
  };
}
