import { oauthSubscriptionMaker } from "../combos/suggestion-channel";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";

import { initialModelSelection } from "../providers/initial-model-selection";

import { codexAutoStartEnabled, sanitizeModelCostsForDisplay } from "../config";
import { sanitizeModelPriceReferencesForDisplay } from "../config/schema/leaf-validators";

import { gcpCredentialMarkerAccount, vertexAdcCredentialVerified, vertexConfiguredCredentialKind } from "../lib/gcp-adc";
import { isPassiveRead } from "../lib/passive-read";
import { selectVertexDiscoveryCredential } from "../providers/google-vertex-model-discovery";

import { redactSecretString } from "../lib/redact";

import { effectiveGoogleMode, getProviderRegistryEntry, providerCodexAccountMode, providerMatchesRegistryTransport, registryEntryForProviderDestination } from "../providers/registry";

import type { OcxConfig, OcxProviderConfig } from "../types";

import { xaiResponsesOptInState } from "../providers/xai-responses-opt-in";

export function publicProviderBaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "(invalid URL)";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, baseUrl.endsWith("/") ? "/" : "");
  } catch {
    return "(invalid URL)";
  }
}

export function copyIfDefined<K extends keyof OcxProviderConfig>(
  out: Record<string, unknown>,
  provider: OcxProviderConfig,
  key: K,
): void {
  const value = provider[key];
  if (value !== undefined) out[key as string] = value as unknown;
}

import { PROVIDER_CONFIG_FIELD_SCHEMA, type ProviderConfigRbacRole } from "../providers/model-rename-fields";
import { FORBIDDEN_PROVIDER_RUNTIME_FIELDS } from "./auth-cors-provider-validation";

type ProviderConfigFieldPolicy = ProviderConfigRbacRole;
type ProviderFieldWithPolicy<Policy extends ProviderConfigFieldPolicy> = {
  [Field in keyof typeof PROVIDER_CONFIG_FIELD_SCHEMA]:
    typeof PROVIDER_CONFIG_FIELD_SCHEMA[Field]["rbacRole"] extends Policy ? Field : never;
}[keyof typeof PROVIDER_CONFIG_FIELD_SCHEMA];

type RedactedProviderField = ProviderFieldWithPolicy<"redacted">;
type RuntimeProviderField = ProviderFieldWithPolicy<"runtime">;
export const REDACTED_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_SCHEMA)
  .filter(([, schema]) => schema.rbacRole === "redacted")
  .map(([field]) => field as RedactedProviderField));
const RUNTIME_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_SCHEMA)
  .filter(([, schema]) => schema.rbacRole === "runtime")
  .map(([field]) => field as RuntimeProviderField));

const PROVIDER_EDITOR_DERIVED_FIELDS = [
  ...RUNTIME_PROVIDER_FIELDS,
  ...FORBIDDEN_PROVIDER_RUNTIME_FIELDS,
  "fetch",
  "hasApiKey",
  "hasHeaders",
  "xaiResponsesOptInState",
] as const;

export const PROVIDER_EDITOR_DENIED_FIELDS = [
  ...REDACTED_PROVIDER_FIELDS,
  ...PROVIDER_EDITOR_DERIVED_FIELDS,
] as const;

export type ProviderEditorProviderDTO = Omit<OcxProviderConfig, RedactedProviderField | RuntimeProviderField>
  & Record<string, unknown>;

export interface ProviderEditorConfigDTO {
  defaultProvider: string;
  providers: Record<string, ProviderEditorProviderDTO>;
}

export type ProviderEditorConfigParseResult =
  | { ok: true; value: ProviderEditorConfigDTO }
  | { ok: false; error: string; code: "invalid_provider_editor_body" | "invalid_provider_editor_field" };

const PROVIDER_EDITOR_DENIED_FIELD_SET = new Set<string>(PROVIDER_EDITOR_DENIED_FIELDS);
const PROVIDER_CONFIG_FIELD_SET = new Set<string>(Object.keys(PROVIDER_CONFIG_FIELD_SCHEMA));

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function providerEditorProviderDTO(name: string, provider: OcxProviderConfig): ProviderEditorProviderDTO {
  const dto = Object.fromEntries(Object.entries(provider)

    .filter(([field, value]) => value !== undefined && PROVIDER_CONFIG_FIELD_SET.has(field) && !PROVIDER_EDITOR_DENIED_FIELD_SET.has(field))
    .map(([field, value]) => [field, structuredClone(value)])) as Record<string, unknown>;
  dto.baseUrl = publicProviderBaseUrl(provider.baseUrl);
  const modelCosts = sanitizeModelCostsForDisplay(provider.modelCosts);
  if (modelCosts) dto.modelCosts = modelCosts;
  else delete dto.modelCosts;
  const modelPriceReferences = sanitizeModelPriceReferencesForDisplay(provider.modelPriceReferences);
  if (modelPriceReferences) dto.modelPriceReferences = modelPriceReferences;
  else delete dto.modelPriceReferences;

  const registryNote = (providerMatchesRegistryTransport(name, provider)
    ? getProviderRegistryEntry(name)
    : registryEntryForProviderDestination(provider))?.note;
  if (typeof registryNote === "string" && registryNote.trim()) dto.note = registryNote;
  const codexAccountMode = providerCodexAccountMode(name, provider);
  if (codexAccountMode) dto.codexAccountMode = codexAccountMode;
  return dto as ProviderEditorProviderDTO;
}

export function providerEditorConfigDTO(config: OcxConfig): ProviderEditorConfigDTO {
  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(config.providers)) {
    providers[name] = providerEditorProviderDTO(name, provider);
  }
  return { defaultProvider: config.defaultProvider, providers };
}

export function parseProviderEditorConfigDTO(value: unknown): ProviderEditorConfigParseResult {
  if (!isPlainDataRecord(value)) {
    return { ok: false, error: "provider editor config must be a plain object", code: "invalid_provider_editor_body" };
  }
  const rootKeys = Object.keys(value);
  if (rootKeys.length !== 2 || !Object.hasOwn(value, "defaultProvider") || !Object.hasOwn(value, "providers")) {
    return { ok: false, error: "provider editor config must contain only defaultProvider and providers", code: "invalid_provider_editor_body" };
  }
  if (typeof value.defaultProvider !== "string" || value.defaultProvider.trim() === "") {
    return { ok: false, error: "defaultProvider must be a non-empty string", code: "invalid_provider_editor_body" };
  }
  if (!isPlainDataRecord(value.providers)) {
    return { ok: false, error: "providers must be a plain object", code: "invalid_provider_editor_body" };
  }

  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(value.providers)) {
    if (!isPlainDataRecord(provider)) {
      return { ok: false, error: `provider ${JSON.stringify(redactSecretString(name))} must be a plain object`, code: "invalid_provider_editor_body" };
    }
    const deniedField = Object.keys(provider).find(field =>
      !PROVIDER_CONFIG_FIELD_SET.has(field) || PROVIDER_EDITOR_DENIED_FIELD_SET.has(field));
    if (deniedField) {
      return {
        ok: false,
        error: `provider ${JSON.stringify(redactSecretString(name))} contains non-editable field ${JSON.stringify(redactSecretString(deniedField))}`,
        code: "invalid_provider_editor_field",
      };
    }
    providers[name] = structuredClone(provider) as ProviderEditorProviderDTO;
  }
  return {
    ok: true,
    value: { defaultProvider: value.defaultProvider, providers },
  };
}

export function safeConfigDTO(config: OcxConfig): unknown {
  const editor = providerEditorConfigDTO(config);

  const passive = isPassiveRead();
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    const dto: Record<string, unknown> = {
      ...editor.providers[name],
      hasApiKey: !!provider.apiKey,
      hasHeaders: !!provider.headers && Object.keys(provider.headers).length > 0,
      ...(provider.authMode === "oauth" ? { knownSubscriptionOAuth: oauthSubscriptionMaker({ ...provider, name }) !== undefined } : {}),
      ...(provider.authMode === "forward" ? { canonicalOpenAiForward: isCanonicalOpenAiForwardProvider(provider) } : {}),
    };
    if (passive && isPlainDataRecord(dto.webSearchBridge) && typeof dto.webSearchBridge.endpoint === "string") {
      dto.webSearchBridge = { ...dto.webSearchBridge, endpoint: publicProviderBaseUrl(dto.webSearchBridge.endpoint) };
    }
    const registry = getProviderRegistryEntry(name);
    const vertex = (provider.adapter === "google" && effectiveGoogleMode(name, provider) === "vertex")
      || (registry?.adapter === "google" && (provider.googleMode ?? registry.googleMode) === "vertex"
        && providerMatchesRegistryTransport(name, provider));
    if (vertex) {
      const key = provider.apiKey;
      dto.vertexCredentialKind = vertexConfiguredCredentialKind(key);
      if (!passive && (dto.vertexCredentialKind === "ambient" || dto.vertexCredentialKind === "marker")) {

        try {
          const selection = selectVertexDiscoveryCredential(provider);
          if (selection.kind === "adc") dto.vertexCredentialVerified = vertexAdcCredentialVerified(gcpCredentialMarkerAccount(selection.marker));
        } catch { dto.vertexCredentialVerified = false; }
      }
    }
    if (name === "xai") {
      dto.xaiResponsesOptInState = xaiResponsesOptInState(provider);
    }
    const selection = initialModelSelection(provider);
    if (selection) dto.initialModelSelection = selection;
    providers[name] = dto;
  }
  return {
    port: config.port,
    hostname: config.hostname ?? "127.0.0.1",
    defaultProvider: config.defaultProvider,
    defaultModelAliases: config.defaultModelAliases,
    codexAutoStart: codexAutoStartEnabled(config),
    websockets: config.websockets,

    oauthOpenBrowser: config.oauthOpenBrowser !== false,
    showCodexCredits: config.showCodexCredits === true,
    subscriptionReserve: config.subscriptionReserve,
    codexAccountNamespaceNames: Object.keys(config.codexAccountNamespaces ?? {}),
    providers,
  };
}
