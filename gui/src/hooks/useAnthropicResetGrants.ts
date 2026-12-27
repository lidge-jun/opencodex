import type { AnthropicInstanceId } from "../../../src/providers/anthropic-instance-id";
/**
 * useAnthropicResetGrants — reads and spends Claude usage-limit reset grants for
 * Anthropic OAuth accounts through `GET /api/anthropic/reset-grants` and
 * `POST /api/anthropic/reset-grants/consume`.
 *
 * Same read discipline as useGrokResetCoupons: one read per account, at most
 * three in flight, a roster epoch plus a per-account token so one row's retry
 * never discards a sibling's read.
 *
 * Spend truth is the settled `code` in a 200 body, never the HTTP status alone.
 * Every answer that leaves the outcome open (transport failure, 502
 * `unknown_outcome`, 500 `journal_write_failed`, 409 `in_flight`) is reported as
 * `unknown` so the dialog keeps the operation id and can only retry that same id.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createBoundedFetch } from "../bounded-fetch";
import { parseResetSessionPairing, type ResetSessionPairing } from "../reset-session-pairing";

export type AnthropicResetWindow = "five_hour" | "seven_day" | "seven_day_overage_included";

export interface AnthropicResetGrant {
  id: string;
  label: string;
  resetsTotal: number;
  resetsLeft: number;
  startsAt: string | null;
  endsAt: string | null;
  clears: AnthropicResetWindow[];
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  percentUsed: Partial<Record<AnthropicResetWindow, number>>;
}

export interface AnthropicPendingOperation {
  operationId: string;
  grantId: string;
  retryableUntil: number;
}

export interface AnthropicResetGrantSnapshot {
  eligible: boolean;
  atLimit: boolean;
  grants: AnthropicResetGrant[];
  pendingOperation: AnthropicPendingOperation | null;
  journalAvailable: boolean;
  /** False only when the proxy says this sign-in cannot spend; older proxies omit it. */
  sessionCanSpend: boolean;
  /** How to get a sign-in that can; absent on older proxies and when this one already can. */
  sessionPairing?: ResetSessionPairing;
}

export type AnthropicGrantEntry =
  | { status: "loading" }
  | { status: "ready"; snapshot: AnthropicResetGrantSnapshot }
  | { status: "error"; reason: "auth" | "upstream" };

export type AnthropicSpendOutcome =
  | { kind: "settled"; code: string; replayed: boolean; resetsLeft: number | null }
  | { kind: "unknown"; code: string }
  | { kind: "refused"; code: string };

export interface AnthropicResetGrantController {
  entries: Record<string, AnthropicGrantEntry>;
  /** `keepSnapshot` re-reads without blanking a ready entry (and the row badge) while the read runs. */
  refresh: (accountId: string, options?: { keepSnapshot?: boolean }) => Promise<void>;
  spend: (accountId: string, request: { grantId: string; operationId: string }) => Promise<AnthropicSpendOutcome>;
}

const READ_TIMEOUT_MS = 20_000;
/** Upstream claim bound (25 s) plus the profile and gate reads in front of it. */
const SPEND_TIMEOUT_MS = 60_000;
const MAX_READS_IN_FLIGHT = 3;
const NO_ENTRIES: Record<string, AnthropicGrantEntry> = {};
const WINDOWS: readonly AnthropicResetWindow[] = ["five_hour", "seven_day", "seven_day_overage_included"];
const UNKNOWN_CODES = new Set(["unknown_outcome", "journal_write_failed", "in_flight"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function parseGrant(value: unknown): AnthropicResetGrant | null {
  if (!isRecord(value)) return null;
  const { id, label, resetsTotal, resetsLeft, paused, usableNow, useRequiresLimit } = value;
  const startsAt = nullableString(value.startsAt);
  const endsAt = nullableString(value.endsAt);
  if (typeof id !== "string" || id === "" || typeof label !== "string"
    || typeof resetsTotal !== "number" || typeof resetsLeft !== "number"
    || typeof paused !== "boolean" || typeof usableNow !== "boolean" || typeof useRequiresLimit !== "boolean"
    || startsAt === undefined || endsAt === undefined || !Array.isArray(value.clears)) return null;
  const percentUsed: Partial<Record<AnthropicResetWindow, number>> = {};
  if (isRecord(value.percentUsed)) {
    for (const window of WINDOWS) {
      const percent = value.percentUsed[window];
      if (typeof percent === "number") percentUsed[window] = percent;
    }
  }
  return {
    id, label, resetsTotal, resetsLeft, startsAt, endsAt, paused, usableNow, useRequiresLimit, percentUsed,
    clears: WINDOWS.filter(window => (value.clears as unknown[]).includes(window)),
  };
}

/** One malformed grant rejects the snapshot: the dialog spends from this list. */
export function parseAnthropicGrantSnapshot(value: unknown): AnthropicResetGrantSnapshot | null {
  if (!isRecord(value) || typeof value.eligible !== "boolean" || !Array.isArray(value.grants)) return null;
  const grants: AnthropicResetGrant[] = [];
  for (const raw of value.grants) {
    const grant = parseGrant(raw);
    if (!grant) return null;
    grants.push(grant);
  }
  let pendingOperation: AnthropicPendingOperation | null = null;
  const pending = value.pendingOperation;
  if (isRecord(pending) && typeof pending.operationId === "string" && typeof pending.grantId === "string"
    && typeof pending.retryableUntil === "number") {
    pendingOperation = { operationId: pending.operationId, grantId: pending.grantId, retryableUntil: pending.retryableUntil };
  }
  return {
    eligible: value.eligible,
    atLimit: value.atLimit === true,
    grants,
    pendingOperation,
    journalAvailable: value.journalAvailable !== false,
    sessionCanSpend: value.sessionCanSpend !== false,
    sessionPairing: parseResetSessionPairing(value),
  };
}

/** Resets still unspent across grants; what the badge counts. */
export function unspentResets(snapshot: AnthropicResetGrantSnapshot): number {
  if (!snapshot.eligible) return 0;
  return snapshot.grants.reduce((total, grant) => total + grant.resetsLeft, 0);
}

/** Why one grant cannot be spent now; mirrors the server gate's per-grant order. */
export type AnthropicGrantBlocker = "paused" | "not_usable" | "exhausted" | "not_limited";

export function grantBlocker(snapshot: AnthropicResetGrantSnapshot, grant: AnthropicResetGrant): AnthropicGrantBlocker | null {
  if (grant.paused) return "paused";
  if (!grant.usableNow) return "not_usable";
  if (grant.resetsLeft <= 0) return "exhausted";
  if (grant.useRequiresLimit && !snapshot.atLimit) return "not_limited";
  return null;
}

/** Whether the dialog may offer this grant: the snapshot allows spending and the grant has no blocker. */
export function grantSelectable(snapshot: AnthropicResetGrantSnapshot, grant: AnthropicResetGrant): boolean {
  return snapshot.eligible && snapshot.journalAvailable && grantBlocker(snapshot, grant) === null;
}

function expiryRank(grant: AnthropicResetGrant): number {
  if (!grant.endsAt) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(grant.endsAt);
  // An unparsable end date sorts last so it can never pose as the nearest expiry.
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * The grant a spend uses unless the user picks another: of the grants the server's
 * gate would accept now, the one that expires first (ties and undated grants keep
 * upstream order). Every grant spends one reset and an unused grant is lost at its
 * end date, so spending the soonest-expiring one first wastes the fewest.
 */
export function spendableGrant(snapshot: AnthropicResetGrantSnapshot): AnthropicResetGrant | undefined {
  let best: AnthropicResetGrant | undefined;
  for (const grant of snapshot.grants) {
    if (!grantSelectable(snapshot, grant)) continue;
    if (!best || expiryRank(grant) < expiryRank(best)) best = grant;
  }
  return best;
}

function errorCode(value: unknown): string {
  if (isRecord(value) && isRecord(value.error) && typeof value.error.code === "string" && value.error.code !== "") {
    return value.error.code;
  }
  return "failed";
}

export function useAnthropicResetGrants({ apiBase, provider = "anthropic", accountIds, enabled }: {
  apiBase: string;
  provider?: AnthropicInstanceId;
  accountIds: string[];
  enabled: boolean;
}): AnthropicResetGrantController {
  const namespace = `${apiBase}\0${provider}`;
  // Entries are stored with the pool namespace that produced them. A render for another
  // namespace treats them as absent, so equal account IDs in A and B never share a row.
  const [store, setStore] = useState<{ namespace: string; entries: Record<string, AnthropicGrantEntry> }>(
    () => ({ namespace, entries: {} }),
  );
  const epoch = useRef(0);
  const tokens = useRef(new Map<string, number>());
  const gate = useRef<{ active: number; waiting: Array<() => void> }>({ active: 0, waiting: [] });
  const identity = accountIds.join("\u0000");
  useLayoutEffect(() => {
    epoch.current += 1;
    tokens.current.clear();
    // A stalled read from the previous pool must not occupy this pool's read slots. Reads
    // already running settle against the queue they captured; queued ones are released and
    // return at their epoch check without sending.
    const previous = gate.current;
    gate.current = { active: 0, waiting: [] };
    for (const release of previous.waiting.splice(0)) release();
    return () => { epoch.current += 1; };
  }, [namespace]);

  const setEntry = useCallback((accountId: string, entry: AnthropicGrantEntry) => {
    setStore(current => ({
      namespace,
      entries: { ...(current.namespace === namespace ? current.entries : {}), [accountId]: entry },
    }));
  }, [namespace]);

  const read = useCallback(async (accountId: string, rosterEpoch: number) => {
    if (epoch.current !== rosterEpoch) return;
    const token = (tokens.current.get(accountId) ?? 0) + 1;
    tokens.current.set(accountId, token);
    const queue = gate.current;
    if (queue.active >= MAX_READS_IN_FLIGHT) {
      await new Promise<void>(resolve => queue.waiting.push(resolve));
    }
    queue.active += 1;
    const current = () => epoch.current === rosterEpoch && tokens.current.get(accountId) === token;
    const bounded = createBoundedFetch(READ_TIMEOUT_MS);
    try {
      if (!current()) return;
      const response = await fetch(
        `${apiBase}/api/anthropic/reset-grants?accountId=${encodeURIComponent(accountId)}${provider === "anthropic" ? "" : `&provider=${encodeURIComponent(provider)}`}`,
        { signal: bounded.signal },
      );
      const raw = response.ok ? await response.json().catch(() => null) : null;
      const ownsResponse = isRecord(raw) && (raw.provider === provider || (provider === "anthropic" && raw.provider === undefined));
      const snapshot = ownsResponse ? parseAnthropicGrantSnapshot(raw) : null;
      if (!current()) return;
      setEntry(accountId, snapshot
        ? { status: "ready", snapshot }
        : { status: "error", reason: response.status === 401 ? "auth" : "upstream" });
    } catch {
      if (!current()) return;
      setEntry(accountId, { status: "error", reason: "upstream" });
    } finally {
      bounded.clear();
      queue.active -= 1;
      queue.waiting.shift()?.();
    }
  }, [apiBase, provider, setEntry]);

  useEffect(() => {
    if (!enabled || identity === "") return;
    const rosterEpoch = ++epoch.current;
    void Promise.resolve().then(() => {
      for (const accountId of identity.split("\u0000")) void read(accountId, rosterEpoch);
    });
    return () => { epoch.current += 1; };
  }, [enabled, identity, read]);

  const refresh = useCallback(async (accountId: string, options: { keepSnapshot?: boolean } = {}) => {
    if (!options.keepSnapshot) setEntry(accountId, { status: "loading" });
    await read(accountId, epoch.current);
  }, [read, setEntry]);

  const spend = useCallback(async (
    accountId: string,
    request: { grantId: string; operationId: string },
  ): Promise<AnthropicSpendOutcome> => {
    const spendEpoch = epoch.current;
    const bounded = createBoundedFetch(SPEND_TIMEOUT_MS);
    try {
      const response = await fetch(`${apiBase}/api/anthropic/reset-grants/consume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(provider === "anthropic" ? {} : { provider }), accountId, grantId: request.grantId, operationId: request.operationId }),
        signal: bounded.signal,
      });
      if (!response.ok) {
        const code = errorCode(await response.json().catch(() => null));
        return UNKNOWN_CODES.has(code) ? { kind: "unknown", code } : { kind: "refused", code };
      }
      const data = await response.json().catch(() => null) as unknown;
      if (!isRecord(data) || typeof data.code !== "string"
        || (data.provider !== provider && !(provider === "anthropic" && data.provider === undefined))) return { kind: "unknown", code: "unknown_outcome" };
      if (spendEpoch === epoch.current) void read(accountId, spendEpoch);
      return {
        kind: "settled",
        code: data.code,
        replayed: data.replayed === true,
        resetsLeft: typeof data.resetsLeft === "number" ? data.resetsLeft : null,
      };
    } catch {
      // Delivery may have happened: the caller keeps the id and may only retry it.
      return { kind: "unknown", code: "aborted" };
    } finally {
      bounded.clear();
    }
  }, [apiBase, provider, read]);

  return { entries: store.namespace === namespace ? store.entries : NO_ENTRIES, refresh, spend };
}
