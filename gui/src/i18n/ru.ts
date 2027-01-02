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
import { shell } from "./locales/ru/shell";
import { dashboard } from "./locales/ru/dashboard";
import { providers } from "./locales/ru/providers";
import { providerWorkspace } from "./locales/ru/provider-workspace";
import { providerWorkspaceTools } from "./locales/ru/provider-workspace-tools";
import { models } from "./locales/ru/models";
import { combos } from "./locales/ru/combos";
import { routing } from "./locales/ru/routing";
import { subagents } from "./locales/ru/subagents";
import { accounts } from "./locales/ru/accounts";
import { codexAuth } from "./locales/ru/codex-auth";
import { codexSettings } from "./locales/ru/codex-settings";
import { claude } from "./locales/ru/claude";
import { integrations } from "./locales/ru/integrations";
import { integrationClients } from "./locales/ru/integration-clients";
import { remoteLink } from "./locales/ru/remote-link";
import { connections } from "./locales/ru/connections";
import { api } from "./locales/ru/api";
import { logs } from "./locales/ru/logs";
import { sessions } from "./locales/ru/sessions";
import { usage } from "./locales/ru/usage";
import { storage } from "./locales/ru/storage";
import { compatibilityLab } from "./locales/ru/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/ru/`. `bun run check:i18n --fix-layout` writes this file. */
export const ru: Record<TKey, string> = {
  ...desktopCompatibilityCopy("ru"),
  ...desktopSetupCopy("ru"),
  ...desktopAuthorizationCopy("ru"),
  ...accountProbeCopy("ru"),
  ...agyAccountsCopy("ru"),
  ...shellV2Copy("ru"),
  ...advancedHubCopy("ru"),
  ...codexCliUpdateCopy("ru"),
  ...codexCliUpdateRefusalsCopy("ru"),
  ...remoteLinkDiagnosticsCopy("ru"),
  ...logsHistoryCopy("ru"),
  ...remoteLinkParityCopy("ru"),
  ...remoteLinkRecoveryCopy("ru"),
  ...clientDeliveryCopy("ru"),
  ...remoteLinkChildCopy("ru"),
  ...remoteLinkChildQuotaCopy("ru"),
  ...gatewayClientsCopy("ru"),
  ...apiKeyPoliciesCopy("ru"),
  ...apiKeyBudgetsCopy("ru"),
  ...connectionsCopy("ru"),
  ...modelsV2Copy("ru"),
  ...modelsOverallCopy("ru"),
  ...shadowFollowCopy("ru"),
  ...logWireCopy("ru"),
  ...accountsV2Copy("ru"),
  ...accountQuotaHistoryCopy("ru"),
  ...subagentsV2Copy("ru"),
  ...usageV2Copy("ru"),
  ...logsV2Copy("ru"),
  ...connectV2Copy("ru"),
  ...clientHubCopy("ru"),
  ...clientHubPlanCopy("ru"),
  ...clientHubImportCopy("ru"),
  ...startupV2Copy("ru"),
  ...proxyV2Copy("ru"),
  ...proxyTelemetryCopy("ru"),
  ...telemetryProfileCopy("ru"),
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
