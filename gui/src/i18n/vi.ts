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
import { shell } from "./locales/vi/shell";
import { dashboard } from "./locales/vi/dashboard";
import { providers } from "./locales/vi/providers";
import { providerWorkspace } from "./locales/vi/provider-workspace";
import { providerWorkspaceTools } from "./locales/vi/provider-workspace-tools";
import { models } from "./locales/vi/models";
import { combos } from "./locales/vi/combos";
import { routing } from "./locales/vi/routing";
import { subagents } from "./locales/vi/subagents";
import { accounts } from "./locales/vi/accounts";
import { codexAuth } from "./locales/vi/codex-auth";
import { codexSettings } from "./locales/vi/codex-settings";
import { claude } from "./locales/vi/claude";
import { integrations } from "./locales/vi/integrations";
import { integrationClients } from "./locales/vi/integration-clients";
import { remoteLink } from "./locales/vi/remote-link";
import { connections } from "./locales/vi/connections";
import { api } from "./locales/vi/api";
import { logs } from "./locales/vi/logs";
import { sessions } from "./locales/vi/sessions";
import { usage } from "./locales/vi/usage";
import { storage } from "./locales/vi/storage";
import { compatibilityLab } from "./locales/vi/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/vi/`. `bun run check:i18n --fix-layout` writes this file. */
export const vi: Record<TKey, string> = {
  ...desktopCompatibilityCopy("vi"),
  ...desktopSetupCopy("vi"),
  ...desktopAuthorizationCopy("vi"),
  ...accountProbeCopy("vi"),
  ...agyAccountsCopy("vi"),
  ...shellV2Copy("vi"),
  ...advancedHubCopy("vi"),
  ...codexCliUpdateCopy("vi"),
  ...codexCliUpdateRefusalsCopy("vi"),
  ...remoteLinkDiagnosticsCopy("vi"),
  ...logsHistoryCopy("vi"),
  ...remoteLinkParityCopy("vi"),
  ...remoteLinkRecoveryCopy("vi"),
  ...clientDeliveryCopy("vi"),
  ...remoteLinkChildCopy("vi"),
  ...remoteLinkChildQuotaCopy("vi"),
  ...gatewayClientsCopy("vi"),
  ...apiKeyPoliciesCopy("vi"),
  ...apiKeyBudgetsCopy("vi"),
  ...connectionsCopy("vi"),
  ...modelsV2Copy("vi"),
  ...modelsOverallCopy("vi"),
  ...shadowFollowCopy("vi"),
  ...logWireCopy("vi"),
  ...accountsV2Copy("vi"),
  ...accountQuotaHistoryCopy("vi"),
  ...subagentsV2Copy("vi"),
  ...usageV2Copy("vi"),
  ...logsV2Copy("vi"),
  ...connectV2Copy("vi"),
  ...clientHubCopy("vi"),
  ...clientHubPlanCopy("vi"),
  ...clientHubImportCopy("vi"),
  ...startupV2Copy("vi"),
  ...proxyV2Copy("vi"),
  ...proxyTelemetryCopy("vi"),
  ...telemetryProfileCopy("vi"),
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
