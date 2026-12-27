import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { isPassiveRead } from "../../lib/passive-read";
import { projectUsageApps } from "../../usage/app-breakdown";
import { getFailureProjection } from "../../usage/failure-projection-cache";
import { parseClassifierStageFilter, type ClassifierStageFilter } from "../../usage/classifier-stage";
import { MAX_USAGE_CONFIGURED_KEYS, parseUsageSource, snapshotConfiguredKeyIds } from "../../usage/source-filter";
import { presentUnfilteredUsageSummary, selectsEverySource } from "./usage-source-presentation";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { executeArchivedCleanup, listTrashEntries, pickWireCleanupTestHooks, previewArchivedCleanup, type CleanupMode, type RestoreErrorCode } from "../../storage/cleanup";
import { runArchivedCleanupJob } from "../../storage/cleanup-job";
import { getRestoreTrashTestStreamResponse, runRestoreTrashEntryJob } from "../../storage/restore-job";
import {
  normalizeStorageCleanupPolicy,
  parseStorageCleanupPolicyInput,
  writeStorageCleanupPolicyToConfig,
} from "../../storage/policy";
import {
  getStorageCleanupPolicyJobState,
  getStorageCleanupPolicyTestStreamResponse,
  requestStorageCleanupPolicyRun,
} from "../../storage/policy-job";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
} from "../../usage/log";
import { readUsageLedgerStatus } from "../../usage/ledger-status";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseUsageTimeWindow, type UsageTimeWindow } from "../../usage/time-range";
import { USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION, USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow, type UsageRange, type UsageSummary, type UsageSurface } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import { drainAndShutdown } from "../lifecycle";
import { getEvictedRequestLogDigests, getRequestLogEntries, queryRequestLogs, type RequestLogEntry } from "../request-log";
import { listClientDeliveryLiveSnapshots } from "../client-delivery-live";
import { decodeRequestLogCursor, selectRequestLogPoll } from "../request-log-cursor";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import { triggerPriceCatalogRefresh } from "../../usage/price-catalog";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";
import {
  discardUsageSummaryCacheEntry,
  getUsageSummaryCacheEntry,
  setUsageSummaryCacheEntry,
} from "./usage-summary-cache";
import {
  getFilteredUsageAggregate,
  getJevStatsAggregate,
  getUsageAggregate,
} from "./usage-aggregate-cache";
import { normalizeJevStatsComboId } from "../../usage/jev-stats";

function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

function usageSummaryExpiresAt(
  _range: UsageRange,
  _surface: UsageSurface,
  now: number,
): number {
  return nextLocalMidnight(now);
}

function refreshedUsageSummary<T extends UsageSummary & { historyTruncated: boolean }>(summary: T, range: UsageRange, now: number): T {
  const { since } = rangeWindow(range, now);
  return { ...summary, since, generatedAt: now };
}

function configuredUsageKeyIds(config: OcxConfig): string[] {
  const keys = config.apiKeys ?? [];
  if (keys.length > MAX_USAGE_CONFIGURED_KEYS) throw new Error("configured key snapshot exceeds limit");
  return snapshotConfiguredKeyIds(keys.map(key => key.id));
}

/** Only used after a previously authorized session expires during an async read. */
function expiredUsageSession(): Response {
  return Response.json({ error: "session_expired" }, { status: 401, headers: { "cache-control": "no-store" } });
}

export async function handleLogsUsageRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;

  if (url.pathname === "/api/logs" && req.method === "GET") {
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor === null ? null : decodeRequestLogCursor(rawCursor);
    if (rawCursor !== null && cursor === null) {
      return jsonResponse({ error: { code: "invalid_cursor", message: "invalid cursor" } }, 400);
    }
    let classifierStage: ClassifierStageFilter | undefined;
    try { classifierStage = parseClassifierStageFilter(url.searchParams.getAll("classifierStage")); }
    catch { return jsonResponse({ error: { code: "invalid_classifier_stage", message: "invalid classifierStage" } }, 400); }
    const all = getRequestLogEntries();
    const queried = queryRequestLogs(all, url.searchParams);
    const total = queried.total;
    // The display version is read before projecting: a price change during the projection resets the next poll.
    const poll = selectRequestLogPoll(queried.logs, url.searchParams, cursor, undefined, {
      earlier: queried.earlier,
      evicted: getEvictedRequestLogDigests(),
      displayVersion: userCostOverlayVersion(),
    });
    // Not point-free: requestLogDto takes an options object second, and Array.map would pass the
    // element INDEX into it. An explicit arrow keeps the default (decode rate included) and is
    // what /api/logs wants; /api/request-history opts out at its own call sites.
    const logs = poll.logs.map(entry => requestLogDto(entry));
    const generatedAt = Date.now();
    const requestId = url.searchParams.get("requestId")?.trim() || undefined;
    const rowSelector = (["provider", "conversation", "conversationId", "model", "account", "protocolMode", "status", "classifierStage"] as const)
      .some(key => (url.searchParams.get(key)?.trim() ?? "") !== "");
    const active = rowSelector ? [] : listClientDeliveryLiveSnapshots({ requestId, now: generatedAt });
    return jsonResponse({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      generatedAt,
      total,
      active,
      ...(classifierStage !== undefined ? { classifierStage } : {}),
      ...poll,
      logs,
    });
  }

  if (url.pathname === "/api/debug" && req.method === "GET") {
    return jsonResponse(getDebugSettings());
  }

  if (url.pathname === "/api/debug/logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug/usage-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getUsageDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/claude/inbound-debug" && req.method === "GET") {
    const { getClaudeInboundDebugEntries } = await import("../../claude/inbound-debug");
    const { isClaudeDebugEnabled } = await import("../../lib/debug-settings");
    return jsonResponse({ enabled: isClaudeDebugEnabled(), entries: getClaudeInboundDebugEntries() });
  }

  if (url.pathname === "/api/debug/injection-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getInjectionDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug" && req.method === "PUT") {
    let body: {
      debug?: unknown;
      usage?: unknown;
      injection?: unknown;
      claude?: unknown;
      cursorClientToolTrace?: unknown;
      reset?: unknown;
    };
    try { body = await readManagementJsonObject(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.reset === true) return jsonResponse(clearDebugSettings());
    if (body.reset === "debug" || body.reset === "provider") return jsonResponse(clearDebugSetting("debug"));
    if (body.reset === "usage") return jsonResponse(clearDebugSetting("usage"));
    if (body.reset === "injection") return jsonResponse(clearDebugSetting("injection"));
    if (body.reset === "claude") return jsonResponse(clearDebugSetting("claude"));
    if (body.reset === "cursorClientToolTrace") {
      const { disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      disarmCursorClientToolTrace();
      return jsonResponse(getDebugSettings());
    }
    const partial: Partial<Record<DebugFlag, boolean>> = {};
    for (const key of ["debug", "usage", "injection", "claude"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") return jsonResponse({ error: `${key} must be a boolean` }, 400);
      partial[key] = body[key];
    }
    let traceUpdate: { arm: boolean; targetTool?: string } | undefined;
    if (body.cursorClientToolTrace !== undefined) {
      const rawTrace = body.cursorClientToolTrace;
      if (typeof rawTrace === "boolean") {
        traceUpdate = { arm: rawTrace };
      } else if (rawTrace && typeof rawTrace === "object" && !Array.isArray(rawTrace)) {
        const record = rawTrace as { arm?: unknown; targetTool?: unknown };
        if (typeof record.arm !== "boolean") {
          return jsonResponse({ error: "cursorClientToolTrace.arm must be a boolean" }, 400);
        }
        if (record.targetTool !== undefined) {
          const { isValidCursorClientToolTraceTarget } = await import("../../adapters/cursor/client-tool-trace");
          if (typeof record.targetTool !== "string" || !isValidCursorClientToolTraceTarget(record.targetTool)) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool must be 1..128 identifier chars" }, 400);
          }
          if (!record.arm) {
            return jsonResponse({ error: "cursorClientToolTrace.targetTool cannot be set when arm is false" }, 400);
          }
          traceUpdate = { arm: true, targetTool: record.targetTool.trim() };
        } else {
          traceUpdate = { arm: record.arm };
        }
      } else {
        return jsonResponse({ error: "cursorClientToolTrace must be a boolean or { arm: boolean, targetTool?: string }" }, 400);
      }
    }
    if (Object.keys(partial).length === 0 && traceUpdate === undefined) {
      return jsonResponse({ error: "provide debug/usage/injection/claude booleans, cursorClientToolTrace, or reset" }, 400);
    }
    if (traceUpdate) {
      const { armCursorClientToolTrace, disarmCursorClientToolTrace } = await import("../../adapters/cursor/client-tool-trace");
      if (traceUpdate.arm) armCursorClientToolTrace(traceUpdate.targetTool ? { targetTool: traceUpdate.targetTool } : undefined);
      else disarmCursorClientToolTrace();
    }
    // Turning capture off should also flush already-captured entries (privacy contract).
    if (partial.claude === false) {
      const { clearClaudeInboundDebug } = await import("../../claude/inbound-debug");
      clearClaudeInboundDebug();
    }
    return jsonResponse(Object.keys(partial).length > 0 ? setDebugSettings(partial) : getDebugSettings());
  }

  if (url.pathname === "/api/usage/source-facets" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (config.runtimeRole === "client") return jsonResponse({ error: "source facets unavailable on a child" }, 403);
    const parsed = parseUsageSource(url.searchParams);
    if (parsed.kind !== "filtered" || [...url.searchParams.keys()].some(key => !["client", "device", "apiKeyId"].includes(key))) {
      return Response.json({ error: "invalid usage source filter" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    try {
      const ids = configuredUsageKeyIds(config);
      if (parsed.filter.device.kind === "key" && !ids.includes(parsed.filter.device.id)) {
        return Response.json({ error: "unknown key" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const links = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      const { getUsageSourceFacets } = await import("./usage-source-facets");
      const facets = await getUsageSourceFacets(parsed.filter, ids);
      const revoked = auth(ctx, "dashboard");
      if (revoked) return expiredUsageSession();
      const currentIds = configuredUsageKeyIds(config);
      const currentLinks = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      if (JSON.stringify(ids) !== JSON.stringify(currentIds) || links !== currentLinks) throw new Error("inventory changed");
      return Response.json(facets, { headers: { "cache-control": "no-store" } });
    } catch {
      if (auth(ctx, "dashboard")) return expiredUsageSession();
      return Response.json({ error: "usage_facets_unavailable" }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } });
    }
  }

  if (url.pathname === "/api/usage/devices" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "device inventory unavailable on a child" }, 403);
    try {
      // One entry per configured key: exactly the IDs the facets route can select, bounded like
      // them, so the picker can list them before (or without) counts. `configured` tells the
      // picker this server sends that roster; older servers listed only link keys. Remote Link
      // records only supply labels, so a link whose key was removed adds nothing. A key without a
      // link (a hub's direct clients) is labelled by the name the operator gave it in the API tab,
      // with `linked: false` so the picker does not call it a Remote Link. An ambiguous link alias
      // or an unnamed key stays unlabelled.
      const links = new Map<string, string | null>();
      for (const link of readStoreFor(ctx).links) {
        links.set(link.apiKeyId, links.has(link.apiKeyId) ? null : link.alias);
      }
      const devices = configuredUsageKeyIds(config).map(id => {
        if (links.has(id)) return { apiKeyId: id, alias: links.get(id)!, linked: true, configured: true };
        const name = config.apiKeys?.find(key => key.id === id)?.name.trim() ?? "";
        return { apiKeyId: id, alias: name && name.length <= 255 ? name : null, linked: false, configured: true };
      });
      return Response.json({ devices }, { headers: { "cache-control": "no-store" } });
    } catch {
      return jsonResponse({ error: "link_store_unavailable" }, 503);
    }
  }

  if (url.pathname === "/api/usage" && req.method === "GET") {
    const usageAccept = req.headers.get("accept");
    let classifierStage: ClassifierStageFilter | undefined;
    try { classifierStage = parseClassifierStageFilter(url.searchParams.getAll("classifierStage")); }
    catch { return jsonResponse({ error: { code: "invalid_classifier_stage", message: "invalid classifierStage" } }, 400); }
    if (classifierStage !== undefined && (url.searchParams.get("jev") === "1" || url.searchParams.get("failures") === "1")) {
      return jsonResponse({ error: "classifierStage is unavailable for this report mode" }, 400);
    }
    triggerPriceCatalogRefresh();
    const source = parseUsageSource(url.searchParams);
    if (source.kind === "invalid") return jsonResponse({ error: "invalid usage source filter" }, 400);
    const usageReply = (body: UsageSummary): Response => {
      // Preserve the legacy Link wire shape without mutating totals shared with the Home dashboard.
      if (isPassiveRead() && source.kind === "legacy") {
        const { nonReadInputTokens, nonReadInputRequests, breakdownRequests, durationMs, durationSamples, ...summary } = body.summary;
        body = { ...body, summary };
      }
      return Response.json(projectUsageApps(body, usageAccept), { headers: { "cache-control": "no-store" } });
    };
    const unconfigured = source.kind === "filtered" && source.filter.device.kind === "unconfigured";
    const sessionGuard = unconfigured ? (await import("./link-route-state")).auth : null;
    if (sessionGuard) {
      const denied = sessionGuard(ctx, "dashboard");
      if (denied) return denied;
    }
    let configuredIds: string[] | undefined;
    if (unconfigured) {
      try { configuredIds = configuredUsageKeyIds(config); }
      catch { return Response.json({ error: "usage_inventory_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } }); }
    }
    if (url.searchParams.get("jev") === "1") {
      const range = parseRange(url.searchParams.get("range"));
      const rawComboId = url.searchParams.get("comboId");
      const comboId = rawComboId === null ? undefined : normalizeJevStatsComboId(rawComboId);
      if (rawComboId !== null && (comboId === undefined || comboId !== rawComboId.trim())) {
        return jsonResponse({ error: "invalid comboId" }, 400);
      }
      const now = Date.now();
      const { since } = rangeWindow(range, now);
      try {
        const aggregate = await getJevStatsAggregate({ comboId, since });
        return jsonResponse({
          ...aggregate.accumulator.summarize(range, now),
          ...(aggregate.usageIncomplete
            ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
            : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
        });
      } catch {
        return jsonResponse({ error: "read_failed" }, 500);
      }
    }
    // A sub-resource on the same route rather than a route of its own. It answers a different
    // question -- which failures keep recurring, rather than what was spent -- and it costs a
    // ledger scan, so it is opt-in: a dashboard asking for the usage summary must not pay for
    // a projection it did not ask for.
    if (url.searchParams.get("failures") === "1") {
      const projection = await getFailureProjection();
      return jsonResponse({
        fingerprintVersion: projection.fingerprintVersion,
        historyIncomplete: projection.historyIncomplete,
        unattributedFailures: projection.unattributedFailures,
        invalidTimestampFailures: projection.invalidTimestampFailures,
        // Every field here is a closed roster member, a count or a timestamp. The scanner's
        // checkpoint identity, the configured provider name, the model and the account label
        // stay internal -- a grouping that promises to carry no content has to keep that
        // promise at its boundary too.
        failures: projection.groups,
      });
    }
    const range = parseRange(url.searchParams.get("range"));
    const surface = parseUsageSurface(url.searchParams.get("surface"));
    let window: UsageTimeWindow | undefined;
    try {
      window = parseUsageTimeWindow(url.searchParams.get("since"), url.searchParams.get("until"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : "invalid usage time window" }, 400);
    }
    // A filtered summary must never reach the cache or the warm loop below:
    // the key is `range:surface`, so a filtered entry stored under it would be
    // served to the next unfiltered caller, dashboard included.
    const filter = {
      provider: url.searchParams.get("provider"),
      model: url.searchParams.get("model"),
      apiKeyId: url.searchParams.get("apiKeyId"),
      ...(classifierStage !== undefined ? { classifierStage } : {}),
      ...(source.kind === "filtered" ? { sourceFilter: source.filter } : {}),
      ...(configuredIds ? { configuredApiKeyIds: configuredIds } : {}),
    };
    const everySource = selectsEverySource(source);
    const filterRequested = classifierStage !== undefined || (source.kind === "filtered" && !everySource) || window !== undefined || [filter.provider, filter.model, filter.apiKeyId]
      .some(value => typeof value === "string" && value.trim() !== "");
    const now = Date.now();
    try {
      const cacheKey = `${range}:${surface}`;
      const effectiveReadLimit = config.managementUsageMaxReadBytes ?? 64 * 1024 * 1024;
      const observed = currentUsageLogRevision();
      const identityKey = `${usageLogIdentityKey(observed)}\0${effectiveReadLimit}`;
      const observedSize = observed?.size ?? 0;
      const observedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const cached = getUsageSummaryCacheEntry(cacheKey);
      if (cached
        // Filtered responses have their own full-scan singleflight and never
        // read or write this cache.
        && !filterRequested
        && cached.identityKey === identityKey
        && cached.maxReadBytes === effectiveReadLimit
        && cached.shapeVersion === USAGE_SUMMARY_SHAPE_VERSION
        && cached.overlayVersion === userCostOverlayVersion()
        && cached.timeZone === observedTimeZone
        && now < cached.freshUntil
        && now < cached.expiresAt
        && observedSize >= cached.lastSeenSize) {
        return usageReply(presentUnfilteredUsageSummary(refreshedUsageSummary(cached.summary, range, now), everySource));
      }
      if (cached && !filterRequested) discardUsageSummaryCacheEntry(cacheKey);
      if (filterRequested) {
        const filteredAggregate = await getFilteredUsageAggregate(filter, window, req.signal);
        if (sessionGuard) {
          const denied = sessionGuard(ctx, "dashboard");
          if (denied) return expiredUsageSession();
          const currentIds = configuredUsageKeyIds(config);
          if (JSON.stringify(currentIds) !== JSON.stringify(configuredIds)) {
            return Response.json({ error: "usage_inventory_changed" }, { status: 503, headers: { "cache-control": "no-store" } });
          }
        }
        const accumulator = filteredAggregate.accumulator;
        const body = {
          ...accumulator.summarize(range, now, surface),
          ...(filteredAggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
            : unconfigured && filteredAggregate.usageInvalidRows ? { usageIncomplete: true as const } : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
          snapshotWindowStart: accumulator.snapshotWindow.start,
          snapshotWindowEnd: accumulator.snapshotWindow.end,
        };
        return usageReply(body);
      }

      const configuredApiKeyIds = (config.apiKeys ?? []).map(key => key.id);
      const aggregate = await getUsageAggregate({
        now,
        configuredApiKeyIds,
        managementUsageMaxReadBytes: effectiveReadLimit,
      });
      const baseAccumulator = aggregate.accumulator;
      const revisionReadAt = Date.now();
      const freshUntil = now + 60_000;
      const snapshotIdentity = `${usageLogIdentityKey(aggregate.revision)}\0${effectiveReadLimit}`;
      const revisionKey = `${usageLogRevisionKey(aggregate.revision)}\0${effectiveReadLimit}`;
      const lastSeenSize = aggregate.revision?.size ?? 0;
      const baseReadMetadata = {
        ...(aggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
        historyTruncated: false,
        truncatedPrefixBytes: 0,
        entriesTruncated: false,
        entriesDropped: 0,
        snapshotWindowStart: baseAccumulator.snapshotWindow.start,
        snapshotWindowEnd: baseAccumulator.snapshotWindow.end,
      } as const;
      const requestedSummary = {
        ...baseAccumulator.summarize(range, now, surface),
        ...baseReadMetadata,
      };
      const currentOverlayVersion = userCostOverlayVersion();
      const currentTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (currentOverlayVersion !== aggregate.overlayVersion
        || currentTimeZone !== aggregate.timeZone) {
        // The aggregate is internally consistent, but an input changed after
        // its scan. Serve it uncached and let the next request rebuild.
        return usageReply(presentUnfilteredUsageSummary(requestedSummary, everySource));
      }
      // Derived from the canonical constants rather than re-listed: a subset
      // literal type-checks perfectly happily, so a range added to the union
      // and forgotten here would never be warmed and never invalidated
      // alongside its siblings.
      const ranges: readonly UsageRange[] = USAGE_RANGES;
      const surfaces: readonly UsageSurface[] = USAGE_SURFACES;
      for (const nextRange of ranges) {
        for (const nextSurface of surfaces) {
          const nextSummary = nextRange === range && nextSurface === surface
              ? requestedSummary
              : {
                ...baseAccumulator.summarize(nextRange, now, nextSurface),
                ...baseReadMetadata,
              };
          setUsageSummaryCacheEntry(`${nextRange}:${nextSurface}`, {
            revisionKey,
            identityKey: snapshotIdentity,
            maxReadBytes: effectiveReadLimit,
            shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
            overlayVersion: aggregate.overlayVersion,
            timeZone: aggregate.timeZone,
            expiresAt: usageSummaryExpiresAt(nextRange, nextSurface, now),
            freshUntil,
            lastSeenSize,
            revisionReadAt,
            summary: nextSummary,
          });
        }
      }
      return usageReply(presentUnfilteredUsageSummary(requestedSummary, everySource));
    } catch {
      if (sessionGuard && sessionGuard(ctx, "dashboard")) return expiredUsageSession();
      // A missing ledger is handled as an empty installation by the reader. Reaching this catch
      // therefore means the report is unavailable, not that usage was measured as zero. Keep the
      // transport status aligned with the JEV projection above so every dashboard consumer can
      // retain its last valid snapshot instead of caching fabricated zero totals.
      return jsonResponse({ error: "read_failed" }, 500);
    }
  }

  if (url.pathname === "/api/storage/ledger" && req.method === "GET") {
    try {
      return jsonResponse(readUsageLedgerStatus({ compression: config.usageLedgerCompression === true }));
    } catch {
      return jsonResponse({ error: "ledger_status_failed" }, 500);
    }
  }

  if (url.pathname === "/api/storage/cleanup/preview" && req.method === "POST") {
    let body: { percent?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const percent = typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const preview = previewArchivedCleanup(percent);
    // Omit absolute host paths (codexHome / absPath) from the wire response.
    return jsonResponse({
      percent: preview.percent,
      count: preview.count,
      bytes: preview.bytes,
      digest: preview.digest,
      // Dashboard only lists a handful; count/bytes/digest already bind the full set.
      candidates: preview.candidates.slice(0, 50).map(({ relPath, bytes, mtimeMs, physicalRelPaths }) => ({
        relPath,
        bytes,
        mtimeMs,
        physicalRelPaths,
      })),
    });
  }

  if (url.pathname === "/api/storage/cleanup" && req.method === "POST") {
    let body: { percent?: unknown; mode?: unknown; digest?: unknown; _test?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const percent = typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const mode = body?.mode;
    if (mode !== "quarantine" && mode !== "permanent") {
      return jsonResponse({ error: "invalid_mode" }, 400);
    }
    const digest = typeof body?.digest === "string" ? body.digest : "";
    const testHooks =
      process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1" &&
      body &&
      typeof body === "object" &&
      "_test" in body
        ? pickWireCleanupTestHooks(body._test)
        : undefined;
    try {
      const result = await runArchivedCleanupJob({
        percent,
        mode: mode as CleanupMode,
        digest,
        ...(testHooks ? { _test: testHooks } : {}),
      });
      if (!result.ok) {
        const status =
          result.error === "codex_busy"
            || result.error === "stale_preview"
            || result.error === "referenced_history"
            || result.error === "pinned_thread"
            || result.error === "storage_mutation_busy"
            || result.error === "restore_pending_overlap"
            ? 409
            : result.error === "invalid_mode" || result.error === "invalid_digest"
              ? 400
              : 500;
        const messages: Record<string, string> = {
          codex_busy: "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy: "Another storage cleanup or restore is in progress — try again shortly.",
          stale_preview: "Archived files changed since preview — run Preview again.",
          restore_pending_overlap: "Selected archives overlap an incomplete trash restore — finish or retry restore first.",
          referenced_history: "Selected archives are still referenced by forked or paginated history.",
          pinned_thread: "Selected archives include a pinned thread — unpin it in Codex before cleanup.",
          invalid_digest: "Preview digest is missing or invalid.",
          invalid_mode: "mode must be quarantine or permanent.",
          fs_failed: "Filesystem cleanup failed. Some changes may already be applied — check CODEX_HOME/.trash and any recovery path in the response.",
          db_reconcile_failed: "Could not update Codex state database.",
          cleanup_failed: "Cleanup failed.",
        };
        return jsonResponse({
          ok: false,
          error: result.error ?? "cleanup_failed",
          message: messages[result.error ?? ""] ?? messages.cleanup_failed,
          ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        }, status);
      }
      return jsonResponse({
        ok: true,
        mode: result.mode,
        percent: result.percent,
        count: result.count,
        bytes: result.bytes,
        ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        removedPaths: result.removedPaths,
        ...(result.skippedReferencedPaths?.length ? { skippedReferencedPaths: result.skippedReferencedPaths } : {}),
      });
    } catch {
      return jsonResponse({
        ok: false,
        error: "cleanup_failed",
        message: "Cleanup failed.",
      }, 500);
    }
  }

  if (url.pathname === "/api/storage/trash" && req.method === "GET") {
    try {
      const entries = listTrashEntries();
      return jsonResponse({
        entries: entries.map(({ id, epoch, fileCount, bytes, quarantinedAt, mode }) => ({
          id,
          epoch,
          fileCount,
          bytes,
          ...(quarantinedAt !== undefined ? { quarantinedAt } : {}),
          ...(mode ? { mode } : {}),
        })),
      });
    } catch {
      return jsonResponse({ error: "trash_list_failed", entries: [] }, 500);
    }
  }

  if (url.pathname === "/api/storage/trash/restore/test-stream" && req.method === "GET") {
    if (process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1") {
      const stream = getRestoreTrashTestStreamResponse();
      if (stream) return stream;
    }
    // Always answer this test-only path — never fall through to the GUI SPA (200 HTML).
    return jsonResponse({ error: "not_available" }, 404);
  }

  if (url.pathname === "/api/storage/trash/restore" && req.method === "POST") {
    let body: { id?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id.trim()) {
      return jsonResponse({ error: "invalid_trash", message: "Trash entry id is required." }, 400);
    }
    try {
      const result = await runRestoreTrashEntryJob(id);
      if (!result.ok) {
        const status =
          result.error === "codex_busy"
            || result.error === "dest_exists"
            || result.error === "storage_mutation_busy"
            ? 409
            : result.error === "missing_trash"
              ? 404
              : result.error === "invalid_trash"
                ? 400
                : 500;
        const messages: Record<RestoreErrorCode, string> = {
          invalid_trash: "Trash entry id is missing or invalid.",
          missing_trash: "Trash entry was not found.",
          codex_busy: "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy: "Another storage cleanup or restore is in progress — try again shortly.",
          dest_exists: "Restore destination already exists — remove or rename the archived file and retry.",
          fs_failed: "Filesystem restore failed. Some files may already be restored — check archived_sessions and .trash.",
          db_reconcile_failed: "Could not restore Codex state database rows.",
          restore_failed: "Restore failed.",
          restore_worker_timeout: "Restore took too long (over 10 minutes) and was stopped.",
          restore_worker_aborted: "Restore was cancelled during shutdown.",
          restore_worker_failed: "Restore worker crashed or failed unexpectedly.",
        };
        const errorCode = result.error ?? "restore_failed";
        const baseMessage = messages[errorCode] ?? messages.restore_failed;
        const message =
          result.message && errorCode === "restore_worker_failed"
            ? `${baseMessage} (${result.message})`
            : baseMessage;
        return jsonResponse({
          ok: false,
          error: errorCode,
          message,
          count: result.count,
          bytes: result.bytes,
          restoredPaths: result.restoredPaths,
          ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        }, status);
      }
      return jsonResponse({
        ok: true,
        trashDir: result.trashDir,
        count: result.count,
        bytes: result.bytes,
        restoredPaths: result.restoredPaths,
      });
    } catch {
      return jsonResponse({
        ok: false,
        error: "restore_failed",
        message: "Restore failed.",
      }, 500);
    }
  }

  if (url.pathname === "/api/storage/cleanup-policy/test-stream" && req.method === "GET") {
    const stream = getStorageCleanupPolicyTestStreamResponse();
    if (stream) return stream;
    // Production: hook is off. Return an explicit JSON 404 — do not fall through to the GUI.
    return jsonResponse({ error: "not_found" }, 404);
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "GET") {
    const policy = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    return jsonResponse({
      ...policy,
      job: getStorageCleanupPolicyJobState(),
    });
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const previous = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    const parsed = parseStorageCleanupPolicyInput(raw, previous);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    // Never enable implicitly: if client omitted enabled, keep previous (default false).
    const body = raw as Record<string, unknown>;
    if (body.enabled === undefined) parsed.policy.enabled = previous.enabled;
    const saved = writeStorageCleanupPolicyToConfig(parsed.policy);
    config.storageCleanupPolicy = saved;
    return jsonResponse({ ok: true, policy: saved, job: getStorageCleanupPolicyJobState() });
  }

  if (url.pathname === "/api/storage/cleanup-policy/run" && req.method === "POST") {
    try {
      const accepted = requestStorageCleanupPolicyRun({ reason: "manual", force: true });
      if (!accepted.accepted) {
        return jsonResponse({
          ok: false,
          started: false,
          error: "already_running",
          message: "A cleanup policy run is already in progress.",
          job: accepted.state,
          policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
        }, 409);
      }
      // Return promptly — clients poll GET for skip/defer/success/error outcomes.
      return jsonResponse({
        ok: true,
        started: true,
        job: accepted.state,
        policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
      });
    } catch {
      return jsonResponse({ ok: false, error: "cleanup_failed" }, 500);
    }
  }

  return null;
}
