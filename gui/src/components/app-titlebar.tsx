import type { ReactNode } from "react";
import { IconPanelLeft } from "../icons";
import { useT } from "../i18n/translation-context";
import { windowChromeHandlers } from "../lib/window-chrome";
import "./app-titlebar.css";

export function SidebarTopStrip({
  collapsed,
  onToggle,
  brand,
  showToggleWhenCollapsed = true,
}: {
  collapsed: boolean;
  onToggle: () => void;
  brand?: ReactNode;
  showToggleWhenCollapsed?: boolean;
}) {
  const t = useT();
  const label = collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar");
  const showToggle = !collapsed || showToggleWhenCollapsed;
  return (
    <div className="sidebar-top" {...windowChromeHandlers()}>
      {brand}
      {showToggle && (
        <button
          type="button"
          className="sidebar-collapse"
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-controls="app-sidebar"
          aria-label={label}
          title={label}
        >
          <IconPanelLeft />
        </button>
      )}
    </div>
  );
}

export function MainTopStrip({ children }: { children?: ReactNode }) {
  return (
    <div className="main-top" {...windowChromeHandlers()}>
      {children}
    </div>
  );
}
