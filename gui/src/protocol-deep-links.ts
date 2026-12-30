import { isProtocol, type Protocol, type UpstreamWire } from "../../src/protocols/contract";
import { navigateHash, normalizeHashPath, pushHash, replaceHash, splitHashQuery } from "./hash-routing";
import { canonicalHashPath } from "./app-routing";

const COMPATIBILITY_HASH = "models/compatibility";
export const PROVIDERS_HASH = "providers";

/** Longest provider name a deep link carries; the server bounds the same parameter at 200. */
const PROVIDER_NAME_LIMIT = 200;

export interface ProtocolPairFilter {
  inbound: Protocol | "";
  upstream: Protocol | "";
}

export const EMPTY_PROTOCOL_PAIR: ProtocolPairFilter = { inbound: "", upstream: "" };

/** A plan or trace upstream as a filter value; `other` has no Lab protocol identity. */
export function protocolPairUpstream(upstream: UpstreamWire | undefined): Protocol | "" {
  return upstream !== undefined && isProtocol(upstream) ? upstream : "";
}

export function compatibilityPairHash(pair: Partial<ProtocolPairFilter>): string {
  const query = new URLSearchParams();
  if (pair.inbound) query.set("inbound", pair.inbound);
  if (pair.upstream) query.set("upstream", pair.upstream);
  const text = query.toString();
  return text ? `${COMPATIBILITY_HASH}?${text}` : COMPATIBILITY_HASH;
}

function readQuery(hash: string, path: string): URLSearchParams | null {
  const parts = splitHashQuery(canonicalHashPath(hash));
  return parts.path === path ? new URLSearchParams(parts.query) : null;
}

export function readCompatibilityPair(hash: string = window.location.hash): ProtocolPairFilter | null {
  const query = readQuery(hash, COMPATIBILITY_HASH);
  if (!query) return null;
  const inbound = query.get("inbound");
  const upstream = query.get("upstream");
  return {
    inbound: isProtocol(inbound) ? inbound : "",
    upstream: isProtocol(upstream) ? upstream : "",
  };
}

export function providerSettingsHash(provider: string): string {
  return `${PROVIDERS_HASH}?${new URLSearchParams({ provider }).toString()}`;
}

const PROVIDER_TABS = ["overview", "models", "usage", "accounts", "settings"] as const;

/** Which provider tab a providers link opens. A missing or unknown `tab` is Settings. */
export type ProviderDeepLinkTab = (typeof PROVIDER_TABS)[number];

export function providerTabHash(provider: string, tab: ProviderDeepLinkTab): string {
  return `${PROVIDERS_HASH}?${new URLSearchParams({ provider, tab }).toString()}`;
}

/** The header quota strip links each provider chip to that provider's Accounts tab. */
export function providerAccountsHash(provider: string): string {
  return providerTabHash(provider, "accounts");
}

export function readProviderDeepLinkTab(hash: string = window.location.hash): ProviderDeepLinkTab {
  const tab = readQuery(hash, PROVIDERS_HASH)?.get("tab");
  return PROVIDER_TABS.find(candidate => candidate === tab) ?? "settings";
}

/** A Settings field a providers link focuses. Only the Codex account mode control has one (#8501). */
export type ProviderDeepLinkFocus = "account-mode";

export interface ProviderLinkFocus {
  /** Increases each time a link asks for a tab of `provider`. */
  token: number;
  provider: string | null;
  tab: ProviderDeepLinkTab;
  /** The Settings field the link asks to focus, if any. */
  field: ProviderDeepLinkFocus | null;
}

/** The Codex Auth mode badge links here: the provider's Settings, focused on its account mode. */
export function providerAccountModeHash(provider: string): string {
  return `${PROVIDERS_HASH}?${new URLSearchParams({ provider, focus: "account-mode" }).toString()}`;
}

/** The field a providers hash asks to focus. Anything but an exact `focus=account-mode` is none. */
export function readProviderDeepLinkFocus(hash: string = window.location.hash): ProviderDeepLinkFocus | null {
  return readQuery(hash, PROVIDERS_HASH)?.get("focus") === "account-mode" ? "account-mode" : null;
}

/** The provider a providers hash names, or `null`. */
export function readProviderSettingsTarget(hash: string = window.location.hash): string | null {
  const name = readQuery(hash, PROVIDERS_HASH)?.get("provider")?.trim() ?? "";
  return name && name.length <= PROVIDER_NAME_LIMIT ? name : null;
}

export function isProvidersHash(hash: string = window.location.hash): boolean {
  return readQuery(hash, PROVIDERS_HASH) !== null;
}

/**
 * Name the provider tab on screen in the address, so reload, bookmarks and Back return to it.
 * A link to an Accounts tab the provider lacks is corrected in place, which keeps Back working.
 */
export function recordProviderTab(provider: string, tab: ProviderDeepLinkTab, hasAccounts: boolean): void {
  if (!isProvidersHash()) return;
  const linked = readProviderSettingsTarget() === provider ? readProviderDeepLinkTab() : null;
  if (linked === tab) return;
  const write = linked === "accounts" && !hasAccounts ? replaceHash : pushHash;
  write(providerTabHash(provider, tab));
}

export function openCompatibilityPair(pair: Partial<ProtocolPairFilter>): void {
  navigateHash(compatibilityPairHash(pair));
}

export function openProviderSettings(provider: string): void {
  navigateHash(providerSettingsHash(provider));
}

export function openProviderAccounts(provider: string, win: Window & typeof globalThis = window): void {
  const target = providerAccountsHash(provider);
  if (normalizeHashPath(win.location.hash) === target) {
    win.dispatchEvent(new win.Event("hashchange"));
    return;
  }
  navigateHash(target, win);
}

export function openProviderAccountMode(provider: string, win: Window & typeof globalThis = window): void {
  const target = providerAccountModeHash(provider);
  if (normalizeHashPath(win.location.hash) === target) {
    win.dispatchEvent(new win.Event("hashchange"));
    return;
  }
  navigateHash(target, win);
}
