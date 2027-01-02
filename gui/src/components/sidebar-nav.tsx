import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { Page } from "../app-routing";
import type { TFn } from "../i18n/translation-context";
import { IconSearch, IconX } from "../icons";
import { NAV_GROUPS, NAV_SECTIONS, PRIMARY_SHORTCUT_GROUPS, type NavGroup, type NavGroupId } from "../nav-groups";
import { isEditableTarget, numberModifierHeld, searchShortcutLabel, settingsShortcutLabel, shortcutLabel, shortcutStyle } from "../lib/nav-shortcuts";
import { InlineEmptyState } from "./shared/FeedbackBanner";
import { RailTooltip, type RailTooltipState } from "./sidebar-rail-foot";
import { buildSidebarSearchEntries, filterSidebarSearchEntries, normalizeSearchQuery, type SidebarSearchEntry } from "./sidebar-nav-search";

function SidebarSearchDialog({
  query,
  trimmed,
  results,
  highlight,
  searchLabel,
  onQueryChange,
  onHighlightChange,
  onClose,
  onSelect,
  t,
}: {
  query: string;
  trimmed: string;
  results: readonly SidebarSearchEntry[];
  highlight: number;
  searchLabel: string;
  onQueryChange: (value: string) => void;
  onHighlightChange: (updater: (current: number) => number) => void;
  onClose: (restoreFocus: boolean | "if-lost") => void;
  onSelect: (page: Page) => void;
  t: TFn;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const hasQuery = trimmed.length > 0;

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    const timer = setTimeout(() => {
      if (!dialogRef.current?.contains(document.activeElement)) inputRef.current?.focus();
    }, 200);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const changed: Element[] = [];
    for (let node: Element | null = dialog; node?.parentElement; node = node.parentElement) {
      for (const sibling of Array.from(node.parentElement.children)) {
        if (sibling !== node && !sibling.hasAttribute("inert")) {
          sibling.setAttribute("inert", "");
          changed.push(sibling);
        }
      }
      if (node.parentElement === document.body) break;
    }
    const containFocus = (event: FocusEvent) => {
      if (!dialog.contains(event.target as Node)) inputRef.current?.focus();
    };
    const onOutsidePointerDown = (event: MouseEvent) => {
      const target = event.target as Partial<Node> | null;
      if (target && typeof target.nodeType === "number" && dialog.contains(target as Node)) return;
      onClose("if-lost");
    };
    document.addEventListener("focusin", containFocus);
    document.addEventListener("mousedown", onOutsidePointerDown, true);
    return () => {
      document.removeEventListener("focusin", containFocus);
      document.removeEventListener("mousedown", onOutsidePointerDown, true);
      changed.forEach(element => element.removeAttribute("inert"));
    };
  }, [onClose, hasQuery]);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose(true);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [onClose]);

  const onDialogKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (event.key === "Tab") {
      event.preventDefault();
      const close = dialogRef.current?.querySelector<HTMLButtonElement>(".nav-search-close");
      if (event.shiftKey ? document.activeElement === inputRef.current : document.activeElement !== close) close?.focus();
      else inputRef.current?.focus();
    }
  };

  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onHighlightChange(index => (results.length ? (index + 1) % results.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      onHighlightChange(index => (results.length ? (index - 1 + results.length) % results.length : 0));
    } else if (event.key === "Enter") {
      const entry = results[Math.min(highlight, results.length - 1)];
      if (entry) {
        event.preventDefault();
        onSelect(entry.page);
      }
    }
  };

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={searchLabel} onKeyDown={onDialogKey}>
      <div className="nav-search">
        <IconSearch aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="nav-search-input"
          value={query}
          placeholder={t("shellV2.navSearchPlaceholder")}
          aria-label={searchLabel}
          role="combobox"
          aria-expanded={results.length > 0}
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={results.length ? `${listId}-${Math.min(highlight, results.length - 1)}` : undefined}
          onChange={event => onQueryChange(event.target.value)}
          onKeyDown={onSearchKey}
        />
        <button
          type="button"
          className="nav-search-close"
          onClick={() => onClose(true)}
          aria-label={t("common.close")}
          title={t("common.close")}
        >
          <IconX />
        </button>
      </div>
      {trimmed && results.length === 0 && (
        <InlineEmptyState as="div" role="status" className="nav-search-empty text-[12.5px] text-fg-subtle">
          {t("shellV2.navSearchEmpty")}
        </InlineEmptyState>
      )}
      <div id={listId} className="nav-search-results" role="listbox" aria-label={searchLabel}>
        {results.map((entry, index) => {
          const { Icon } = entry.group;
          const isHighlighted = index === Math.min(highlight, results.length - 1);
          return (
            <button
              key={entry.page}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={isHighlighted}
              className={`nav-item nav-search-result${isHighlighted ? " is-highlighted" : ""}`}
              onMouseEnter={() => onHighlightChange(() => index)}
              onMouseDown={event => event.preventDefault()}
              onClick={() => onSelect(entry.page)}
            >
              <Icon /> <span className="nav-item-label">{entry.label}</span>
              {entry.context && <span className="nav-search-context">{entry.context}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function useSidebarShortcuts({
  searching,
  desktopShell,
  style,
  openSearch,
  onNavigate,
}: {
  searching: boolean;
  desktopShell: boolean;
  style: ReturnType<typeof shortcutStyle>;
  openSearch: () => void;
  onNavigate: (page: Page) => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (searching || event.defaultPrevented || event.isComposing) return;
      const commandK = (style.endsWith("mac") ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
        && !event.altKey && !event.shiftKey && (event.key === "k" || event.key === "K");
      if (commandK || (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableTarget(event.target))) {
        event.preventDefault();
        openSearch();
        return;
      }
      if (desktopShell && (style === "desktop-mac" ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ",") {
        event.preventDefault();
        onNavigate("advanced");
        return;
      }
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
      if (!digit || !numberModifierHeld(style, event)) return;
      if (style.startsWith("browser") && isEditableTarget(event.target)) return;
      const group = PRIMARY_SHORTCUT_GROUPS[Number(digit) - 1];
      if (!group) return;
      event.preventDefault();
      onNavigate(group.pages[0]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [desktopShell, onNavigate, openSearch, searching, style]);
}

function SidebarNavRow({
  group,
  active,
  collapsed,
  shortcut,
  onNavigate,
  onShowTip,
  onHideTip,
  t,
}: {
  group: NavGroup;
  active: boolean;
  collapsed: boolean;
  shortcut: string | null;
  onNavigate: (page: Page) => void;
  onShowTip: (el: HTMLElement, label: string, shortcut?: string | null) => void;
  onHideTip: () => void;
  t: TFn;
}) {
  const { id, tkey, Icon } = group;
  const label = t(tkey);
  const title = collapsed ? undefined : (shortcut ? `${label} (${shortcut})` : label);
  return (
    <div className="nav-entry">
      <button
        type="button"
        className={`nav-item${active ? " active" : ""}`}
        data-page={group.pages[0]}
        data-group={id}
        title={title}
        aria-keyshortcuts={shortcut ? shortcut.replace("⌘", "Meta+").replace("⌥", "Alt+").replace("Ctrl+", "Control+") : undefined}
        onClick={() => onNavigate(group.pages[0])}
        onMouseEnter={e => onShowTip(e.currentTarget, label, shortcut)}
        onMouseLeave={onHideTip}
        onFocus={e => onShowTip(e.currentTarget, label, shortcut)}
        onBlur={onHideTip}
        aria-current={active ? "page" : undefined}
      >
        <Icon /> <span className="nav-item-label">{label}</span>
        {shortcut && <kbd className="nav-kbd" aria-hidden="true">{shortcut}</kbd>}
      </button>
    </div>
  );
}

function useRailTooltip(collapsed: boolean, searching: boolean) {
  const [tooltip, setTooltip] = useState<RailTooltipState | null>(null);
  const [prevActive, setPrevActive] = useState(collapsed && !searching);
  const enabled = collapsed && !searching;
  if (prevActive !== enabled) {
    setPrevActive(enabled);
    if (!enabled) setTooltip(null);
  }
  const showTip = useCallback((el: HTMLElement, label: string, shortcut?: string | null) => {
    if (!enabled) return;
    const rect = el.getBoundingClientRect();
    const railRight = el.closest(".sidebar")?.getBoundingClientRect().right ?? rect.right;
    setTooltip({
      label,
      shortcut,
      top: Math.round(rect.top + rect.height / 2),
      left: Math.round(railRight + 8),
    });
  }, [enabled]);
  const hideTip = useCallback(() => setTooltip(null), []);
  return { tooltip: enabled ? tooltip : null, showTip, hideTip };
}

function SidebarSearchTrigger({
  buttonRef,
  searchLabel,
  searchHint,
  collapsed,
  onOpen,
  onShowTip,
  onHideTip,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  searchLabel: string;
  searchHint: string;
  collapsed: boolean;
  onOpen: () => void;
  onShowTip: (el: HTMLElement, label: string, shortcut?: string | null) => void;
  onHideTip: () => void;
}) {
  return (
    <div className="nav-search-head">
      <button
        ref={buttonRef}
        type="button"
        className="nav-search-open"
        onClick={onOpen}
        onMouseEnter={e => onShowTip(e.currentTarget, searchLabel, searchHint)}
        onMouseLeave={onHideTip}
        onFocus={e => onShowTip(e.currentTarget, searchLabel, searchHint)}
        onBlur={onHideTip}
        aria-label={`${searchLabel} (${searchHint})`}
        title={collapsed ? undefined : `${searchLabel} (${searchHint})`}
        aria-keyshortcuts={searchHint === "⌘K" ? "Meta+K" : "Control+K"}
      >
        <IconSearch aria-hidden="true" />
        <span className="nav-search-open-label">{searchLabel}</span>
        <kbd className="nav-kbd nav-kbd--search" aria-hidden="true">{searchHint}</kbd>
      </button>
    </div>
  );
}

export function SidebarNav({ activeGroupId, pageLabel, pageAvailable, onNavigate, onReveal, desktopShell, collapsed = false, t }: {
  activeGroupId: NavGroupId | null;
  pageLabel: (page: Page) => string;
  pageAvailable: (page: Page) => boolean;
  onNavigate: (page: Page) => void;
  onReveal: () => void;
  desktopShell: boolean;
  collapsed?: boolean;
  t: TFn;
}) {
  const style = useMemo(() => shortcutStyle(desktopShell), [desktopShell]);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const { tooltip: activeTooltip, showTip, hideTip } = useRailTooltip(collapsed, searching);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openedFromButton = useRef(false);

  const entries = useMemo(
    () => buildSidebarSearchEntries({ pageLabel, pageAvailable, t }),
    [pageAvailable, pageLabel, t],
  );
  const trimmed = normalizeSearchQuery(query);
  const results = useMemo(() => filterSidebarSearchEntries(entries, query), [entries, query]);

  const shortcutByGroupId = useMemo(() => {
    const map = new Map<NavGroupId, string>();
    PRIMARY_SHORTCUT_GROUPS.forEach((group, index) => {
      if (index < 9) map.set(group.id, shortcutLabel(style, String(index + 1)));
    });
    if (desktopShell) map.set("advanced", settingsShortcutLabel(style));
    return map;
  }, [desktopShell, style]);

  const openSearch = useCallback((fromButton = false) => {
    if (searching) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openedFromButton.current = fromButton || returnFocusRef.current === searchButtonRef.current;
    onReveal();
    setSearching(true);
  }, [onReveal, searching]);

  const closeSearch = useCallback((restoreFocus: boolean | "if-lost") => {
    setQuery("");
    setHighlight(0);
    setSearching(false);
    if (restoreFocus) requestAnimationFrame(() => {
      if (restoreFocus === "if-lost") {
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
      }
      const target = openedFromButton.current ? searchButtonRef.current : returnFocusRef.current;
      if (target?.isConnected) target.focus();
      else searchButtonRef.current?.focus();
    });
  }, []);

  const go = useCallback((page: Page) => {
    closeSearch(false);
    onNavigate(page);
  }, [closeSearch, onNavigate]);

  useSidebarShortcuts({ searching, desktopShell, style, openSearch, onNavigate });

  const searchLabel = t("shellV2.navSearch");
  const searchHint = searchShortcutLabel(style);

  return (
    <>
      {searching ? (
        <SidebarSearchDialog
          query={query}
          trimmed={trimmed}
          results={results}
          highlight={highlight}
          searchLabel={searchLabel}
          onQueryChange={value => { setQuery(value); setHighlight(0); }}
          onHighlightChange={setHighlight}
          onClose={closeSearch}
          onSelect={go}
          t={t}
        />
      ) : (
        <SidebarSearchTrigger
          buttonRef={searchButtonRef}
          searchLabel={searchLabel}
          searchHint={searchHint}
          collapsed={collapsed}
          onOpen={() => { hideTip(); openSearch(true); }}
          onShowTip={showTip}
          onHideTip={hideTip}
        />
      )}
      {!trimmed && NAV_SECTIONS.map(({ id: sectionId, tkey: sectionKey }) => {
        const groups = NAV_GROUPS.filter(group => group.section === sectionId);
        const sectionLabel = sectionKey ? t(sectionKey) : undefined;
        return (
          <div
            key={sectionId}
            className="nav-section"
            data-section={sectionId}
            role={sectionLabel ? "group" : undefined}
            aria-label={sectionLabel}
          >
            {sectionLabel && <div className="nav-section-label" aria-hidden="true">{sectionLabel}</div>}
            {groups.map(group => (
              <SidebarNavRow
                key={group.id}
                group={group}
                active={activeGroupId === group.id}
                collapsed={collapsed}
                shortcut={shortcutByGroupId.get(group.id) ?? null}
                onNavigate={onNavigate}
                onShowTip={showTip}
                onHideTip={hideTip}
                t={t}
              />
            ))}
          </div>
        );
      })}
      <RailTooltip tooltip={activeTooltip} />
    </>
  );
}
