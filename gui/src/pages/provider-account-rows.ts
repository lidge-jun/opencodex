import { anthropicInstanceRowShapeMatches, isAnthropicInstanceId } from "../../../src/providers/anthropic-instance-id";
import type { AccountLoginRow, AccountLoginStatus } from "../components/provider-catalog/ProviderCatalog";
import type { TFn } from "../i18n/translation-context";
import { formatProviderDisplayName } from "../provider-icons";
import { codexAccountProviderNames } from "../provider-payload";
import { GOOGLE_COLAB_PROVIDER_ID } from "../../../src/providers/login-only";
import type { OAuthStatus, ProvidersConfig } from "./provider-auth";
import { oauthLabel } from "./provider-auth";

export function buildAddModalAccountRows(
  config: ProvidersConfig,
  oauthProviders: string[],
  t: TFn,
  colabAvailable = false,
): AccountLoginRow[] {
  return [
    ...codexAccountProviderNames(config.providers)
      .map(name => ({
        id: name,
        label: formatProviderDisplayName(name, t),
        kind: "codex" as const,
        href: "#codex-set",
      })),
    ...[...oauthProviders, ...(colabAvailable && !Object.hasOwn(config.providers, GOOGLE_COLAB_PROVIDER_ID) ? [GOOGLE_COLAB_PROVIDER_ID] : [])]
      .toSorted((a, b) => a.localeCompare(b))
      .map(id => id === GOOGLE_COLAB_PROVIDER_ID
        ? { id, label: oauthLabel(id), kind: "colab" as const, statusLabel: t("colab.catalogHint") }
        : { id, label: oauthLabel(id), kind: "oauth" as const }),
  ];
}

export function buildAccountLoginStatus(
  config: ProvidersConfig,
  oauthStatus: Record<string, OAuthStatus>,
  colabStatus?: AccountLoginStatus,
): Record<string, AccountLoginStatus> {
  const accountLoginStatus: Record<string, OAuthStatus> = { ...oauthStatus };
  const codexStatus = oauthStatus.openai;
  if (codexStatus) {
    for (const [name, prov] of Object.entries(config.providers)) {
      if (prov.authMode === "forward") accountLoginStatus[name] = codexStatus;
    }
  }
  for (const [name, status] of Object.entries(accountLoginStatus)) {
    if (!isAnthropicInstanceId(name) || !anthropicInstanceRowShapeMatches(name, config.providers[name])) continue;
    const publicStatus = { ...status };
    delete publicStatus.email;
    accountLoginStatus[name] = publicStatus;
  }
  if (colabStatus && !Object.hasOwn(config.providers, GOOGLE_COLAB_PROVIDER_ID)) {
    accountLoginStatus[GOOGLE_COLAB_PROVIDER_ID] = colabStatus;
  }
  return accountLoginStatus;
}
