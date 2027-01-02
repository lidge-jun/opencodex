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
import { shell } from "./locales/ko/shell";
import { dashboard } from "./locales/ko/dashboard";
import { providers } from "./locales/ko/providers";
import { providerWorkspace } from "./locales/ko/provider-workspace";
import { providerWorkspaceTools } from "./locales/ko/provider-workspace-tools";
import { models } from "./locales/ko/models";
import { combos } from "./locales/ko/combos";
import { routing } from "./locales/ko/routing";
import { subagents } from "./locales/ko/subagents";
import { accounts } from "./locales/ko/accounts";
import { codexAuth } from "./locales/ko/codex-auth";
import { codexSettings } from "./locales/ko/codex-settings";
import { claude } from "./locales/ko/claude";
import { integrations } from "./locales/ko/integrations";
import { integrationClients } from "./locales/ko/integration-clients";
import { remoteLink } from "./locales/ko/remote-link";
import { connections } from "./locales/ko/connections";
import { api } from "./locales/ko/api";
import { logs } from "./locales/ko/logs";
import { sessions } from "./locales/ko/sessions";
import { usage } from "./locales/ko/usage";
import { storage } from "./locales/ko/storage";
import { compatibilityLab } from "./locales/ko/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/ko/`. `bun run check:i18n --fix-layout` writes this file. */
export const ko: Record<TKey, string> = {
  ...desktopCompatibilityCopy("ko"),
  ...desktopSetupCopy("ko"),
  ...desktopAuthorizationCopy("ko"),
  ...accountProbeCopy("ko"),
  ...agyAccountsCopy("ko"),
  ...shellV2Copy("ko"),
  ...advancedHubCopy("ko"),
  ...codexCliUpdateCopy("ko"),
  ...codexCliUpdateRefusalsCopy("ko"),
  ...remoteLinkDiagnosticsCopy("ko"),
  ...logsHistoryCopy("ko"),
  ...remoteLinkParityCopy("ko"),
  ...remoteLinkRecoveryCopy("ko"),
  ...clientDeliveryCopy("ko"),
  ...remoteLinkChildCopy("ko"),
  ...remoteLinkChildQuotaCopy("ko"),
  ...gatewayClientsCopy("ko"),
  ...apiKeyPoliciesCopy("ko"),
  ...apiKeyBudgetsCopy("ko"),
  ...connectionsCopy("ko"),
  ...modelsV2Copy("ko"),
  ...modelsOverallCopy("ko"),
  ...shadowFollowCopy("ko"),
  ...logWireCopy("ko"),
  ...accountsV2Copy("ko"),
  ...accountQuotaHistoryCopy("ko"),
  ...subagentsV2Copy("ko"),
  ...usageV2Copy("ko"),
  ...logsV2Copy("ko"),
  ...connectV2Copy("ko"),
  ...clientHubCopy("ko"),
  ...clientHubPlanCopy("ko"),
  ...clientHubImportCopy("ko"),
  ...startupV2Copy("ko"),
  ...proxyV2Copy("ko"),
  ...proxyTelemetryCopy("ko"),
  ...telemetryProfileCopy("ko"),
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
