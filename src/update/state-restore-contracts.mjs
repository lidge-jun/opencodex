export const MAX_FILE_BYTES = 256 * 1024 * 1024;
export const ROOT_NAMES = new Set(["opencodex-home", "codex-home", "user-home"]);
export const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const STATE_KINDS = new Set(["authoritative", "credential", "derived"]);
export const KNOWN_ADAPTERS = new Set(["openai", "m365-copilot", "workbuddy-ai", "codebuddy", "command-code", "openai-chat", "ollama-native", "anthropic", "openai-responses", "google", "kiro", "azure", "azure-openai", "cursor", "cursor-acp", "devin", "zed", "mimo-free", "qoder", "agy-acp", "vibe-acp", "claude-cli", "step-cli", "dsh-account", "codex-app-server", "grok-acp", "jev-decision"]);
export const ROUTING_TOP_LEVEL_FIELDS = [
  "combos", "customModels", "routingProfiles", "fallback", "injectionModel", "injectionEffort",
  "subagentModels", "subagentModelsVersion", "subagentModelFallbackByModel", "providerContextCaps", "providerContextCapValues",
  "comboSuggestionExcludedProviders", "blockedModelRedirects", "deniedModels",
  "subagentModelFallback", "contextCapValue", "defaultModelAliases", "disabledModels",
  "proxy", "noProxy", "pool", "credentialGroups",
  "codexPool", "codexMainAccountHardLock", "codexMainAccountHardLockThresholds", "codexMainAccountHardLockFallback",
  "codexFailureWindow", "codexPinnedTransientPolicy", "activeCodexAccountPinned", "codexAccountPriorities",
  "codexAccountPriorityFailback", "creditCodexAccountIds", "codexUseRemainingQuotaAccountIds", "codexAccountPauseState",
  "codexQuotaAutoRefresh", "codexQuotaActivationHolds",
  "codexAuthMethod", "resetCreditAutoRedeem", "codexWsReuseAcrossTurns", "codexWsIncrementalUpload", "upstreamHostCircuitThreshold",
  "codexDesktopAuthless", "codexReserveMigration",
  "chatgptDesktop",
  "runtimeRole", "client",
  "ultraFastTier", "ultraFastAccountIds", "codexReserveEnabled",
  "codexAccountAutoSwitchThresholds", "activeCodexAccountId", "autoSwitchThreshold", "codexPreserveSignedInAccount",
  "accountPoolStickyLimit", "upstreamFailoverThreshold", "accountAutoPausePolicyRevisions", "anthropicAccountPool", "oauthAccountFailover",
  "modelPickerOrder", "modelPickerOrderMode", "codexModelVisibility", "codexRoleTiers", "modelPinnedEfforts",
  "subscriptionReserve",
  "spend", "spendPoolAliases",
  "accountPoolStrategy",
];
export const PROVIDER_FIELDS_SAFE_TO_ADD = new Set([
  "adapter", "baseUrl", "authMode", "apiKeyTransport", "headers", "apiKey", "apiKeyPool", "apiKeySelectionRevision",
  "anthropicAccountPool", "oauthAccountFailover", "codexAccountMode", "responsesPath", "chatCompletionsPath", "tlsProfile",
  "proxy", "noProxy", "githubCopilotHost", "anthropicOAuthInstance", "allowPrivateNetwork", "googleMode", "project", "location",
  "apiKeyPoolStrategy", "upstreamHttpVersion", "upstreamWebsocket", "upstreamWebsocketCooldown", "directGeminiWireRenames",
  "accountPoolStrategy",
  "googleToolSchemaPolicy", "projectContext", "modelDiscovery", "xaiResponsesXSearch", "xaiResponsesDefaultVersion", "zaiResponsesDefaultVersion",
  "alias", "disabled", "models", "defaultModel", "modelAliases", "modelDisplayNames", "modelAdapters", "modelCosts",
  "modelPriceReferences", "priceMultiplier", "forwardClientHeaders", "modelPreferHostedTools", "modelMaxInputTokens",
  "modelAutoCompactTokenLimits", "modelSupportsReasoningSummaries", "modelSupportsVerbosity", "modelReasoningSummaryDelivery",
  "minMaxOutputTokens", "creditPriceUsd", "defaultMaxOutputTokens", "modelMaxOutputTokens", "accountAutoPause",
  "cacheAffinity", "pinnedReasoningEffort", "modelPinnedReasoningEfforts",
]);
export const STATE_ROLLBACKS = new Set(["keep", "never", "rebuild", "restore"]);
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{7,127}$/;

export function fail(message, code = "ESTATERESTORE") {
  const error = new Error(message);
  error.code = code;
  throw error;
}
