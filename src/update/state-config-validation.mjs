import { fail, KNOWN_ADAPTERS } from "./state-restore-contracts.mjs";

function validProxyValue(value) {
  if (value === null) return true;
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.trim().toLowerCase() === "direct") return true;
  try {
    const url = new URL(value.trim());
    return ["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) && Boolean(url.hostname);
  } catch { return false; }
}

function validNoProxyValue(value) {
  if (value === null) return false;
  const values = Array.isArray(value) ? value : [value];
  return values.every(entry => typeof entry === "string");
}

function validGlobalProxyValue(value) {
  return value === null || (typeof value === "string" && value.trim().length > 0);
}

function validateStrictPolicies(config) {
  if (Object.hasOwn(config, "spend")) {
    const spend = config.spend;
    if (!spend || typeof spend !== "object" || Array.isArray(spend)) fail("current config.json spend has an invalid value");
    if (Object.keys(spend).some(key => !["root", "identity", "pool", "retentionDays"].includes(key))) fail("current config.json spend has an invalid value");
    for (const key of ["root", "identity", "pool"]) {
      if (spend[key] !== undefined && (!spend[key] || typeof spend[key] !== "object" || Array.isArray(spend[key])
        || Object.keys(spend[key]).some(scopeKey => scopeKey !== "maxTokens")
        || (spend[key].maxTokens !== undefined && (!Number.isSafeInteger(spend[key].maxTokens) || spend[key].maxTokens <= 0)))) fail("current config.json spend has an invalid value");
    }
    if (spend.retentionDays !== undefined && (!Number.isInteger(spend.retentionDays) || spend.retentionDays < 1 || spend.retentionDays > 365)) fail("current config.json spend has an invalid value");
  }
  if (Object.hasOwn(config, "subscriptionReserve")) {
    const reserve = config.subscriptionReserve;
    const validModelSelector = value => {
      if (typeof value !== "string" || value.length > 512 || value.trim() !== value) return false;
      const separator = value.indexOf("/");
      if (separator <= 0 || separator === value.length - 1) return false;
      const provider = value.slice(0, separator);
      const model = value.slice(separator + 1);
      return /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/.test(provider)
        && !["__proto__", "prototype", "constructor", "policy"].includes(provider.toLowerCase())
        && model.split("/").every(part => part.length > 0 && !/[\s\p{Cc}*]/u.test(part));
    };
    if (!reserve || typeof reserve !== "object" || Array.isArray(reserve) || (reserve.enabled !== undefined && typeof reserve.enabled !== "boolean")
      || (reserve.soft !== undefined && (typeof reserve.soft !== "number" || reserve.soft <= 0 || reserve.soft > 1))
      || (reserve.hard !== undefined && (typeof reserve.hard !== "number" || reserve.hard <= 0 || reserve.hard > 1))
      || Object.keys(reserve).some(key => !["enabled", "soft", "hard", "targets"].includes(key))
      || (reserve.soft ?? 0.6) > (reserve.hard ?? 0.8)
      || (reserve.targets !== undefined && (!Array.isArray(reserve.targets) || reserve.targets.length > 128 || reserve.targets.some(value => !validModelSelector(value))))) fail("current config.json subscriptionReserve has an invalid value");
  }
}


const DECLARED_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function validModelPins(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const models = Object.keys(value).map(key => key.trim());
  return new Set(models).size === models.length
    && models.every(model => model && !["__proto__", "prototype", "constructor"].includes(model))
    && Object.values(value).every(effort => DECLARED_REASONING_EFFORTS.has(effort));
}

function validateConfigBasics(config) {
  if (Object.hasOwn(config, "codexAccountPriorityFailback") && typeof config.codexAccountPriorityFailback !== "boolean") fail("current config.json codexAccountPriorityFailback has an invalid value");
  if (Object.hasOwn(config, "codexFailureWindow") && typeof config.codexFailureWindow !== "boolean") fail("current config.json codexFailureWindow has an invalid value");
  if (Object.hasOwn(config, "codexPinnedTransientPolicy") && !["hold", "detour-new-threads"].includes(config.codexPinnedTransientPolicy)) fail("current config.json codexPinnedTransientPolicy has an invalid value");
  if (Object.hasOwn(config, "codexAccountPriorities")) {
    if (!config.codexAccountPriorities || typeof config.codexAccountPriorities !== "object" || Array.isArray(config.codexAccountPriorities)
      || Object.entries(config.codexAccountPriorities).some(([key, value]) => !/^[A-Za-z0-9._-]{1,64}$/.test(key) || !Number.isInteger(value) || value < -100 || value > 100)) fail("current config.json codexAccountPriorities has an invalid value");
  }
  if (Object.hasOwn(config, "codexReserveEnabled") && typeof config.codexReserveEnabled !== "boolean") fail("current config.json codexReserveEnabled has an invalid value");
  if (Object.hasOwn(config, "codexDesktopAuthless") && typeof config.codexDesktopAuthless !== "boolean") fail("current config.json codexDesktopAuthless has an invalid value");
  if (Object.hasOwn(config, "codexReserveMigration") && (!Number.isSafeInteger(config.codexReserveMigration) || config.codexReserveMigration < 1)) fail("current config.json codexReserveMigration has an invalid value");
  if (Object.hasOwn(config, "chatgptDesktop")) {
    const desktop = config.chatgptDesktop;
    if (!desktop || typeof desktop !== "object" || Array.isArray(desktop)
      || Object.keys(desktop).some(key => !["appServerShim", "spendCredits"].includes(key))
      || (desktop.appServerShim !== undefined && typeof desktop.appServerShim !== "boolean")
      || (desktop.spendCredits !== undefined && typeof desktop.spendCredits !== "boolean")) fail("current config.json chatgptDesktop has an invalid value");
  }
  if (Object.hasOwn(config, "runtimeRole") && !["standalone", "hub", "client"].includes(config.runtimeRole)) fail("current config.json runtimeRole has an invalid value");
}

function validateClientConfig(config) {
  if (Object.hasOwn(config, "client")) {
    const client = config.client;
    const clientKeys = new Set(["serverUrl", "managementUrl", "managementTransport", "transport", "link", "selectedClients", "tokenEnv", "apiKeyId", "tokenFingerprint", "protocolVersion", "connectedAt", "catalogFingerprint", "priorCatalog", "catalogSyncedAt", "pendingOperation"]);
    if (!client || typeof client !== "object" || Array.isArray(client)
      || Object.keys(client).some(key => !clientKeys.has(key))
      || typeof client.serverUrl !== "string" || typeof client.managementUrl !== "string"
      || !["direct", "relay"].includes(client.managementTransport)
      || (client.transport !== undefined && !["hub", "link"].includes(client.transport))
      || (client.selectedClients !== undefined && (!Array.isArray(client.selectedClients) || client.selectedClients.some(value => typeof value !== "string" || !value.trim() || value.length > 256 || /\s/.test(value))))
      || client.tokenEnv !== "OPENCODEX_API_AUTH_TOKEN" || typeof client.apiKeyId !== "string" || !client.apiKeyId.trim()
      || typeof client.tokenFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(client.tokenFingerprint)
      || client.protocolVersion !== 1 || typeof client.connectedAt !== "string" || Number.isNaN(Date.parse(client.connectedAt))) fail("current config.json client has an invalid value");
  }
}

function validateProviderIdentity(provider) {
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) fail("a current provider has an ambiguous shape");
  if (typeof provider.adapter !== "string" || provider.adapter.length === 0) fail("a current provider: adapter has an invalid shape");
  if (!KNOWN_ADAPTERS.has(provider.adapter)) fail("a current provider: adapter is unknown to N-1");
  if (typeof provider.baseUrl !== "string" || provider.baseUrl.length === 0) fail("a current provider: baseUrl has an invalid shape");
  try {
    const url = new URL(provider.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
  } catch { fail("a current provider: baseUrl has an invalid value"); }
}

function validateProviderAuth(provider) {
  if (Object.hasOwn(provider, "apiKeyTransport")) {
    if (provider.apiKeyTransport !== "x-api-key" && provider.apiKeyTransport !== "bearer") fail("a current provider: apiKeyTransport has an invalid value");
    if (provider.adapter !== "anthropic") fail("a current provider: apiKeyTransport is incompatible with its adapter");
    if (["oauth", "forward", "local"].includes(provider.authMode)) fail("a current provider: apiKeyTransport is incompatible with authMode");
  }
  if (Object.hasOwn(provider, "authMode") && !["key", "forward", "oauth", "local"].includes(provider.authMode)) fail("a current provider: authMode has an invalid value");
  if (Object.hasOwn(provider, "apiKeyPoolStrategy") && !["round-robin", "fill-first", "quota"].includes(provider.apiKeyPoolStrategy)) {
    fail("a current provider: apiKeyPoolStrategy has an invalid value");
  }
  if (Object.hasOwn(provider, "accountPoolStrategy") && !["sticky-cache", "round-robin", "least-used", "pinned"].includes(provider.accountPoolStrategy)) fail("a current provider: accountPoolStrategy has an invalid value");
  if (Object.hasOwn(provider, "cacheAffinity") && !["auto", "session", "turn", "off"].includes(provider.cacheAffinity)) fail("a current provider: cacheAffinity has an invalid value");
  if (Object.hasOwn(provider, "apiKeyPool") && (!Array.isArray(provider.apiKeyPool)
    || provider.apiKeyPool.some(row => !row || typeof row !== "object" || typeof row.id !== "string" || typeof row.key !== "string" || (Object.hasOwn(row, "disabled") && typeof row.disabled !== "boolean")))) fail("a current provider: apiKeyPool has an invalid shape");
  if (Object.hasOwn(provider, "disabled") && typeof provider.disabled !== "boolean") fail("a current provider: disabled has an invalid value");
  if (Object.hasOwn(provider, "alias") && typeof provider.alias !== "string") fail("a current provider: alias has an invalid value");
  if (Object.hasOwn(provider, "allowPrivateNetwork") && typeof provider.allowPrivateNetwork !== "boolean") fail("a current provider: allowPrivateNetwork has an invalid value");
  if (Object.hasOwn(provider, "googleToolSchemaPolicy") && !["compatible", "reject-lossy"].includes(provider.googleToolSchemaPolicy)) fail("a current provider: googleToolSchemaPolicy has an invalid value");
  if (Object.hasOwn(provider, "upstreamHttpVersion") && provider.upstreamHttpVersion !== null && !["auto", "http1.1", "h1", "http2", "h2"].includes(provider.upstreamHttpVersion)) fail("a current provider: upstreamHttpVersion has an invalid value");
  if (Object.hasOwn(provider, "upstreamWebsocket") && typeof provider.upstreamWebsocket !== "boolean") fail("a current provider: upstreamWebsocket has an invalid value");
  if (Object.hasOwn(provider, "upstreamWebsocketCooldown") && typeof provider.upstreamWebsocketCooldown !== "boolean") fail("a current provider: upstreamWebsocketCooldown has an invalid value");
  for (const key of ["responsesPath", "chatCompletionsPath", "tlsProfile"]) {
    if (Object.hasOwn(provider, key) && (typeof provider[key] !== "string" || !provider[key].trim())) fail("a current provider: " + key + " has an invalid value");
  }
}

function validateProviderStoredFields(provider) {
  if (Object.hasOwn(provider, "headers") && (!provider.headers || typeof provider.headers !== "object" || Array.isArray(provider.headers))) {
    fail("a current provider: headers have an ambiguous shape");
  }
  if (provider.headers) {
    const sensitiveHeaders = new Set(["authorization", "cookie", "set-cookie", "proxy-authorization", "x-api-key", "x-goog-api-key", "x-amz-security-token"]);
    for (const [headerName, value] of Object.entries(provider.headers)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName) || sensitiveHeaders.has(headerName.trim().toLowerCase())) fail("a current provider: headers have an invalid name");
      if (typeof value !== "string" || /[\r\n]/.test(value)) fail("a current provider: headers have an invalid value");
    }
  }
  if (Object.hasOwn(provider, "modelAdapters") && (!provider.modelAdapters || typeof provider.modelAdapters !== "object" || Array.isArray(provider.modelAdapters)
    || Object.values(provider.modelAdapters).some(value => value !== "openai-chat" && value !== "openai-responses"))) fail("a current provider: modelAdapters has an invalid shape");
  if (Object.hasOwn(provider, "modelDisplayNames") && (!provider.modelDisplayNames || typeof provider.modelDisplayNames !== "object" || Array.isArray(provider.modelDisplayNames)
    || Object.values(provider.modelDisplayNames).some(value => typeof value !== "string"))) fail("a current provider: modelDisplayNames has an invalid shape");
  if (Object.hasOwn(provider, "models") && (!Array.isArray(provider.models) || provider.models.some(value => typeof value !== "string" || value.trim() !== value || !value))) fail("a current provider: models has an invalid shape");
  if (Object.hasOwn(provider, "pinnedReasoningEffort") && !DECLARED_REASONING_EFFORTS.has(provider.pinnedReasoningEffort)) fail("a current provider: pinnedReasoningEffort has an invalid value");
  if (Object.hasOwn(provider, "modelPinnedReasoningEfforts") && !validModelPins(provider.modelPinnedReasoningEfforts)) fail("a current provider: modelPinnedReasoningEfforts has an invalid value");
  if (Object.hasOwn(provider, "defaultModel") && (typeof provider.defaultModel !== "string" || !provider.defaultModel.trim())) fail("a current provider: defaultModel has an invalid value");
  if (Object.hasOwn(provider, "modelDisplayNames") && Object.values(provider.modelDisplayNames).some(value => !value.trim() || value.includes("/"))) fail("a current provider: modelDisplayNames has an invalid value");
  if (Object.hasOwn(provider, "proxy") && !validProxyValue(provider.proxy)) fail("a current provider: proxy has an invalid value");
  if (Object.hasOwn(provider, "noProxy") && !validNoProxyValue(provider.noProxy)) fail("a current provider: noProxy has an invalid value");
}

function validateProvider(provider) {
  validateProviderIdentity(provider);
  validateProviderAuth(provider);
  validateProviderStoredFields(provider);
}

function validateProviders(config) {
  if (!Object.hasOwn(config, "providers")) {
    if (Object.hasOwn(config, "defaultProvider")) fail("current config.json providers are missing");
  } else {
    if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) fail("current config.json providers are invalid");
    for (const [, provider] of Object.entries(config.providers)) validateProvider(provider);
    if (Object.hasOwn(config, "defaultProvider") && (typeof config.defaultProvider !== "string" || !Object.hasOwn(config.providers, config.defaultProvider) || config.providers[config.defaultProvider]?.disabled === true)) {
      fail("current config.json defaultProvider does not name a provider");
    }
  }
}

function validateFallback(config) {
  if (Object.hasOwn(config, "fallback")) {
    const fallback = config.fallback;
    const validSwitches = value => value === undefined || (value && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).every(key => ["model", "provider", "localFallback"].includes(key) && (value[key] === undefined || typeof value[key] === "boolean")));
    const validMap = (value, device = false) => value === undefined || (value && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).every(key => key.trim() && key.length <= 256 && !/\s/.test(key) && validSwitches(value[key]) && (!device || /^(?:lnk_[0-9a-f]{16}|[A-Za-z0-9][A-Za-z0-9_.:-]{0,255})$/.test(key))));
    if (!fallback || typeof fallback !== "object" || Array.isArray(fallback)
      || ["model", "provider"].some(key => fallback[key] !== undefined && typeof fallback[key] !== "boolean")
      || !validMap(fallback.providers) || !validMap(fallback.routes) || !validMap(fallback.devices, true)
      || Object.keys(fallback).some(key => !["model", "provider", "providers", "routes", "devices"].includes(key))) fail("current config.json fallback has an invalid value");
  }
}

function validatePool(config) {
  if (Object.hasOwn(config, "pool") && (!config.pool || typeof config.pool !== "object" || Array.isArray(config.pool)
    || (Object.hasOwn(config.pool, "kernel") && typeof config.pool.kernel !== "boolean")
    || (Object.hasOwn(config.pool, "cacheAffinity") && typeof config.pool.cacheAffinity !== "boolean"))) fail("current config.json pool has an invalid value");
}

function validateCredentialGroups(config) {
  if (config.pool?.credentialGroups !== undefined) {
    const groups = config.pool.credentialGroups;
    if (!Array.isArray(groups) || groups.some(group => !group || typeof group !== "object" || typeof group.id !== "string" || !group.id.trim()
      || !Array.isArray(group.credentials) || !group.credentials.length || group.credentials.some(value => {
        if (typeof value !== "string" || !value.trim()) return true;
        const separator = value.indexOf(":");
        return value !== value.trim() || !/^[A-Za-z0-9][A-Za-z0-9._-]*:\S+$/.test(value) || separator <= 0 || separator === value.length - 1;
      }))) {
      fail("current config.json pool.credentialGroups has an invalid value");
    }
    const ids = new Set();
    const members = new Set();
    for (const group of groups) {
      if (typeof group.note !== "undefined" && typeof group.note !== "string") fail("current config.json pool.credentialGroups has an invalid note");
      const groupId = group.id.trim();
      if (ids.has(groupId)) fail("current config.json pool.credentialGroups has duplicate group ids");
      ids.add(groupId);
      for (const credential of group.credentials) {
        const rawCredential = credential.trim();
        const separator = rawCredential.indexOf(":");
        const rawProvider = rawCredential.slice(0, separator);
        const normalizedProvider = ({ chatgpt: "openai", codex: "openai", "azure-openai": "azure" })[rawProvider.toLowerCase()] ?? rawProvider.toLowerCase();
        const normalizedCredential = `${normalizedProvider}:${rawCredential.slice(separator + 1)}`;
        if (members.has(normalizedCredential)) fail("current config.json pool.credentialGroups has duplicate routing identities");
        members.add(normalizedCredential);
      }
    }
  }
}

function validateRoutingProfiles(config) {
  if (config.routingProfiles !== undefined) {
    if (!config.routingProfiles || typeof config.routingProfiles !== "object" || Array.isArray(config.routingProfiles)) fail("current config.json routingProfiles has an invalid value");
    for (const profile of Object.values(config.routingProfiles)) {
      if (!profile || typeof profile !== "object" || !Array.isArray(profile.candidates) || !profile.candidates.length
        || profile.candidates.some(candidate => !candidate || typeof candidate !== "object" || typeof candidate.provider !== "string" || !candidate.provider.trim() || typeof candidate.model !== "string" || !candidate.model.trim())) fail("current config.json routingProfiles has an invalid candidate list");
    }
  }
  if (!Object.hasOwn(config, "defaultProvider") && config.providers && Object.keys(config.providers).length > 0 && !Object.hasOwn(config.providers, "openai")) fail("current config.json has no effective defaultProvider");
}

function validateConfigShape(bytes) {
  let config;
  try { config = JSON.parse(bytes); } catch { fail("current config.json is invalid JSON"); }
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("current config.json is not an object");
  validateConfigBasics(config);
  validateClientConfig(config);
  validateStrictPolicies(config);
  validateProviders(config);
  if (Object.hasOwn(config, "proxy") && !validGlobalProxyValue(config.proxy)) fail("current config.json proxy has an invalid value");
  if (Object.hasOwn(config, "noProxy") && !validNoProxyValue(config.noProxy)) fail("current config.json noProxy has an invalid value");
  validateFallback(config);
  validatePool(config);
  validateCredentialGroups(config);
  validateRoutingProfiles(config);
  return config;
}


export {
  validateConfigShape,
  validNoProxyValue,
  validProxyValue,
};
