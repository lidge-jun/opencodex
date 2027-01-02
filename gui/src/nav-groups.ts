import type { Page } from "./app-routing";
import type { TKey } from "./i18n/translation-context";
import { IconActivity, IconBot, IconBoxes, IconCodex, IconGrid, IconList, IconMonitor, IconPlug, IconRoute, IconServer, IconSliders, IconStar } from "./icons";

export type NavGroupId =
  | "home"
  | "providers"
  | "accounts"
  | "models"
  | "subagents"
  | "advisor"
  | "connect"
  | "usage-logs"
  | "remote"
  | "engine"
  | "proxy"
  | "advanced";

export type NavAxisId =
  | "pinned"
  | "providers-accounts"
  | "routes-models"
  | "clients-usage"
  | "system";

export interface NavSection {
  id: NavAxisId;
  tkey: TKey | null;
}

export const NAV_SECTIONS: readonly NavSection[] = [
  { id: "pinned", tkey: null },
  { id: "providers-accounts", tkey: "shellV2.axisProvidersAccounts" },
  { id: "routes-models", tkey: "shellV2.axisRoutesModels" },
  { id: "clients-usage", tkey: "shellV2.axisClientsUsage" },
  { id: "system", tkey: "shellV2.axisSystem" },
];

export interface NavGroup {
  id: NavGroupId;
  section: NavAxisId;
  tkey: TKey;
  Icon: typeof IconGrid;
  pages: readonly [Page, ...Page[]];
  embedded?: readonly Page[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  { id: "home", section: "pinned", tkey: "shellV2.navHome", Icon: IconGrid, pages: ["home"] },
  { id: "providers", section: "providers-accounts", tkey: "nav.providers", Icon: IconPlug, pages: ["providers"] },
  { id: "accounts", section: "providers-accounts", tkey: "shellV2.navAccounts", Icon: IconCodex, pages: ["codex-set"] },
  { id: "models", section: "routes-models", tkey: "nav.models", Icon: IconBoxes, pages: ["models"] },
  { id: "subagents", section: "routes-models", tkey: "nav.subagents", Icon: IconBot, pages: ["subagents"] },
  { id: "advisor", section: "routes-models", tkey: "nav.advisor", Icon: IconStar, pages: ["advisor"] },
  { id: "connect", section: "clients-usage", tkey: "nav.connect", Icon: IconRoute, pages: ["integrations", "setup"], embedded: ["claude"] },
  { id: "usage-logs", section: "clients-usage", tkey: "nav.usageLogs", Icon: IconActivity, pages: ["usage", "logs", "sessions", "storage"] },
  { id: "remote", section: "clients-usage", tkey: "nav.remote", Icon: IconMonitor, pages: ["remote", "remote-workspace"] },
  { id: "engine", section: "system", tkey: "engineV2.nav", Icon: IconSliders, pages: ["engine"] },
  { id: "proxy", section: "system", tkey: "shellV2.pageProxyDetails", Icon: IconServer, pages: ["dashboard", "startup"] },
  { id: "advanced", section: "system", tkey: "shellV2.pageAllSettings", Icon: IconList, pages: ["advanced"] },
];

export const PRIMARY_SHORTCUT_GROUPS: readonly NavGroup[] = NAV_GROUPS.filter(group => group.section !== "system");

export function groupForPage(page: Page): NavGroup | null {
  return NAV_GROUPS.find(group => group.pages.includes(page) || group.embedded?.includes(page)) ?? null;
}

export function visibleGroupPages(group: NavGroup, opts: { remoteWorkspaceAvailable: boolean }): Page[] {
  return group.pages.filter(page => page !== "remote-workspace" || opts.remoteWorkspaceAvailable);
}
