import { isSubscriptionCliProvider } from "./subscription-cli";
import type { ProviderDiscoverySummary } from "../models-groups";
import type { OpenRouterProviderRouting } from "../../../src/providers/openrouter-routing-contract";

export interface WorkspaceProvider {
  anthropicOAuthInstance?: "anthropic2";
  adapter: string;
  baseUrl: string;
  hasApiKey?: boolean;
  hasHeaders?: boolean;
  defaultModel?: string;
  codexDaybreakModel?: string;
  /** Feature marker. The Settings tab loads the entitlement-backed roster on demand. */
  supportsCodexDaybreakModelSelection?: boolean;
  apiKeyTransport?: "x-api-key" | "bearer";
  /** Static/configured model ids from provider config (offline fallback). */
  models?: string[];
  /** Whether the proxy fetches the provider's live model catalog (default true). */
  liveModels?: boolean;
  /** Optional upstream HTTP version pin. Cursor defaults to HTTP/2 when omitted. */
  transientRetryOn5xx?: { enabled?: boolean; attempts?: number; holdMaxMs?: number; overloadBackoff?: "extended" };
  upstreamHttpVersion?: "auto" | "http1.1" | "h1" | "http2" | "h2";
  authMode?: "key" | "forward" | "oauth" | "local" | string;
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  project?: string;
  location?: string;
  vertexCredentialKind?: "ambient" | "marker" | "reference" | "api-key";
  /** Server-observed: this process minted a token from the ADC source requests would use now. */
  vertexCredentialVerified?: boolean;
  keyOptional?: boolean;
  /** Free pricing (may still require an API key). */
  freeTier?: boolean;
  disabled?: boolean;
  note?: string;
  allowPrivateNetwork?: boolean;
  preserveResponsesReasoningContent?: boolean;
  requestPacing?: {
    enabled?: boolean;
    requestsPerMinute?: number;
    minIntervalMs?: number;
    maxConcurrentRequests?: number;
    models?: Record<string, { requestsPerMinute?: number; minIntervalMs?: number; maxConcurrentRequests?: number }>;
    keySelection?: "active" | "round-robin";
    keys?: { requestsPerMinute?: number; minIntervalMs?: number; maxConcurrentRequests?: number };
  };
  /** Codex account routing mode for the canonical `openai` forward provider. */
  codexAccountMode?: "direct" | "pool";
  /** Antigravity CLI (ACP) rows: serve only local, interactive requests. Absent means off. */
  restrictToLocalInteractive?: boolean;
  /** Antigravity CLI (ACP) rows: read account quota automatically. Absent means on. */
  quotaPolling?: boolean;
  /** Derived state of the two xAI Grok Responses model-adapter entries. */
  xaiResponsesOptInState?: boolean | "mixed";
  initialModelSelection?: { status: "pending" | "ready" | "all-off"; modelCount?: number };
  discovery?: ProviderDiscoverySummary;
  /** OpenRouter provider routing (canonical OpenRouter rows only). */
  openRouterRouting?: OpenRouterProviderRouting;
  modelOpenRouterRouting?: Record<string, OpenRouterProviderRouting>;
  /** Provider-wide and per-model auto-review reviewer selectors (#9489). */
  autoReviewModel?: string;
  autoReviewModelOverrides?: Record<string, string>;
}

/** Three-way pricing/ownership tier for a ready provider row. */
export type ProviderTier = "free" | "paid" | "accounts";

export interface WorkspaceItem extends WorkspaceProvider {
  name: string;
  /** Present on ready items; needsSetup/disabled rows omit it. */
  tier?: ProviderTier;
  /** Set by `applyActiveAccountReauth` when live auth health overrides config readiness. */
  activeNeedsReauth?: boolean;
}

/** The three sections rendered in the Providers workspace. */
export interface WorkspaceSections {
  /** Providers that are enabled and have all credentials needed to route requests. */
  ready: WorkspaceItem[];
  /** Enabled providers that are missing required credentials (e.g. an API key). */
  needsSetup: WorkspaceItem[];
  /** Credentials may be supplied by the proxy host but have not been verified. */
  unverified: WorkspaceItem[];
  /** Providers explicitly disabled by the user. */
  disabled: WorkspaceItem[];
}

const CODEX_FORWARD_BASE_URL = "https://chatgpt.com/backend-api/codex";

const CANONICAL_FORWARD_PROVIDER = "openai";

function normalizedBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash) return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path}`;
  } catch {
    return undefined;
  }
}

const CANONICAL_PROVIDER_PROTOCOL = new URL(CODEX_FORWARD_BASE_URL).protocol;
function providerEndpoint(host: string, ...path: string[]): string {
  return `${CANONICAL_PROVIDER_PROTOCOL}//${host}/${path.join("/")}`;
}

const STATIC_MODEL_CATALOG_TRANSPORTS: Readonly<Record<string, { adapter: string; baseUrl: string }>> = {
  "cline-pass": { adapter: "openai-chat", baseUrl: providerEndpoint("api.cline.bot", "api", "v1") },
  "mimo-free": { adapter: "mimo-free", baseUrl: providerEndpoint("api.xiaomimimo.com", "api", "free-ai", "openai", "chat") },
};

/** Keep the Providers toggle aligned with the backend's canonical static-catalog boundary. */
export function providerSupportsLiveModelDiscovery(name: string, provider: WorkspaceProvider): boolean {
  const canonical = STATIC_MODEL_CATALOG_TRANSPORTS[name];
  if (!canonical || provider.adapter !== canonical.adapter) return true;
  return normalizedBaseUrl(provider.baseUrl) !== normalizedBaseUrl(canonical.baseUrl);
}

export function hasLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

function isConfigurationReady(p: WorkspaceProvider): boolean {
  // A subscription CLI row is ready by adapter alone: `keyOptional` is enriched from the
  // registry only for the canonical `claude-cli` name, and a renamed or hand-authored row using
  // that adapter still never reads a key.
  return p.keyOptional === true ||
    isSubscriptionCliProvider(p) ||
    p.authMode === "oauth" ||
    p.authMode === "forward" ||
    p.authMode === "local" ||
    hasLoopbackBaseUrl(p.baseUrl) ||
    p.hasApiKey === true ||
    p.vertexCredentialVerified === true;
}

/** A keyless Vertex row can use host credentials, but the dashboard has not verified them. */
export function isVertexProvider(p: WorkspaceProvider | WorkspaceItem): boolean {
  return ("name" in p && p.name === "google-vertex" && (p.googleMode === undefined || p.googleMode === "vertex"))
    || (p.adapter === "google" && p.googleMode === "vertex");
}

export function usesUnverifiedVertexCredentials(p: WorkspaceProvider | WorkspaceItem): boolean {
  if (p.disabled || (p.authMode !== undefined && p.authMode !== "key") || !isVertexProvider(p)) return false;
  if (p.vertexCredentialVerified === true) return false;
  if (p.vertexCredentialKind) return p.vertexCredentialKind !== "api-key";
  return !p.hasApiKey;
}

function isCanonicalForwardShape(p: WorkspaceProvider): boolean {
  return p.adapter === "openai-responses"
    && p.authMode === "forward"
    && normalizedBaseUrl(p.baseUrl) === CODEX_FORWARD_BASE_URL;
}

export function isAccountProvider(name: string, p: WorkspaceProvider): boolean {
  return name === CANONICAL_FORWARD_PROVIDER && isCanonicalForwardShape(p);
}

export function isFreeProvider(p: WorkspaceProvider): boolean {
  if (isSubscriptionCliProvider(p)) return false;
  return p.freeTier === true
    || p.keyOptional === true
    || p.authMode === "local"
    || hasLoopbackBaseUrl(p.baseUrl);
}

/** Three-way tier: accounts wins over free; everything else is paid. */
export function providerTier(name: string, p: WorkspaceProvider): ProviderTier {
  if (isAccountProvider(name, p)) return "accounts";
  if (isFreeProvider(p)) return "free";
  return "paid";
}

/** Rail / list sort modes for the providers workspace. */
export type ProviderSortMode = "az" | "za" | "free-paid" | "paid-free" | "accounts-first";

export function sortWorkspaceItems(items: WorkspaceItem[], mode: ProviderSortMode): WorkspaceItem[] {
  const copy = [...items];
  const byName = (a: WorkspaceItem, b: WorkspaceItem) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const tierOf = (i: WorkspaceItem): ProviderTier => i.tier ?? providerTier(i.name, i);
  switch (mode) {
    case "az":
      return copy.sort(byName);
    case "za":
      return copy.sort((a, b) => byName(b, a));
    case "free-paid":
      return copy.sort((a, b) => {
        const af = tierOf(a) === "free" ? 0 : 1;
        const bf = tierOf(b) === "free" ? 0 : 1;
        return af - bf || byName(a, b);
      });
    case "paid-free":
      return copy.sort((a, b) => {
        const af = tierOf(a) === "free" ? 1 : 0;
        const bf = tierOf(b) === "free" ? 1 : 0;
        return af - bf || byName(a, b);
      });
    case "accounts-first":
      return copy.sort((a, b) => {
        const rank = (i: WorkspaceItem) => {
          const tier = tierOf(i);
          return tier === "accounts" ? 0 : tier === "free" ? 1 : 2;
        };
        return rank(a) - rank(b) || byName(a, b);
      });
    default:
      return copy;
  }
}

export function buildProviderWorkspace(
  providers: Record<string, WorkspaceProvider>,
): WorkspaceSections {
  const ready: WorkspaceItem[] = [];
  const needsSetup: WorkspaceItem[] = [];
  const unverified: WorkspaceItem[] = [];
  const disabled: WorkspaceItem[] = [];

  for (const [name, p] of Object.entries(providers)) {
    if (p.disabled) {
      disabled.push({ name, ...p });
      continue;
    }
    if (usesUnverifiedVertexCredentials({ name, ...p })) {
      unverified.push({ name, ...p });
    } else if (isConfigurationReady(p)) {
      ready.push({ name, ...p, tier: providerTier(name, p) });
    } else {
      needsSetup.push({ name, ...p });
    }
  }

  return { ready, needsSetup, unverified, disabled };
}

export function applyActiveAccountReauth(
  sections: WorkspaceSections,
  activeNeedsReauth: Readonly<Record<string, boolean>>,
): WorkspaceSections {
  const demote = new Set(
    Object.entries(activeNeedsReauth)
      .filter(([, needs]) => needs)
      .map(([name]) => name),
  );
  if (demote.size === 0) return sections;

  const tag = (items: WorkspaceItem[]): WorkspaceItem[] =>
    items.map(item => (demote.has(item.name) ? { ...item, activeNeedsReauth: true } : item));

  return {
    ready: tag(sections.ready),
    needsSetup: tag(sections.needsSetup),
    unverified: tag(sections.unverified),
    disabled: sections.disabled,
  };
}

/** Canonical status string for a single provider — config plus optional live-auth overlay. */
type ProviderStatus = "ready" | "needs-setup" | "unverified" | "disabled";

export function binProviderStatus(p: WorkspaceProvider | WorkspaceItem): ProviderStatus {
  if (p.disabled) return "disabled";
  if ("activeNeedsReauth" in p && p.activeNeedsReauth) return "needs-setup";
  if (usesUnverifiedVertexCredentials(p)) return "unverified";
  if (isConfigurationReady(p)) return "ready";
  return "needs-setup";
}

export function hideRedundantChatGptForwardProviders<T extends WorkspaceProvider>(
  providers: Record<string, T>,
): Record<string, T> {
  const openai = providers.openai;
  const chatgpt = providers.chatgpt;
  if (!openai || !chatgpt) return providers;
  if (!isAccountProvider("openai", openai)) return providers;
  if (!isCanonicalForwardShape(chatgpt)) return providers;
  const rest = { ...providers };
  delete rest.chatgpt;
  return rest;
}
