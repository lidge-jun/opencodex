import { parseAccountPoolStrategy, parseCodexAccountPoolStrategy } from "../../oauth/pool-kernel";
import { ConfigMutationLockError } from "../../config/mutation-lock";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { parseAnthropicModelRoutes } from "../../oauth/anthropic-model-routes";
import { resolveAnthropicAccountPoolConfig } from "../../oauth/anthropic-pool-config";
import { parseAccountPoolQuotaWindow } from "../../oauth/anthropic-routing";
import type { PoolSettingsKind } from "../../oauth/pool-settings-capability";
import type { ApiKeyCacheAffinityMode } from "../../providers/account-pool/unified-pool-contract";
import type { AnthropicInstanceId } from "../../providers/anthropic-instance";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { persistAnthropicPoolPatch, writeAnthropicPoolSettings } from "./anthropic-pool-settings";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { commitPoolPatch } from "./provider-patch-transaction";
import { isPlainRecord } from "./request-input";

type PoolSettings = typeof import("../../oauth/pool-settings-capability");
type ApiKeyPool = typeof import("../../providers/account-pool/unified-pool-contract");
type PoolFields = Record<string, unknown>;

function parsePoolStrategy(
  kind: PoolSettingsKind,
  provider: string,
  value: unknown,
  { parseGenericPoolStrategy }: PoolSettings,
  { parseApiKeyPoolStrategy }: ApiKeyPool,
) {
  if (kind === "api-key") {
    const strategy = value == null ? value : parseApiKeyPoolStrategy(value);
    if (strategy === null && value !== null) {
      return jsonResponse({ error: "strategy must be one of: round-robin, fill-first, quota, or null" }, 400);
    }
    return { kind, strategy } as const;
  }
  if (kind === "generic") {
    const strategy = value == null ? value : parseGenericPoolStrategy(value, provider);
    if (strategy !== null || value === null) return { kind, strategy } as const;
  } else if (kind === "codex") {
    const strategy = value === undefined ? undefined : parseCodexAccountPoolStrategy(value);
    if (strategy !== null) return { kind, strategy } as const;
  } else {
    const strategy = value === undefined ? undefined : parseAccountPoolStrategy(value);
    if (strategy !== null) return { kind, strategy } as const;
  }
  const extra = kind === "anthropic" ? "reset-near-weighted"
    : kind === "codex" ? "reset-first, reset-near-weighted, preserve-long-quota"
    : provider === "kiro" ? "reset-first, sticky-cache, least-loaded" : "reset-first, sticky-cache";
  return jsonResponse({ error: `strategy must be one of: quota, round-robin, fill-first, ${extra}` }, 400);
}

function parsePoolOptions(kind: PoolSettingsKind, fields: PoolFields, { parseApiKeyCacheAffinity }: ApiKeyPool) {
  const failover = fields.upstreamFailoverThreshold;
  if (failover !== undefined && (kind !== "codex" || typeof failover !== "number"
    || !Number.isInteger(failover) || failover < 0 || failover > 20)) {
    return jsonResponse({ error: "upstreamFailoverThreshold requires Codex and an integer 0-20" }, 400);
  }
  let nativeMessages: boolean | undefined;
  if (Object.hasOwn(fields, "nativeMessages")) {
    if (kind !== "anthropic") return jsonResponse({ error: "nativeMessages is only part of the anthropic pool contract" }, 400);
    if (typeof fields.nativeMessages !== "boolean") return jsonResponse({ error: "nativeMessages must be a boolean" }, 400);
    nativeMessages = fields.nativeMessages;
  }
  let cacheAffinity: ApiKeyCacheAffinityMode | undefined;
  if (Object.hasOwn(fields, "cacheAffinity")) {
    if (kind !== "api-key") return jsonResponse({ error: "cacheAffinity is only part of the api-key pool contract" }, 400);
    const parsed = parseApiKeyCacheAffinity(fields.cacheAffinity);
    if (parsed === null) return jsonResponse({ error: "cacheAffinity must be one of: auto, session, turn, off" }, 400);
    cacheAffinity = parsed;
  }
  return { failover, nativeMessages, cacheAffinity };
}

function parsePoolLimits(kind: PoolSettingsKind, fields: PoolFields, {
  parseGenericStickyLimit, parseGenericAutoSwitchThreshold,
}: PoolSettings) {
  let stickyLimit: number | undefined;
  if (fields.stickyLimit !== undefined && !(kind === "generic" && fields.stickyLimit === null)) {
    if (kind === "api-key") return jsonResponse({ error: "stickyLimit is not part of the api-key pool contract" }, 400);
    const parsed = parseGenericStickyLimit(fields.stickyLimit);
    if (parsed === null) return jsonResponse({ error: "stickyLimit must be an integer 1-100" }, 400);
    stickyLimit = parsed;
  }
  let autoSwitchThreshold: number | undefined;
  if (fields.autoSwitchThreshold !== undefined && !(kind === "generic" && fields.autoSwitchThreshold === null)) {
    if (kind === "api-key") return jsonResponse({ error: "autoSwitchThreshold is not part of the api-key pool contract" }, 400);
    const parsed = parseGenericAutoSwitchThreshold(fields.autoSwitchThreshold);
    if (parsed === null) return jsonResponse({ error: "autoSwitchThreshold must be an integer 0-100" }, 400);
    autoSwitchThreshold = parsed;
  }
  return {
    stickyLimit: fields.stickyLimit === null ? null : stickyLimit,
    autoSwitchThreshold: fields.autoSwitchThreshold === null ? null : autoSwitchThreshold,
  };
}

function parsePoolRouting(kind: PoolSettingsKind, provider: string, fields: PoolFields, { parseKiroAccountCap }: PoolSettings) {
  if (Object.hasOwn(fields, "routes") && kind !== "anthropic") return jsonResponse({ error: "routes are only part of the anthropic pool contract" }, 400);
  const parsedRoutes = Object.hasOwn(fields, "routes") && fields.routes !== null
    ? parseAnthropicModelRoutes(fields.routes) : null;
  if (parsedRoutes && !parsedRoutes.ok) return jsonResponse({ error: parsedRoutes.error }, 400);
  if (fields.quotaWindow !== undefined && kind !== "anthropic") {
    return jsonResponse({ error: "quotaWindow is only part of the anthropic pool contract" }, 400);
  }
  let quotaWindow: NonNullable<ReturnType<typeof parseAccountPoolQuotaWindow>> | undefined;
  if (fields.quotaWindow !== undefined) {
    const parsed = parseAccountPoolQuotaWindow(fields.quotaWindow);
    if (parsed === null) return jsonResponse({ error: "quotaWindow must be one of: five-hour, weekly, max-utilization" }, 400);
    quotaWindow = parsed;
  }
  if (fields.enabled !== undefined) {
    if (kind === "codex" || kind === "api-key") return jsonResponse({ error: `enabled is not part of the ${kind} pool contract` }, 400);
    if (typeof fields.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
  }
  let accountCap: number | null | undefined;
  if (fields.maxConcurrentPerAccount !== undefined) {
    if (provider !== "kiro" || kind !== "generic") return jsonResponse({ error: "maxConcurrentPerAccount is only supported for Kiro OAuth" }, 400);
    accountCap = fields.maxConcurrentPerAccount === null ? null : parseKiroAccountCap(fields.maxConcurrentPerAccount);
    if (accountCap === null && fields.maxConcurrentPerAccount !== null) return jsonResponse({ error: "maxConcurrentPerAccount must be an integer 1-100 or null" }, 400);
  }
  return { routes: fields.routes === null ? null : parsedRoutes?.routes, quotaWindow, enabled: fields.enabled, accountCap };
}

function parsePoolPatch(kind: PoolSettingsKind, provider: string, fields: PoolFields, settings: PoolSettings, keys: ApiKeyPool) {
  const options = parsePoolOptions(kind, fields, keys);
  if (options instanceof Response) return options;
  const strategy = parsePoolStrategy(kind, provider, fields.strategy, settings, keys);
  if (strategy instanceof Response) return strategy;
  const limits = parsePoolLimits(kind, fields, settings);
  if (limits instanceof Response) return limits;
  const routing = parsePoolRouting(kind, provider, fields, settings);
  if (routing instanceof Response) return routing;
  return { ...strategy, ...options, ...limits, ...routing };
}

type PoolPatch = Exclude<ReturnType<typeof parsePoolPatch>, Response>;

function saveAnthropicPool(
  config: OcxConfig,
  provider: AnthropicInstanceId,
  patch: Extract<PoolPatch, { kind: "anthropic" }>,
  { unifiedPoolSettingsDto }: PoolSettings,
): Response {
  const saved = persistAnthropicPoolPatch(config, provider, target => {
    const pool = { ...resolveAnthropicAccountPoolConfig(target, provider) };
    if (patch.nativeMessages !== undefined) pool.nativeMessages = patch.nativeMessages;
    if (patch.enabled !== undefined) pool.enabled = patch.enabled;
    if (patch.strategy !== undefined) pool.strategy = patch.strategy;
    if (patch.stickyLimit != null) pool.stickyLimit = patch.stickyLimit;
    if (patch.autoSwitchThreshold != null) pool.autoSwitchThreshold = patch.autoSwitchThreshold;
    if (patch.quotaWindow !== undefined) pool.quotaWindow = patch.quotaWindow;
    if (patch.routes === null) delete pool.routes;
    else if (patch.routes !== undefined) pool.routes = patch.routes;
    writeAnthropicPoolSettings(target, provider, pool);
    return { changed: true, value: pool };
  });
  if (saved.status === "failed") return saved.response;
  return jsonResponse({ ...unifiedPoolSettingsDto(config, provider, patch.kind), ...(saved.warning ? { warning: saved.warning } : {}) });
}

function applyPoolPatch(config: OcxConfig, provider: string, patch: Exclude<PoolPatch, { kind: "anthropic" }>): void {
  const { kind, strategy, failover, stickyLimit, autoSwitchThreshold, cacheAffinity, enabled, accountCap } = patch;
  if (kind === "codex") {
    if (failover !== undefined) config.upstreamFailoverThreshold = failover;
    if (strategy !== undefined) config.accountPoolStrategy = strategy;
    if (stickyLimit != null) config.accountPoolStickyLimit = stickyLimit;
    if (autoSwitchThreshold != null) config.autoSwitchThreshold = autoSwitchThreshold;
  } else if (kind === "api-key") {
    const prov = config.providers[provider]!;
    if (strategy === null) delete prov.apiKeyPoolStrategy;
    else if (strategy !== undefined) prov.apiKeyPoolStrategy = strategy;
    if (cacheAffinity !== undefined) prov.cacheAffinity = cacheAffinity;
  } else {
    const prov = config.providers[provider]!;
    const next = { ...(prov.oauthAccountFailover ?? {}) };
    if (enabled !== undefined) next.enabled = enabled;
    if (strategy === null) delete next.strategy;
    else if (strategy !== undefined) next.strategy = strategy;
    if (accountCap === null) delete next.maxConcurrentPerAccount;
    else if (accountCap !== undefined) next.maxConcurrentPerAccount = accountCap;
    if (stickyLimit === null) delete next.stickyLimit;
    else if (stickyLimit != null) next.stickyLimit = stickyLimit;
    if (autoSwitchThreshold === null) delete next.autoSwitchThreshold;
    else if (autoSwitchThreshold != null) next.autoSwitchThreshold = autoSwitchThreshold;
    if (Object.keys(next).length > 0) prov.oauthAccountFailover = next;
    else delete prov.oauthAccountFailover;
  }
}

function savePoolSettings(config: OcxConfig, provider: string, patch: PoolPatch, settings: PoolSettings): Response {
  if (patch.kind === "anthropic") return saveAnthropicPool(config, provider as AnthropicInstanceId, patch, settings);
  const { kind } = patch;
  const { poolSettingsCapability, unifiedPoolSettingsDto } = settings;
  const poolChanged = new Error("Pool provider changed before save");
  try {
    commitPoolPatch(config, () => {
      if (poolSettingsCapability(provider, config.providers[provider]) !== kind) throw poolChanged;
      applyPoolPatch(config, provider, patch);
    });
  } catch (error) {
    if (error === poolChanged) return jsonResponse({ error: poolChanged.message }, 409);
    if (error instanceof ConfigMutationLockError) {
      return jsonResponse({ error: "Configuration is busy; retry shortly", code: "CONFIG_MUTATION_LOCK_UNAVAILABLE" }, 503);
    }
    throw error;
  }
  reconcileLiveStateStores();
  return jsonResponse(unifiedPoolSettingsDto(config, provider, kind));
}

async function poolSettings({ req, url, config }: ManagementContext): Promise<Response> {
  const settings = await import("../../oauth/pool-settings-capability");
  const keys = await import("../../providers/account-pool/unified-pool-contract");
  const fields = req.method === "GET" ? {} : await readManagementJsonBodyOr(req, undefined);
  if (fields === undefined) return jsonResponse({ error: "Invalid JSON" }, 400);
  if (!isPlainRecord(fields)) {
    return jsonResponse({ error: "body must be an object" }, 400);
  }
  const provider = req.method === "GET"
    ? (url.searchParams.get("provider") ?? "").trim().toLowerCase()
    : (typeof fields.provider === "string" ? fields.provider.trim().toLowerCase() : "");
  const kind = provider ? settings.poolSettingsCapability(provider, config.providers?.[provider]) : null;
  if (!provider || !kind) {
    return jsonResponse({ error: "pool settings are only available for the codex, anthropic, generic OAuth and api-key pools" }, 400);
  }
  if (req.method === "GET") return jsonResponse(settings.unifiedPoolSettingsDto(config, provider, kind));
  const patch = parsePoolPatch(kind, provider, fields, settings, keys);
  if (patch instanceof Response) return patch;
  return savePoolSettings(config, provider, patch, settings);
}

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  const { url, req } = ctx;
  if (url.pathname === "/api/pool/settings" && (req.method === "GET" || req.method === "PUT")) return poolSettings(ctx);
  return null;
}
