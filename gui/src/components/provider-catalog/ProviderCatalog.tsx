/**
 * ProviderCatalog — the browse surface of the add-provider modal:
 * `ACP / SDK` | `Accounts` | `Free API` | `Paid API` | `Local` tabs over a single
 * searchable scroll list, and account login rows on the Accounts tab. Presentational:
 * presets/usage arrive via props; view state (tab, query) lives here; selection lifts up.
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import { Trans } from "../../i18n/provider";
import {
  bucketPresets,
  pinSponsors,
  noteNeedsReveal,
  matchesCatalogQuery,
  sortCatalogMatches,
  dropPresetsCoveredByAccounts,
  type CatalogPreset,
  type CatalogTier,
} from "./provider-presets";
import { type CatalogLoginHint } from "./login-hint-visibility";
import CatalogAccountRow from "./CatalogAccountRow";
import type { AccountLoginRow, AccountLoginStatus } from "./account-row-types";
import { ProviderIcon } from "../provider-workspace/ProviderRail";
import { isSubscriptionCliProvider, subscriptionCliWarning } from "../../provider-workspace/subscription-cli";

export type { AccountLoginRow, AccountLoginStatus };

export type { CatalogTier };

/** Final 5-tab order: ACP / SDK first, Accounts, Free API, Paid API, Local at the very end. */
const TIER_TABS = ["acp", "accounts", "free", "paid", "local"] as const;

const TIER_TAB_LABEL = {
  acp: "modal.tab.acp",
  accounts: "modal.tab.accounts",
  free: "modal.tab.freeApi",
  paid: "modal.tab.paidApi",
  local: "modal.tab.local",
} as const;

const ACP_NOTICE_DISMISSED_KEY = "ocx-acp-sdk-first-connect-notice-v1";
const EMPTY_USAGE_RANK: Record<string, number> = {};
const EMPTY_ACCOUNT_ROWS: AccountLoginRow[] = [];
const EMPTY_ACCOUNT_STATUS: Record<string, AccountLoginStatus> = {};
const EMPTY_EXISTING_NAMES: readonly string[] = [];
const EMPTY_EXISTING_PROVIDERS: Readonly<Record<string, { adapter: string }>> = {};

function readAcpNoticeDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(ACP_NOTICE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeAcpNoticeDismissed(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(ACP_NOTICE_DISMISSED_KEY, "1");
  } catch {
    // Private browsing / restricted storage: dismiss for this mount only.
  }
}

export default function ProviderCatalog({
  presets,
  existingNames = EMPTY_EXISTING_NAMES,
  existingProviders = EMPTY_EXISTING_PROVIDERS,
  usageRank = EMPTY_USAGE_RANK,
  presetsLoading = false,
  initialTier = "acp",
  query,
  onQueryChange,
  onSelectPreset,
  onSelectCustom,
  onShowNote,
  accountRows = EMPTY_ACCOUNT_ROWS,
  accountStatus = EMPTY_ACCOUNT_STATUS,
  busyProvider = null,
  loginHint = null,
  paste,
  onLogin,
  onCancelLogin,
  onLogout,
  onManage,
}: {
  presets: CatalogPreset[];
  /** Already-configured provider names in the active target, so ACP / SDK rows route Manage/Add appropriately. */
  existingNames?: readonly string[];
  /** Optional map of configured providers (enables matching custom-named ACP rows by adapter). */
  existingProviders?: Readonly<Record<string, { adapter: string }>>;
  usageRank?: Record<string, number>;
  presetsLoading?: boolean;
  initialTier?: CatalogTier;
  /**
   * The unified search text, owned by the modal. It lives up there because the
   * add-provider modal's Escape handler is on `window` and registers before this
   * component's would: Escape has to clear a non-empty query instead of closing the
   * dialog, and a child listener never gets the chance.
   */
  query: string;
  onQueryChange: (value: string) => void;
  onSelectPreset: (preset: CatalogPreset) => void;
  onSelectCustom: () => void;
  /** Open the full-note popup for a row whose note is clamped. Owned by the modal. */
  onShowNote?: (preset: CatalogPreset) => void;
  /** Accounts-tab login rows; empty (default) degrades to preset-only rendering. */
  accountRows?: AccountLoginRow[];
  accountStatus?: Record<string, AccountLoginStatus>;
  busyProvider?: string | null;
  /** Authorization URL / device code for the account-row login in flight. */
  loginHint?: CatalogLoginHint | null;
  /** Paste-a-redirect-or-code state, owned by the modal so the catalog stays presentational. */
  paste?: {
    value: string;
    busy: boolean;
    message: string;
    ok: boolean;
    onChange: (value: string) => void;
    onSubmit: (provider: string) => void;
  };
  onLogin?: (provider: string, addAccount?: boolean) => void;
  onCancelLogin?: (provider: string) => void;
  onLogout?: (provider: string) => void;
  /** Jump to the provider's Accounts surface in the workspace. */
  onManage?: (provider: string) => void;
}) {
  const t = useT();
  const [tier, setTier] = useState<CatalogTier>(initialTier);
  const [acpNoticeDismissed, setAcpNoticeDismissed] = useState<boolean>(readAcpNoticeDismissed);
  const [expandedAcpGuide, setExpandedAcpGuide] = useState<string | null>(null);
  const rowsId = useId();
  const groupId = (candidate: CatalogTier) => `${rowsId}-${candidate}`;
  const rowsRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const searching = query.trim().length > 0;
  const configuredIds = useMemo(() => new Set(existingNames), [existingNames]);
  const configuredByAdapter = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, row] of Object.entries(existingProviders)) {
      const adapter = row.adapter?.trim();
      if (adapter && !map.has(adapter)) map.set(adapter, id);
    }
    return map;
  }, [existingProviders]);

  const dismissAcpNotice = () => {
    setAcpNoticeDismissed(true);
    writeAcpNoticeDismissed();
    // Keep keyboard focus inside the modal rather than dropping it to <body> when the button unmounts.
    activeTabRef.current?.focus({ preventScroll: true });
  };

  /**
   * Entering or leaving search mode, and switching tabs, replaces the dataset entirely.
   * Restoring an old scroll offset onto a different list lands somewhere meaningless, so
   * the list goes back to the top instead.
   */
  useEffect(() => {
    if (rowsRef.current) rowsRef.current.scrollTop = 0;
  }, [tier, searching]);

  const catalog = useMemo(() => presets.filter(p => p.id !== "custom"), [presets]);

  /** Usage-ranked order only after usage arrives; until then keep stable label order
   * so a slow /api/usage (~5s cold) cannot flash a catalog resort. */
  const ranked = useMemo(() => {
    const hasUsage = Object.keys(usageRank).length > 0;
    return catalog.toSorted((a, b) => {
      if (hasUsage) {
        const ra = usageRank[a.id] ?? 0;
        const rb = usageRank[b.id] ?? 0;
        if (rb !== ra) return rb - ra;
      }
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);
    });
  }, [catalog, usageRank]);

  const buckets = useMemo(() => bucketPresets(pinSponsors(ranked)), [ranked]);

  const accountPresetsById = useMemo(
    () => new Map(buckets.accounts.map(p => [p.id, p])),
    [buckets.accounts],
  );

  /**
   * Search mode replaces browse mode rather than filtering inside it. While a query is
   * live the selected tab is frozen and every group is rendered, because a jump from
   * Free API to Accounts would not merely change which rows are listed - it changes the kind
   * of row, from a preset-select button to a login row with Log in and Add account
   * buttons. Clearing the query returns to the tab the user actually chose.
   *
   * Account rows also match their backing preset's label (e.g. "xAI Grok", "Anthropic Claude",
   * "experimental"), so a query that names the preset still surfaces the actionable login row
   * instead of dropping it and falling back to an uncovered preset button.
   */
  const accountMatches = useMemo(() => {
    if (!searching) return [...accountRows];
    const q = query.trim().toLowerCase();
    return accountRows.filter(row => {
      if (row.id === busyProvider) return true;
      if (row.label.toLowerCase().includes(q) || row.id.toLowerCase().includes(q)) return true;
      const preset = accountPresetsById.get(row.id);
      return preset ? matchesCatalogQuery(preset, query) : false;
    });
  }, [accountRows, accountPresetsById, query, searching, busyProvider]);

  /**
   * Account-tier presets that are NOT already represented by an `accountRows` login row
   * (such as the OAuth credential sibling `kimi-responses`, or OAuth presets when a caller
   * renders the catalog without `accountRows`). Always deduped against the full `accountRows`
   * set so a login-owned provider can never reappear as a raw preset during search.
   */
  const uncoveredAccountPresets = useMemo(() => {
    const uncovered = dropPresetsCoveredByAccounts(buckets.accounts, accountRows);
    if (!searching) return uncovered;
    return sortCatalogMatches(
      uncovered.filter(p => matchesCatalogQuery(p, query)),
      query,
    );
  }, [buckets.accounts, accountRows, searching, query]);

  const presetRowsByTier = useMemo(() => {
    const map = {} as Record<CatalogTier, CatalogPreset[]>;
    for (const candidate of TIER_TABS) {
      if (candidate === "accounts") {
        map.accounts = uncoveredAccountPresets;
      } else if (!searching) {
        map[candidate] = buckets[candidate];
      } else {
        map[candidate] = sortCatalogMatches(
          dropPresetsCoveredByAccounts(
            buckets[candidate].filter(p => matchesCatalogQuery(p, query)),
            accountRows,
          ),
          query,
        );
      }
    }
    return map;
  }, [buckets, uncoveredAccountPresets, searching, query, accountRows]);

  const counts = useMemo(() => {
    const out = {} as Record<CatalogTier, number>;
    for (const candidate of TIER_TABS) {
      out[candidate] = candidate === "accounts"
        ? accountMatches.length + uncoveredAccountPresets.length
        : presetRowsByTier[candidate].length;
    }
    return out;
  }, [accountMatches.length, uncoveredAccountPresets.length, presetRowsByTier]);

  const totalMatches = TIER_TABS.reduce((sum, candidate) => sum + (counts[candidate] ?? 0), 0);
  const matchedTiers = TIER_TABS.filter(candidate => (counts[candidate] ?? 0) > 0);

  /**
   * What is actually on screen right now. In browse mode that is one tab, and it is NOT
   * `totalMatches`: the accounts bucket is unfiltered while browsing, and an OpenAI login
   * row is almost always present, so keying the loading and empty states off the total
   * left a still-loading tab rendering a blank pane instead of saying it was loading.
   */
  const visibleCount = searching ? totalMatches : (counts[tier] ?? 0);

  /**
   * A chip scrolls its group into view; it does not change `tier`. Focus moves to the
   * heading so a keyboard user lands where they aimed - unless a login is in flight,
   * because that row owns the paste field the user may be typing into.
   */
  const jumpToGroup = (candidate: CatalogTier) => {
    const container = rowsRef.current;
    const heading = container?.querySelector<HTMLElement>(`[data-catalog-group="${candidate}"]`);
    if (!container || !heading) return;
    container.scrollTop = heading.offsetTop - container.offsetTop;
    if (!busyProvider) heading.focus({ preventScroll: true });
  };

  /** ArrowDown out of the input lands on the first result, never on a chip. */
  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "ArrowDown") return;
    const first = rowsRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href]");
    if (!first) return;
    e.preventDefault();
    first.focus();
  };

  const groupHeading = (candidate: CatalogTier, count: number) => (
    <h4
      id={groupId(candidate)}
      data-catalog-group={candidate}
      className="provider-catalog-group-head"
      tabIndex={-1}
    >
      <span>{t(TIER_TAB_LABEL[candidate])}</span>
      <span className="provider-catalog-group-count">{count}</span>
    </h4>
  );

  const badges = (p: CatalogPreset) => {
    // A subscription CLI row is keyless because the CLI owns the account, not because it is
    // free: it gets its own badge, and neither the Free nor the API-key badge.
    const subscriptionCli = isSubscriptionCliProvider(p);
    const auth = subscriptionCli ? <span className="badge badge-amber">{t("modal.badge.subscriptionCli")}</span>
      : p.codexAccountMode === "direct" ? <span className="badge badge-green">{t("modal.badge.direct")}</span>
      : p.codexAccountMode === "pool" ? <span className="badge badge-accent">{t("modal.badge.pool")}</span>
      : p.auth === "oauth" ? <span className="badge badge-accent">{t("modal.badge.oauth")}</span>
      : p.auth === "forward" ? <span className="badge badge-green">{t("modal.badge.codexLogin")}</span>
      : p.auth === "local" ? <span className="badge badge-amber">{t("modal.badge.local")}</span>
      : p.keyOptional ? null // keyless free: the Free badge alone says it all
      : <span className="badge badge-muted">{t("modal.badge.apiKey")}</span>;
    // Free pricing is orthogonal to auth: NVIDIA (freeTier + key required) shows BOTH
    // the Free badge and the API-key badge — free pricing never hides a key requirement.
    const free = (p.freeTier || p.keyOptional) && p.auth === "key" && !subscriptionCli
      ? <span className="badge badge-green">{t("modal.badge.free")}</span>
      : null;
    const sponsor = p.sponsor
      ? <span className="badge badge-accent provider-catalog-sponsor" title={p.sponsorUrl}>{t("modal.badge.sponsor")}</span>
      : null;
    const anthropicCredit = p.id === "anthropic-apikey"
      ? (
        <span
          className="badge badge-green provider-catalog-credit-badge"
          title={t("modal.anthropicMonthlyCreditHint")}
        >
          {t("modal.anthropicMonthlyCreditBadge")}
        </span>
      )
      : null;
    return <>{sponsor}{anthropicCredit}{free}{auth}</>;
  };

  const renderPresetRow = (p: CatalogPreset, groupTier: CatalogTier) => {
    const isAcpRow = groupTier === "acp";
    const configuredId = configuredIds.has(p.id)
      ? p.id
      : configuredByAdapter.get(p.adapter);
    const cliInfo = isAcpRow ? subscriptionCliWarning(p) : undefined;
    const isAgyMultiAccount = p.adapter === "agy-acp";
    const guideOpen = isAcpRow && expandedAcpGuide === p.id;
    return (
      <div key={p.id} className="provider-catalog-row-wrap">
        {isAcpRow ? (
          // First-class ACP / SDK rows carry explicit Manage and + Add account controls
          // on their own action strip below the header so labels never clip or overlap on
          // narrow viewports, and the outer container is a <div> (never nested buttons).
          <div className="list-row provider-catalog-acp-row" data-acp-provider={p.id}>
            <div className="provider-catalog-acp-head">
              <ProviderIcon name={p.id} adapter={p.adapter} cls="provider-icon provider-icon-sm" />
              <div className="provider-catalog-acp-info">
                <div className="title">{p.label}</div>
                <div className="sub"><code className="chip">{p.adapter}</code>{p.note ? ` · ${p.note}` : ""}</div>
              </div>
              <div className="provider-catalog-badges">{badges(p)}</div>
            </div>
            <div className="provider-catalog-acp-actions">
              <button
                type="button"
                className="btn btn-ghost"
                aria-label={t("modal.acpManageAria", { label: p.label })}
                onClick={() => (configuredId && onManage ? onManage(configuredId) : onSelectPreset(p))}
              >
                {t("modal.accountManage")}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                aria-label={t("modal.acpAddAccountAria", { label: p.label })}
                aria-expanded={configuredId && !isAgyMultiAccount && cliInfo ? guideOpen : undefined}
                onClick={() => {
                  if (!configuredId) {
                    onSelectPreset(p);
                    return;
                  }
                  if (isAgyMultiAccount && onLogin) {
                    onLogin(configuredId, true);
                    return;
                  }
                  if (cliInfo) {
                    setExpandedAcpGuide(current => (current === p.id ? null : p.id));
                    return;
                  }
                  if (onManage) onManage(configuredId);
                  else onSelectPreset(p);
                }}
              >
                {t("modal.acpAddAccount")}
              </button>
            </div>
            {guideOpen && cliInfo && (
              <div role="note" data-acp-login-guide={p.id} className="provider-catalog-acp-guide">
                <Trans k="modal.acpCliSignInGuide" cmd={cliInfo.loginCmd} vars={{ cli: cliInfo.cliName }} />
              </div>
            )}
          </div>
        ) : (
          // The reveal control is a SIBLING of the row button, never a child of it: the row
          // is already a <button>, and a button inside a button is invalid HTML that the
          // parser may hoist out of the row -- at which point `stopPropagation` never runs.
          <button type="button" className="list-row provider-catalog-preset-row" onClick={() => onSelectPreset(p)}>
            <ProviderIcon name={p.id} adapter={p.adapter} cls="provider-icon provider-icon-sm" />
            <div className="provider-catalog-preset-info">
              <div className="title">{p.label}</div>
              <div className="sub"><code className="chip">{p.adapter}</code>{p.note ? ` · ${p.note}` : ""}</div>
            </div>
            <div className="provider-catalog-badges">{badges(p)}</div>
            {p.id === "anthropic-apikey" && (
              <div className="provider-catalog-credit-hint">{t("modal.anthropicMonthlyCreditHint")}</div>
            )}
          </button>
        )}
        {onShowNote && noteNeedsReveal(p.note) && (
          <button
            type="button"
            className="link-btn provider-catalog-note-more"
            onClick={() => onShowNote(p)}
          >
            {t("modal.noteMore")}
          </button>
        )}
      </div>
    );
  };

  const visibleTiers: readonly CatalogTier[] = searching ? TIER_TABS : [tier];

  return (
    <div className="provider-catalog">
      {/* Search first, then the filters it overrides. It reaches every tab, so putting it
          under one tab's header would say the opposite of what it does. */}
      <input
        className="input provider-catalog-search"
        type="search"
        value={query}
        onChange={e => onQueryChange(e.target.value)}
        onKeyDown={onSearchKeyDown}
        placeholder={t("modal.search")}
        aria-label={t("modal.search")}
      />

      {searching ? (
        // Not a tablist any more: the panel below is showing every group, so a `tab` with
        // `aria-selected` would announce "Free API, selected" over a Paid API row. These are
        // jump chips with counts, and a chip with no matches is disabled rather than hidden
        // so the strip does not reflow under the pointer on every keystroke.
        <div className="provider-catalog-tabs provider-catalog-tabs--chips">
          {TIER_TABS.map(candidate => (
            <button type="button"
              key={candidate}
              className="provider-catalog-tab provider-catalog-chip"
              disabled={(counts[candidate] ?? 0) === 0}
              {...((counts[candidate] ?? 0) > 0 ? { "aria-controls": groupId(candidate) } : {})}
              onClick={() => jumpToGroup(candidate)}
            >
              {t(TIER_TAB_LABEL[candidate])}
              <span className="provider-catalog-chip-count">{counts[candidate] ?? 0}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="provider-catalog-tabs" role="tablist">
          {TIER_TABS.map(candidate => (
            <button type="button"
              key={candidate}
              ref={tier === candidate ? activeTabRef : undefined}
              role="tab"
              aria-selected={tier === candidate}
              aria-controls={rowsId}
              className={`provider-catalog-tab${tier === candidate ? " active" : ""}`}
              onClick={() => setTier(candidate)}
            >
              {t(TIER_TAB_LABEL[candidate])}
            </button>
          ))}
        </div>
      )}

      {!searching && tier === "acp" && !acpNoticeDismissed && (
        <div role="note" data-acp-first-connect-notice="" className="provider-catalog-acp-notice">
          <div className="provider-catalog-acp-notice-copy">
            <strong>{t("modal.acpNoticeTitle")}</strong>
            <p>{t("modal.acpNoticeBody")}</p>
          </div>
          <button
            type="button"
            className="btn btn-ghost provider-catalog-acp-notice-dismiss"
            onClick={dismissAcpNotice}
          >
            {t("modal.acpNoticeDismiss")}
          </button>
        </div>
      )}

      {!searching && tier === "accounts" && (
        <div className="provider-catalog-accounts-hint muted text-label">
          {t("modal.accountsHint")}
        </div>
      )}

      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {searching
          ? (totalMatches === 0
            ? t("modal.noMatch")
            : t("modal.searchResults", {
              count: totalMatches,
              tiers: matchedTiers.map(candidate => t(TIER_TAB_LABEL[candidate])).join(", "),
            }))
          : ""}
      </div>

      <div className="provider-catalog-rows" id={rowsId} ref={rowsRef}>
        {presetsLoading && visibleCount === 0 && (
          <div className="muted text-control provider-catalog-empty">{t("modal.catalogLoading")}</div>
        )}
        {visibleTiers.map(candidate => {
          const count = counts[candidate] ?? 0;
          if (count === 0) return null;
          if (candidate === "accounts") {
            return (
              <Fragment key="accounts">
                {searching && groupHeading("accounts", count)}
                {accountMatches.map(row => (
                  <CatalogAccountRow
                    key={row.id}
                    row={row}
                    status={accountStatus[row.id]}
                    busyProvider={busyProvider}
                    loginHint={loginHint}
                    {...(paste ? { paste } : {})}
                    {...(onLogin ? { onLogin } : {})}
                    {...(onCancelLogin ? { onCancelLogin } : {})}
                    {...(onLogout ? { onLogout } : {})}
                    {...(onManage ? { onManage } : {})}
                  />
                ))}
                {uncoveredAccountPresets.map(p => renderPresetRow(p, "accounts"))}
              </Fragment>
            );
          }
          return (
            <Fragment key={candidate}>
              {searching && groupHeading(candidate, count)}
              {presetRowsByTier[candidate].map(p => renderPresetRow(p, candidate))}
            </Fragment>
          );
        })}
        {!presetsLoading && visibleCount === 0 && (
          <div className="muted text-control provider-catalog-empty">{t("modal.noMatch")}</div>
        )}
      </div>

      <div className="provider-catalog-footer">
        <div style={{ flex: 1 }} />
        {/* Browse copy. "Not listed?" is the escape hatch at the end of a list you read,
            not a search result, so it stays out of the way while a query is live. */}
        {!searching && tier !== "accounts" && (
          <button type="button" className="link-btn" onClick={onSelectCustom}>{t("modal.notListed")}</button>
        )}
      </div>
    </div>
  );
}
