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
import { shell } from "./locales/tr/shell";
import { dashboard } from "./locales/tr/dashboard";
import { providers } from "./locales/tr/providers";
import { providerWorkspace } from "./locales/tr/provider-workspace";
import { providerWorkspaceTools } from "./locales/tr/provider-workspace-tools";
import { models } from "./locales/tr/models";
import { combos } from "./locales/tr/combos";
import { routing } from "./locales/tr/routing";
import { subagents } from "./locales/tr/subagents";
import { accounts } from "./locales/tr/accounts";
import { codexAuth } from "./locales/tr/codex-auth";
import { codexSettings } from "./locales/tr/codex-settings";
import { claude } from "./locales/tr/claude";
import { integrations } from "./locales/tr/integrations";
import { integrationClients } from "./locales/tr/integration-clients";
import { remoteLink } from "./locales/tr/remote-link";
import { connections } from "./locales/tr/connections";
import { api } from "./locales/tr/api";
import { logs } from "./locales/tr/logs";
import { sessions } from "./locales/tr/sessions";
import { usage } from "./locales/tr/usage";
import { storage } from "./locales/tr/storage";
import { compatibilityLab } from "./locales/tr/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/tr/`. `bun run check:i18n --fix-layout` writes this file. */
export const tr: Record<TKey, string> = {
  ...desktopCompatibilityCopy("tr"),
  ...desktopSetupCopy("tr"),
  ...desktopAuthorizationCopy("tr"),
  ...accountProbeCopy("tr"),
  ...agyAccountsCopy("tr"),
  ...shellV2Copy("tr"),
  ...advancedHubCopy("tr"),
  ...codexCliUpdateCopy("tr"),
  ...codexCliUpdateRefusalsCopy("tr"),
  ...remoteLinkDiagnosticsCopy("tr"),
  ...logsHistoryCopy("tr"),
  ...remoteLinkParityCopy("tr"),
  ...remoteLinkRecoveryCopy("tr"),
  ...clientDeliveryCopy("tr"),
  ...remoteLinkChildCopy("tr"),
  ...remoteLinkChildQuotaCopy("tr"),
  ...gatewayClientsCopy("tr"),
  ...apiKeyPoliciesCopy("tr"),
  ...apiKeyBudgetsCopy("tr"),
  ...connectionsCopy("tr"),
  ...modelsV2Copy("tr"),
  ...modelsOverallCopy("tr"),
  ...shadowFollowCopy("tr"),
  ...logWireCopy("tr"),
  ...accountsV2Copy("tr"),
  ...accountQuotaHistoryCopy("tr"),
  ...subagentsV2Copy("tr"),
  ...usageV2Copy("tr"),
  ...logsV2Copy("tr"),
  ...connectV2Copy("tr"),
  ...clientHubCopy("tr"),
  ...clientHubPlanCopy("tr"),
  ...clientHubImportCopy("tr"),
  ...startupV2Copy("tr"),
  ...proxyV2Copy("tr"),
  ...proxyTelemetryCopy("tr"),
  ...telemetryProfileCopy("tr"),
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
