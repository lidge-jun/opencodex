import { z } from "zod";
import type { AdapterId } from "../../adapters/registry";
import { providerBaseUrlConfigError } from "../../config/provider-base-url";
import { isValidProviderName } from "../../config/provider-name";
import { isCanonicalOpenRouterTarget } from "../openrouter-routing-contract";
import { REGISTRY_FIELD_MODEL_ID_ROLES } from "./model-ids";
import type { ProviderRegistryEntry } from "./types";
import schema from "../../../data/providers/registry.schema.json";
import capabilities from "../../../data/providers/capability-map.json";

// Importing adapter factories here would introduce a runtime cycle. The type and
// the parity test keep this engine-owned inventory in sync with the factories.
export const SUPPORTED_ADAPTERS = {
  "m365-copilot": true, "workbuddy-ai": true, codebuddy: true, "command-code": true,
  "openai-chat": true, "ollama-native": true, anthropic: true, "openai-responses": true,
  google: true, kiro: true, azure: true, "azure-openai": true, cursor: true, "cursor-acp": true,
  devin: true, zed: true, "mimo-free": true, qoder: true, "agy-acp": true, "vibe-acp": true,
  "claude-cli": true, "step-cli": true, "dsh-account": true, "codex-app-server": true, "grok-acp": true,
} satisfies Record<AdapterId, true>;

const guards = { "openrouter-canonical": isCanonicalOpenRouterTarget };
const guardKey = "modelServiceTierCapabilityBaseUrlGuard";
const fields = Object.keys(REGISTRY_FIELD_MODEL_ID_ROLES);
const implemented = new Set(fields.map(field => "provider." + field));
const validator = z.fromJSONSchema(schema as unknown as z.core.JSONSchema.JSONSchema);

type DataRow = Omit<ProviderRegistryEntry, typeof guardKey> & {
  [guardKey]?: keyof typeof guards;
  requires: string[];
  evidence: string[];
  metadata?: Record<string, unknown>;
};

export class ProviderCapabilityError extends Error {
  readonly code = "provider_capability_unsupported";
  constructor(readonly providerId: string, readonly missing: string) {
    super("provider_capability_unsupported: " + providerId + " requires a newer engine");
  }
}

function unsupported(row: DataRow): string | undefined {
  const decisionService = row.adapter === "jev-decision" && row.id === "jev" && row.credentialOnly === true;
  if (!decisionService && !Object.hasOwn(SUPPORTED_ADAPTERS, row.adapter)) return "adapter." + row.adapter;
  for (const alias of row.destinationAliases ?? []) {
    if (!Object.hasOwn(SUPPORTED_ADAPTERS, alias.adapter)) return "adapter." + alias.adapter;
  }
  return row.requires.find(capability => !implemented.has(capability));
}

export function loadProviderRegistry(input: unknown, map: Record<string, string> = capabilities) {
  const parsed = validator.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new TypeError(`Invalid provider registry at ${issue.path.join(".")}: ${issue.message}`);
  }
  // Neither a new field in the schema nor a new mapping may declare engine support.
  for (const field of new Set([...fields, ...Object.keys(map)])) {
    if (!Object.hasOwn(REGISTRY_FIELD_MODEL_ID_ROLES, field) || map[field] !== "provider." + field) {
      throw new TypeError("Invalid provider capability mapping for " + field);
    }
  }
  const entries: ProviderRegistryEntry[] = [];
  const ordered: ProviderRegistryEntry[] = [];
  const unavailable = new Map<string, ProviderCapabilityError>();
  const seen = new Set<string>();
  // Validate without reordering the input to schema-property order. Some consumers
  // enumerate the original model maps and the registry is a first-match list.
  for (const row of (input as { providers: DataRow[] }).providers) {
    const { requires, evidence, metadata, ...data } = row;
    if (!isValidProviderName(row.id) || seen.has(row.id.toLowerCase())) {
      throw new TypeError("Invalid or duplicate provider id: " + row.id);
    }
    seen.add(row.id.toLowerCase());
    const destinations = [row.baseUrl, row.modelDiscovery?.url,
      ...(row.destinationAliases ?? []).map(alias => alias.baseUrl),
      ...(row.baseUrlChoices ?? []).map(choice => choice.baseUrl)];
    for (const url of destinations) {
      const error = url && providerBaseUrlConfigError(url);
      if (error) throw new TypeError(`Invalid destination for ${row.id}: ${error}`);
    }
    for (const field of Object.keys(data)) {
      if (!Object.hasOwn(map, field) || !requires.includes(map[field])) {
        throw new TypeError(`Missing provider capability for ${row.id}.${field}`);
      }
    }
    if ((row.id === "openrouter") !== (row[guardKey] === "openrouter-canonical")) {
      throw new TypeError("Invalid service tier destination guard for " + row.id);
    }
    const entry = data as ProviderRegistryEntry;
    if (row[guardKey]) entry[guardKey] = guards[row[guardKey]];
    ordered.push(entry);
    const missing = unsupported(row);
    if (missing) unavailable.set(row.id, new ProviderCapabilityError(row.id, missing));
    else entries.push(entry);
  }
  return { entries, ordered, unavailable };
}
