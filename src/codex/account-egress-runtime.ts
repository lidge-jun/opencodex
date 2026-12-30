import { existsSync } from "node:fs";
import { getConfigPath, loadConfig } from "../config";
import { configLoadFellBack, fileBackedConfigPath } from "../config/rebase-provenance";
import { providerEgressFetchInit, resolveProviderEgress, type PoolAccountRoute } from "../lib/provider-egress";
import { configuredOutboundFetch } from "../lib/proxy-env";
import type { OcxConfig, OcxProviderConfig } from "../types";
import { codexAccountEgressRoute } from "./account-egress";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";

// Routes for Codex pool calls that run without a request's config in hand: token refresh, usage
// (WHAM) probes, model discovery, reset credits, warmup and the post-login usage read.
export type CodexAccountEgressConfig = Pick<OcxConfig, "codexAccounts" | "providers">;

export interface CodexAccountEgressBinding {
  config: CodexAccountEgressConfig;
  configPath: string;
  degraded: boolean;
}

let live: CodexAccountEgressBinding | undefined;

export function bindCodexAccountEgressConfig(config: CodexAccountEgressConfig): CodexAccountEgressBinding {
  const configPath = getConfigPath();
  live = { config, configPath, degraded: configLoadFellBack(configPath) && existsSync(configPath) };
  return live;
}

/** Reinstall a binding exactly as it was captured, with its own config home and load state. */
export function restoreCodexAccountEgressBinding(binding: CodexAccountEgressBinding): void {
  live = binding;
}

/** Detach the live binding; with a config, only when it is still the bound one. */
export function unbindCodexAccountEgressConfig(config?: CodexAccountEgressConfig): void {
  if (!config || live?.config === config) live = undefined;
}

/** Tests only. */
export function resetCodexAccountEgressConfigForTests(): void {
  live = undefined;
}

export class CodexAccountRouteUnavailableError extends Error {
  override readonly name = "CodexAccountRouteUnavailableError";
}

export const CODEX_POOL_PROVIDER = "openai";

const UNREADABLE = "Codex account routing configuration could not be loaded; refusing to send without it";

function routingConfig(): CodexAccountEgressConfig | undefined {
  const configPath = getConfigPath();
  if (live && live.configPath === configPath) {
    if (live.degraded) throw new CodexAccountRouteUnavailableError(UNREADABLE);
    return live.config;
  }
  if (!existsSync(configPath)) return undefined;
  const config = loadConfig();
  if (fileBackedConfigPath(config) === undefined || configLoadFellBack(configPath)) {
    throw new CodexAccountRouteUnavailableError(UNREADABLE);
  }
  return config;
}

interface CodexAccountRouting {
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  account?: PoolAccountRoute;
}

export interface CodexAccountRoutingOptions {
  config?: CodexAccountEgressConfig;
  newLogin?: boolean;
}

export function codexAccountRouting(
  accountId: string | null | undefined, options: CodexAccountRoutingOptions = {},
): CodexAccountRouting | undefined {
  if (!accountId || accountId === MAIN_CODEX_ACCOUNT_ID) return undefined;
  const source = options.config ?? routingConfig();
  if (!source) {
    if (options.newLogin === true) return undefined;
    throw new CodexAccountRouteUnavailableError("no Codex account routing configuration exists; refusing to send a stored pool credential");
  }
  const row = source.codexAccounts?.find(candidate => candidate.id === accountId);
  if (row?.isMain === true) return undefined;
  if (!row && options.newLogin !== true) {
    throw new CodexAccountRouteUnavailableError("this Codex pool account is not configured; refusing to send its credential");
  }
  const account = codexAccountEgressRoute(source, accountId);
  const providerConfig = source.providers?.[CODEX_POOL_PROVIDER];
  const provider = { proxy: providerConfig?.proxy, noProxy: providerConfig?.noProxy };
  if (!account && provider.proxy === undefined && provider.noProxy === undefined) return undefined;
  return { provider, ...(account ? { account } : {}) };
}

function routeInit(routing: CodexAccountRouting, input: RequestInfo | URL): { proxy?: string | false } {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return providerEgressFetchInit(resolveProviderEgress({ providerName: CODEX_POOL_PROVIDER, provider: routing.provider, url, account: routing.account }));
}

/** Throws what a send to this URL would be refused with, before anything leaves. */
export function assertCodexAccountRoute(accountId: string, url: string): void {
  const routing = codexAccountRouting(accountId);
  if (routing) routeInit(routing, url);
}

export function codexAccountFetch(
  accountId: string | null | undefined, options: CodexAccountRoutingOptions & { base?: typeof globalThis.fetch } = {},
): typeof globalThis.fetch {
  const { base } = options;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const routing = codexAccountRouting(accountId, options);
    if (!routing) return (base ?? fetch)(input, init);
    return configuredOutboundFetch(input, { ...init, ...routeInit(routing, input) } as RequestInit, base);
  }) as typeof globalThis.fetch;
}
