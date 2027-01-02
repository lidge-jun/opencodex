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
import { shell } from "./locales/en/shell";
import { dashboard } from "./locales/en/dashboard";
import { providers } from "./locales/en/providers";
import { providerWorkspace } from "./locales/en/provider-workspace";
import { providerWorkspaceTools } from "./locales/en/provider-workspace-tools";
import { models } from "./locales/en/models";
import { combos } from "./locales/en/combos";
import { routing } from "./locales/en/routing";
import { subagents } from "./locales/en/subagents";
import { accounts } from "./locales/en/accounts";
import { codexAuth } from "./locales/en/codex-auth";
import { codexSettings } from "./locales/en/codex-settings";
import { claude } from "./locales/en/claude";
import { integrations } from "./locales/en/integrations";
import { integrationClients } from "./locales/en/integration-clients";
import { remoteLink } from "./locales/en/remote-link";
import { connections } from "./locales/en/connections";
import { api } from "./locales/en/api";
import { logs } from "./locales/en/logs";
import { sessions } from "./locales/en/sessions";
import { usage } from "./locales/en/usage";
import { storage } from "./locales/en/storage";
import { compatibilityLab } from "./locales/en/compatibility-lab";

/**
 * English catalog, the source of truth: its keys define `TKey`, and every other locale must have
 * exactly those keys. `{cmd}` renders a <code> chip through <Trans>, other `{name}` parts are plain
 * interpolations. The strings are in `locales/en/`. After adding one, run
 * `bun run check:i18n --fix-layout`, which also writes this file.
 */
export const en = {
  ...desktopCompatibilityCopy("en"),
  ...desktopSetupCopy("en"),
  ...desktopAuthorizationCopy("en"),
  ...accountProbeCopy("en"),
  ...agyAccountsCopy("en"),
  ...shellV2Copy("en"),
  ...advancedHubCopy("en"),
  ...codexCliUpdateCopy("en"),
  ...codexCliUpdateRefusalsCopy("en"),
  ...remoteLinkDiagnosticsCopy("en"),
  ...logsHistoryCopy("en"),
  ...remoteLinkParityCopy("en"),
  ...remoteLinkRecoveryCopy("en"),
  ...clientDeliveryCopy("en"),
  ...remoteLinkChildCopy("en"),
  ...remoteLinkChildQuotaCopy("en"),
  ...gatewayClientsCopy("en"),
  ...apiKeyPoliciesCopy("en"),
  ...apiKeyBudgetsCopy("en"),
  ...connectionsCopy("en"),
  ...modelsV2Copy("en"),
  ...modelsOverallCopy("en"),
  ...shadowFollowCopy("en"),
  ...logWireCopy("en"),
  ...accountsV2Copy("en"),
  ...accountQuotaHistoryCopy("en"),
  ...subagentsV2Copy("en"),
  ...usageV2Copy("en"),
  ...logsV2Copy("en"),
  ...connectV2Copy("en"),
  ...clientHubCopy("en"),
  ...clientHubPlanCopy("en"),
  ...clientHubImportCopy("en"),
  ...startupV2Copy("en"),
  ...proxyV2Copy("en"),
  ...proxyTelemetryCopy("en"),
  ...telemetryProfileCopy("en"),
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
} as const;

export type TKey = keyof typeof en;
