export interface ProvidersConfig {
  port: number;
  defaultProvider: string;
  providers: Record<string, {
    adapter: string;
    baseUrl: string;
    hasApiKey?: boolean;
    hasHeaders?: boolean;
    defaultModel?: string;
    codexDaybreakModel?: string;
    supportsCodexDaybreakModelSelection?: boolean;
    models?: string[];
    liveModels?: boolean;
    transientRetryOn5xx?: { enabled?: boolean; attempts?: number; holdMaxMs?: number; overloadBackoff?: "extended" };
    upstreamHttpVersion?: "auto" | "http1.1" | "h1" | "http2" | "h2";
    reasoningWireFormat?: "gateway-object";
    preserveResponsesReasoningContent?: boolean;
    authMode?: string;
    googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
    project?: string;
    location?: string;
    vertexCredentialKind?: "ambient" | "marker" | "reference" | "api-key";
    vertexCredentialVerified?: boolean;
    anthropicOAuthInstance?: "anthropic2";
    keyOptional?: boolean;
    disabled?: boolean;
    initialModelSelection?: { status: "pending" | "ready" | "all-off"; modelCount?: number };
    discovery?: import("../models-groups").ProviderDiscoverySummary;
    note?: string;
    codexAccountMode?: "direct" | "pool";
    restrictToLocalInteractive?: boolean;
    quotaPolling?: boolean;
    xaiResponsesOptInState?: boolean | "mixed";
  }>;
}

export interface OAuthStatus {
  loggedIn: boolean;
  email?: string;
  error?: string;
  done?: boolean;
  status?: "idle" | "pending" | "complete" | "error";
  hint?: import("../components/login-url-block").LoginHintData;
  needsReauth?: boolean;
  activeAccountId?: string | null;
}

export interface ProviderQuotaReport {
  provider: string;
  quota: import("../codex-quota-utils").AccountQuota;
  source: string;
  updatedAt: number;
}

export interface OAuthAccount {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  expiresAt?: number;
}

const OAUTH_LABELS: Record<string, string> = {
  xai: "xAI (Grok)",
  anthropic: "Anthropic (Claude)",
  anthropic2: "Anthropic · Pool 2",
  kimi: "Kimi (Moonshot)",
  "meta-muse": "Meta Muse Code (CLI)",
  "google-antigravity": "Google Antigravity",
  "google-colab": "Google Colab",
  "github-copilot": "GitHub Copilot",
  cursor: "Cursor",
  // Brand only: the experimental/use-at-your-own-risk notice is localized in the login warning.
  zed: "Zed Hosted AI",
  // Accounts rows title through this map, not `formatProviderDisplayName`.
  // Without an entry the row reads its raw id. `devin-cli` needs no entry:
  // it is a deprecated alias that startup migration rewrites to `devin`, so a
  // stored row can never reach this map under the old id.
  devin: "Devin",
  "dsh-account": "DeepSeek Account (DSH)",
  "workbuddy-ai": "WorkBuddy AI",
  "command-code": "Command Code - Auth",
  "orcarouter-oauth": "OrcaRouter - Auth",
  kiro: "Kiro (AWS CodeWhisperer)",
  "m365-copilot": "Microsoft 365 Copilot",
  nous: "Nous Portal",
};

export const oauthLabel = (id: string) => OAUTH_LABELS[id] ?? id;
