import { desktopCompatibilityCopy } from "./desktop-compatibility-copy";
import { desktopSetupCopy } from "./desktop-setup-copy";
import { desktopAuthorizationCopy } from "./desktop-authorization-copy";
import { accountProbeCopy } from "./account-probe-copy";
import { agyAccountsCopy } from "./agy-accounts-copy";
import { shellV2Copy } from "./shell-v2-copy";
import { advancedHubCopy } from "./advanced-hub-copy";
import { codexCliUpdateCopy } from "./codex-cli-update-copy";
import { codexCliUpdateRefusalsCopy } from "./codex-cli-update-refusals-copy";
import { remoteLinkDiagnosticsCopy } from "./remote-link-diagnostics-copy";
import { logsHistoryCopy } from "./logs-history-copy";
import { remoteLinkParityCopy } from "./remote-link-parity-copy";
import { remoteLinkRecoveryCopy } from "./remote-link-recovery-copy";
import { clientDeliveryCopy } from "./client-delivery-copy";
import { remoteLinkChildCopy } from "./remote-link-child-copy";
import { remoteLinkChildQuotaCopy } from "./remote-link-child-quota-copy";
import { gatewayClientsCopy } from "./gateway-clients-copy";
import { apiKeyPoliciesCopy } from "./api-key-policies-copy";
import { apiKeyBudgetsCopy } from "./api-key-budgets-copy";
import { connectionsCopy } from "./connections-copy";
import { modelsV2Copy } from "./v2-pages/models-copy";
import { modelsOverallCopy } from "./models-overall-copy";
import { shadowFollowCopy } from "./shadow-follow-copy";
import { logWireCopy } from "./log-wire-copy";
import { accountsV2Copy } from "./v2-pages/accounts-copy";
import { accountQuotaHistoryCopy } from "./v2-pages/account-quota-history-copy";
import { subagentsV2Copy } from "./v2-pages/subagents-copy";
import { usageV2Copy } from "./v2-pages/usage-copy";
import { logsV2Copy } from "./v2-pages/logs-copy";
import { connectV2Copy } from "./v2-pages/connect-copy";
import { clientHubCopy } from "./v2-pages/client-hub-copy";
import { clientHubPlanCopy } from "./v2-pages/client-hub-plan-copy";
import { clientHubImportCopy } from "./v2-pages/client-hub-import-copy";
import { startupV2Copy } from "./v2-pages/startup-copy";
import { proxyV2Copy } from "./v2-pages/proxy-copy";
import { proxyTelemetryCopy } from "./v2-pages/proxy-telemetry-copy";
import { telemetryProfileCopy } from "./v2-pages/telemetry-profile-copy";
import { shell } from "./locales/zh-TW/shell";
import { dashboard } from "./locales/zh-TW/dashboard";
import { providers } from "./locales/zh-TW/providers";
import { providerWorkspace } from "./locales/zh-TW/provider-workspace";
import { providerWorkspaceTools } from "./locales/zh-TW/provider-workspace-tools";
import { models } from "./locales/zh-TW/models";
import { combos } from "./locales/zh-TW/combos";
import { routing } from "./locales/zh-TW/routing";
import { subagents } from "./locales/zh-TW/subagents";
import { accounts } from "./locales/zh-TW/accounts";
import { codexAuth } from "./locales/zh-TW/codex-auth";
import { codexSettings } from "./locales/zh-TW/codex-settings";
import { claude } from "./locales/zh-TW/claude";
import { integrations } from "./locales/zh-TW/integrations";
import { integrationClients } from "./locales/zh-TW/integration-clients";
import { remoteLink } from "./locales/zh-TW/remote-link";
import { connections } from "./locales/zh-TW/connections";
import { api } from "./locales/zh-TW/api";
import { logs } from "./locales/zh-TW/logs";
import { sessions } from "./locales/zh-TW/sessions";
import { usage } from "./locales/zh-TW/usage";
import { storage } from "./locales/zh-TW/storage";
import { compatibilityLab } from "./locales/zh-TW/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/zh-TW/`. `bun run check:i18n --fix-layout` writes this file. */
export const zhTW: Record<TKey, string> = {
  ...desktopCompatibilityCopy("zh-TW"),
  ...desktopSetupCopy("zh-TW"),
  ...desktopAuthorizationCopy("zh-TW"),
  ...accountProbeCopy("zh-TW"),
  ...agyAccountsCopy("zh-TW"),
  ...shellV2Copy("zh-TW"),
  ...advancedHubCopy("zh-TW"),
  ...codexCliUpdateCopy("zh-TW"),
  ...codexCliUpdateRefusalsCopy("zh-TW"),
  ...remoteLinkDiagnosticsCopy("zh-TW"),
  ...logsHistoryCopy("zh-TW"),
  ...remoteLinkParityCopy("zh-TW"),
  ...remoteLinkRecoveryCopy("zh-TW"),
  ...clientDeliveryCopy("zh-TW"),
  ...remoteLinkChildCopy("zh-TW"),
  ...remoteLinkChildQuotaCopy("zh-TW"),
  ...gatewayClientsCopy("zh-TW"),
  ...apiKeyPoliciesCopy("zh-TW"),
  ...apiKeyBudgetsCopy("zh-TW"),
  ...connectionsCopy("zh-TW"),
  ...modelsV2Copy("zh-TW"),
  ...modelsOverallCopy("zh-TW"),
  ...shadowFollowCopy("zh-TW"),
  ...logWireCopy("zh-TW"),
  ...accountsV2Copy("zh-TW"),
  ...accountQuotaHistoryCopy("zh-TW"),
  ...subagentsV2Copy("zh-TW"),
  ...usageV2Copy("zh-TW"),
  ...logsV2Copy("zh-TW"),
  ...connectV2Copy("zh-TW"),
  ...clientHubCopy("zh-TW"),
  ...clientHubPlanCopy("zh-TW"),
  ...clientHubImportCopy("zh-TW"),
  ...startupV2Copy("zh-TW"),
  ...proxyV2Copy("zh-TW"),
  ...proxyTelemetryCopy("zh-TW"),
  ...telemetryProfileCopy("zh-TW"),
  ...shell,
  ...dashboard,
  ...providers,
  ...providerWorkspace,
  ...providerWorkspaceTools,
  ...models,
  ...combos,
  ...routing,
  ...subagents,
  ...accounts,
  ...codexAuth,
  ...codexSettings,
  ...claude,
  ...integrations,
  ...integrationClients,
  ...remoteLink,
  ...connections,
  ...api,
  ...logs,
  ...sessions,
  ...usage,
  ...storage,
  ...compatibilityLab,
};
