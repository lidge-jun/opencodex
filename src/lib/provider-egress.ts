import type { OcxProviderConfig } from "../types";
import type { PoolAccountEgress } from "../types/pool-account";
import { explicitProxyExemptedError, isSocks5ProxyUrl, noProxyMatches, processNoProxyExempts } from "./proxy-env";

export class InvalidProviderEgressError extends Error {
  override readonly name = "InvalidProviderEgressError";
  constructor(
    readonly field: "proxy" | "noProxy",
    /** The failure on its own, so configuration surfaces can phrase it their own way. */
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

/** The literal an operator writes to pin one provider to direct egress. */
export const PROVIDER_EGRESS_DIRECT = "direct";

export type ProviderEgress =
  | { kind: "inherit" }
  | { kind: "direct"; reason: "configured" | "noProxy" }
  | { kind: "proxy"; proxyUrl: string; transport: "http" | "socks5" };

/** The selected pool account's own route, with the config path that names it in errors. */
export interface PoolAccountRoute {
  id: string;
  /** Config path of the egress object, e.g. `codexAccounts.<id>.egress`. */
  scope: string;
  egress?: PoolAccountEgress;
}

export interface ProviderEgressContext {
  providerName: string;
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  url: string | URL;
  /** The pool account serving this request; its route outranks the provider's. */
  account?: PoolAccountRoute;
}

function egressFailure(providerName: string, field: "proxy" | "noProxy", reason: string, scope = `providers.${providerName}`): never {
  throw new InvalidProviderEgressError(field, reason, `${scope}.${field} is invalid: ${reason}`);
}

/** A proxy URL reduced to scheme, host and port for operator-facing output. */
export function sanitizeProxyUrlForLog(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    return parsed.port ? `${parsed.protocol}//${parsed.hostname}:${parsed.port}` : parsed.origin;
  } catch {
    return "<unparseable-proxy-url>";
  }
}

export function describeProviderEgressForLog(egress: ProviderEgress): string {
  if (egress.kind === "inherit") return "inherit";
  if (egress.kind === "direct") return `direct(${egress.reason})`;
  return `${egress.transport}(${sanitizeProxyUrlForLog(egress.proxyUrl)})`;
}

function parseTargetUrl(providerName: string, url: string | URL): URL {
  if (url instanceof URL) return url;
  try {
    return new URL(url);
  } catch {
    return egressFailure(providerName, "proxy", "the request URL is not parseable, so no provider route can be decided for it");
  }
}

function normalizeNoProxy(providerName: string, raw: string | string[] | undefined, scope?: string): string | null {
  if (raw === undefined) return null;
  const entries = Array.isArray(raw) ? raw : [raw];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      return egressFailure(providerName, "noProxy", "every entry must be a string host pattern", scope);
    }
  }
  const joined = entries.join(",").trim();
  return joined.length > 0 ? joined : null;
}

function parseProviderProxyRoute(providerName: string, raw: string, scope?: string): ProviderEgress {
  const egressFailureScoped = (field: "proxy" | "noProxy", reason: string): never => egressFailure(providerName, field, reason, scope);
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return egressFailureScoped(
      "proxy",
      `an empty value is ambiguous; write "${PROVIDER_EGRESS_DIRECT}" to force direct egress, or remove the field to inherit the global proxy`,
    );
  }
  if (trimmed.toLowerCase() === PROVIDER_EGRESS_DIRECT) return { kind: "direct", reason: "configured" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return egressFailureScoped(
      "proxy",
      `"${PROVIDER_EGRESS_DIRECT}" or an absolute proxy URL is required; this value is neither`,
    );
  }
  if (isSocks5ProxyUrl(trimmed)) {
    if (!parsed.hostname) {
      return egressFailureScoped("proxy", "the SOCKS5 proxy URL has no host");
    }
    return { kind: "proxy", proxyUrl: trimmed, transport: "socks5" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return egressFailureScoped(
      "proxy",
      `unsupported proxy scheme "${parsed.protocol}"; supported schemes are http, https, socks5 and socks5h`,
    );
  }
  if (!parsed.hostname) {
    return egressFailureScoped("proxy", "the proxy URL has no host");
  }
  return { kind: "proxy", proxyUrl: parsed.toString(), transport: "http" };
}

// Throws `InvalidProviderEgressError` rather than degrading to `inherit`: a malformed egress field
// is the one case where guessing is worst.
export function resolveProviderEgress(context: ProviderEgressContext): ProviderEgress {
  const { providerName, provider, account } = context;
  if (account?.egress?.unreadable) {
    // No account id here: this message reaches the client and the log.
    const reason = "config.json has a field in the egress of the selected Codex account that this OpenCodex does not know, so its route cannot be established. Update OpenCodex";
    throw new InvalidProviderEgressError("proxy", reason, reason);
  }
  // An account that names its own proxy replaces the provider's; one that does not inherits it.
  const accountProxy = account?.egress?.proxy;
  const scope = accountProxy !== undefined ? account!.scope : undefined;
  const raw = accountProxy !== undefined ? accountProxy : provider.proxy;
  let route: ProviderEgress;
  if (raw === undefined) {
    route = { kind: "inherit" };
  } else if (raw === null) {
    route = { kind: "direct", reason: "configured" };
  } else if (typeof raw !== "string") {
    return egressFailure(providerName, "proxy", "the value must be a proxy URL string, \"direct\", null, or absent", scope);
  } else {
    route = parseProviderProxyRoute(providerName, raw, scope);
  }
  const noProxy = [
    normalizeNoProxy(providerName, account?.egress?.noProxy, account?.scope),
    normalizeNoProxy(providerName, provider.noProxy),
  ].filter((value): value is string => value !== null).join(",") || null;
  if (noProxy !== null) {
    const target = parseTargetUrl(providerName, context.url);
    if (noProxyMatches(target, { NO_PROXY: noProxy })) return { kind: "direct", reason: "noProxy" };
  }
  return route;
}

/**
 * Whether this provider decided the route itself, as opposed to deferring to the global one.
 *
 * Transport owners use this to tell "the operator chose this" from "nothing was configured",
 * which are the two cases that must not be collapsed when a transport cannot carry the choice.
 */
export function providerEgressIsExplicit(egress: ProviderEgress): boolean {
  return egress.kind !== "inherit";
}

// `proxy: false` is Bun's documented per-request direct connection: it ignores HTTP_PROXY,
// HTTPS_PROXY and ALL_PROXY, and it ignores NO_PROXY as well, which is what makes it a decision
// rather than a hint.
export function providerEgressFetchInit(egress: ProviderEgress): { proxy?: string | false } {
  if (egress.kind === "inherit") return {};
  if (egress.kind === "direct") return { proxy: false };
  return { proxy: egress.proxyUrl };
}

// A provider route is refused on an executor that owns its own transport, because applying it is
// impossible and ignoring it is worse.
const EGRESS_TRANSPARENT_EXECUTOR = Symbol.for("opencodex.provider-egress.transparent-executor");

export function markEgressTransparentExecutor<Fetch extends typeof globalThis.fetch>(executor: Fetch): Fetch {
  (executor as unknown as Record<symbol, boolean>)[EGRESS_TRANSPARENT_EXECUTOR] = true;
  return executor;
}

export function isEgressTransparentExecutor(executor: unknown): boolean {
  return typeof executor === "function"
    && (executor as unknown as Record<symbol, unknown>)[EGRESS_TRANSPARENT_EXECUTOR] === true;
}

type SocketRoute = Readonly<Pick<OcxProviderConfig, "proxy" | "noProxy">>;
interface SocketBinding { providerName: string; baseUrl: string; route: SocketRoute }
const socketBindings = new WeakMap<typeof globalThis.fetch, SocketBinding>();

/** Explicit native-socket authority; HTTP egress transparency alone does not grant it. */
export function bindProviderSocketRoute(executor: typeof globalThis.fetch, providerName: string, provider: OcxProviderConfig): void {
  socketBindings.set(executor, { providerName, baseUrl: provider.baseUrl, route: Object.freeze({
    proxy: provider.proxy, noProxy: Array.isArray(provider.noProxy) ? [...provider.noProxy] : provider.noProxy,
  }) });
}

export function providerSocketRoute(executor: typeof globalThis.fetch, providerName: string, baseUrl: string): SocketRoute | undefined {
  const binding = socketBindings.get(executor);
  return binding?.providerName === providerName && binding.baseUrl.replace(/\/$/, "") === baseUrl ? binding.route : undefined;
}

/** The destination of a fetch input, or null when it cannot be read as a URL. */
export function egressTargetUrl(input: string | URL | Request): string | null {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return typeof input?.url === "string" ? input.url : null;
}

/** Everything a physical send needs to decide the route for the request it is about to make. */
export interface ProviderEgressBinding {
  providerName: string;
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  account?: () => PoolAccountRoute | undefined;
}

export function providerEgressSendInit(
  binding: ProviderEgressBinding,
  physicalFetch: unknown,
  input: string | URL | Request,
  /** False for an early check whose destination a plugin rewrite or an override may still change. */
  options: { exemption?: boolean } = {},
): { proxy?: string | false } {
  const url = egressTargetUrl(input);
  if (url === null) return {};
  const egress = resolveProviderEgress({ providerName: binding.providerName, provider: binding.provider, url, account: binding.account?.() });
  if (options.exemption !== false && egress.kind === "proxy" && egress.transport === "http") {
    const target = parseTargetUrl(binding.providerName, url);
    if ((target.protocol === "http:" || target.protocol === "https:") && processNoProxyExempts(target)) {
      throw explicitProxyExemptedError(target);
    }
  }
  if (providerEgressIsExplicit(egress) && !isEgressTransparentExecutor(physicalFetch)) {
    // Name the field that actually made the route explicit. A bypass-list match with no
    // `proxy` field at all would otherwise tell the operator to remove an override they
    // never wrote.
    const field = egress.kind === "direct" && egress.reason === "noProxy" ? "noProxy" : "proxy";
    throw new InvalidProviderEgressError(
      field,
      "the selected transport owns its own routing, so this route cannot be applied",
      `providers.${binding.providerName}.${field} cannot be applied to the selected provider transport; `
      + "remove the provider egress override or the custom executor",
    );
  }
  return providerEgressFetchInit(egress);
}

const EGRESS_VALIDATION_URL = "https://validation.invalid/";

/** The configuration error for a provider's egress fields, or null when they are usable. */
/** The configuration error for a pool account's egress object, or null when it is usable. */
export const POOL_ACCOUNT_EGRESS_KEYS = ["proxy", "noProxy"] as const;

export function withUnreadableEgressRestored<T extends object>(document: T, file?: object): T {
  const rows = (root: object | undefined): any[] => {
    const { codexAccounts } = (root ?? {}) as { codexAccounts?: unknown };
    return Array.isArray(codexAccounts) ? codexAccounts : [];
  };
  const own = new Set(rows(file).map(row => row?.egress));
  const loaded = (row: any): boolean => !!row?.egress?.unreadable && !own.has(row.egress);
  if (!rows(document).some(loaded)) return document;
  return { ...document, codexAccounts: rows(document).map(row => loaded(row) ? { ...row, egress: row.egress.unreadable } : row) };
}


export function poolAccountEgressConfigError(scope: string, egress: unknown): string | null {
  if (egress === undefined) return null;
  if (!egress || typeof egress !== "object" || Array.isArray(egress)) return `${scope} must be an object with optional proxy and noProxy`;
  const { proxy, noProxy, ...rest } = egress as PoolAccountEgress & Record<string, unknown>;
  // Only what a load produces: a block that really holds a field outside the two known ones.
  if (rest.unreadable && typeof rest.unreadable === "object" && Object.keys(egress).length === 1
    && Object.keys(rest.unreadable).some(key => !(POOL_ACCOUNT_EGRESS_KEYS as readonly string[]).includes(key))) return null;
  if (Object.keys(rest).length > 0) return `${scope} accepts only proxy and noProxy`;
  try {
    resolveProviderEgress({ providerName: "<validation>", provider: {}, url: EGRESS_VALIDATION_URL,
      account: { id: "<validation>", scope, egress: { proxy, noProxy } } });
    return null;
  } catch (error) {
    if (error instanceof InvalidProviderEgressError) return error.message;
    throw error;
  }
}

export function providerEgressConfigError(
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">,
): string | null {
  try {
    resolveProviderEgress({ providerName: "<validation>", provider, url: EGRESS_VALIDATION_URL });
    return null;
  } catch (error) {
    if (error instanceof InvalidProviderEgressError) return `${error.field} is invalid: ${error.reason}`;
    throw error;
  }
}
