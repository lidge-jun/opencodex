import type { Page } from "./app-routing";
import type { TKey } from "./i18n/translation-context";
import { IconActivity, IconBot, IconBoxes, IconCodex, IconGrid, IconList, IconMonitor, IconPlug, IconRoute, IconServer, IconSliders, IconStar } from "./icons";

export type NavGroupId =
  | "home"
  | "models"
  | "providers"
  | "accounts"
  | "subagents"
  | "usage-logs"
  | "connect"
  | "remote"
  | "proxy"
  | "engine"
  | "advisor"
  | "advanced";

export type NavTier = "daily" | "advanced";

export const NAV_TIERS: readonly { tier: NavTier; tkey: TKey }[] = [
  { tier: "daily", tkey: "shellV2.tierDaily" },
  { tier: "advanced", tkey: "shellV2.tierAdvanced" },
];

export interface NavGroup {
  id: NavGroupId;
  tier: NavTier;
  tkey: TKey;
  Icon: typeof IconGrid;
  pages: readonly [Page, ...Page[]];
  embedded?: readonly Page[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  // Startup lives inside Home again: how the proxy starts is part of its at-a-glance health,
  // and Home's switcher reaches it in one click.
  { id: "home", tier: "daily", tkey: "shellV2.navHome", Icon: IconGrid, pages: ["home", "startup"] },
  // Route: where each client's traffic goes (integrations, the setup checklist, Claude as a tab).
  // It sits above Models because choosing the route comes before choosing the model.
  { id: "connect", tier: "daily", tkey: "nav.connect", Icon: IconRoute, pages: ["integrations", "setup"], embedded: ["claude"] },
  // Providers: every non-Codex upstream and its quota, on its own row right under Route,
  // since adding a provider is the step that gives a route somewhere to go.
  { id: "providers", tier: "daily", tkey: "nav.providers", Icon: IconPlug, pages: ["providers"] },
  { id: "models", tier: "daily", tkey: "nav.models", Icon: IconBoxes, pages: ["models"] },
  // Codex's account pool: which account is serving and how much it has left.
  { id: "accounts", tier: "daily", tkey: "shellV2.navAccounts", Icon: IconCodex, pages: ["codex-set"] },
  // Which model a helper agent runs on is changed as often as the main model.
  { id: "subagents", tier: "daily", tkey: "nav.subagents", Icon: IconBot, pages: ["subagents"] },
  { id: "usage-logs", tier: "daily", tkey: "nav.usageLogs", Icon: IconActivity, pages: ["usage", "logs", "sessions", "storage"] },
  // Remote Link follows Usage & Logs: other machines' traffic shows up in that report.
  { id: "remote", tier: "daily", tkey: "nav.remote", Icon: IconMonitor, pages: ["remote", "remote-workspace"] },
  // Fine-tuning keeps its surfaces visible too; the All settings hub is the searchable index
  // of every one of them, including the ones that live inside other pages.
  { id: "proxy", tier: "advanced", tkey: "shellV2.pageProxyDetails", Icon: IconServer, pages: ["dashboard"] },
  { id: "engine", tier: "advanced", tkey: "engineV2.nav", Icon: IconSliders, pages: ["engine"] },
  { id: "advisor", tier: "advanced", tkey: "nav.advisor", Icon: IconStar, pages: ["advisor"] },
  { id: "advanced", tier: "advanced", tkey: "shellV2.pageAllSettings", Icon: IconList, pages: ["advanced"] },
];

/** The row that owns a page, or null for a page outside the sidebar. */
export function groupForPage(page: Page): NavGroup | null {
  return NAV_GROUPS.find(group => group.pages.includes(page) || group.embedded?.includes(page)) ?? null;
}

export function visibleGroupPages(group: NavGroup, opts: { remoteWorkspaceAvailable: boolean }): Page[] {
  return group.pages.filter(page => page !== "remote-workspace" || opts.remoteWorkspaceAvailable);
}
