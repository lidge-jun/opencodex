/**
 * QuotaSummaryBar — always-visible provider quota strip above every page.
 *
 * Self-contained on purpose: App mounts it with one line, and it owns its own read of
 * `/api/provider-quotas` (the same endpoint and 60s cadence Combos uses). It never forces
 * `?refresh=1`, so it adds no upstream quota probes beyond the server's own TTL.
 *
 * The strip is one row at every width. When the chips do not fit, the row scrolls sideways and
 * « / » buttons page it. Each chip is a link to that provider's Accounts tab
 * (`#providers?provider=<name>&tab=accounts`); hovering or keyboard-focusing it shows the
 * per-window detail, and on touch the first tap shows the detail and the second one navigates.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { useDataSurface } from "../../data-surface";
import { formatMuseResetCountdown, museObservationResetAt, withoutExpiredMuseObservation } from "../../muse-limit-observation";
import { useI18n, type Locale, type TFn } from "../../i18n/shared";
import { formatProviderDisplayName } from "../../provider-icons";
import { parsePassiveQuotaRows, passiveDimensionKeys, type PassiveQuotaRow, type PassiveQuotaWindow } from "../../passive-quota-summary";
import { freshQuotaReportsFromResponse, type ProviderQuotaReportView } from "../../provider-workspace/report";
import { openProviderAccounts, providerAccountsHash } from "../../protocol-deep-links";
import {
  buildQuotaSummary,
  formatQuotaPercent,
  isActiveExhaustedFamilyWindow,
  isActiveFullStandardWindow,
  isSummaryPoolWindow,
  type QuotaSummaryRow,
  type QuotaSummarySeverity,
  type QuotaSummaryWindow,
} from "../../quota-summary";
import { bcp47ForLocale, formatResetClockTime, isModelQuotaWindow, isQuotaPercentExhausted } from "../../quota/unified-model";
import { useQuotaClock, useQuotaPollingCadence } from "../../quota/use-quota-clock";
import { QuotaStatusPill } from "../quota/QuotaStatusPill";
import { formatObservedAge, formatResetFuture } from "../QuotaBars";
import { publishStickyTop } from "./sticky-top";
import "./quota-summary-bar.css";

interface QuotaSummaryData {
  fetchedAt: number;
  reports: Record<string, ProviderQuotaReportView>;
  passive: PassiveQuotaRow[];
}

const POLL_FLOOR_SECONDS = 60;
/** Gap between the chip and its fixed-position popover, and the popover's viewport margin. */
const POPOVER_GAP = 7;
const VIEWPORT_MARGIN = 8;
/** A « / » press pages the strip by this share of its visible width. */
const PAGE_FRACTION = 0.8;

function windowLabel(window: QuotaSummaryWindow, t: TFn): string {
  if (window.labelKey) return t(window.labelKey);
  const label = window.displayLabel ?? window.label ?? window.id;
  return isModelQuotaWindow(window) ? `${t("pws.col.model")} · ${label}` : label;
}

function shortWindowChipLabel(window: QuotaSummaryWindow, t: TFn): string {
  return windowLabel(window, t).split(" (")[0]!;
}

function perWindowLabel(window: QuotaSummaryWindow, t: TFn): string {
  if (window.labelKey === "quota.fiveHourLimit") return t("hardLockBanner.short");
  if (window.labelKey === "quota.weeklyLimit") return t("hardLockBanner.weekly");
  if (window.labelKey === "quota.monthlyLimit") return t("hardLockBanner.monthly");
  return windowLabel(window, t);
}

function activeFullSummaryWindow(row: QuotaSummaryRow, now: number): QuotaSummaryWindow | undefined {
  if (row.passive || row.headline.labelKey === "quotaSummary.creditsUnavailable") return undefined;
  if (isActiveFullStandardWindow(row.headline, now)) return row.headline;
  return row.windows.find(window => isActiveFullStandardWindow(window, now));
}

function severityText(severity: QuotaSummarySeverity, t: TFn): string {
  if (severity === "critical") return t("quotaSummary.critical");
  if (severity === "warn") return t("quotaSummary.warn");
  return "";
}

function formatExhaustedResetTime(resetAt: number, locale: Locale, now: number): string {
  const clock = formatResetClockTime(resetAt, locale);
  if (resetAt - now <= 24 * 3_600_000) return clock;
  const date = new Date(resetAt);
  const nowDate = new Date(now);
  const includeYear = date.getFullYear() !== nowDate.getFullYear();
  try {
    const dateStr = new Intl.DateTimeFormat(bcp47ForLocale(locale), {
      day: "numeric",
      month: "short",
      ...(includeYear ? { year: "numeric" as const } : {}),
    }).format(date);
    return `${dateStr}, ${clock}`;
  } catch {
    return clock;
  }
}

function fullWindowBadgeText(window: QuotaSummaryWindow, t: TFn, locale: Locale, now: number): string {
  const name = perWindowLabel(window, t);
  if (window.resetAt !== undefined && window.resetAt > now) {
    return t("quotaSummary.windowFullReset", {
      window: name,
      reset: t("hardLockBanner.reset", { time: formatExhaustedResetTime(window.resetAt, locale, now) }),
    });
  }
  return t("quotaSummary.windowFull", { window: name });
}

function multiFamilyExhaustedBadgeText(row: QuotaSummaryRow, t: TFn, locale: Locale, now: number): string {
  if (!row.multiFamily || row.passive) return "";
  const exhausted = (row.chipWindows ?? row.windows).filter(window => isActiveExhaustedFamilyWindow(window, now));
  if (exhausted.length === 0) return "";
  if (exhausted.length > 1) {
    return t("quotaSummary.familiesExhausted", { count: exhausted.length });
  }
  const target = exhausted[0]!;
  const family = shortWindowChipLabel(target, t);
  if (target.resetAt !== undefined && target.resetAt > now) {
    return t("quotaSummary.familyExhaustedReset", {
      family,
      reset: t("hardLockBanner.reset", { time: formatExhaustedResetTime(target.resetAt, locale, now) }),
    });
  }
  return t("quotaSummary.familyExhausted", { family });
}

function passiveLabel(window: PassiveQuotaWindow, t: TFn): string {
  const dimension = t(passiveDimensionKeys[window.dimension]);
  return window.window ? `${dimension} · ${t(window.window === "minute" ? "quotaSummary.perMinute" : window.window === "day" ? "quotaSummary.perDay" : "quotaSummary.perMonth")}` : dimension;
}

function passiveCounts(window: PassiveQuotaWindow, t: TFn, locale: Locale): string {
  const { format } = new Intl.NumberFormat(locale);
  if (window.remaining !== undefined && window.limit !== undefined) {
    return `${format(window.remaining)} / ${format(window.limit)}`;
  }
  if (window.remaining !== undefined) return t("quotaSummary.remainingOnly", { count: format(window.remaining) });
  if (window.limit !== undefined) return t("quotaSummary.limitOnly", { count: format(window.limit) });
  return "";
}

function isPassiveStale(window: PassiveQuotaWindow, now: number): boolean {
  return window.stale || (window.resetAt !== undefined && window.resetAt <= now);
}

/** Keyboard focus shows the detail; a mouse click that happens to focus the link does not. */
function isKeyboardFocus(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * The list scrolls horizontally, and an `overflow-x: auto` box clips an absolutely positioned
 * child in both axes, so the popover is `position: fixed` and placed from the chip's rect. Any
 * scroll (the list's own, or the page's on mobile where the bar is not sticky) and any resize
 * re-place it so it stays attached to its chip. The mobile stylesheet keeps its own horizontal
 * inset and only reads the vertical coordinate.
 */
function usePopoverPlacement(open: boolean, anchorRef: RefObject<HTMLElement | null>, popoverRef: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = anchorRef.current;
      const popover = popoverRef.current;
      if (!anchor || !popover) return;
      const rect = anchor.getBoundingClientRect();
      const width = popover.offsetWidth;
      // clientWidth, not innerWidth: a classic vertical scrollbar would otherwise cover the edge.
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
      const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
      // Unitless: the stylesheet multiplies by 1px.
      popover.style.setProperty("--qs-pop-top", String(Math.round(rect.bottom + POPOVER_GAP)));
      popover.style.setProperty("--qs-pop-left", String(Math.round(left)));
      // Share the measured gap with the hover bridge, including fractional-pixel rounding.
      popover.style.setProperty("--qs-pop-gap", String(Math.round(rect.bottom + POPOVER_GAP) - rect.bottom));
      // Cover the visible chip as well as the popover, including mobile's CSS horizontal inset.
      const placed = popover.getBoundingClientRect();
      popover.style.setProperty("--qs-bridge-left", String(Math.min(0, Math.max(0, rect.left) - placed.left)));
      popover.style.setProperty("--qs-bridge-right", String(Math.min(0, placed.right - Math.min(viewportWidth, rect.right))));
    };
    place();
    window.addEventListener("scroll", place, { capture: true, passive: true });
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
    };
  }, [open, anchorRef, popoverRef]);
}

function QuotaSummaryItem({ row, t, locale, now, parentClock }: { row: QuotaSummaryRow; t: TFn; locale: Locale; now?: number; parentClock?: number }) {
  const hasMuseCountdown = !row.passive && row.provider === "meta-muse" && row.headline.resetAt !== undefined;
  const resetAtCandidates = [
    ...(row.passive?.windows.flatMap(item => item.resetAt !== undefined ? [item.resetAt] : []) ?? []),
    ...row.windows.flatMap(window =>
      isSummaryPoolWindow(window, row.multiFamily === true) && isQuotaPercentExhausted(window.percent) && window.resetAt !== undefined
        ? [window.resetAt]
        : []),
  ];
  const clock = useQuotaClock({
    tickMs: hasMuseCountdown ? 1000 : 60_000,
    enabled: now === undefined && (Boolean(row.passive) || hasMuseCountdown || resetAtCandidates.length > 0),
    resetAtCandidates,
    overrideNow: now,
  });
  const effectiveNow = now ?? Math.max(clock, parentClock ?? 0);
  const currentTime = Math.max(effectiveNow, row.passive ? row.updatedAt ?? 0 : 0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  /** Touch has no hover: the first tap opens the detail here, the second one navigates. */
  const [tapped, setTapped] = useState(false);
  /**
   * After a click the pointer still rests on the chip; keep the detail closed until the pointer
   * leaves or the keyboard focuses the chip afresh. Blur alone must not lift it, or moving focus
   * away would reopen the detail under a pointer that never moved.
   */
  const [suppressed, setSuppressed] = useState(false);
  const rootRef = useRef<HTMLLIElement>(null);
  const chipRef = useRef<HTMLAnchorElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerTypeRef = useRef<string>("");
  const popoverId = useId();
  const open = !suppressed && (hovered || focused || tapped);

  const close = useCallback(() => {
    setHovered(false);
    setFocused(false);
    setTapped(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setTapped(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const returnFocus = popoverRef.current?.contains(document.activeElement);
        close();
        if (returnFocus) {
          chipRef.current?.focus();
          setSuppressed(true);
        }
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  usePopoverPlacement(open, chipRef, popoverRef);

  const onPointerEnter = (event: ReactPointerEvent) => {
    if (event.pointerType !== "touch") setHovered(true);
  };
  const onPointerLeave = (event: ReactPointerEvent) => {
    if (event.pointerType !== "touch") setHovered(false);
    setSuppressed(false);
  };
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // Modified and middle clicks keep the browser's own link behavior (new tab/window).
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    // Read once and forget, so a later keyboard Enter is never mistaken for a tap.
    const viaTouch = pointerTypeRef.current === "touch";
    pointerTypeRef.current = "";
    if (viaTouch && !open) {
      setTapped(true);
      return;
    }
    close();
    // Only a resting mouse pointer needs the detail held shut; a finger has already lifted, and
    // suppressing there would leave nothing to lift it, making the chip inert to later taps.
    if (!viaTouch) setSuppressed(true);
    openProviderAccounts(row.provider);
  };

  const { headline } = row;
  const fullWindow = activeFullSummaryWindow(row, currentTime);
  const multiFamilyWarning = !fullWindow ? multiFamilyExhaustedBadgeText(row, t, locale, currentTime) : "";
  const warning = fullWindow
    ? fullWindowBadgeText(fullWindow, t, locale, currentTime)
    : (multiFamilyWarning || severityText(row.severity, t));
  const pillStatus = (row.tier === "exhausted" || Boolean(fullWindow) || Boolean(multiFamilyWarning))
    ? "exhausted"
    : row.severity;
  const chipWindows = row.chipWindows ?? row.windows;
  return (
    <li
      ref={rootRef}
      className={`quota-summary-item quota-summary-item--${row.severity}`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={event => {
        if (!isKeyboardFocus(event.target)) return;
        setSuppressed(false);
        setFocused(true);
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <a
        ref={chipRef}
        href={`#${providerAccountsHash(row.provider)}`}
        className={`quota-summary-chip${open ? " quota-summary-chip--open" : ""}`}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open ? `${popoverId}-table` : undefined}
        onPointerDown={event => { pointerTypeRef.current = event.pointerType; }}
        onClick={onClick}
      >
        <span className="quota-summary-name">{row.label}</span>
        {headline.labelKey === "quotaSummary.creditsUnavailable" && (
          <span className="quota-summary-name">{t("quotaSummary.creditsUnavailable")}</span>
        )}
        {row.passive ? row.passive.windows.map(window => {
          const paired = window.remaining !== undefined && window.limit !== undefined;
          const title = paired ? t("quotaSummary.remainingLimit") : undefined;
          return (
            <span key={`${window.dimension}:${window.window ?? ""}`} className="quota-summary-pct" title={title}>
              {passiveLabel(window, t)}: {passiveCounts(window, t, locale)}
              {isPassiveStale(window, currentTime) ? ` · ${t("startup.stale")}` : ""}
              {title && <span className="sr-only">{title}</span>}
            </span>
          );
        }) : row.showAllWindows ? chipWindows.map(window => (
          <span key={window.id} className={`quota-summary-pct quota-summary-pct--${window.severity}`} title={windowLabel(window, t)}>
            {shortWindowChipLabel(window, t)}: {formatQuotaPercent(window.percent)}
          </span>
        )) : (
          <span className="quota-summary-pct" title={windowLabel(headline, t)}>
            {headline.unknownBudget === true ? t("cws.quota.unknown") : formatQuotaPercent(headline.percent)}
          </span>
        )}
        {!row.passive && !row.showAllWindows && fullWindow && (
          <span className="quota-summary-pct">{t("quotaSummary.windowFullChip", { window: perWindowLabel(fullWindow, t) })}</span>
        )}
        {row.provider === "meta-muse" && headline.resetAt !== undefined && (
          <span className="quota-summary-name" title={formatResetFuture(headline.resetAt, t, locale)}>
            {formatMuseResetCountdown(headline.resetAt, clock)}
          </span>
        )}
        {warning && <span className="quota-summary-flag" aria-hidden="true">!</span>}
        {warning && <span className="sr-only">{warning}</span>}
        <span className="sr-only">{t("quotaSummary.openAccounts")}</span>
      </a>
      {open && (
        <div ref={popoverRef} id={popoverId} className="quota-summary-popover" role="group" aria-label={row.label}>
          <div className="quota-summary-popover-head">
            <strong>{row.label}</strong>
            {warning && (
              <QuotaStatusPill
                status={pillStatus}
                text={warning}
                className={`quota-summary-badge quota-summary-badge--${row.severity}`}
              />
            )}
          </div>
          <table id={`${popoverId}-table`} className={`quota-summary-table${row.passive ? " quota-summary-table--passive" : ""}`}>
            <tbody>
              {row.passive ? row.passive.windows.map(window => (
                <tr key={`${window.dimension}:${window.window ?? ""}`}>
                  <th scope="row">{passiveLabel(window, t)}</th>
                  <td className="quota-summary-row-pct">{passiveCounts(window, t, locale)}</td>
                  <td className="quota-summary-row-reset">
                    {window.resetAt !== undefined && (
                      <>{t("quota.resetsAt", { when: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(window.resetAt) })}<br /></>
                    )}
                    {formatObservedAge(window.observedAt, t, currentTime) ? t("quota.observedAgo", { age: formatObservedAge(window.observedAt, t, currentTime)! }) : t("quotaSummary.observedAt", { time: formatResetClockTime(window.observedAt, locale) })}
                    {isPassiveStale(window, currentTime) ? ` · ${t("startup.stale")}` : ""}
                  </td>
                </tr>
              )) : row.windows.map(window => (
                <tr key={window.id} className={`quota-summary-row--${window.severity}`} data-quota-tier={window.tier}>
                  <th scope="row">{windowLabel(window, t)}</th>
                  <td className="quota-summary-row-pct">
                    {window.unknownBudget === true ? t("cws.quota.unknown") : formatQuotaPercent(window.percent)}
                  </td>
                  <td className="quota-summary-row-reset">
                    {window.resetAt !== undefined ? formatResetFuture(window.resetAt, t, locale) : "-"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="quota-summary-popover-foot">
            {!row.passive && row.updatedAt !== undefined && (
              <span>{t(row.observed ? "quotaSummary.observedAt" : "quotaSummary.dataAt", { time: formatResetClockTime(row.updatedAt, locale) })}</span>
            )}
            <a
              href={`#${providerAccountsHash(row.provider)}`}
              className="quota-summary-popover-link"
              onPointerDown={event => { pointerTypeRef.current = event.pointerType; }}
              onClick={onClick}
            >
              {t("quotaSummary.openAccounts")}
            </a>
          </div>
        </div>
      )}
    </li>
  );
}

interface ScrollEdges {
  overflow: boolean;
  atStart: boolean;
  atEnd: boolean;
}

const NO_OVERFLOW: ScrollEdges = { overflow: false, atStart: true, atEnd: true };

/**
 * The provider chips on one scrolling row with « / » paging. Exported for tests; the bar
 * supplies the rows it derived from `/api/provider-quotas`.
 */
export function QuotaSummaryChips({ rows, t, locale, now, clock }: { rows: QuotaSummaryRow[]; t: TFn; locale: Locale; now?: number; clock?: number }) {
  const listRef = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState<ScrollEdges>(NO_OVERFLOW);

  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const max = list.scrollWidth - list.clientWidth;
    const next: ScrollEdges = max > 1
      ? { overflow: true, atStart: list.scrollLeft <= 1, atEnd: list.scrollLeft >= max - 1 }
      : NO_OVERFLOW;
    setEdges(previous => (
      previous.overflow === next.overflow && previous.atStart === next.atStart && previous.atEnd === next.atEnd
        ? previous
        : next
    ));
  }, []);

  // Chips can widen without the list box changing size (a new provider, a longer percent, a late
  // web font), so the observer watches every chip as well as the list, and the row signature
  // re-measures on the next frame for chips that arrive with the new rows.
  const rowsKey = rows.map(row => {
    const summary = row.showAllWindows
      ? (row.chipWindows ?? row.windows).map(window => `${window.id}=${formatQuotaPercent(window.percent)}`).join(",")
      : formatQuotaPercent(row.headline.percent);
    return `${row.provider}:${row.label}:${summary}:${row.severity}`;
  }).join("|");
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const frame = requestAnimationFrame(measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure());
    observer?.observe(list);
    for (const chip of Array.from(list.children)) observer?.observe(chip);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [measure, rowsKey]);

  const page = (direction: -1 | 1) => {
    const list = listRef.current;
    if (!list) return;
    // Read the live metrics: the stored edges can lag a layout change the observers missed.
    const max = list.scrollWidth - list.clientWidth;
    if (direction < 0 ? list.scrollLeft <= 1 : list.scrollLeft >= max - 1) {
      measure();
      return;
    }
    const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    list.scrollBy({ left: direction * Math.max(list.clientWidth * PAGE_FRACTION, 80), behavior: reduceMotion ? "auto" : "smooth" });
  };

  // aria-disabled, not disabled: a focused button that becomes disabled drops focus to <body>,
  // so paging to the end with the keyboard would restart Tab order at the top of the page.
  return (
    <div className={`quota-summary-scroller${edges.overflow ? " quota-summary-scroller--overflow" : ""}`}>
      {edges.overflow && (
        <button
          type="button"
          className="quota-summary-scroll quota-summary-scroll--prev"
          aria-label={t("quotaSummary.scrollPrev")}
          title={t("quotaSummary.scrollPrev")}
          aria-disabled={edges.atStart}
          onClick={() => page(-1)}
        >
          <span aria-hidden="true">«</span>
        </button>
      )}
      <ul ref={listRef} className="quota-summary-list" onScroll={measure}>
        {rows.map(row => <QuotaSummaryItem key={row.passive ? JSON.stringify([row.provider, row.passive.keyId, row.passive.model]) : row.provider} row={row} t={t} locale={locale} now={now} parentClock={clock} />)}
      </ul>
      {edges.overflow && (
        <button
          type="button"
          className="quota-summary-scroll quota-summary-scroll--next"
          aria-label={t("quotaSummary.scrollNext")}
          title={t("quotaSummary.scrollNext")}
          aria-disabled={edges.atEnd}
          onClick={() => page(1)}
        >
          <span aria-hidden="true">»</span>
        </button>
      )}
    </div>
  );
}

export default function QuotaSummaryBar({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const pollMs = useQuotaPollingCadence({ floorSeconds: POLL_FLOOR_SECONDS });
  const load = useCallback(async (signal: AbortSignal): Promise<QuotaSummaryData> => {
    const response = await fetch(`${apiBase}/api/provider-quotas`, { signal });
    if (!response.ok) throw new Error("quota summary load failed");
    const body = await response.json() as { reports?: unknown; passiveKeyLimits?: unknown } | null;
    // Server-side `muse-observation.ts` now projects Meta Muse 429 observations directly on
    // `/api/provider-quotas` and `/api/unified-quotas`; no browser `/api/logs` scraping needed.
    const reports = freshQuotaReportsFromResponse(body?.reports);
    return { fetchedAt: Date.now(), reports, passive: parsePassiveQuotaRows(body?.passiveKeyLimits) };
  }, [apiBase]);
  const resource = useDataSurface<QuotaSummaryData>(
    `ocx.quota-summary.provider-quotas.v1:${apiBase}`,
    [apiBase],
    load,
    { isEmpty: data => Object.keys(data.reports).length === 0 && (data.passive?.length ?? 0) === 0, pollMs, pauseWhenHidden: true },
  );

  const data = resource.data;
  // Re-render when an observed Muse window or any active full standard window resets so headline,
  // severity, and full-window labels update together without waiting for a poll.
  const [clock, setClock] = useState(Date.now);
  const reports = data ? withoutExpiredMuseObservation(data.reports, clock) : null;
  const rows = reports ? buildQuotaSummary(reports, provider => formatProviderDisplayName(provider, t), clock) : [];
  const observedResetAt = data ? museObservationResetAt(data.reports) : undefined;
  const resetCandidates: number[] = [];
  if (observedResetAt !== undefined && observedResetAt > clock) resetCandidates.push(observedResetAt);
  for (const row of rows) {
    for (const window of row.windows) {
      const needsResetWake = isActiveFullStandardWindow(window, clock)
        || (row.multiFamily === true && isSummaryPoolWindow(window, true));
      if (needsResetWake && window.resetAt !== undefined && window.resetAt > clock) {
        resetCandidates.push(window.resetAt);
      }
    }
  }
  const nextResetAt = resetCandidates.length > 0 ? Math.min(...resetCandidates) : undefined;
  useEffect(() => {
    if (nextResetAt === undefined) return;
    let timer: number | undefined;
    const arm = () => {
      const remaining = nextResetAt - Date.now();
      if (remaining <= 0) {
        setClock(Date.now());
        return;
      }
      timer = window.setTimeout(arm, Math.min(2_147_483_647, remaining));
    };
    arm();
    return () => { if (timer !== undefined) window.clearTimeout(timer); };
  }, [nextResetAt]);
  if (!data) return null;
  for (const passive of data.passive ?? []) {
    rows.push({ provider: passive.provider, label: `${formatProviderDisplayName(passive.provider, t)} · ${t("quotaSummary.account", { n: passive.account })} · ${passive.model}`,
      headline: { id: "passive", severity: "normal", tier: "normal" }, windows: [], updatedAt: data.fetchedAt, observed: true, severity: "normal", tier: "normal", passive });
  }
  if (rows.length === 0) return null;
  const stale = !resource.lastAttemptOk;

  return (
    <section className="quota-summary-bar" aria-label={t("quotaSummary.aria")} ref={publishStickyTop}>
      <QuotaSummaryChips rows={rows} t={t} locale={locale} clock={clock} />
      <span
        className={`quota-summary-updated${stale ? " quota-summary-updated--stale" : ""}`}
        title={stale ? t("quotaSummary.refreshFailed") : undefined}
      >
        {t("quotaSummary.updated", { time: formatResetClockTime(data.fetchedAt, locale) })}
      </span>
      {/*
        Always mounted so the announcement survives the transition: an element that is
        inserted already carrying its text is not reliably read out, so the failure and
        the recovery would otherwise both go unannounced. Only this span is a live
        region — the timestamp beside it changes every 60s and would not stop talking.
      */}
      <span className="sr-only" role="status" aria-live="polite">
        {stale ? t("quotaSummary.refreshFailed") : ""}
      </span>
    </section>
  );
}
