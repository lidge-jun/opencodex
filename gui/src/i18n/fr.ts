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
import { shell } from "./locales/fr/shell";
import { dashboard } from "./locales/fr/dashboard";
import { providers } from "./locales/fr/providers";
import { providerWorkspace } from "./locales/fr/provider-workspace";
import { providerWorkspaceTools } from "./locales/fr/provider-workspace-tools";
import { models } from "./locales/fr/models";
import { combos } from "./locales/fr/combos";
import { routing } from "./locales/fr/routing";
import { subagents } from "./locales/fr/subagents";
import { accounts } from "./locales/fr/accounts";
import { codexAuth } from "./locales/fr/codex-auth";
import { codexSettings } from "./locales/fr/codex-settings";
import { claude } from "./locales/fr/claude";
import { integrations } from "./locales/fr/integrations";
import { integrationClients } from "./locales/fr/integration-clients";
import { remoteLink } from "./locales/fr/remote-link";
import { connections } from "./locales/fr/connections";
import { api } from "./locales/fr/api";
import { logs } from "./locales/fr/logs";
import { sessions } from "./locales/fr/sessions";
import { usage } from "./locales/fr/usage";
import { storage } from "./locales/fr/storage";
import { compatibilityLab } from "./locales/fr/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/fr/`. `bun run check:i18n --fix-layout` writes this file. */
export const fr: Record<TKey, string> = {
  ...desktopCompatibilityCopy("fr"),
  ...desktopSetupCopy("fr"),
  ...desktopAuthorizationCopy("fr"),
  ...accountProbeCopy("fr"),
  ...agyAccountsCopy("fr"),
  ...shellV2Copy("fr"),
  ...advancedHubCopy("fr"),
  ...codexCliUpdateCopy("fr"),
  ...codexCliUpdateRefusalsCopy("fr"),
  ...remoteLinkDiagnosticsCopy("fr"),
  ...logsHistoryCopy("fr"),
  ...remoteLinkParityCopy("fr"),
  ...remoteLinkRecoveryCopy("fr"),
  ...clientDeliveryCopy("fr"),
  ...remoteLinkChildCopy("fr"),
  ...remoteLinkChildQuotaCopy("fr"),
  ...gatewayClientsCopy("fr"),
  ...apiKeyPoliciesCopy("fr"),
  ...apiKeyBudgetsCopy("fr"),
  ...connectionsCopy("fr"),
  ...modelsV2Copy("fr"),
  ...modelsOverallCopy("fr"),
  ...shadowFollowCopy("fr"),
  ...logWireCopy("fr"),
  ...accountsV2Copy("fr"),
  ...accountQuotaHistoryCopy("fr"),
  ...subagentsV2Copy("fr"),
  ...usageV2Copy("fr"),
  ...logsV2Copy("fr"),
  ...connectV2Copy("fr"),
  ...clientHubCopy("fr"),
  ...clientHubPlanCopy("fr"),
  ...clientHubImportCopy("fr"),
  ...startupV2Copy("fr"),
  ...proxyV2Copy("fr"),
  ...proxyTelemetryCopy("fr"),
  ...telemetryProfileCopy("fr"),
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
