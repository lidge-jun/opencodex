import { effectiveProviderAliasDecision } from "../../providers/default-aliases";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { DEFAULT_MODEL_CACHE_TTL_MS } from "../model-cache";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { providerCapabilityError } from "../../providers/registry";
import { catalogPersistentGrants } from "./provider-persistent-grants";
import type {
  CatalogAdmissionSnapshot,
  CatalogGatherAuthorityIdentity,
  CatalogProviderDiscoveryPolicySnapshot,
  CatalogProcessLocalEvidence,
  CatalogSourceEvidence,
} from "../convergence-types";

const CATALOG_GATHER_AUTHORITY_KEY = randomBytes(32);

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) => {
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return Object.fromEntries(Object.entries(nested as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
    }
    return nested;
  });
}

function framed(value: string): string {
  return `${Buffer.byteLength(value, "utf8")}:${value}`;
}

function canonicalAuthorityEncoding(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return `string${framed(value)}`;
  if (typeof value === "boolean") return value ? "boolean1" : "boolean0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Catalog authority cannot encode a non-finite number.");
    const encoded = Object.is(value, -0) ? "-0" : String(value);
    return `number${framed(encoded)}`;
  }
  if (Array.isArray(value)) {
    return `array${value.length}:${value.map(item => framed(canonicalAuthorityEncoding(item))).join("")}`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((left, right) => left.localeCompare(right));
    return `object${keys.length}:${keys.map(key => (
      `${framed(key)}${framed(canonicalAuthorityEncoding(record[key]))}`
    )).join("")}`;
  }
  throw new TypeError(`Catalog authority cannot encode ${typeof value}.`);
}

export function keyedGatherIdentity(domain: string, value: unknown): string {
  return createHmac("sha256", CATALOG_GATHER_AUTHORITY_KEY)
    .update(framed(domain))
    .update(framed(canonicalAuthorityEncoding(value)))
    .digest("hex");
}

export function keyedGatherBytesIdentity(domain: string, value: Uint8Array): string {
  return createHmac("sha256", CATALOG_GATHER_AUTHORITY_KEY)
    .update(framed(domain))
    .update(`${value.byteLength}:`)
    .update(value)
    .digest("hex");
}

export function createCatalogGatherAuthorityIdentity(
  snapshot: CatalogAdmissionSnapshot,
  sourceEvidence: CatalogSourceEvidence,
  processLocal: CatalogProcessLocalEvidence,
  discoveryPolicies: readonly CatalogProviderDiscoveryPolicySnapshot[],
): CatalogGatherAuthorityIdentity {
  const sourceEvidenceIdentity = keyedGatherIdentity("catalog-source-evidence-v1", sourceEvidence);
  const processLocalEvidenceIdentity = keyedGatherIdentity("catalog-process-local-v1", processLocal);
  const discoveryPolicyIdentity = keyedGatherIdentity("catalog-discovery-policy-v1", discoveryPolicies);
  return Object.freeze({
    version: 1 as const,
    authorityId: keyedGatherIdentity("catalog-authority-v1", {
      admittedConfig: snapshot.configIdentity,
      discoveryPolicyIdentity,
      sourceEvidenceIdentity,
      processLocalEvidenceIdentity,
    }),
    admittedConfig: Object.freeze({
      ...snapshot.configIdentity,
      generation: Object.freeze({ ...snapshot.configIdentity.generation }),
    }),
    authSnapshotIdentity: keyedGatherIdentity(
      "catalog-auth-v1",
      sourceEvidence.conditional["provider-auth-selection"],
    ),
    discoveryPolicyIdentity,
    nativeCatalogSourceIdentity: keyedGatherIdentity(
      "catalog-native-v1",
      sourceEvidence.conditional["native-catalog-selection"],
    ),
    sourceEvidenceIdentity,
    processLocalEvidenceIdentity,
  });
}

function providerCatalogFingerprint(name: string, prov: OcxProviderConfig, config: OcxConfig): Record<string, unknown> {
  return {
    n: name,
    effectiveAlias: effectiveProviderAliasDecision(name, prov, config),
    // Preserve the persisted tri-state. Registry enrichment may turn an omitted value into
    // `false` while an explicit `true` stays live, so those callers must not share a flight.
    live: prov.liveModels ?? null,
    base: prov.baseUrl ?? "",
    adapter: prov.adapter ?? "",
    instance: prov.anthropicOAuthInstance ?? null,
    models: [...(prov.models ?? [])].sort(),
    retain: [...(prov.retainModels ?? [])].sort(),
    selected: [...(prov.selectedModels ?? [])].sort(),
    displayNames: prov.modelDisplayNames ?? null,
    defaultModel: prov.defaultModel ?? null,
    ctx: prov.contextWindow ?? null,
    ctxW: prov.modelContextWindows ?? null,
    ctxTier: prov.modelContextTiers ?? null,
    maxIn: prov.modelMaxInputTokens ?? null,
    maxOut: prov.modelMaxOutputTokens ?? null,
    autoCompact: prov.modelAutoCompactTokenLimits ?? null,
    inMod: prov.modelInputModalities ?? null,
    inModAll: prov.inputModalities ?? null,
    capabilities: prov.modelCapabilities ?? null,
    re: prov.modelReasoningEfforts ?? null,
    persistent: catalogPersistentGrants(name, prov, config) ?? null,
    suppressMax: prov.modelSuppressSyntheticMax ?? null,
    defRe: prov.modelDefaultReasoningEfforts ?? null,
    rsSum: prov.modelSupportsReasoningSummaries ?? null,
    verbosity: prov.modelSupportsVerbosity ?? null,
    rsDel: prov.modelReasoningSummaryDelivery ?? null,
    serviceTier: prov.modelSupportsServiceTier ?? null,
    noVis: [...(prov.noVisionModels ?? [])].sort(),
    ptc: prov.parallelToolCalls ?? null,
    gMode: prov.googleMode ?? null,
  };
}

/** Coalesce only gathers with the same model inventory and catalog policies. */
export function gatherFlightKey(config: OcxConfig): string {
  const providers = Object.entries(config.providers)
    .filter(([name, prov]) => prov.disabled !== true && !providerCapabilityError(name, prov))
    .map(([name, prov]) => providerCatalogFingerprint(name, prov, config))
    .sort((a, b) => String(a.n).localeCompare(String(b.n)));
  const assembly = stableJson({
    providers,
    visionSidecarEnabled: config.visionSidecar?.enabled !== false,
    disabledModels: [...(config.disabledModels ?? [])].sort(),
    combos: config.combos ?? {},
    ultraFastTier: config.ultraFastTier === true,
    autoSpeed: config.autoSpeed,
    defaultModelAliases: config.defaultModelAliases === true,
    codexAccountNamespaces: config.codexAccountNamespaces ?? {},
    blockedModelRedirects: config.blockedModelRedirects ?? {},
    customModels: (config.customModels ?? []).map((cm) => ({
      p: cm.provider,
      m: cm.modelId,
      d: cm.displayName ?? null,
      cw: cm.contextWindow ?? null,
      im: cm.inputModalities ?? null,
    })),
    caps: config.providerContextCaps ?? null,
  });
  const digest = createHash("sha256").update(assembly).digest("hex").slice(0, 16);
  return `${digest}#${config.modelCacheTtlMs ?? DEFAULT_MODEL_CACHE_TTL_MS}`;
}
