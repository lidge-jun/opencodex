import type { OcxApiKeyBudget } from "./api-key-policy";

export interface ProviderSpendPolicy {
  /** null blocks admission when the original invalid rules cannot be recovered. */
  providerSpendLimits?: Array<{
    provider: string;
    period: OcxApiKeyBudget["period"];
    limitUsd: number;
    stopLiveStreams?: boolean;
  }> | null;
}

/** One scope's token ceiling. */
export interface OcxSpendScopeConfig {
  /** Tokens the scope may hold at once, counting settled spend, open reservations and unresolved spend. */
  maxTokens?: number;
}

/** Durable spend ceilings. */
export interface OcxSpendConfig {
  /** Ceiling for one root workflow -- the user-visible task, including its whole fan-out. */
  root?: OcxSpendScopeConfig;
  /** Ceiling for one authenticated identity, across every root it serves. */
  identity?: OcxSpendScopeConfig;
  /** Ceiling for one account pool, across every identity in it. */
  pool?: OcxSpendScopeConfig;
  /** Days a dormant scope's accounting is retained. */
  retentionDays?: number;
}
