import { clientRouteVisible, filterClientVisibleModels, readCliModelVisibility } from "../../config/client-model-visibility";
import { inheritedAnthropicInstance } from "../../sidecar/auth";
import { catalogModelSlug, filterCatalogVisibleModels, nativeContextLimits } from "../../codex/catalog";
import { hasRoutedSlug } from "../../providers/slug-codec";
import { jsonResponse } from "../auth-cors";
import { type ManagementContext } from "./context";
import { interceptStatus } from "./claude-intercept-routes";
import { sidecarAnthropicPoolOptions, sidecarOptionsAuth } from "./web-search-sidecar-options";
import { fetchInitializedModels as fetchAllModels } from "./model-discovery";

async function buildClaudeCodeReadBase(ctx: ManagementContext, launchOnly: boolean) {
  const { config } = ctx;
  const models = await fetchAllModels(config);
  const { buildClaudeContextWindows, effectiveModelEnv, nativeClaudePassthroughFor, probeClaudeCodeVersionForTierFill } = await import("../../claude/context-windows");
  const { visibleNativeSlugs } = await import("../../codex/catalog");
  const { defaultAuthDetectDeps, detectClaudeAuth, ownAdmissionTokens, resolveClaudeKeychainPresence } = await import("../../claude/auth-detect");
  const { authModeIntent, resolveClaudeAuthMode } = await import("../../claude/auth-mode");
  const keychainPresence = await resolveClaudeKeychainPresence(config.claudeCode?.authMode);
  const authDetection = detectClaudeAuth(defaultAuthDetectDeps(process.env, ownAdmissionTokens(config), keychainPresence));
  const resolvedAuthMode = resolveClaudeAuthMode(config, authDetection);
  const contextWindows = buildClaudeContextWindows(
    [...visibleNativeSlugs(config)],
    models,
    nativeContextLimits(config),
    nativeClaudePassthroughFor(config.claudeCode, resolvedAuthMode.markerMode),
  );
  const cliVisibility = readCliModelVisibility(config.claudeCode);
  const cliVisibleNativeSlugs = [...visibleNativeSlugs(config)]
    .filter(slug => clientRouteVisible(cliVisibility, `native/${slug}`));
  const cliVisibleRouted = filterClientVisibleModels(
    filterCatalogVisibleModels(models, config),
    cliVisibility,
  );
  const launchState = {
    enabled: config.claudeCode?.enabled !== false,
    forceAvailable: [...cliVisibleNativeSlugs, ...cliVisibleRouted.map(catalogModelSlug)],
    contextWindows,
  };
  if (launchOnly) {
    return {
      models,
      launchState,
      cliVisibility,
      resolvedAuthMode,
      authDetection,
      contextWindows,
      available: [],
      aliases: [],
      claudeCodeVersion: undefined,
      authModeIntent,
    };
  }
  const { listCatalogNativeSlugs } = await import("../../codex/catalog");
  const { claudeCodeAlias, claudeCodeNativeAlias } = await import("../../claude/alias");
  const disabled = new Set(config.disabledModels ?? []);
  const availableNative = listCatalogNativeSlugs()
    .filter(ns => !disabled.has(ns) && clientRouteVisible(cliVisibility, `native/${ns}`));
  const availableRouted = filterClientVisibleModels(
    models.filter(m => !hasRoutedSlug(disabled, m.provider, m.id)),
    cliVisibility,
  );
  const available = [...availableNative, ...availableRouted.map(m => `${m.provider}/${m.id}`)];
  const aliases: { id: string; display_name: string }[] = [];
  const cursorFastIdFor = config.fastMode === true
    ? (await import("../../adapters/cursor/catalog")).cursorFastIdFor
    : undefined;
  for (const slug of availableNative) aliases.push({ id: claudeCodeNativeAlias(slug), display_name: `${slug} (native)` });
  for (const m of availableRouted) {
    const listedId = (m.provider === "cursor" ? cursorFastIdFor?.(m.id) : undefined) ?? m.id;
    aliases.push({ id: claudeCodeAlias(m.provider, listedId), display_name: `${listedId} (${m.provider})` });
  }
  const claudeCodeVersion = await probeClaudeCodeVersionForTierFill(config.claudeCode, contextWindows);
  return {
    models,
    launchState,
    cliVisibility,
    resolvedAuthMode,
    authDetection,
    contextWindows,
    available,
    aliases,
    claudeCodeVersion,
    authModeIntent,
  };
}

function buildClaudeCodeReadConfigFields(
  config: ManagementContext["config"],
  base: Awaited<ReturnType<typeof buildClaudeCodeReadBase>>,
  platform: string | undefined,
) {
  const { resolvedAuthMode, authDetection, cliVisibility, authModeIntent } = base;
  return {
    authMode: authModeIntent(config),
    markerMode: resolvedAuthMode.markerMode,
    authModeOrigin: resolvedAuthMode.origin,
    ...(resolvedAuthMode.foundBy ? { authFoundBy: resolvedAuthMode.foundBy } : {}),
    authDetectionUnknown: authDetection.presence === "unknown",
    admissionKeyActive: (config.apiKeys?.length ?? 0) > 0,
    detectionScope: "daemon",
    model: config.claudeCode?.model ?? "",
    smallFastModel: config.claudeCode?.smallFastModel ?? "",
    tierModels: config.claudeCode?.tierModels ?? {},
    modelMap: config.claudeCode?.modelMap ?? {},
    cliModelVisibility: cliVisibility ?? null,
    classifierModel: config.claudeCode?.classifierModel ?? "",
    classifierFallbacks: config.claudeCode?.classifierFallbacks ?? [],
    classifierStage1: config.claudeCode?.classifierStage1 ?? "",
    classifierEffort: config.claudeCode?.classifierEffort ?? null,
    classifierStage1Effort: config.claudeCode?.classifierStage1Effort ?? null,
    systemEnv: config.claudeCode?.systemEnv === true,
    autoConnectSupported: (platform ?? process.platform) === "darwin",
  };
}

function buildClaudeCodeReadSidecarFields(
  config: ManagementContext["config"],
) {
  const webSearchOverride = config.claudeCode?.webSearchSidecar;
  const visionOverride = config.claudeCode?.visionSidecar;
  const helperParent = config.claudeCode?.model?.includes("/") ? config.claudeCode.model.split("/")[0] : undefined;
  const helperVision = { ...config.visionSidecar, ...visionOverride };
  const helperVisionInstance = helperVision.anthropicInstance ?? inheritedAnthropicInstance(config, helperParent);
  const helperVisionBackend = helperVision.backend ?? (sidecarOptionsAuth(config, helperVisionInstance).isAnthropicAuth ? "anthropic" : "openai");
  return {
    globalWebSearchBackend: config.webSearchSidecar?.backend ?? "openai",
    sidecarPools: {
      webSearchSidecar: sidecarAnthropicPoolOptions(config, { ...config.webSearchSidecar, ...webSearchOverride }, helperParent),
      visionSidecar: sidecarAnthropicPoolOptions(config, { ...helperVision, backend: helperVisionBackend }, helperParent),
    },
    ...(webSearchOverride && Object.keys(webSearchOverride).length > 0
      ? { webSearchSidecar: { enabled: webSearchOverride.enabled, backend: webSearchOverride.backend, model: webSearchOverride.model, ...(webSearchOverride.anthropicInstance ? { anthropicInstance: webSearchOverride.anthropicInstance } : {}) } }
      : {}),
    ...(visionOverride && Object.keys(visionOverride).length > 0
      ? { visionSidecar: { enabled: visionOverride.enabled, backend: visionOverride.backend, model: visionOverride.model, ...(visionOverride.anthropicInstance ? { anthropicInstance: visionOverride.anthropicInstance } : {}) } }
      : {}),
  };
}

async function buildClaudeCodeReadResponse(ctx: ManagementContext, base: Awaited<ReturnType<typeof buildClaudeCodeReadBase>>) {
  const { config, deps } = ctx;
  const { firstPartyDesired, readFirstPartyProxyStatus } = await import("../../claude/first-party-settings");
  const { observeClaudeDesktopMode } = await import("../../claude/desktop-first-party");
  const { claudeInterceptConfigured, claudeInterceptEnabled, getClaudeInterceptState } = await import("../../claude/intercept/runtime");
  const desired = firstPartyDesired(config, observeClaudeDesktopMode(config));
  const bound = (deps.getClaudeInterceptState ?? getClaudeInterceptState)();
  const eligible = bound ? claudeInterceptConfigured(config) : claudeInterceptEnabled(config);
  const sharedProxy = readFirstPartyProxyStatus(config, bound?.proxyPort ?? null);
  const configFields = buildClaudeCodeReadConfigFields(config, base, ctx.deps.platform);
  const sidecarFields = buildClaudeCodeReadSidecarFields(config);
  return jsonResponse({
    ...base.launchState,
    cliFirstParty: config.claudeCode?.cliFirstParty === true,
    cliFirstPartyApplied: config.claudeCode?.cliFirstParty === true && sharedProxy === "live",
    desktopFirstParty: desired.desktop,
    ...interceptStatus(ctx),
    interceptEligible: eligible,
    interceptRunning: bound !== null && eligible,
    sharedProxy,
    ...configFields,
    maxContextTokens: config.claudeCode?.maxContextTokens ?? null,
    alwaysEnableEffort: config.claudeCode?.alwaysEnableEffort === true,
    autoContext: config.claudeCode?.autoContext !== false,
    autoCompactWindow: config.claudeCode?.autoCompactWindow ?? null,
    contextAccounting: config.claudeCode?.contextAccounting === "200k" ? "200k" : "1m",
    blockedSkills: config.claudeCode?.blockedSkills ?? null,
    injectAgents: config.claudeCode?.injectAgents !== false,
    nativePassthrough: config.claudeCode?.nativePassthrough !== false,
    ...sidecarFields,
    fastMode: config.fastMode,
    effectiveModelEnv: (await import("../../claude/context-windows")).effectiveModelEnv(
      config.claudeCode,
      base.contextWindows,
      undefined,
      base.claudeCodeVersion,
    ),
    available: base.available,
    aliases: base.aliases,
    port: config.port,
  });
}

export async function handleClaudeCodeReadRoute(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname !== "/api/claude-code" || ctx.req.method !== "GET") return null;
  const base = await buildClaudeCodeReadBase(ctx, ctx.url.searchParams.get("view") === "launch");
  if (ctx.url.searchParams.get("view") === "launch") return jsonResponse(base.launchState);
  return buildClaudeCodeReadResponse(ctx, base);
}
