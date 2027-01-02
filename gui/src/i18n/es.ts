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
import { shell } from "./locales/es/shell";
import { dashboard } from "./locales/es/dashboard";
import { providers } from "./locales/es/providers";
import { providerWorkspace } from "./locales/es/provider-workspace";
import { providerWorkspaceTools } from "./locales/es/provider-workspace-tools";
import { models } from "./locales/es/models";
import { combos } from "./locales/es/combos";
import { routing } from "./locales/es/routing";
import { subagents } from "./locales/es/subagents";
import { accounts } from "./locales/es/accounts";
import { codexAuth } from "./locales/es/codex-auth";
import { codexSettings } from "./locales/es/codex-settings";
import { claude } from "./locales/es/claude";
import { integrations } from "./locales/es/integrations";
import { integrationClients } from "./locales/es/integration-clients";
import { remoteLink } from "./locales/es/remote-link";
import { connections } from "./locales/es/connections";
import { api } from "./locales/es/api";
import { logs } from "./locales/es/logs";
import { sessions } from "./locales/es/sessions";
import { usage } from "./locales/es/usage";
import { storage } from "./locales/es/storage";
import { compatibilityLab } from "./locales/es/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/es/`. `bun run check:i18n --fix-layout` writes this file. */
export const es: Record<TKey, string> = {
  ...desktopCompatibilityCopy("es"),
  ...desktopSetupCopy("es"),
  ...desktopAuthorizationCopy("es"),
  ...accountProbeCopy("es"),
  ...agyAccountsCopy("es"),
  ...shellV2Copy("es"),
  ...advancedHubCopy("es"),
  ...codexCliUpdateCopy("es"),
  ...codexCliUpdateRefusalsCopy("es"),
  ...remoteLinkDiagnosticsCopy("es"),
  ...logsHistoryCopy("es"),
  ...remoteLinkParityCopy("es"),
  ...remoteLinkRecoveryCopy("es"),
  ...clientDeliveryCopy("es"),
  ...remoteLinkChildCopy("es"),
  ...remoteLinkChildQuotaCopy("es"),
  ...gatewayClientsCopy("es"),
  ...apiKeyPoliciesCopy("es"),
  ...apiKeyBudgetsCopy("es"),
  ...connectionsCopy("es"),
  ...modelsV2Copy("es"),
  ...modelsOverallCopy("es"),
  ...shadowFollowCopy("es"),
  ...logWireCopy("es"),
  ...accountsV2Copy("es"),
  ...accountQuotaHistoryCopy("es"),
  ...subagentsV2Copy("es"),
  ...usageV2Copy("es"),
  ...logsV2Copy("es"),
  ...connectV2Copy("es"),
  ...clientHubCopy("es"),
  ...clientHubPlanCopy("es"),
  ...clientHubImportCopy("es"),
  ...startupV2Copy("es"),
  ...proxyV2Copy("es"),
  ...proxyTelemetryCopy("es"),
  ...telemetryProfileCopy("es"),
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
