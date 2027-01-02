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
import { shell } from "./locales/pt/shell";
import { dashboard } from "./locales/pt/dashboard";
import { providers } from "./locales/pt/providers";
import { providerWorkspace } from "./locales/pt/provider-workspace";
import { providerWorkspaceTools } from "./locales/pt/provider-workspace-tools";
import { models } from "./locales/pt/models";
import { combos } from "./locales/pt/combos";
import { routing } from "./locales/pt/routing";
import { subagents } from "./locales/pt/subagents";
import { accounts } from "./locales/pt/accounts";
import { codexAuth } from "./locales/pt/codex-auth";
import { codexSettings } from "./locales/pt/codex-settings";
import { claude } from "./locales/pt/claude";
import { integrations } from "./locales/pt/integrations";
import { integrationClients } from "./locales/pt/integration-clients";
import { remoteLink } from "./locales/pt/remote-link";
import { connections } from "./locales/pt/connections";
import { api } from "./locales/pt/api";
import { logs } from "./locales/pt/logs";
import { sessions } from "./locales/pt/sessions";
import { usage } from "./locales/pt/usage";
import { storage } from "./locales/pt/storage";
import { compatibilityLab } from "./locales/pt/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/pt/`. `bun run check:i18n --fix-layout` writes this file. */
export const pt: Record<TKey, string> = {
  ...desktopCompatibilityCopy("pt"),
  ...desktopSetupCopy("pt"),
  ...desktopAuthorizationCopy("pt"),
  ...accountProbeCopy("pt"),
  ...agyAccountsCopy("pt"),
  ...shellV2Copy("pt"),
  ...advancedHubCopy("pt"),
  ...codexCliUpdateCopy("pt"),
  ...codexCliUpdateRefusalsCopy("pt"),
  ...remoteLinkDiagnosticsCopy("pt"),
  ...logsHistoryCopy("pt"),
  ...remoteLinkParityCopy("pt"),
  ...remoteLinkRecoveryCopy("pt"),
  ...clientDeliveryCopy("pt"),
  ...remoteLinkChildCopy("pt"),
  ...remoteLinkChildQuotaCopy("pt"),
  ...gatewayClientsCopy("pt"),
  ...apiKeyPoliciesCopy("pt"),
  ...apiKeyBudgetsCopy("pt"),
  ...connectionsCopy("pt"),
  ...modelsV2Copy("pt"),
  ...modelsOverallCopy("pt"),
  ...shadowFollowCopy("pt"),
  ...logWireCopy("pt"),
  ...accountsV2Copy("pt"),
  ...accountQuotaHistoryCopy("pt"),
  ...subagentsV2Copy("pt"),
  ...usageV2Copy("pt"),
  ...logsV2Copy("pt"),
  ...connectV2Copy("pt"),
  ...clientHubCopy("pt"),
  ...clientHubPlanCopy("pt"),
  ...clientHubImportCopy("pt"),
  ...startupV2Copy("pt"),
  ...proxyV2Copy("pt"),
  ...proxyTelemetryCopy("pt"),
  ...telemetryProfileCopy("pt"),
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
