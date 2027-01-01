/**
 * The human table of `ocx quota`: rows, cells and status from one `ocx.unified-quotas/1` payload.
 *
 * Pure functions, no request and no clock of their own. The thresholds match the dashboard's
 * (gui/src/quota/unified-model.ts), so the same account reads the same in both places.
 */
import type {
  UnifiedAccountQuota,
  UnifiedPassiveKeyLimit,
  UnifiedProviderQuota,
  UnifiedQuotaSnapshot,
  UnifiedQuotaWindow,
} from "../providers/quota-unified/unified-projection";
import { remainingPercentFromUsed } from "../providers/quota-unified/types";
import { compactAge, compactDuration, tableLines } from "./table-cells";

const WARN_PERCENT = 70;
const CRITICAL_PERCENT = 90;
const EXHAUSTED_PERCENT = 99.5;

type Tier = "ok" | "warn" | "critical" | "exhausted";
const TIER_ORDER: readonly Tier[] = ["ok", "warn", "critical", "exhausted"];
const FAMILY_NAMES: Readonly<Record<string, string>> = { gemini: "Gemini", claude_gpt: "Claude/GPT", other: "Other" };
/** Kiro reports these pools again on their own; its monthly window already contains them. */
const KIRO_PARTIAL_POOLS = new Set(["Bonus credits", "Free trial"]);
const HEADER_WINDOW_MS = { minute: 60_000, day: 86_400_000, month: 31 * 86_400_000 } as const;

interface QuotaRow {
  provider: string;
  account: string;
  fiveHour: string;
  weekly: string;
  credits: string;
  resets: string;
  status: string;
  read: string;
  other: string;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function tierOf(usedPercent: number): Tier {
  if (usedPercent >= EXHAUSTED_PERCENT) return "exhausted";
  if (usedPercent >= CRITICAL_PERCENT) return "critical";
  return usedPercent >= WARN_PERCENT ? "warn" : "ok";
}

function worst(tiers: readonly Tier[]): Tier | undefined {
  return tiers.length ? TIER_ORDER[Math.max(...tiers.map(tier => TIER_ORDER.indexOf(tier)))] : undefined;
}

function windowUsedPercent(window: UnifiedQuotaWindow): number | undefined {
  if (finite(window.usedPercent)) return window.usedPercent;
  if (finite(window.remainingPercent)) return Math.max(0, Math.min(100, 100 - window.remainingPercent));
  return undefined;
}

function windowLeft(window: UnifiedQuotaWindow): number | null {
  return remainingPercentFromUsed(windowUsedPercent(window));
}

function share(window: UnifiedQuotaWindow | undefined): string {
  if (!window) return "-";
  const left = windowLeft(window);
  if (left === null) return window.rejected ? "limit reached" : "unknown";
  return `${left}% left${window.rejected ? ", limit reached" : ""}`;
}

function amount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

const modelOnly = (window: UnifiedQuotaWindow): boolean => window.modelId !== undefined || window.scope === "model";

/** Provider-wide window of one kind that is in effect: the one a table column shows. */
function mainWindow(windows: readonly UnifiedQuotaWindow[], kind: UnifiedQuotaWindow["kind"]): UnifiedQuotaWindow | undefined {
  return windows.find(window => window.kind === kind && !modelOnly(window) && window.notInEffect !== true);
}

/** `canServe` is the router's verdict for the provider's configured API key, so account rows do not use it. */
function windowStatus(windows: readonly UnifiedQuotaWindow[], now: number, canServe = false): string {
  const monthly = mainWindow(windows, "monthly");
  const shared = windows.filter(window => !modelOnly(window) && window.notInEffect !== true);
  const current = shared.filter(window => (windowUsedPercent(window) !== undefined || window.rejected === true)
    && !(finite(window.resetAt) && window.resetAt <= now)
    && !(monthly && KIRO_PARTIAL_POOLS.has(window.label)));
  const tier = (window: UnifiedQuotaWindow): Tier => {
    const own = window.rejected ? "exhausted" : tierOf(windowUsedPercent(window)!);
    // An included allowance can be spent while purchased credit still serves.
    return own === "exhausted" && window.kind === "credits" && canServe ? "critical" : own;
  };

  // Every family counts, also one whose reading has expired: it is unknown, so not spent.
  const families = new Map<string, Tier[]>(shared.flatMap(window => window.group === undefined ? [] : [[window.group, []]]));
  const common: Tier[] = [];
  for (const window of current) (window.group === undefined ? common : families.get(window.group)!).push(tier(window));
  const familyTiers = [...families].map(([id, tiers]) => ({ id, tier: worst(tiers) }));
  const spent = familyTiers.filter(family => family.tier === "exhausted");
  // One spent model family leaves the others usable, so it is named instead of deciding the account.
  const known = (exhausted: boolean): Tier[] => familyTiers.flatMap(family =>
    family.tier !== undefined && (exhausted || family.tier !== "exhausted") ? [family.tier] : []);
  if (spent.length === 0 || spent.length === familyTiers.length) return worst([...common, ...known(true)]) ?? "unknown";
  const rest = worst([...common, ...known(false)]) ?? "unknown";
  return `${rest}, ${spent.map(family => FAMILY_NAMES[family.id] ?? family.id).join(" and ")} exhausted`;
}

function pill(status: string, circuit: string | undefined): string {
  return `[${status}]${circuit === "open" || circuit === "half-open" ? ` circuit ${circuit}` : ""}`;
}

function resetsCell(windows: readonly UnifiedQuotaWindow[], now: number): string {
  const parts: string[] = [];
  for (const [kind, name] of [["five_hour", "5h"], ["weekly", "weekly"]] as const) {
    const resetAt = mainWindow(windows, kind)?.resetAt;
    if (finite(resetAt)) parts.push(`${name} ${compactDuration(resetAt - now)}`);
  }
  // A credit balance carries the date it expires, which gives nothing back.
  const expires = mainWindow(windows, "credits")?.resetAt;
  if (finite(expires)) parts.push(`credits expire ${compactDuration(expires - now)}`);
  return parts.join(", ") || "-";
}

function otherCell(windows: readonly UnifiedQuotaWindow[], now: number): string {
  const shown = new Set((["five_hour", "weekly", "credits"] as const).map(kind => mainWindow(windows, kind)));
  return windows.filter(window => !shown.has(window)).map(window => {
    const name = window.displayLabel ?? window.label;
    const reset = finite(window.resetAt) ? `, resets ${compactDuration(window.resetAt - now)}` : "";
    return `${name} ${share(window)}${window.notInEffect ? " (not in effect)" : ""}${reset}`;
  }).join("; ");
}

function creditsCell(windows: readonly UnifiedQuotaWindow[], provider?: UnifiedProviderQuota): string {
  const usd = provider?.creditsUsd;
  if (!usd && provider?.extensions?.openaiPrepaidBalance?.status === "unavailable") return "unknown";
  if (usd?.unlimited === true) return "unlimited";
  if (usd && !(finite(usd.remaining) && finite(usd.used))) return "unknown";
  if (usd) return `$${usd.remaining.toFixed(2)} left`;
  const workbuddy = provider?.workbuddyCredits;
  if (workbuddy && !(finite(workbuddy.remaining) && finite(workbuddy.used))) return "unknown";
  if (workbuddy) return `${amount(workbuddy.remaining)} credits left`;
  const pair = mainWindow(windows, "monthly")?.creditPair;
  if (pair) return `${amount(Math.max(0, pair.limit - pair.used))} credits left`;
  return share(mainWindow(windows, "credits"));
}

function windowCells(windows: readonly UnifiedQuotaWindow[], now: number, provider?: UnifiedProviderQuota) {
  return {
    fiveHour: share(mainWindow(windows, "five_hour")),
    weekly: share(mainWindow(windows, "weekly")),
    credits: creditsCell(windows, provider),
    resets: resetsCell(windows, now),
    other: otherCell(windows, now),
  };
}

/** What an account's row says in place of the status its windows give. */
function accountState(account: UnifiedAccountQuota): string | undefined {
  if (account.needsReauth) return "sign in again";
  if (account.paused) return "paused";
  if (account.quotaFailure) return `read failed: ${account.quotaFailure}`;
  return account.quotaUnavailable ? "read failed" : undefined;
}

function accountRow(provider: UnifiedProviderQuota, account: UnifiedAccountQuota, now: number): QuotaRow {
  const windows = account.windows ?? [];
  return {
    provider: provider.provider,
    account: `${account.label || account.accountId}${account.active ? " *" : ""}`,
    ...windowCells(windows, now),
    status: pill(accountState(account) ?? windowStatus(windows, now), account.circuitState),
    read: compactAge(account.updatedAt ?? account.quotaReadAt, now),
  };
}

/** Same key means the same limit, whichever store reported it. */
function limitKey(window: UnifiedQuotaWindow): string {
  return window.kind === "model_family" || window.kind === "custom" ? `${window.label}|${window.modelId ?? ""}` : window.kind;
}

/** Within this time a newer reading that would only repeat the account row is left out. */
const SAME_READ_MS = 10_000;
/** The reset time a provider reports for one window can move by seconds between reads. */
const RESET_DRIFT_MS = 60_000;

/**
 * Shares are compared as printed, so a difference the table cannot show adds no row. A reset that has passed
 * makes the reading unknown, so it never matches one still ahead, however close the two times are.
 */
function sameReading(a: UnifiedQuotaWindow, b: UnifiedQuotaWindow, now: number): boolean {
  const printed = (window: UnifiedQuotaWindow) => windowLeft(window) ?? undefined;
  const sameReset = finite(a.resetAt) && finite(b.resetAt)
    ? Math.abs(a.resetAt - b.resetAt) <= RESET_DRIFT_MS && (a.resetAt <= now) === (b.resetAt <= now)
    : a.resetAt === b.resetAt;
  return limitKey(a) === limitKey(b) && printed(a) === printed(b) && sameReset
    && a.creditPair?.used === b.creditPair?.used && a.creditPair?.limit === b.creditPair?.limit
    && !a.notInEffect === !b.notInEffect && !a.rejected === !b.rejected;
}

/** Both hold the same limits, and each limit reads the same in both. */
function sameWindows(a: readonly UnifiedQuotaWindow[], b: readonly UnifiedQuotaWindow[], now: number): boolean {
  const covers = (all: readonly UnifiedQuotaWindow[], some: readonly UnifiedQuotaWindow[]) =>
    some.every(window => all.some(other => sameReading(window, other, now)));
  return covers(a, b) && covers(b, a);
}

/**
 * Whether the provider's own reading needs a row beside its accounts: it holds something they do not, or it is
 * newer. A refresh of some providers updates only the provider report. A newer reading is left out only when it
 * is at most SAME_READ_MS newer, its windows match the active account's (see sameReading) and that account's row
 * shows the status of its windows. The countdown and age of the two may then differ slightly.
 */
function needsProviderRow(provider: UnifiedProviderQuota, now: number): boolean {
  const accounts = provider.accounts ?? [];
  const windows = provider.windows ?? [];
  // Header limits get their own key rows, which cannot say that the balance is unknown.
  if (provider.extensions?.openaiPrepaidBalance) return true;
  if (accounts.length === 0) return windows.length > 0 || !!provider.creditsUsd || !!provider.workbuddyCredits
    || (provider.passiveKeyLimits ?? []).length === 0;
  if (provider.creditsUsd || provider.workbuddyCredits) return true;
  const held = new Set(accounts.flatMap(account => (account.windows ?? []).map(limitKey)));
  if (windows.some(window => !held.has(limitKey(window)))) return true;
  if (windows.length === 0 || !finite(provider.updatedAt)) return false;
  const active = accounts.find(account => account.active);
  if (!finite(active?.updatedAt)) return true;
  const newerBy = provider.updatedAt - active.updatedAt;
  if (newerBy <= 0 || newerBy > SAME_READ_MS) return newerBy > 0;
  return accountState(active) !== undefined || !sameWindows(windows, active.windows ?? [], now);
}

const notClosed = (state: string | undefined): boolean => state !== undefined && state !== "closed";

function providerRow(provider: UnifiedProviderQuota, now: number): QuotaRow {
  const windows = provider.windows ?? [];
  return {
    provider: provider.provider,
    account: provider.aggregation ? "(pool)" : "(provider)",
    ...windowCells(windows, now, provider),
    status: pill(windowStatus(windows, now, provider.routingQuota?.state === "available"), provider.circuitState),
    read: compactAge(provider.updatedAt, now),
  };
}

/** One API key's response-header limits for one model. Each model has its own counter. */
function keyRow(limit: UnifiedPassiveKeyLimit, now: number): QuotaRow {
  const readings = limit.windows ?? [];
  const tiers: Tier[] = [];
  for (const reading of readings) {
    // Without a reset time a counter says nothing once its own window has passed.
    const live = !reading.stale && (finite(reading.resetAt) ? reading.resetAt > now
      : now - reading.observedAt < HEADER_WINDOW_MS[reading.window ?? "minute"]);
    if (!live || !finite(reading.remaining)) continue;
    if (finite(reading.limit) && reading.limit > 0) tiers.push(tierOf(100 * (1 - reading.remaining / reading.limit)));
    else if (reading.remaining <= 0) tiers.push("exhausted");
  }
  return {
    provider: limit.provider,
    account: `${limit.keyId} ${limit.model}`,
    fiveHour: "-", weekly: "-", credits: "-", resets: "-",
    status: pill(worst(tiers) ?? "unknown", undefined),
    read: compactAge(readings.length ? Math.max(...readings.map(reading => reading.observedAt)) : undefined, now),
    other: readings.map(reading => {
      const name = `${reading.dimension}${reading.window ? `/${reading.window}` : ""}`;
      const left = finite(reading.remaining) ? amount(reading.remaining) : "?";
      const reset = finite(reading.resetAt) ? `, resets ${compactDuration(reading.resetAt - now)}` : "";
      return `${name} ${left}${finite(reading.limit) ? ` of ${amount(reading.limit)}` : ""} left${reset}`;
    }).join("; "),
  };
}

export function quotaLines(snapshot: UnifiedQuotaSnapshot, options: { now: number; provider?: string; machine?: string }): string[] {
  const { now, machine } = options;
  const rows = (snapshot.providers ?? []).flatMap(provider => {
    const accounts = provider.accounts ?? [];
    const circuitHidden = notClosed(provider.circuitState) && !accounts.some(account => notClosed(account.circuitState));
    return [
      ...(needsProviderRow(provider, now) || circuitHidden ? [providerRow(provider, now)] : []),
      ...accounts.map(account => accountRow(provider, account, now)),
      ...(provider.passiveKeyLimits ?? []).map(limit => keyRow(limit, now)),
    ];
  });
  if (rows.length === 0) {
    return [options.provider
      ? `No quota reading for provider ${options.provider}. Not every provider reports quota here. Configured ids: ocx provider list`
      : "No quota readings yet. Ask the providers that report quota with: ocx quota --refresh"];
  }
  const withOther = rows.some(row => row.other !== "");
  const lines = tableLines(
    ["PROVIDER", "ACCOUNT", "5H LEFT", "WEEKLY LEFT", "CREDITS LEFT", "RESETS IN", "STATUS", "READ",
      ...(machine ? ["MACHINE"] : []), ...(withOther ? ["OTHER"] : [])],
    rows.map(row => [row.provider, row.account, row.fiveHour, row.weekly, row.credits, row.resets, row.status, row.read,
      ...(machine ? [machine] : []), ...(withOther ? [row.other] : [])]),
  );
  return rows.some(row => row.account.endsWith(" *")) ? [...lines, "* active account"] : lines;
}
