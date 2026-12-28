import { isApprovedCodexProviderUrl } from "../provider-routing";
import { existsSync, readFileSync } from "node:fs";
import {
  hasInjectedCodexRouting,
  hasInjectedOpenaiBaseUrl,
  providerTableStart,
  providerTableString,
  rootTomlString,
} from "../injected-marker";
import { CODEX_CONFIG_PATH } from "../paths";

export type CodexRoutingKind =
  "native" | "opencodex-local" | "custom-local" | "custom-remote" | "unknown";

export type RoutingEndpointKind = "local" | "remote" | "unknown";

function ipv4Octets(hostname: string): number[] | null {
  const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    return octets.some((octet) => octet > 255) ? null : octets;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(hostname);
  if (!mapped) return null;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
}

/** The one loopback rule for routing URLs; the drift detector (`routing-drift.ts`) shares it. */
export function classifyRoutingEndpoint(value: string): RoutingEndpointKind {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
    const hostname = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    if (!hostname) return "unknown";
    if (hostname === "localhost" || hostname.endsWith(".localhost"))
      return "local";
    if (hostname === "::" || hostname === "::1" || hostname === "0.0.0.0")
      return "local";
    const octets = ipv4Octets(hostname);
    if (octets) {
      if (octets.every((octet) => octet === 0)) return "local";
      if (octets[0] === 127) return "local";
      return "remote";
    }
    if (/^::ffff:/i.test(hostname)) return "unknown";
    return "remote";
  } catch {
    return "unknown";
  }
}

/** Classify actual routing dependency separately from opencodex ownership. */
export function classifyCodexRouting(content: string, approvedProviderUrl?: (id: string, url: string) => boolean): CodexRoutingKind {
  let parsed: Record<string, unknown>;
  try {
    parsed = Bun.TOML.parse(content) as Record<string, unknown>;
  } catch {
    return "unknown";
  }
  if (parsed.openai_base_url !== undefined && typeof parsed.openai_base_url !== "string") return "unknown";
  if (parsed.model_provider !== undefined && typeof parsed.model_provider !== "string") return "unknown";
  const rootBaseUrl = typeof parsed.openai_base_url === "string"
    ? parsed.openai_base_url
    : rootTomlString(content, "openai_base_url");
  if (rootBaseUrl) {
    const endpoint = classifyRoutingEndpoint(rootBaseUrl);
    if (endpoint === "unknown") return "unknown";
    if (hasInjectedOpenaiBaseUrl(content)) return "opencodex-local";
    return endpoint === "local" ? "custom-local" : "custom-remote";
  }
  const rootProvider = typeof parsed.model_provider === "string"
    ? parsed.model_provider
    : rootTomlString(content, "model_provider");
  if (rootProvider) {
    const providerTableExists =
      providerTableStart(content.split("\n"), rootProvider) !== -1;
    const providerTable = (parsed.model_providers as Record<string, unknown> | undefined)?.[rootProvider];
    const parsedProviderBaseUrl = providerTable && typeof providerTable === "object" && !Array.isArray(providerTable)
      ? (providerTable as Record<string, unknown>).base_url
      : undefined;
    if (parsedProviderBaseUrl !== undefined && typeof parsedProviderBaseUrl !== "string") return "unknown";
    const providerBaseUrl = typeof parsedProviderBaseUrl === "string"
      ? parsedProviderBaseUrl
      : providerTableString(content, rootProvider, "base_url");
    if (providerBaseUrl) {
      const endpoint = classifyRoutingEndpoint(providerBaseUrl);
      if (endpoint === "unknown") return "unknown";
      if (rootProvider === "opencodex" || endpoint === "local" && approvedProviderUrl?.(rootProvider, providerBaseUrl)) return "opencodex-local";
      return endpoint === "local" ? "custom-local" : "custom-remote";
    }
    if (
      rootProvider === "opencodex" ||
      providerTableExists ||
      rootProvider !== "openai"
    )
      return "unknown";
  }
  return "native";
}

/** Read-only probe used by status, doctor, and the dashboard. */
export function isCodexRoutingInjected(): boolean {
  const path = CODEX_CONFIG_PATH;
  if (!existsSync(path)) return false;
  try {
    return hasInjectedCodexRouting(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

export function getCodexRoutingKind(path = CODEX_CONFIG_PATH): CodexRoutingKind {
  try {
    const content = readFileSync(path, "utf8");
    const parsed = Bun.TOML.parse(content) as Record<string, unknown>;
    if ((parsed.openai_base_url !== undefined && typeof parsed.openai_base_url !== "string")
      || (parsed.model_provider !== undefined && typeof parsed.model_provider !== "string")) return "unknown";
    return classifyCodexRouting(content, isApprovedCodexProviderUrl);
  } catch (error) {
    if (error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT") return "native";
    return "unknown";
  }
}

