import type { Page } from "../app-routing";
import type { TFn } from "../i18n/translation-context";
import { NAV_GROUPS, NAV_SECTIONS, type NavGroup } from "../nav-groups";

const LEGACY_DAILY_TIER_ALIASES: readonly string[] = [
  "everyday", "core", "daily",
  "매일", "alltag", "au quotidien", "日常", "каждый день", "毎日", "her gün", "hằng ngày", "dia a dia", "uso diario",
];

const LEGACY_ADVANCED_TIER_ALIASES: readonly string[] = [
  "fine-tuning", "advanced",
  "세부 설정", "feinabstimmung", "réglages fins", "细节设置", "細節設定", "тонкая настройка", "詳細設定", "ince ayar", "tinh chỉnh", "ajustes finos", "ajustes avanzados",
];

const LEGACY_CONNECT_ALIASES: readonly string[] = [
  "route", "connect", "integrations", "clients", "clients & sync", "hub", "api", "api keys", "grok",
  "라우트", "routage", "路由", "маршрут", "ルート", "rota", "định tuyến", "enrutamiento",
];

export const NAV_SEARCH_ALIASES: Readonly<Record<Page, readonly string[]>> = {
  home: ["home", "overview", ...LEGACY_DAILY_TIER_ALIASES],
  providers: ["providers", "providers/workspace", "claude/account", ...LEGACY_DAILY_TIER_ALIASES],
  "codex-set": ["codex", "codex-set", "codex-auth", "codex auth", "accounts", "accounts & limits", "multi-auth", "prompt", ...LEGACY_DAILY_TIER_ALIASES],
  models: ["models", "combos", "routing", "lab", "compatibility", "compatibility lab", "models/combos", "models/routing", "models/compatibility", ...LEGACY_DAILY_TIER_ALIASES],
  subagents: ["subagents", "delegation", "agents", ...LEGACY_DAILY_TIER_ALIASES],
  advisor: ["advisor", "consult", ...LEGACY_ADVANCED_TIER_ALIASES],
  integrations: [...LEGACY_CONNECT_ALIASES, ...LEGACY_DAILY_TIER_ALIASES],
  setup: ["setup", "set up", "checklist", "getting started", "onboarding", "route", "connect"],
  claude: ["claude", "claude code", "claude desktop", "claude/code", "claude/desktop", "integrations/claude", "integrations/claude/desktop", "route", "connect"],
  usage: ["usage", "usage & logs", "companion", ...LEGACY_DAILY_TIER_ALIASES],
  logs: ["logs", "debug", "logs/debug", "logs/history", "history", "diagnostics"],
  sessions: ["sessions", "session inspector"],
  storage: ["storage", "disk", "cleanup", "trash"],
  remote: ["remote", "remote link", "link", ...LEGACY_DAILY_TIER_ALIASES],
  "remote-workspace": ["remote-workspace", "remote workspace"],
  engine: ["engine", "runtime", "wasm", "kill-switch", "feature safety", "recovery", "system", ...LEGACY_ADVANCED_TIER_ALIASES],
  dashboard: ["dashboard", "proxy", "proxy details", "sidecar", "update", "system", ...LEGACY_ADVANCED_TIER_ALIASES],
  startup: ["startup", "startup safety", "autostart", "service", "shim", "system", "home"],
  advanced: ["advanced", "all settings", "settings", "system", ...LEGACY_ADVANCED_TIER_ALIASES],
};

export interface SidebarSearchEntry {
  group: NavGroup;
  page: Page;
  label: string;
  context: string | null;
  labelLower: string;
  groupLower: string;
  sectionLower: string;
  aliases: readonly string[];
}

function foldSearchText(value: string): string {
  return value.toLowerCase().replaceAll("\u0307", "");
}

export function normalizeSearchQuery(rawQuery: string): string {
  return foldSearchText(rawQuery.trim().replace(/^#+/, ""));
}

export function buildSidebarSearchEntries(opts: {
  pageLabel: (page: Page) => string;
  pageAvailable: (page: Page) => boolean;
  t: TFn;
}): SidebarSearchEntry[] {
  const { pageLabel, pageAvailable, t } = opts;
  const sectionLabels = new Map(
    NAV_SECTIONS.map(section => [section.id, section.tkey ? t(section.tkey) : ""] as const),
  );
  return NAV_GROUPS.flatMap(group => {
    const groupLabel = t(group.tkey);
    const sectionLabel = sectionLabels.get(group.section) ?? "";
    return [...group.pages, ...(group.embedded ?? [])]
      .filter(page => pageAvailable(page))
      .map((page, index) => {
        const label = index === 0 ? groupLabel : pageLabel(page);
        const context = index === 0 || label === groupLabel ? null : groupLabel;
        const pageName = foldSearchText(pageLabel(page));
        const rawAliases = [page, pageName, ...NAV_SEARCH_ALIASES[page]];
        const aliases = [...new Set(rawAliases.map(foldSearchText))];
        return {
          group,
          page,
          label,
          context,
          labelLower: foldSearchText(label),
          groupLower: foldSearchText(groupLabel),
          sectionLower: foldSearchText(sectionLabel),
          aliases,
        };
      });
  });
}

function matchRank(entry: SidebarSearchEntry, needle: string): number {
  if (entry.labelLower === needle || entry.page === needle) return 0;
  if (entry.labelLower.startsWith(needle)) return 1;
  if (entry.aliases.includes(needle)) return 2;
  if (entry.labelLower.includes(needle)) return 3;
  if (entry.groupLower.startsWith(needle) || entry.aliases.some(alias => alias.startsWith(needle))) return 4;
  if (
    entry.groupLower.includes(needle)
    || entry.sectionLower.includes(needle)
    || entry.aliases.some(alias => alias.includes(needle))
  ) {
    return 5;
  }
  return -1;
}

export function filterSidebarSearchEntries(
  entries: readonly SidebarSearchEntry[],
  rawQuery: string,
): SidebarSearchEntry[] {
  const needle = normalizeSearchQuery(rawQuery);
  if (!needle) return [];
  const scored: { entry: SidebarSearchEntry; rank: number; order: number }[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const rank = matchRank(entry, needle);
    if (rank >= 0) scored.push({ entry, rank, order: index });
  }
  scored.sort((left, right) => left.rank - right.rank || left.order - right.order);
  return scored.map(item => item.entry);
}
