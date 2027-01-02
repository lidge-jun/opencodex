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
import { shell } from "./locales/de/shell";
import { dashboard } from "./locales/de/dashboard";
import { providers } from "./locales/de/providers";
import { providerWorkspace } from "./locales/de/provider-workspace";
import { providerWorkspaceTools } from "./locales/de/provider-workspace-tools";
import { models } from "./locales/de/models";
import { combos } from "./locales/de/combos";
import { routing } from "./locales/de/routing";
import { subagents } from "./locales/de/subagents";
import { accounts } from "./locales/de/accounts";
import { codexAuth } from "./locales/de/codex-auth";
import { codexSettings } from "./locales/de/codex-settings";
import { claude } from "./locales/de/claude";
import { integrations } from "./locales/de/integrations";
import { integrationClients } from "./locales/de/integration-clients";
import { remoteLink } from "./locales/de/remote-link";
import { connections } from "./locales/de/connections";
import { api } from "./locales/de/api";
import { logs } from "./locales/de/logs";
import { sessions } from "./locales/de/sessions";
import { usage } from "./locales/de/usage";
import { storage } from "./locales/de/storage";
import { compatibilityLab } from "./locales/de/compatibility-lab";
import type { TKey } from "./en";

/** The strings are in `locales/de/`. `bun run check:i18n --fix-layout` writes this file. */
export const de: Record<TKey, string> = {
  ...desktopCompatibilityCopy("de"),
  ...desktopSetupCopy("de"),
  ...desktopAuthorizationCopy("de"),
  ...accountProbeCopy("de"),
  ...agyAccountsCopy("de"),
  ...shellV2Copy("de"),
  ...advancedHubCopy("de"),
  ...codexCliUpdateCopy("de"),
  ...codexCliUpdateRefusalsCopy("de"),
  ...remoteLinkDiagnosticsCopy("de"),
  ...logsHistoryCopy("de"),
  ...remoteLinkParityCopy("de"),
  ...remoteLinkRecoveryCopy("de"),
  ...clientDeliveryCopy("de"),
  ...remoteLinkChildCopy("de"),
  ...remoteLinkChildQuotaCopy("de"),
  ...gatewayClientsCopy("de"),
  ...apiKeyPoliciesCopy("de"),
  ...apiKeyBudgetsCopy("de"),
  ...connectionsCopy("de"),
  ...modelsV2Copy("de"),
  ...modelsOverallCopy("de"),
  ...shadowFollowCopy("de"),
  ...logWireCopy("de"),
  ...accountsV2Copy("de"),
  ...accountQuotaHistoryCopy("de"),
  ...subagentsV2Copy("de"),
  ...usageV2Copy("de"),
  ...logsV2Copy("de"),
  ...connectV2Copy("de"),
  ...clientHubCopy("de"),
  ...clientHubPlanCopy("de"),
  ...clientHubImportCopy("de"),
  ...startupV2Copy("de"),
  ...proxyV2Copy("de"),
  ...proxyTelemetryCopy("de"),
  ...telemetryProfileCopy("de"),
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
