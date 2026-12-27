import { isAnthropicInstanceId } from "../../src/providers/anthropic-instance-id";
/**
 * One GUI client for the unified pool-settings contract.
 *
 * Before this, three fetchers spoke three shapes for the same two fields: the Codex threshold
 * write, the Codex strategy write with `accountPool`-prefixed response keys, and the Anthropic
 * pool read/write. `/api/pool/settings` answers identically for every kind, so the transport
 * collapses to this module and the components above keep their own presentation.
 */
import {
  normalizeAccountPoolQuotaWindow,
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  type AccountPoolQuotaWindow,
  type AccountPoolStrategy,
} from "./account-pool-strategy";

/** The Codex pool is addressed by its provider id like any other kind. */
export const CODEX_POOL_PROVIDER = "openai";

export type PoolSettingsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type PoolCircuitState = "closed" | "open" | "half-open";
export type ApiKeyCacheAffinityMode = "auto" | "session" | "turn" | "off";
export interface AnthropicModelRouteSummary {
  name?: string;
  models: string[];
  accounts: string[];
  fallback?: boolean;
}

export interface PoolSettings {
  provider: string;
  kind: "codex" | "anthropic" | "generic" | "api-key";
  supported: string[];
  enabled: boolean | null;
  enabledEffective: boolean;
  strategy: AccountPoolStrategy;
  /** Unnormalized server strategy string (covers generic-only strategies like `least-loaded` / `sticky-cache`). */
  rawStrategy: string | null;
  stickyLimit: number;
  autoSwitchThreshold: number | null;
  quotaWindow: AccountPoolQuotaWindow | null;
  maxConcurrentPerAccount: number | null;
  /** Keep native Claude Code Messages on first-party Anthropic when their route permits. */
  nativeMessages: boolean | null;
  cacheAffinity: ApiKeyCacheAffinityMode | null;
  circuitState: PoolCircuitState;
  accountCircuitStates: Record<string, PoolCircuitState>;
  routes: AnthropicModelRouteSummary[] | null;
  routesError?: string;
  inert: boolean;
  warning?: "config_bookkeeping_failed";
}

/** Fields a caller may write. Named in GUI terms; mapped to the wire below. */
export interface PoolSettingsWrite {
  enabled?: boolean;
  strategy?: string | null;
  stickyLimit?: number;
  /** GUI callers say "threshold"; the contract says autoSwitchThreshold. */
  threshold?: number;
  quotaWindow?: AccountPoolQuotaWindow;
  maxConcurrentPerAccount?: number | null;
  nativeMessages?: boolean;
  cacheAffinity?: ApiKeyCacheAffinityMode;
  routes?: AnthropicModelRouteSummary[] | null;
}

function parseCircuitState(value: unknown): PoolCircuitState {
  return value === "open" || value === "half-open" ? value : "closed";
}

function parseAccountCircuitStates(value: unknown): Record<string, PoolCircuitState> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, PoolCircuitState> = {};
  for (const [id, state] of Object.entries(value as Record<string, unknown>)) {
    out[id] = parseCircuitState(state);
  }
  return out;
}

function parseCacheAffinity(value: unknown): ApiKeyCacheAffinityMode | null {
  return value === "auto" || value === "session" || value === "turn" || value === "off" ? value : null;
}

function parseRoutes(value: unknown): AnthropicModelRouteSummary[] | null {
  if (!Array.isArray(value)) return null;
  const rows: AnthropicModelRouteSummary[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const models = Array.isArray(item.models) ? item.models.filter((m): m is string => typeof m === "string") : [];
    const accounts = Array.isArray(item.accounts) ? item.accounts.filter((a): a is string => typeof a === "string") : [];
    rows.push({
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
      models,
      accounts,
      ...(typeof item.fallback === "boolean" ? { fallback: item.fallback } : {}),
    });
  }
  return rows;
}

function toDto(json: unknown, provider: string, fallback?: PoolSettingsWrite): PoolSettings {
  const raw = (json ?? {}) as Record<string, unknown>;
  const threshold = raw.autoSwitchThreshold ?? fallback?.threshold;
  const rawStrategyValue = typeof raw.strategy === "string" ? raw.strategy : fallback?.strategy ?? null;
  const capValue = raw.maxConcurrentPerAccount !== undefined ? raw.maxConcurrentPerAccount : fallback?.maxConcurrentPerAccount;
  const affinityValue = raw.cacheAffinity !== undefined ? raw.cacheAffinity : fallback?.cacheAffinity;
  return {
    provider,
    kind: raw.kind === "codex" || raw.kind === "anthropic" || raw.kind === "api-key" ? raw.kind : "generic",
    supported: Array.isArray(raw.supported) ? raw.supported.filter((f): f is string => typeof f === "string") : [],
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
    enabledEffective: raw.enabledEffective === true,
    // Fall back to what was asked for when the response omits a field. A management write may
    // answer 204, and reporting the normalizer default there would silently show the operator
    // a different value than the one they just saved.
    strategy: normalizeAccountPoolStrategy(raw.strategy ?? fallback?.strategy),
    rawStrategy: rawStrategyValue,
    stickyLimit: normalizeAccountPoolStickyLimit(raw.stickyLimit ?? fallback?.stickyLimit),
    autoSwitchThreshold: typeof threshold === "number" ? threshold : null,
    quotaWindow: (raw.quotaWindow ?? fallback?.quotaWindow) === undefined || raw.quotaWindow === null
      ? null
      : normalizeAccountPoolQuotaWindow(raw.quotaWindow ?? fallback?.quotaWindow),
    maxConcurrentPerAccount: typeof capValue === "number" && Number.isInteger(capValue) ? capValue : null,
    // Provider scope wins over a mismatched kind. Present malformed values fail closed;
    // only an absent field may use the submitted value (including false after a 204).
    nativeMessages: !isAnthropicInstanceId(provider) ? null
      : Object.hasOwn(raw, "nativeMessages") ? raw.nativeMessages === true
        : fallback?.nativeMessages ?? true,
    cacheAffinity: parseCacheAffinity(affinityValue),
    circuitState: parseCircuitState(raw.circuitState),
    accountCircuitStates: parseAccountCircuitStates(raw.accountCircuitStates),
    routes: raw.routes === null ? null : parseRoutes(raw.routes),
    ...(typeof raw.routesError === "string" && raw.routesError ? { routesError: raw.routesError } : {}),
    inert: raw.inert === true,
    ...(raw.warning === "config_bookkeeping_failed" ? { warning: raw.warning } : {}),
  };
}

/**
 * Map GUI field names onto the wire, and ALWAYS send `provider`.
 *
 * This is not ceremony. The route ignores a field it does not know, so a body that still said
 * `threshold` would return 200 and write nothing -- and `putAutoSwitchThreshold` only inspects
 * `response.ok`, so every save would report success while changing no setting. Silent success
 * is worse than a visible failure, which is why the mapping lives here rather than at each
 * call site where one of three could forget it.
 */
export function poolSettingsRequestBody(provider: string, fields: PoolSettingsWrite): Record<string, unknown> {
  return {
    provider,
    ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
    ...(fields.strategy !== undefined ? { strategy: fields.strategy } : {}),
    ...(fields.stickyLimit !== undefined ? { stickyLimit: fields.stickyLimit } : {}),
    ...(fields.threshold !== undefined ? { autoSwitchThreshold: fields.threshold } : {}),
    ...(fields.quotaWindow !== undefined ? { quotaWindow: fields.quotaWindow } : {}),
    ...(fields.maxConcurrentPerAccount !== undefined ? { maxConcurrentPerAccount: fields.maxConcurrentPerAccount } : {}),
    ...(fields.cacheAffinity !== undefined ? { cacheAffinity: fields.cacheAffinity } : {}),
    ...(isAnthropicInstanceId(provider) && fields.nativeMessages !== undefined ? { nativeMessages: fields.nativeMessages } : {}),
    ...(isAnthropicInstanceId(provider) && fields.routes !== undefined ? { routes: fields.routes } : {}),
  };
}

export async function clearOAuthAccountCooldown(
  apiBase: string,
  provider: string,
  accountId: string,
  fetchImpl: PoolSettingsFetch = (input, init) => fetch(input, init),
  init?: RequestInit,
): Promise<{ ok: boolean; cleared: boolean }> {
  try {
    const response = await fetchImpl(`${apiBase}/api/oauth/accounts/clear-cooldown`, {
      ...init,
      method: "POST",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      body: JSON.stringify({ provider, accountId }),
    });
    if (!response.ok) return { ok: false, cleared: false };
    const body = await response.json().catch(() => ({})) as { cleared?: unknown };
    return { ok: true, cleared: body.cleared === true };
  } catch {
    return { ok: false, cleared: false };
  }
}

export async function getPoolSettings(
  apiBase: string,
  provider: string,
  fetchImpl: PoolSettingsFetch = (input, init) => fetch(input, init),
  init?: RequestInit,
): Promise<PoolSettings | null> {
  try {
    const response = await fetchImpl(`${apiBase}/api/pool/settings?provider=${encodeURIComponent(provider)}`, init);
    if (!response.ok) return null;
    // No empty-body tolerance on the READ. `toDto` fills defaults, so `{}` would render as a
    // disabled pool with default values and the panel would treat that as a loaded state --
    // letting the next save overwrite the real configuration from fabricated input. A read
    // with no parseable body is a failed read. The write below is the opposite case: there,
    // an empty 2xx is a real success and the fallback is the settings just sent.
    return toDto(await response.json(), provider);
  } catch {
    return null;
  }
}

/** The API could not establish whether the write reached disk; callers must reload. */
export class PoolSettingsSaveStateUnknownError extends Error {
  readonly code = "config_save_state_unknown";
  constructor() {
    super("config_save_state_unknown");
    this.name = "PoolSettingsSaveStateUnknownError";
  }
}

export async function putPoolSettings(
  apiBase: string,
  provider: string,
  fields: PoolSettingsWrite,
  fetchImpl: PoolSettingsFetch = (input, init) => fetch(input, init),
  init?: RequestInit,
  fallback: PoolSettingsWrite = fields,
): Promise<PoolSettings | null> {
  try {
    const response = await fetchImpl(`${apiBase}/api/pool/settings`, {
      ...init,
      method: "PUT",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      body: JSON.stringify(poolSettingsRequestBody(provider, fields)),
    });
    if (!response.ok) {
      if (isAnthropicInstanceId(provider) && response.status === 409) {
        const failure = await response.json().catch(() => null);
        if (failure?.code === "config_save_state_unknown") throw new PoolSettingsSaveStateUnknownError();
      }
      return null;
    }
    // A 2xx with no parseable body is still a successful write; the old per-route clients
    // only inspected response.ok and a management PUT may answer 204.
    return toDto(await response.json().catch(() => ({})), provider, fallback);
  } catch (error) {
    if (error instanceof PoolSettingsSaveStateUnknownError) throw error;
    return null;
  }
}

/**
 * Codex strategy/sticky write. A partial update can preserve the other field on an empty reply.
 *
 * It lives HERE rather than in `account-pool-strategy.ts` for a structural reason: that module
 * owns the value normalizers this one imports, so putting the transport there too would make the
 * two modules import each other. The first draft papered over that with a dynamic import and the
 * bundler called it out as ineffective, which was the cycle telling on itself.
 */
export async function putCodexPoolStrategy(
  apiBase: string,
  body: { strategy?: AccountPoolStrategy; stickyLimit?: number },
  fetchImpl: PoolSettingsFetch = (input, init) => fetch(input, init),
  current?: { strategy: AccountPoolStrategy; stickyLimit: number },
): Promise<{ ok: true; strategy: AccountPoolStrategy; stickyLimit: number } | { ok: false }> {
  if (body.strategy === undefined && body.stickyLimit === undefined) return { ok: false };
  const settings = await putPoolSettings(apiBase, CODEX_POOL_PROVIDER, body, fetchImpl, undefined, {
    strategy: body.strategy ?? current?.strategy,
    stickyLimit: body.stickyLimit ?? current?.stickyLimit,
  });
  if (!settings) return { ok: false };
  return { ok: true, strategy: settings.strategy, stickyLimit: settings.stickyLimit };
}
