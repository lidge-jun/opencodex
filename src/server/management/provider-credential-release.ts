import type { OcxConfig, OcxProviderConfig } from "../../types";
import { oauthCredentialSlot } from "../../oauth/credential-siblings";
import { releaseProviderAccountSetUnlessRetained } from "../../oauth/store";
import { getProviderRegistryEntry } from "../../providers/registry";
import { providerUsesKeyAuthOverride } from "../../providers/key-store";
import { readConfigFileSnapshot } from "../../config/diagnostics";

export function rowUsesOAuthLogin(row: string, provider: OcxProviderConfig): boolean {
  const entry = getProviderRegistryEntry(row);
  if (entry?.authKind === "oauth") return !providerUsesKeyAuthOverride(entry, provider);
  return provider.authMode === "oauth";
}

// Release the OAuth login a removed provider row used, unless another remaining OAuth row still
// signs in through the same login.
export async function releaseRemovedProviderCredentials(
  config: OcxConfig,
  name: string,
  release: typeof releaseProviderAccountSetUnlessRetained = releaseProviderAccountSetUnlessRetained,
): Promise<"released" | "retained"> {
  const slot = oauthCredentialSlot(name);
  // `config` no longer holds the removed row, so any row named `name` here was re-created.
  const usesSlot = (providers: OcxConfig["providers"]): boolean => Object.entries(providers).some(([row, provider]) =>
    oauthCredentialSlot(row) === slot && rowUsesOAuthLogin(row, provider));
  return release(name, () => {
    if (usesSlot(config.providers)) return true;
    const persisted = readConfigFileSnapshot({ passive: true }).diagnostics;
    return persisted.source === "file" && usesSlot(persisted.config.providers);
  });
}
