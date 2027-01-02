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
import { shell } from "./locales/zh/shell";
import { dashboard } from "./locales/zh/dashboard";
import { providers } from "./locales/zh/providers";
import { providerWorkspace } from "./locales/zh/provider-workspace";
import { providerWorkspaceTools } from "./locales/zh/provider-workspace-tools";
import { models } from "./locales/zh/models";
import { combos } from "./locales/zh/combos";
import { routing } from "./locales/zh/routing";
import { subagents } from "./locales/zh/subagents";
import { accounts } from "./locales/zh/accounts";
import { codexAuth } from "./locales/zh/codex-auth";
import { codexSettings } from "./locales/zh/codex-settings";
import { claude } from "./locales/zh/claude";
import { integrations } from "./locales/zh/integrations";
import { integrationClients } from "./locales/zh/integration-clients";
import { remoteLink } from "./locales/zh/remote-link";
import { connections } from "./locales/zh/connections";
import { api } from "./locales/zh/api";
import { logs } from "./locales/zh/logs";
import { sessions } from "./locales/zh/sessions";
import { usage } from "./locales/zh/usage";
import { storage } from "./locales/zh/storage";
import { compatibilityLab } from "./locales/zh/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/zh/`. `bun run check:i18n --fix-layout` writes this file. */
export const zh: Record<TKey, string> = {
  ...desktopCompatibilityCopy("zh"),
  ...desktopSetupCopy("zh"),
  ...desktopAuthorizationCopy("zh"),
  ...accountProbeCopy("zh"),
  ...agyAccountsCopy("zh"),
  ...shellV2Copy("zh"),
  ...advancedHubCopy("zh"),
  ...codexCliUpdateCopy("zh"),
  ...codexCliUpdateRefusalsCopy("zh"),
  ...remoteLinkDiagnosticsCopy("zh"),
  ...logsHistoryCopy("zh"),
  ...remoteLinkParityCopy("zh"),
  ...remoteLinkRecoveryCopy("zh"),
  ...clientDeliveryCopy("zh"),
  ...remoteLinkChildCopy("zh"),
  ...remoteLinkChildQuotaCopy("zh"),
  ...gatewayClientsCopy("zh"),
  ...apiKeyPoliciesCopy("zh"),
  ...apiKeyBudgetsCopy("zh"),
  ...connectionsCopy("zh"),
  ...modelsV2Copy("zh"),
  ...modelsOverallCopy("zh"),
  ...shadowFollowCopy("zh"),
  ...logWireCopy("zh"),
  ...accountsV2Copy("zh"),
  ...accountQuotaHistoryCopy("zh"),
  ...subagentsV2Copy("zh"),
  ...usageV2Copy("zh"),
  ...logsV2Copy("zh"),
  ...connectV2Copy("zh"),
  ...clientHubCopy("zh"),
  ...clientHubPlanCopy("zh"),
  ...clientHubImportCopy("zh"),
  ...startupV2Copy("zh"),
  ...proxyV2Copy("zh"),
  ...proxyTelemetryCopy("zh"),
  ...telemetryProfileCopy("zh"),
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
