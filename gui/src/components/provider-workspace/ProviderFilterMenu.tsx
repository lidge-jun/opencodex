import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "../../i18n/translation-context";
import { IconFilter } from "../../icons";
import type { ProviderSortMode } from "../../provider-workspace/catalog";
import type { PricingFilter, StatusFilter, TypeFilter } from "./types";

const SORT_DEFS: { id: ProviderSortMode; labelKey: "pws.sort.az" | "pws.sort.za" | "pws.sort.freePaid" | "pws.sort.paidFree" | "pws.sort.accountsFirst" }[] = [
  { id: "az", labelKey: "pws.sort.az" },
  { id: "za", labelKey: "pws.sort.za" },
  { id: "free-paid", labelKey: "pws.sort.freePaid" },
  { id: "paid-free", labelKey: "pws.sort.paidFree" },
  { id: "accounts-first", labelKey: "pws.sort.accountsFirst" },
];

export interface ProviderFilterMenuProps {
  statusFilter: StatusFilter;
  onToggleStatus: (key: keyof StatusFilter) => void;
  statusCounts: Record<keyof StatusFilter, number>;
  pricingFilter: PricingFilter;
  onTogglePricing: (key: keyof PricingFilter) => void;
  freeCount: number;
  paidCount: number;
  typeFilter: TypeFilter;
  onToggleType: (key: keyof TypeFilter) => void;
  typeCounts: Record<keyof TypeFilter, number>;
  sortMode: ProviderSortMode;
  onChangeSortMode: (mode: ProviderSortMode) => void;
  filterActive: boolean;
  onResetFilters: () => void;
}

export function ProviderFilterMenu({
  statusFilter,
  onToggleStatus,
  statusCounts,
  pricingFilter,
  onTogglePricing,
  freeCount,
  paidCount,
  typeFilter,
  onToggleType,
  typeCounts,
  sortMode,
  onChangeSortMode,
  filterActive,
  onResetFilters,
}: ProviderFilterMenuProps) {
  const t = useT();
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterMenuStyle, setFilterMenuStyle] = useState<CSSProperties | undefined>();
  const filterWrapRef = useRef<HTMLDivElement>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);

  const closeFilterMenu = useCallback(() => {
    setFilterOpen(false);
    setFilterMenuStyle(undefined);
  }, []);

  useEffect(() => {
    if (!filterOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node)) closeFilterMenu();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeFilterMenu(); };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [filterOpen, closeFilterMenu]);

  // Fixed viewport coordinates keep the filter popover from clipping inside the scrollable rail on narrow widths.
  useLayoutEffect(() => {
    if (!filterOpen) return;
    const update = (event?: Event) => {
      if (event?.type === "scroll" && filterMenuRef.current?.contains(event.target as Node)) return;
      const btn = filterBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const pad = 8;
      const width = Math.min(260, Math.max(220, window.innerWidth - pad * 2));
      const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
      const top = Math.max(pad, Math.min(rect.bottom + 6, Math.max(pad, window.innerHeight - 220)));
      const maxHeight = Math.max(180, window.innerHeight - top - pad);
      setFilterMenuStyle(prev => {
        if (prev?.top === top && prev?.left === left && prev?.width === width && prev?.maxHeight === maxHeight) return prev;
        return { position: "fixed", top, left, right: "auto", width, maxHeight, overflowY: "auto", zIndex: 60 };
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [filterOpen]);

  const statusFilterOptions = [
    { key: "ready" as const, label: t("pws.status.ready"), count: statusCounts.ready },
    { key: "needsSetup" as const, label: t("pws.status.needsSetup"), count: statusCounts.needsSetup },
    { key: "unverified" as const, label: t("pws.vertexUnverified"), count: statusCounts.unverified },
    { key: "disabled" as const, label: t("prov.disabledBadge"), count: statusCounts.disabled },
  ];

  return (
    <div className="pws-filter-wrap" ref={filterWrapRef}>
      <button
        ref={filterBtnRef}
        type="button"
        className={`pws-filter-btn${filterActive || filterOpen ? " pws-filter-btn--active" : ""}`}
        onClick={() => {
          if (filterOpen) closeFilterMenu();
          else setFilterOpen(true);
        }}
        aria-label={t("pws.filterAria")}
        aria-expanded={filterOpen}
        aria-controls="pws-provider-filters"
      >
        <IconFilter width={18} height={18} aria-hidden="true" />
        {filterActive && <span className="pws-filter-dot" aria-hidden="true" />}
      </button>
      {filterOpen && (
        <div ref={filterMenuRef} id="pws-provider-filters" className="pws-filter-menu" role="group" aria-label={t("pws.providerFiltersAria")} style={filterMenuStyle}>
          <div className="pws-filter-title">{t("pws.filters")}</div>
          <div className="pws-filter-head">{t("pws.filterStatus")}</div>
          {statusFilterOptions.map(({ key, label, count }) => (
            <label key={key} className="pws-filter-option">
              <input type="checkbox" checked={statusFilter[key]} onChange={() => onToggleStatus(key)} />
              <span className="pws-filter-label">{label}</span>
              <span className="pws-filter-count">{count}</span>
            </label>
          ))}
          <div className="pws-filter-head">{t("pws.pricing")}</div>
          <label className="pws-filter-option">
            <input type="checkbox" checked={pricingFilter.free} onChange={() => onTogglePricing("free")} />
            <span className="pws-filter-label">{t("modal.badge.free")}</span>
            <span className="pws-filter-count">{freeCount}</span>
          </label>
          <label className="pws-filter-option">
            <input type="checkbox" checked={pricingFilter.paid} onChange={() => onTogglePricing("paid")} />
            <span className="pws-filter-label">{t("pws.paid")}</span>
            <span className="pws-filter-count">{paidCount}</span>
          </label>
          <div className="pws-filter-head">{t("pws.filterType")}</div>
          {([
            { key: "cloud" as const, label: t("pws.type.cloud"), count: typeCounts.cloud },
            { key: "local" as const, label: t("pws.type.local"), count: typeCounts.local },
            { key: "selfHosted" as const, label: t("pws.type.selfHosted"), count: typeCounts.selfHosted },
            { key: "login" as const, label: t("pws.type.login"), count: typeCounts.login },
          ]).map(({ key, label, count }) => (
            <label key={key} className="pws-filter-option">
              <input type="checkbox" checked={typeFilter[key]} onChange={() => onToggleType(key)} />
              <span className="pws-filter-label">{label}</span>
              <span className="pws-filter-count">{count}</span>
            </label>
          ))}
          <div className="pws-filter-head">{t("pws.sort")}</div>
          <div className="pws-sort-grid" role="group" aria-label={t("pws.sortProvidersAria")}>
            {SORT_DEFS.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={`pws-sort-btn${sortMode === opt.id ? " pws-sort-btn--active" : ""}`}
                onClick={() => onChangeSortMode(opt.id)}
                aria-pressed={sortMode === opt.id}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
          <div className="pws-filter-footer">
            <button type="button" className="link-btn" onClick={onResetFilters} disabled={!filterActive}>
              {t("pws.resetAll")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
