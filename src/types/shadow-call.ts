export interface ShadowCallIntercept {
  /** Redirect recognized helper source models to the configured destination. */
  enabled?: boolean;
  /** Replacement model id. */
  model?: string;
  /** Defaults to gpt-6-luna and gpt-5.6-luna. */
  sourceModels?: string[];
  /** Optional map from provider id to helper model. */
  followConversation?: Record<string, string>;
}
