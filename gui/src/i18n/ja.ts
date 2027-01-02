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
import { shell } from "./locales/ja/shell";
import { dashboard } from "./locales/ja/dashboard";
import { providers } from "./locales/ja/providers";
import { providerWorkspace } from "./locales/ja/provider-workspace";
import { providerWorkspaceTools } from "./locales/ja/provider-workspace-tools";
import { models } from "./locales/ja/models";
import { combos } from "./locales/ja/combos";
import { routing } from "./locales/ja/routing";
import { subagents } from "./locales/ja/subagents";
import { accounts } from "./locales/ja/accounts";
import { codexAuth } from "./locales/ja/codex-auth";
import { codexSettings } from "./locales/ja/codex-settings";
import { claude } from "./locales/ja/claude";
import { integrations } from "./locales/ja/integrations";
import { integrationClients } from "./locales/ja/integration-clients";
import { remoteLink } from "./locales/ja/remote-link";
import { connections } from "./locales/ja/connections";
import { api } from "./locales/ja/api";
import { logs } from "./locales/ja/logs";
import { sessions } from "./locales/ja/sessions";
import { usage } from "./locales/ja/usage";
import { storage } from "./locales/ja/storage";
import { compatibilityLab } from "./locales/ja/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/ja/`. `bun run check:i18n --fix-layout` writes this file. */
export const ja: Record<TKey, string> = {
  ...desktopCompatibilityCopy("ja"),
  ...desktopSetupCopy("ja"),
  ...desktopAuthorizationCopy("ja"),
  ...accountProbeCopy("ja"),
  ...agyAccountsCopy("ja"),
  ...shellV2Copy("ja"),
  ...advancedHubCopy("ja"),
  ...codexCliUpdateCopy("ja"),
  ...codexCliUpdateRefusalsCopy("ja"),
  ...remoteLinkDiagnosticsCopy("ja"),
  ...logsHistoryCopy("ja"),
  ...remoteLinkParityCopy("ja"),
  ...remoteLinkRecoveryCopy("ja"),
  ...clientDeliveryCopy("ja"),
  ...remoteLinkChildCopy("ja"),
  ...remoteLinkChildQuotaCopy("ja"),
  ...gatewayClientsCopy("ja"),
  ...apiKeyPoliciesCopy("ja"),
  ...apiKeyBudgetsCopy("ja"),
  ...connectionsCopy("ja"),
  ...modelsV2Copy("ja"),
  ...modelsOverallCopy("ja"),
  ...shadowFollowCopy("ja"),
  ...logWireCopy("ja"),
  ...accountsV2Copy("ja"),
  ...accountQuotaHistoryCopy("ja"),
  ...subagentsV2Copy("ja"),
  ...usageV2Copy("ja"),
  ...logsV2Copy("ja"),
  ...connectV2Copy("ja"),
  ...clientHubCopy("ja"),
  ...clientHubPlanCopy("ja"),
  ...clientHubImportCopy("ja"),
  ...startupV2Copy("ja"),
  ...proxyV2Copy("ja"),
  ...proxyTelemetryCopy("ja"),
  ...telemetryProfileCopy("ja"),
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
