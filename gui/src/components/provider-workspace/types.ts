import type { AffinityResetRetry } from "../../provider-affinity-reset-retries";
import type { QuotaFailureCode, QuotaUnknownReason } from "../../../../src/providers/quota-types";
import type { AccountPauseEvidence } from "../../../../src/types/account-auto-pause";
import type { OpenRouterProviderRouting } from "../../../../src/providers/openrouter-routing-contract";
/**
 * provider-workspace/types.ts — shared view-model types for the Providers
 * workspace shell/rail/detail (WP080a). Data shapes only; no React.
 */
import type { ProviderSortMode, WorkspaceItem } from "../../provider-workspace/catalog";
import type { AccountQuota } from "../../codex-quota-utils";
import type { BrowserLaunch } from "../../oauth-browser-launch";
import type { ApiTargetCapture } from "../../api";

export type { ProviderSortMode, WorkspaceItem };

/** Rail status facets (all on by default). */
export type StatusFilter = { ready: boolean; needsSetup: boolean; unverified: boolean; disabled: boolean };

/** Rail pricing facets. */
export type PricingFilter = { free: boolean; paid: boolean };

/**
 * Rail type facets. `login` covers oauth/forward providers — deliberately NOT
 * named "account" to avoid colliding with the accounts TIER (canonical openai only).
 */
export type TypeFilter = { cloud: boolean; local: boolean; selfHosted: boolean; login: boolean };

/** Per-provider usage totals for the workspace overview (30d window). */
export interface ProviderUsageTotals {
  requests?: number;
  totalTokens?: number;
}

/** Per-model usage row from /api/usage, filtered by provider. */
export interface ProviderModelUsageRow {
  model: string;
  resolvedModel?: string;
  hasUnresolvedRequestedModel?: true;
  requests: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

// Auth types consumed by ProviderAuthPanel (WP091).
export type OAuthAccountHealthStatus = "healthy" | "cooldown" | "reauth_required" | "warning";

export type AccountQuotaMode = "probe" | "passive" | "unsupported";
export interface AccountQuotaReading {
  /** Subscription name supplied by management independently of quota availability. */
  planLabel?: string;
  quotaMode?: AccountQuotaMode;
  quota?: AccountQuota | null;
  quotaUnavailable?: boolean;
  quotaFailure?: QuotaFailureCode;
  /** Why the balance is unknown (#8397). */
  quotaUnknownReason?: QuotaUnknownReason;
  /** When the server last read this balance, success or failure (epoch ms). */
  quotaReadAt?: number;
  /** Client-owned enrichment state, never inferred from missing quota data. */
  quotaPending?: boolean;
}

export type OAuthAccountRow = AccountQuotaReading & {
  id: string;
  alias?: string;
  email?: string;
  accountLabel?: string;
  maskedLabel?: string;
  active: boolean;
  expiresAt?: number;
  needsReauth?: boolean;
  /** `verify_account`: upstream asked to verify the account rather than refusing the refresh token. */
  needsReauthReason?: string;
  autoSelectable?: boolean;
  skipReason?: "needs_reauth" | "paused" | "suspended" | "cooldown" | "quota_exhausted";
  paused?: boolean;
  pauseDetails?: { reason: string; pausedAt: number };
  pauseEvidence?: AccountPauseEvidence;
  autoSwitchThresholdOverride?: number | null;
  autoSwitchThreshold?: number;
  effectiveAutoSwitchThreshold?: number;
  /** Selection order; present only where the pool can be ordered (Anthropic OAuth). */
  priority?: number;
  plan?: string | null;
  /** Anthropic: display-only name of the organization the grant serves. */
  organizationName?: string;
  health?: { status: OAuthAccountHealthStatus; reason?: string; until?: string; scope?: "account" | "family" };
  healthLabel?: string;
  healthSummary?: string;
  healthAction?: string;
  circuitState?: "closed" | "open" | "half-open";
};

export type ApiKeyRow = AccountQuotaReading & {
  disabled?: boolean;
  pauseDetails?: { reason: string; pausedAt: number };
  id: string;
  label?: string;
  masked: string;
  active: boolean;
  cooldownUntil?: number;
  circuitState?: "closed" | "open" | "half-open";
};

export type LoginHint = {
  provider: string;
  url?: string;
  instructions?: string;
  deviceCode?: string;
  browserLaunch?: BrowserLaunch;
};

export type AccountLoadState = "idle" | "loading" | "ready" | "error";

export interface ProviderAuthHandlers {
  onLogin: (provider: string, addAccount?: boolean) => void | Promise<void>;
  onNativeLoginSettled?: (provider: string, outcome: "added" | "ended" | "failed") => void | Promise<void>;
  onCancelLogin?: (provider: string) => void;
  onLogout: (provider: string) => void | Promise<void>;
  onReauth: (provider: string, accountId?: string) => void | Promise<void>;
  onSwitchAccount: (provider: string, account: OAuthAccountRow) => void | Promise<void>;
  onPauseAccount: (provider: string, account: OAuthAccountRow, paused: boolean, mode?: "ifHealthy") => void | Promise<void>;
  pendingAffinityResets?: Readonly<Record<string, AffinityResetRetry>>;
  onRetryAffinityReset?: (provider: string) => void | Promise<void>;
  onAccountThreshold?: (provider: string, account: OAuthAccountRow, threshold: number | null) => Promise<boolean>;
  onAccountPriority?: (provider: string, account: OAuthAccountRow, priority: number) => Promise<boolean>;
  onAccountPoolThreshold?: (provider: string, threshold: number) => void | Promise<boolean>;
  onRemoveAccount: (provider: string, account: OAuthAccountRow) => void | Promise<void>;
  onRetryAccounts?: (provider: string) => void | Promise<void>;
  onAddApiKey: (provider: string, key: string) => Promise<boolean>;
  onSwitchApiKey: (provider: string, entry: ApiKeyRow) => void | Promise<void>;
  onPauseApiKey?: (provider: string, entry: ApiKeyRow, paused: boolean) => void | Promise<void>;
  onRemoveApiKey: (provider: string, entry: ApiKeyRow) => void | Promise<void>;
  onEditAlias: (provider: string, type: "oauth" | "api-key", id: string, current?: string) => void | Promise<void>;
  /**
   * Force a fresh quota read for this provider, resolving with whether it succeeded.
   *
   * Optional: the Codex account pool owns its own refresh control, and a caller that
   * cannot force a read simply renders no button rather than one that does nothing.
   */
  onRefreshQuota?: (provider: string) => Promise<boolean>;
}

export type SubscriptionRetryEdit = {
  attempts?: number | null;
  holdMaxMs?: number | null;
  overloadBackoff?: "extended" | null;
};

export type ProviderUpdatePatch = {
  /** A standalone routing change; the management API rejects combinations with edits. */
  setDefault?: true;
  adapter?: string;
  baseUrl?: string;
  defaultModel?: string;
  project?: string;
  location?: string;
  apiKey?: string;
  apiKeyTransport?: "x-api-key" | "bearer" | "";
  authMode?: string;
  note?: string;
  disabled?: boolean;
  allowPrivateNetwork?: boolean;
  preserveResponsesReasoningContent?: boolean;
  liveModels?: boolean;
  transientRetryOn5xx?: WorkspaceItem["transientRetryOn5xx"] | { edit: SubscriptionRetryEdit } | null;
  upstreamHttpVersion?: "auto" | "http1.1" | "h1" | "http2" | "h2" | null;
  requestPacing?: WorkspaceItem["requestPacing"] | null;
  /** Dedicated field: the API PATCHes it alone for the canonical `openai` provider. */
  codexAccountMode?: "direct" | "pool";
  codexDaybreakModel?: string | null;
  /** Management-only write that atomically owns the two supported xAI Grok adapter rows. */
  xaiResponsesOptIn?: boolean;
  /** Provider-wide OpenRouter routing preference; null clears it. */
  openRouterRouting?: OpenRouterProviderRouting | null;
  /** Merged per model: an entry replaces that model's rule, a null entry removes it. */
  modelOpenRouterRouting?: Record<string, OpenRouterProviderRouting | null> | null;
  /** Antigravity CLI (ACP) rows: serve only local, interactive requests. */
  restrictToLocalInteractive?: boolean;
  /** Antigravity CLI (ACP) rows: read account quota automatically. */
  quotaPolling?: boolean;
  /** Provider-wide auto-review reviewer selector; null clears it and keeps the per-model entries. */
  autoReviewModel?: string | null;
  /** Merged per model: an entry sets that model's reviewer, a null entry removes only that model. */
  autoReviewModelOverrides?: Record<string, string | null> | null;
};

export type ProviderUpdateResult = {
  ok: boolean;
  error?: string;
  xaiResponsesOptInState?: WorkspaceItem["xaiResponsesOptInState"];
};

/**
 * A provider update callback. The optional capture is the form's render-owned target;
 * the transport must use it instead of re-deriving the live target at send time.
 */
export type ProviderUpdateCallback = (
  name: string,
  patch: ProviderUpdatePatch,
  capture?: ApiTargetCapture,
) => Promise<ProviderUpdateResult>;
