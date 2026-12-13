/**
 * Condensed collapsed-rail footer and shared hover tooltip portal.
 *
 * Keeps proxy controls, language/theme/GitHub/update utilities, and the expand button
 * one click away inside the 56px rail without cramming the three-row footer into a
 * narrow icon stack.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconMoreHorizontal, IconPanelLeftOpen, IconServer } from "../icons";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export interface RailTooltipState {
  label: string;
  shortcut?: string | null;
  top: number;
  left: number;
}

export function RailTooltip({ tooltip }: { tooltip: RailTooltipState | null }) {
  if (!tooltip || typeof document === "undefined") return null;
  return createPortal(
    <div
      className="sidebar-rail-tooltip"
      role="tooltip"
      style={{ top: tooltip.top, left: tooltip.left }}
    >
      <span>{tooltip.label}</span>
      {tooltip.shortcut && <kbd className="sidebar-rail-tooltip-kbd">{tooltip.shortcut}</kbd>}
    </div>,
    document.body,
  );
}

type RailPanel = "proxy" | "more" | null;

export function SidebarRailFoot({
  proxyControls,
  footerControls,
  proxyOnline,
  stopping,
  restarting,
  proxyLabel,
  proxyTitle,
  moreLabel,
  updateAvailable,
  updateLabel,
  showExpandButton,
  expandLabel,
  onExpand,
}: {
  proxyControls: ReactNode;
  footerControls: ReactNode;
  proxyOnline: boolean;
  stopping: boolean;
  restarting: boolean;
  proxyLabel: string;
  proxyTitle: string;
  moreLabel: string;
  updateAvailable: boolean;
  updateLabel?: string;
  showExpandButton: boolean;
  expandLabel: string;
  onExpand: () => void;
}) {
  const [openPanel, setOpenPanel] = useState<RailPanel>(null);
  const [panelStyle, setPanelStyle] = useState<CSSProperties>({});
  const [tooltip, setTooltip] = useState<RailTooltipState | null>(null);
  const proxyBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const showTip = (el: HTMLElement, label: string) => {
    if (openPanel !== null) return;
    const rect = el.getBoundingClientRect();
    const railRight = el.closest(".sidebar")?.getBoundingClientRect().right ?? rect.right;
    setTooltip({
      label,
      top: Math.round(rect.top + rect.height / 2),
      left: Math.round(railRight + 8),
    });
  };

  useLayoutEffect(() => {
    if (openPanel === null) return;
    const updatePosition = () => {
      const btn = openPanel === "proxy" ? proxyBtnRef.current : moreBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const railRight = btn.closest(".sidebar")?.getBoundingClientRect().right ?? rect.right;
      setPanelStyle({
        left: Math.round(railRight + 8),
        bottom: Math.max(8, Math.round(window.innerHeight - rect.bottom)),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [openPanel]);

  useEffect(() => {
    if (openPanel === null) return;
    const frame = requestAnimationFrame(() => {
      const panel = popoverRef.current;
      if (!panel) return;
      const firstControl = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (firstControl ?? panel).focus();
    });
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        popoverRef.current?.contains(target) ||
        proxyBtnRef.current?.contains(target) ||
        moreBtnRef.current?.contains(target)
      ) {
        return;
      }
      setOpenPanel(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      const targetBtn = openPanel === "proxy" ? proxyBtnRef.current : moreBtnRef.current;
      setOpenPanel(null);
      requestAnimationFrame(() => targetBtn?.focus());
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openPanel]);

  const togglePanel = (panel: Exclude<RailPanel, null>) => {
    setTooltip(null);
    setOpenPanel(current => (current === panel ? null : panel));
  };

  const dotTone = stopping
    ? "bg-danger"
    : restarting
      ? "bg-highlight"
      : proxyOnline
        ? "bg-success"
        : "bg-fg-subtle";

  const moreAriaLabel = updateAvailable && updateLabel ? `${moreLabel} (${updateLabel})` : moreLabel;

  return (
    <div className="sidebar-rail-foot">
      <button
        ref={proxyBtnRef}
        type="button"
        className={`sidebar-rail-foot-btn${openPanel === "proxy" ? " is-open" : ""}`}
        onClick={() => togglePanel("proxy")}
        onMouseEnter={e => showTip(e.currentTarget, proxyTitle)}
        onMouseLeave={() => setTooltip(null)}
        onFocus={e => showTip(e.currentTarget, proxyTitle)}
        onBlur={() => setTooltip(null)}
        aria-expanded={openPanel === "proxy"}
        aria-haspopup="dialog"
        aria-label={proxyLabel}
      >
        <IconServer aria-hidden="true" />
        <span className={`sidebar-rail-proxy-dot ${dotTone}`} aria-hidden="true" />
      </button>

      <button
        ref={moreBtnRef}
        type="button"
        className={`sidebar-rail-foot-btn${openPanel === "more" ? " is-open" : ""}`}
        onClick={() => togglePanel("more")}
        onMouseEnter={e => showTip(e.currentTarget, moreAriaLabel)}
        onMouseLeave={() => setTooltip(null)}
        onFocus={e => showTip(e.currentTarget, moreAriaLabel)}
        onBlur={() => setTooltip(null)}
        aria-expanded={openPanel === "more"}
        aria-haspopup="dialog"
        aria-label={moreAriaLabel}
      >
        <IconMoreHorizontal aria-hidden="true" />
        {updateAvailable && <span className="sidebar-orb-dot" aria-hidden="true" />}
      </button>

      {showExpandButton && (
        <button
          type="button"
          className="sidebar-rail-foot-btn sidebar-collapse"
          onClick={() => {
            setTooltip(null);
            setOpenPanel(null);
            onExpand();
          }}
          onMouseEnter={e => showTip(e.currentTarget, expandLabel)}
          onMouseLeave={() => setTooltip(null)}
          onFocus={e => showTip(e.currentTarget, expandLabel)}
          onBlur={() => setTooltip(null)}
          aria-expanded="false"
          aria-controls="app-sidebar"
          aria-label={expandLabel}
        >
          <IconPanelLeftOpen aria-hidden="true" />
        </button>
      )}

      <RailTooltip tooltip={openPanel === null ? tooltip : null} />

      {openPanel !== null && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          tabIndex={-1}
          role="dialog"
          aria-label={openPanel === "proxy" ? proxyLabel : moreLabel}
          className={`sidebar-rail-popover${openPanel === "proxy" ? " sidebar-rail-popover--proxy" : " sidebar-rail-popover--more"}`}
          style={panelStyle}
        >
          {openPanel === "proxy" ? proxyControls : footerControls}
        </div>,
        document.body,
      )}
    </div>
  );
}
