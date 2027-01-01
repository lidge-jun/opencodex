import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";

import { fail, HOME_ID, PROVIDER_FIELDS_SAFE_TO_ADD, ROUTING_TOP_LEVEL_FIELDS, KNOWN_ADAPTERS } from "./state-restore-contracts.mjs";
import { validateConfigShape, validNoProxyValue, validProxyValue } from "./state-config-validation.mjs";
import { assertProviderReferences, normalizeLegacyManifest, validateManifestRows } from "./state-restore-validation.mjs";

function validateCurrentProvider(provider, baseProvider) {
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) fail("a current provider has an ambiguous shape");
  if (typeof provider.adapter !== "string" || provider.adapter.length === 0) fail("a current provider: adapter has an invalid shape");
  if (!KNOWN_ADAPTERS.has(provider.adapter)) fail("a current provider: adapter is unknown to N-1");
  if (typeof provider.baseUrl !== "string" || provider.baseUrl.length === 0) fail("a current provider: baseUrl has an invalid shape");
  if (Object.hasOwn(provider, "apiKeyTransport") && provider.apiKeyTransport !== "x-api-key" && provider.apiKeyTransport !== "bearer") fail("a current provider: apiKeyTransport has an invalid value");
  if (Object.hasOwn(provider, "authMode") && !["key", "forward", "oauth", "local"].includes(provider.authMode)) fail("a current provider: authMode has an invalid value");
  if (Object.hasOwn(provider, "allowPrivateNetwork") && typeof provider.allowPrivateNetwork !== "boolean") fail("a current provider: allowPrivateNetwork has an invalid value");
  if (Object.hasOwn(provider, "googleToolSchemaPolicy") && !["compatible", "reject-lossy"].includes(provider.googleToolSchemaPolicy)) fail("a current provider: googleToolSchemaPolicy has an invalid value");
  if (Object.hasOwn(provider, "upstreamHttpVersion") && provider.upstreamHttpVersion !== null && !["auto", "http1.1", "h1", "http2", "h2"].includes(provider.upstreamHttpVersion)) fail("a current provider: upstreamHttpVersion has an invalid value");
  if (Object.hasOwn(provider, "upstreamWebsocket") && typeof provider.upstreamWebsocket !== "boolean") fail("a current provider: upstreamWebsocket has an invalid value");
  if (Object.hasOwn(provider, "upstreamWebsocketCooldown") && typeof provider.upstreamWebsocketCooldown !== "boolean") fail("a current provider: upstreamWebsocketCooldown has an invalid value");
  if (Object.hasOwn(provider, "cacheAffinity") && !["auto", "session", "turn", "off"].includes(provider.cacheAffinity)) fail("a current provider: cacheAffinity has an invalid value");
  validateCurrentProviderCollections(provider);
  const knownKeys = baseProvider && typeof baseProvider === "object" && !Array.isArray(baseProvider) ? baseProvider : {};
  if (Object.keys(provider).some(key => !Object.hasOwn(knownKeys, key) && !PROVIDER_FIELDS_SAFE_TO_ADD.has(key))) fail("a current provider has fields N-1 cannot prove compatible");
  const restored = { ...provider };
  if (Object.hasOwn(provider, "headers")) {
    if (!provider.headers || typeof provider.headers !== "object" || Array.isArray(provider.headers)) fail("a current provider: headers have an ambiguous shape");
    restored.headers = { ...provider.headers };
  } else delete restored.headers;
  return restored;
}

function validateCurrentProviderCollections(provider) {
  if (Object.hasOwn(provider, "apiKeyPool") && (!Array.isArray(provider.apiKeyPool)
    || provider.apiKeyPool.some(row => !row || typeof row !== "object" || typeof row.id !== "string" || typeof row.key !== "string" || (Object.hasOwn(row, "disabled") && typeof row.disabled !== "boolean")))) {
    fail("a current provider: apiKeyPool has an invalid shape");
  }
  if (Object.hasOwn(provider, "modelDisplayNames") && (!provider.modelDisplayNames || typeof provider.modelDisplayNames !== "object" || Array.isArray(provider.modelDisplayNames)
    || Object.values(provider.modelDisplayNames).some(value => typeof value !== "string"))) fail("a current provider: modelDisplayNames has an invalid shape");
  if (Object.hasOwn(provider, "models") && (!Array.isArray(provider.models) || provider.models.some(value => typeof value !== "string" || value.trim() !== value || !value))) fail("a current provider: models has an invalid shape");
  if (Object.hasOwn(provider, "modelDisplayNames") && Object.values(provider.modelDisplayNames).some(value => !value.trim() || value.includes("/"))) fail("a current provider: modelDisplayNames has an invalid value");
  if (Object.hasOwn(provider, "proxy") && !validProxyValue(provider.proxy)) fail("a current provider: proxy has an invalid value");
  if (Object.hasOwn(provider, "noProxy") && !validNoProxyValue(provider.noProxy)) fail("a current provider: noProxy has an invalid value");
  if (Object.hasOwn(provider, "proxy") && provider.proxy !== null && typeof provider.proxy !== "string") fail("a current provider: proxy has an invalid shape");
  if (Object.hasOwn(provider, "noProxy") && provider.noProxy !== null && typeof provider.noProxy !== "string" && (!Array.isArray(provider.noProxy) || provider.noProxy.some(value => typeof value !== "string"))) fail("a current provider: noProxy has an invalid shape");
  if (Object.hasOwn(provider, "modelAliases") && (!provider.modelAliases || typeof provider.modelAliases !== "object" || Array.isArray(provider.modelAliases)
    || Object.values(provider.modelAliases).some(value => typeof value !== "string" || value.length === 0))) fail("a current provider: modelAliases has an invalid shape");
  if (Object.hasOwn(provider, "modelAdapters") && (!provider.modelAdapters || typeof provider.modelAdapters !== "object" || Array.isArray(provider.modelAdapters)
    || Object.values(provider.modelAdapters).some(value => value !== "openai-chat" && value !== "openai-responses"))) fail("a current provider: modelAdapters has an invalid shape");
}

function mergeCurrentProviders(base, current, merged) {
  if (Object.hasOwn(current, "providers")) {
    if (!current.providers || typeof current.providers !== "object" || Array.isArray(current.providers)) fail("current providers have an ambiguous shape");
    merged.providers = {};
    for (const [name, provider] of Object.entries(current.providers)) {
      merged.providers[name] = validateCurrentProvider(provider, base.providers?.[name]);
    }
    if (Object.hasOwn(current, "defaultProvider")) merged.defaultProvider = current.defaultProvider;
    else {
      delete merged.defaultProvider;
      if (Object.hasOwn(base, "defaultProvider") && (!Object.hasOwn(merged.providers, "openai") || merged.providers.openai?.disabled === true)) fail("current config omitted its effective defaultProvider");
    }
    if (Object.hasOwn(merged, "defaultProvider") && (typeof merged.defaultProvider !== "string" || !Object.hasOwn(merged.providers, merged.defaultProvider))) fail("restored config defaultProvider does not name a retained provider");
  } else if (Object.hasOwn(base, "providers")) {
    fail("current config removed the providers section");
  } else delete merged.providers;
}

function mergeQuotaResetNotify(base, current, merged) {
  if (!Object.hasOwn(current, "quotaResetNotify")) {
    delete merged.quotaResetNotify;
    return;
  }
  const currentNotify = current.quotaResetNotify;
  if (!currentNotify || typeof currentNotify !== "object" || Array.isArray(currentNotify)) fail("current quotaResetNotify has an ambiguous shape");
  const baseNotify = base.quotaResetNotify && typeof base.quotaResetNotify === "object" && !Array.isArray(base.quotaResetNotify)
    ? { ...base.quotaResetNotify } : {};
  if (Object.hasOwn(currentNotify, "webhookUrl")) baseNotify.webhookUrl = currentNotify.webhookUrl;
  else delete baseNotify.webhookUrl;
  merged.quotaResetNotify = baseNotify;
}

function mergeCodexRoleCapability(base, current, merged) {
  const baseCapability = base.codexRoleCapability;
  const currentCapability = current.codexRoleCapability;
  if (Object.hasOwn(current, "codexRoleCapability") && (!currentCapability || typeof currentCapability !== "object" || Array.isArray(currentCapability))) fail("current codexRoleCapability has an ambiguous shape");
  if (currentCapability && typeof currentCapability === "object" && !Array.isArray(currentCapability)) {
    const capability = baseCapability && typeof baseCapability === "object" && !Array.isArray(baseCapability) ? { ...baseCapability } : {};
    const currentArtificial = currentCapability.artificialAnalysis;
    if (Object.hasOwn(currentCapability, "artificialAnalysis") && (!currentArtificial || typeof currentArtificial !== "object" || Array.isArray(currentArtificial))) fail("current artificialAnalysis has an ambiguous shape");
    if (currentArtificial && typeof currentArtificial === "object" && !Array.isArray(currentArtificial)) {
      const baseArtificial = capability.artificialAnalysis;
      const artificial = baseArtificial && typeof baseArtificial === "object" && !Array.isArray(baseArtificial) ? { ...baseArtificial } : {};
      if (Object.hasOwn(currentArtificial, "apiKey")) artificial.apiKey = currentArtificial.apiKey;
      else delete artificial.apiKey;
      capability.artificialAnalysis = artificial;
    } else delete capability.artificialAnalysis;
    merged.codexRoleCapability = capability;
  } else if (baseCapability && typeof baseCapability === "object" && !Array.isArray(baseCapability)) {
    merged.codexRoleCapability = { ...baseCapability };
    delete merged.codexRoleCapability.artificialAnalysis;
  }
}

export function mergeProtectedConfig(snapshotBytes, currentBytes) {
  let base, current;
  try { base = JSON.parse(snapshotBytes); } catch { fail("snapshot config.json is not valid JSON"); }
  try { current = JSON.parse(currentBytes); } catch { fail("current config.json is invalid and cannot preserve credentials"); }
  if (!base || typeof base !== "object" || Array.isArray(base)) fail("snapshot config.json is not an object");
  if (!current || typeof current !== "object" || Array.isArray(current)) fail("current config.json is not an object and cannot preserve credentials");
  const merged = { ...base };
  for (const key of ["apiKeys", "pausedCodexAccountIds", "codexAccounts", "codexAccountNamespaces", "codexAccountPickerEnabled"]) {
    if (Object.hasOwn(current, key)) merged[key] = current[key];
    else delete merged[key];
  }
  mergeQuotaResetNotify(base, current, merged);
  mergeCurrentProviders(base, current, merged);
  for (const key of ROUTING_TOP_LEVEL_FIELDS) {
    if (Object.hasOwn(current, key)) merged[key] = current[key];
    else delete merged[key];
  }
  assertProviderReferences(merged);
  mergeCodexRoleCapability(base, current, merged);
  validateConfigShape(Buffer.from(JSON.stringify(merged), "utf8"));
  return Buffer.from(JSON.stringify(merged) + "\n", "utf8");
}

function parseStateManifest(bytes, errorMessage) {
  let value;
  try { value = JSON.parse(bytes); } catch { fail(errorMessage); }
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schema !== 1
    || typeof value.homeId !== "string" || !HOME_ID.test(value.homeId)
    || !value.writtenBy || typeof value.writtenBy !== "object" || Array.isArray(value.writtenBy)
    || typeof value.writtenBy.version !== "string" || typeof value.writtenBy.engine !== "string"
    || !value.stores || typeof value.stores !== "object") fail(errorMessage.replace("corrupt", "invalid"));
  return normalizeLegacyManifest(value);
}

function restoreStateManifestStores(merged, snapshot, restoredStoreIds) {
  for (const storeId of restoredStoreIds) {
    if (Object.hasOwn(snapshot.stores, storeId)) merged.stores[storeId] = snapshot.stores[storeId];
    else {
      const known = PRE_CONTRACT_HOME[storeId];
      merged.stores[storeId] = {
        format: known?.format ?? 1,
        minReader: known?.format ?? 1,
        kind: known?.kind === "credential" ? "credential" : known?.kind === "derived" ? "derived" : "authoritative",
        rollback: known?.kind === "derived" ? "rebuild" : "restore",
      };
    }
  }
}

export function mergeStateManifest(snapshotBytes, currentBytes, restoredStoreIds) {
  const snapshot = parseStateManifest(snapshotBytes, "snapshot state-manifest.json is not valid JSON");
  validateManifestRows(snapshot);
  const current = currentBytes ? parseStateManifest(currentBytes, "current state-manifest.json is corrupt") : null;
  if (current) validateManifestRows(current);
  if (current && current.homeId !== snapshot.homeId) fail("current and snapshot state manifests belong to different homes");
  const merged = current ? { ...snapshot, ...current } : { ...snapshot };
  merged.stores = { ...snapshot.stores, ...(current?.stores ?? {}) };
  restoreStateManifestStores(merged, snapshot, restoredStoreIds);
  for (const storeId of Object.keys(PRE_CONTRACT_HOME)) {
    if (!merged.stores[storeId]) fail(`merged state-manifest.json is missing ${storeId}`);
  }
  return Buffer.from(JSON.stringify(merged) + "\n", "utf8");
}
