/** Reading never creates, fills or repairs a target. Every candidate built here is discarded. */
import { createHmac, randomBytes } from "node:crypto";
import { catalogPersistentGrants } from "../../codex/catalog/provider-persistent-grants";
import { hasOwnProvider } from "../../config/provider-name";
import {
  matchesPersistentTarget, persistentCustomPath, PERSISTENT_DEFAULT_EFFORT, PERSISTENT_LIMITS, persistentAuth, persistentDestinationKey, persistentWire,
  providerPersistentEfforts, type PersistentLimit, type PersistentLimitChanges,
} from "../../config/provider-persistent";
import { isReasoningEffortLearnedUnsupported } from "../../providers/reasoning-metadata";
import { routedSlug } from "../../providers/slug-codec";
import { modelRecordValue } from "../../reasoning-effort";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type { ProviderPersistentConfig } from "../../types/provider";
import { publicProviderBaseUrl } from "../auth-cors";
import { effortCapAllows, resolvePinnedEffort } from "../effort-policy";

type Effort = ProviderPersistentConfig["effort"];

type PersistentBlock =
  | "provider_off" | "model_hidden" | "custom_model" | "destination" | "no_tools" | "levels" | "cap" | "pin" | "unsupported";

type PersistentIneligible = "connection" | "model";

interface PersistentModeSummary {
  enabled: boolean;
  effort?: Effort;
  withheld?: PersistentBlock;
  ineligible?: PersistentIneligible;
}

/** Rows carry this summary only. The policy itself stays private (`/api/provider-persistent`). */
export interface PersistentModeField { persistentMode?: PersistentModeSummary }

function eligibility(name: string, provider: OcxProviderConfig): (model: string) => PersistentIneligible | undefined {
  if (persistentAuth(provider) === undefined) return () => "connection";
  return model => !persistentWire(provider, model, name) ? "connection"
    : providerPersistentEfforts(provider, model, name).length ? undefined : "model";
}

export function persistentModeEligible(config: Pick<OcxConfig, "providers">, name: string, model: string): boolean {
  return hasOwnProvider(config.providers, name) && !eligibility(name, config.providers[name]!)(model);
}

/** Only a confirmed write may store this. */
function currentTarget(name: string, provider: OcxProviderConfig, model: string): ProviderPersistentConfig["target"] {
  const headers = provider.headers && Object.keys(provider.headers).length ? { ...provider.headers } : undefined;
  const adapter = persistentWire(provider, model, name) as ProviderPersistentConfig["target"]["adapter"];
  const path = persistentCustomPath(provider, adapter, name);
  return {
    ...(adapter && adapter !== "anthropic" ? { adapter } : {}),
    baseUrl: provider.baseUrl,
    ...(typeof path === "string" ? { path } : {}),
    auth: persistentAuth(provider)!,
    ...(headers ? { headers } : {}),
  };
}

export function persistentGrantBlock(config: OcxConfig, name: string, provider: OcxProviderConfig, model: string): PersistentBlock | undefined {
  const policy = provider.modelPersistent![model]!;
  if (config.customModels?.some(row => row.provider === name && row.modelId === model)) return "custom_model";
  if (catalogPersistentGrants(name, { ...provider, modelPersistent: { [model]: policy } }, config)?.[model]
    && !isReasoningEffortLearnedUnsupported(provider, model, policy.effort)) return;
  if (provider.disabled) return "provider_off";
  if (provider.selectedModels?.length && !provider.selectedModels.includes(model)) return "model_hidden";
  const wire = persistentWire(provider, model, name);
  if (!wire || !matchesPersistentTarget(provider, currentTarget(name, provider, model), wire, name)) return "unsupported";
  if (!matchesPersistentTarget(provider, policy.target, wire, name)) return "destination";
  if (modelRecordValue(provider.modelCapabilities, model)?.toolCalling === false) return "no_tools";
  if (!providerPersistentEfforts(provider, model, name).includes(policy.effort)) return "levels";
  if (!effortCapAllows(config, policy.effort)) return "cap";
  const pin = resolvePinnedEffort({ providerName: name, provider, modelId: model }, routedSlug(name, model), config);
  return pin !== undefined && pin !== policy.effort ? "pin" : "unsupported";
}

/** `listed` is live discovery. It can be shorter than the configured list, and the catalog honors it. */
export function persistentModeSummaries(
  config: OcxConfig,
): (name: string, model: string, listed?: readonly string[]) => PersistentModeSummary | undefined {
  const providers = new Map<string, ReturnType<typeof eligibility>>();
  return (name, model, listed) => {
    if (!hasOwnProvider(config.providers, name)) return;
    const provider = config.providers[name]!;
    let check = providers.get(name);
    if (!check) providers.set(name, check = eligibility(name, provider));
    const ineligible = check(model);
    if (ineligible) return { enabled: false, ineligible };
    const policy = provider.modelPersistent?.[model];
    if (!policy) return { enabled: false };
    const unlisted = policy.effort !== PERSISTENT_DEFAULT_EFFORT && listed && !listed.includes(policy.effort);
    const withheld = persistentGrantBlock(config, name, provider, model) ?? (unlisted ? "unsupported" : undefined);
    return { enabled: true, effort: policy.effort, ...(withheld ? { withheld } : {}) };
  };
}

/** Asks the same resolver with levels declared, so the dashboard never recommends a dead end. */
function levelsCanBeDeclared(config: OcxConfig, name: string, provider: OcxProviderConfig, model: string): boolean {
  const declared = { ...provider, modelReasoningEfforts: { ...provider.modelReasoningEfforts, [model]: ["low", "medium", "high", "xhigh", "max"] } };
  return providerPersistentEfforts(declared, model, name).some(effort => {
    if (effort === PERSISTENT_DEFAULT_EFFORT) return false;
    const block = persistentGrantBlock(config, name, withPersistentGrant(name, declared, model, effort), model);
    return !block || block === "cap" || block === "pin";
  });
}

export function withPersistentGrant(name: string, provider: OcxProviderConfig, model: string, effort: Effort,
  changes: PersistentLimitChanges = {}): OcxProviderConfig {
  const policy: ProviderPersistentConfig = {
    ...(provider.modelPersistent?.[model] ?? { completionReview: "independent" as const }),
    effort,
    target: currentTarget(name, provider, model),
  };
  for (const [key, value] of Object.entries(changes) as [PersistentLimit, number | null][]) {
    if (value === null) delete policy[key];
    else policy[key] = value;
  }
  return { ...provider, modelPersistent: { ...provider.modelPersistent, [model]: policy } };
}

export function withoutPersistentGrant(provider: OcxProviderConfig, model: string): OcxProviderConfig {
  const { modelPersistent, ...rest } = provider;
  const grants = Object.fromEntries(Object.entries(modelPersistent ?? {}).filter(([id]) => id !== model));
  return Object.keys(grants).length ? { ...rest, modelPersistent: grants } : rest;
}

const salt = randomBytes(32);
const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);

/** Opaque and process-local. Reveals neither the destination nor the policy. */
export function persistentRevision(config: Pick<OcxConfig, "providers">, name: string, model: string): string {
  const provider = config.providers[name];
  return createHmac("sha256", salt).update(canonical([
    name, model, persistentDestinationKey(provider) ?? null, provider ? persistentWire(provider, model, name) ?? null : null,
    provider?.modelPersistent?.[model] ?? null,
  ])).digest("base64url");
}

const limitKeys = Object.keys(PERSISTENT_LIMITS) as PersistentLimit[];
const SHOWN_KEYS = ["effort", "target", "completionReview", ...limitKeys];

/** Header names and values stay on the server. */
export function persistentModeView(config: OcxConfig, name: string, model: string) {
  const provider = config.providers[name]!;
  const target = currentTarget(name, provider, model);
  const stored = provider.modelPersistent?.[model];
  const summary = persistentModeSummaries(config)(name, model)!;
  const efforts = providerPersistentEfforts(provider, model, name).map(effort => {
    const unavailable = persistentGrantBlock(config, name, withPersistentGrant(name, provider, model, effort), model);
    return { effort, ...(unavailable ? { unavailable } : {}) };
  });
  const shared = efforts[0]?.unavailable;
  const blocked = shared && shared !== "cap" && shared !== "pin" && efforts.every(row => row.unavailable === shared) ? shared : undefined;
  const undeclared = efforts.every(row => row.effort === PERSISTENT_DEFAULT_EFFORT) && levelsCanBeDeclared(config, name, provider, model);
  return {
    provider: name,
    model,
    ...summary,
    // Marks only that something else was set by hand, without its value.
    ...(stored && Object.keys(stored).some(key => !SHOWN_KEYS.includes(key)) ? { custom: true } : {}),
    ...(stored && stored.completionReview !== "independent" ? { review: false } : {}),
    efforts,
    ...(undeclared ? { declareLevels: true } : {}),
    ...(blocked ? { blocked } : {}),
    effortCap: config.effortCap ?? null,
    limits: Object.fromEntries(limitKeys.map(key => {
      const { fallback, min, max } = PERSISTENT_LIMITS[key];
      return [key, { value: stored?.[key] ?? fallback, default: fallback, min, max }];
    })),
    destination: {
      baseUrl: target.path === undefined ? publicProviderBaseUrl(provider.baseUrl) : publicProviderBaseUrl(provider.baseUrl).replace(/\/$/, "") + target.path,
      auth: target.auth,
      headers: target.headers !== undefined,
    },
    revision: persistentRevision(config, name, model),
  };
}
