import type { OcxClaudeDesktopProfile, OcxConfig } from "../../types";
import type { DesktopProfileModel } from "../../claude/desktop-profile";
import { fetchAllModels } from "./model-discovery";

/** Shared Desktop profile DTO builder for the management API and CLI. */
export async function buildClaudeDesktopState(config: OcxConfig, stored?: OcxClaudeDesktopProfile) {
  const { filterCatalogVisibleModels, nativeContextLimits, nativeOpenAiContextWindow, desktopVisibleNativeSlugs } = await import("../../codex/catalog");
  const { routeSupportsOneMillion } = await import("../../claude/long-context");
  const { reconcileDesktopProfile, renderDesktopProfile } = await import("../../claude/desktop-profile");
  const { isDesktop3pLabelValid } = await import("../../claude/desktop-3p-guard");
  const { configuredRoutedModelLabel } = await import("../../codex/catalog/model-hints");
  const routed = filterCatalogVisibleModels(await fetchAllModels(config), config);
  const profileModels: DesktopProfileModel[] = [
    // Native rows carry their real context window from the same accessor the Grok sync
    // uses — otherwise Sol's 372k and gpt-5.5's 272k render as blank on Desktop.
    ...desktopVisibleNativeSlugs(config).map(id => {
      const contextWindow = nativeOpenAiContextWindow(id, nativeContextLimits(config));
      return { route: `native/${id}`, label: `${id} (native)`,
        ...(contextWindow !== undefined ? { contextWindow } : {}) };
    }),
    ...routed.map(model => ({
      route: `${model.provider}/${model.id}`,
      label: configuredRoutedModelLabel(config, model.provider, model.id, isDesktop3pLabelValid) ?? `${model.id} (${model.provider})`,
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    })),
  ];
  const profile = reconcileDesktopProfile(stored ?? config.claudeCode?.desktopProfile, profileModels);
  if (config.claudeCode?.desktopNativeModels === false) {
    for (const route of Object.keys(profile.assignments)) {
      if (route.startsWith("native/")) delete profile.assignments[route];
    }
    for (const family of ["opus", "fable", "sonnet", "haiku"] as const) {
      const current = profile.defaults[family];
      if (current?.startsWith("native/")) {
        profile.defaults[family] = Object.keys(profile.assignments)
          .filter(route => profile.assignments[route]?.family === family)
          .sort()[0] ?? null;
      }
    }
  }
  const available = new Set(profileModels.map(model => model.route));
  const modelByRoute = new Map(profileModels.map(model => [model.route, model]));
  // Effort support: routed models with a non-empty reasoningEfforts ladder support effort;
  // native models always support it (Anthropic native effort).
  const effortByRoute = new Map<string, boolean>();
  for (const m of routed) {
    effortByRoute.set(`${m.provider}/${m.id}`, Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length > 0);
  }
  for (const id of desktopVisibleNativeSlugs(config)) {
    effortByRoute.set(`native/${id}`, true);
  }
  const { desktopRouteVisible, filterDesktopModelsByVisibility, readDesktopModelVisibility } = await import("../../claude/desktop-model-visibility");
  const visibility = readDesktopModelVisibility(config.claudeCode);
  const models = Object.keys(profile.assignments).sort().map(route => ({
    route,
    label: modelByRoute.get(route)?.label ?? route,
    available: available.has(route),
    // Desktop list membership (#7702), separate from the tier assignment below.
    visible: desktopRouteVisible(visibility, route),
    ...(modelByRoute.get(route)?.contextWindow ? { contextWindow: modelByRoute.get(route)!.contextWindow } : {}),
    effortSupported: effortByRoute.get(route) ?? false,
    // Read-only view of the 1M capability the written Desktop config already emits,
    // derived from the SAME predicate so the dashboard chip can never disagree.
    supports1m: routeSupportsOneMillion(route, modelByRoute.get(route)?.contextWindow),
    assignment: profile.assignments[route]!,
  }));
  const rendered = renderDesktopProfile(profile, profileModels);
  const selected = filterDesktopModelsByVisibility(
    rendered.map(model => ({ ...model, anthropicFamilyTier: model.family })),
    rendered.map(model => model.route),
    visibility,
  );
  // Match the writer's empty-selection fallback without changing the saved intent.
  const listed = selected.length > 0 ? selected : rendered;
  return {
    profile,
    models,
    rendered,
    visibility: visibility ?? null,
    // What the next apply writes, including generateDesktop3pModels' empty-selection fallback.
    listed: listed.map(({ route, name, label, family, isFamilyDefault }) => ({ route, name, label, family, isFamilyDefault: !!isFamilyDefault })),
    port: config.port,
  };
}
