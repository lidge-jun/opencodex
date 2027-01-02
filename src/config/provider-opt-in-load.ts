import { isPlainObject } from "../lib/plain-data";
import { isConcreteCodexDaybreakModelId } from "../providers/model-discovery-limits";
import { PROVIDER_PERSISTENT_POLICY_KEYS, PROVIDER_PERSISTENT_TARGET_KEYS, providerPersistentConfigError } from "./provider-persistent";
import { isCanonicalCodexLoginConfig } from "./provider-validation";

const known = (value: unknown, keys: readonly string[]) => !isPlainObject(value) || Object.keys(value).every(key => keys.includes(key));

/** A bad value costs its own model the opt-in. A condition this build does not know may bind them all. */
function usableGrants(name: string, provider: Record<string, unknown>): Record<string, unknown> | undefined {
  const grants = provider.modelPersistent;
  if (!isPlainObject(grants) || !Object.values(grants).every(policy => known(policy, PROVIDER_PERSISTENT_POLICY_KEYS)
    && (!isPlainObject(policy) || known(policy.target, PROVIDER_PERSISTENT_TARGET_KEYS)))) return;
  const valid = Object.entries(grants).filter(([id]) => !providerPersistentConfigError(provider, id, name));
  return valid.length ? Object.fromEntries(valid) : undefined;
}

export function dropUnusableOptIns(name: string, provider: Record<string, unknown>, warn: (message: string) => void): void {
  if (providerPersistentConfigError(provider, undefined, name)) {
    const usable = usableGrants(name, provider);
    if (usable) provider.modelPersistent = usable;
    else delete provider.modelPersistent;
    warn("Invalid modelPersistent in config.json. Proxy Persistent is off for " + (usable ? "the affected models." : "this provider."));
  }
  if (!Object.hasOwn(provider, "codexDaybreakModel")) return;
  if (!isCanonicalCodexLoginConfig(name, provider)) {
    delete provider.codexDaybreakModel;
    warn("Ignoring codexDaybreakModel outside the canonical Codex login provider in config.json");
  } else if (!isConcreteCodexDaybreakModelId(provider.codexDaybreakModel)) {
    delete provider.codexDaybreakModel;
    warn("Invalid codexDaybreakModel in config.json. Daybreak will use Automatic until a valid model ID is set.");
  }
}

/** A preset can take the name of an older custom provider, whose opt-in must not move. */
export function dropProviderSetting(provider: Record<string, unknown>, field: string): string {
  delete provider[field];
  if (!Object.hasOwn(provider, "modelPersistent")) return "Ignoring this provider setting on load.";
  delete provider.modelPersistent;
  return "Ignoring this provider setting and modelPersistent on load.";
}
