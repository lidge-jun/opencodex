import { ownerRecordIdentities, sameDirectoryIdentity, withoutVerbatimPrefix } from "./directory-identity.mjs";
import { join } from "node:path";
import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";
import { RESTORABLE_STATE_STORES } from "./state-snapshot-registry.mjs";
import { fail, STATE_KINDS, STATE_ROLLBACKS } from "./state-restore-contracts.mjs";
import { sha256 } from "./state-file-operations.mjs";

function validateManifestRows(manifest) {
  for (const [storeId, row] of Object.entries(manifest.stores ?? {})) {
    if (!Object.hasOwn(PRE_CONTRACT_HOME, storeId) && row && typeof row === "object" && !Array.isArray(row)
      && (row.kind === "derived" || row.rollback === "rebuild")) continue;
    if (!row || typeof row !== "object" || Array.isArray(row)
      || !Number.isSafeInteger(row.format) || row.format < 1
      || !Number.isSafeInteger(row.minReader) || row.minReader < 1
      || !STATE_KINDS.has(row.kind) || !STATE_ROLLBACKS.has(row.rollback)) fail(`state-manifest.json has invalid metadata for ${storeId}`);
  }
}

function currentFormat(manifest, storeId) {
  const row = manifest?.stores?.[storeId];
  return row && Number.isSafeInteger(row.format) ? row.format : undefined;
}

function readerRange(reader, storeId) {
  const range = reader?.reads?.[storeId];
  return Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) ? range : undefined;
}

function entryFor(entries, storeId) {
  return entries.find(({ entry }) => entry.storeId === storeId)?.entry;
}

function currentStoreIsIncompatible(manifest, storeId) {
  const row = manifest?.stores?.[storeId];
  const known = PRE_CONTRACT_HOME[storeId];
  const format = currentFormat(manifest, storeId);
  if (format === undefined) return false;
  if (!known && row?.rollback === "rebuild") return false;
  const range = readerRange(manifest.__reader, storeId);
  if (!range) {
    const kind = known?.kind ?? row?.kind;
    return kind === "derived" ? false : Boolean(known) || format > 1;
  }
  return format < range[0] || format > range[1];
}

function validateCurrentHome(manifest, entries) {
  if (!manifest?.stores) return;
  for (const [storeId, row] of Object.entries(manifest.stores)) {
    const unknown = !Object.hasOwn(PRE_CONTRACT_HOME, storeId);
    if (unknown && row?.rollback === "rebuild") continue;
    if (unknown && row?.kind === "derived" && !readerRange(manifest.__reader, storeId)) {
      if (!Number.isSafeInteger(row?.format)) continue;
    }
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.format) || row.format < 1) {
      fail(`current state-manifest.json has invalid format for ${storeId}`);
    }
    if (!currentStoreIsIncompatible(manifest, storeId)) continue;
    if (!entryFor(entries, storeId)) {
      fail(`N-1 cannot read current store ${storeId} at format ${row.format}`);
    }
  }
}
function normalizeLegacyManifest(manifest) {
  const stores = Object.fromEntries(Object.entries(manifest.stores).map(([storeId, raw]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Number.isSafeInteger(raw.format) || raw.format < 1) return [storeId, raw];
    const known = PRE_CONTRACT_HOME[storeId];
    const knownKind = known?.kind === "credential" ? "credential" : known?.kind === "derived" ? "derived" : "authoritative";
    const kind = raw.kind ?? knownKind;
    const rollback = raw.rollback ?? (storeId === "config" ? "keep" : RESTORABLE_STATE_STORES.some(store => store.id === storeId) ? "restore" : kind === "derived" ? "rebuild" : "never");
    return [storeId, { ...raw, minReader: raw.minReader ?? raw.format, kind, rollback }];
  }));
  return { ...manifest, stores };
}

function validateReferenceField(config, key, child, value, path, knownProvider, providerForSelector) {
  if (key === "provider" && typeof child === "string" && !knownProvider(child)) fail(`${path}.provider references a removed provider`);
  if (key === "provider" && typeof child === "string" && providerForSelector(child) && config.providers[providerForSelector(child)]?.adapter === "jev-decision") fail(`${path}.provider cannot target a JEV decision provider`);
  if (key !== "decisionProvider") {
    if (key !== "decisionModel" || typeof child !== "string") return;
    const slash = child.indexOf("/");
    const provider = slash > 0 ? child.slice(0, slash) : "";
    if (provider && !knownProvider(provider) && !child.startsWith("combo/") && !child.startsWith("policy/")) fail(`${path}.decisionModel references a removed provider`);
    if (provider && providerForSelector(provider) && config.providers[providerForSelector(provider)]?.adapter === "jev-decision") fail(`${path}.decisionModel cannot target a JEV decision provider`);
    return;
  }
  if (typeof child === "string" && child !== "jev" && !Object.hasOwn(config.providers, child)) fail(`${path}.decisionProvider references a removed provider`);
  if (child === "jev" && Object.hasOwn(value, "decisionModel") && value.decisionModel !== null && value.decisionModel !== undefined) fail(`${path} cannot contain both decisionProvider and decisionModel`);
  if (typeof child !== "string" || child === "jev") return;
  const decision = config.providers[child];
  if (!decision || decision.disabled === true || decision.adapter !== "jev-decision" || typeof decision.baseUrl !== "string" || !isSystemOneEndpointNode(decision.baseUrl)
    || (!decision.defaultModel && (!Array.isArray(decision.models) || !decision.models.length))) fail(`${path}.decisionProvider is not a usable JEV decision provider`);
  if (Object.hasOwn(value, "decisionModel") && value.decisionModel !== null && value.decisionModel !== undefined) fail(`${path} cannot contain both decisionProvider and decisionModel`);
}

function assertProviderReferences(config) {
  if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) return;
  const selectors = new Set(Object.keys(config.providers));
  for (const provider of Object.values(config.providers)) {
    if (provider && typeof provider === "object" && typeof provider.alias === "string") selectors.add(provider.alias.trim().toLowerCase());
  }
  if (config.codexAccountNamespaces && typeof config.codexAccountNamespaces === "object" && !Array.isArray(config.codexAccountNamespaces)) {
    for (const name of Object.keys(config.codexAccountNamespaces)) selectors.add(name.toLowerCase());
  }
  const providerForSelector = value => {
    const exact = Object.keys(config.providers).find(key => key.toLowerCase() === value.toLowerCase());
    if (exact) return exact;
    const alias = value.toLowerCase();
    const aliased = Object.entries(config.providers).find(([, provider]) => provider?.disabled !== true && typeof provider.alias === "string" && provider.alias.trim().toLowerCase() === alias);
    return aliased?.[0] ?? (config.codexAccountNamespaces && Object.keys(config.codexAccountNamespaces).find(name => name.toLowerCase() === alias));
  };
  const knownProvider = value => Boolean(providerForSelector(value));
  for (const section of ["customModels", "routingProfiles", "combos"]) {
    const visit = (value, path) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach(item => visit(item, path));
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        validateReferenceField(config, key, child, value, path, knownProvider, providerForSelector);
        visit(child, path);
      }
    };
    if (Object.hasOwn(config, section)) visit(config[section], section);
  }
  const selectorVisit = (value, path) => {
    if (typeof value === "string") {
      if (value.startsWith("combo/") || value.startsWith("policy/")) return;
      const slash = value.indexOf("/");
      const provider = slash > 0 ? value.slice(0, slash) : "";
      if (provider && !knownProvider(provider)) fail(`${path} references a removed provider`);
      if (provider && providerForSelector(provider) && config.providers[providerForSelector(provider)]?.adapter === "jev-decision") fail(`${path} cannot target a JEV decision provider`);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const child of Object.values(value)) selectorVisit(child, path);
  };
  for (const section of ["subagentModelFallback", "subagentModelFallbackByModel", "injectionModel", "subagentModels", "blockedModelRedirects", "codexMainAccountHardLockFallback", "modelPinnedEfforts", "subscriptionReserve"]) {
    if (Object.hasOwn(config, section)) selectorVisit(config[section], section);
  }
  if (config.subagentModelFallbackByModel && typeof config.subagentModelFallbackByModel === "object" && !Array.isArray(config.subagentModelFallbackByModel)) {
    for (const key of Object.keys(config.subagentModelFallbackByModel)) selectorVisit(key, "subagentModelFallbackByModel.keys");
  }
}

function validateLinkState(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["linkId", "alias", "hubHostKeyFingerprint", "peerListenerPort", "tunnelPort"].includes(key))
    || typeof value.linkId !== "string" || !/^lnk_[0-9a-f]{16}$/.test(value.linkId)
    || typeof value.alias !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._@%+:\[\]-]{0,252}$/.test(value.alias)
    || typeof value.hubHostKeyFingerprint !== "string" || !/^[A-Z0-9]+:[A-Za-z0-9+/=]{16,128}$/.test(value.hubHostKeyFingerprint)
    || !Number.isInteger(value.peerListenerPort) || value.peerListenerPort < 1 || value.peerListenerPort > 65535
    || !Number.isInteger(value.tunnelPort) || value.tunnelPort < 1024 || value.tunnelPort > 65535) fail(`${label} is invalid`);
}

function validateChildOwner(value, bytes, parsed, homePath, rootPaths, readIdentities, canonicalRoot, observedIdentities) {
  if (!value || (value.linkId !== undefined && (typeof value.linkId !== "string" || value.linkId !== parsed.linkId)) || typeof value.ownerId !== "string" || !value.ownerId
    || typeof value.opencodexHome !== "string" || canonicalRoot(withoutVerbatimPrefix(value.opencodexHome)) !== homePath
    || typeof value.codexHome !== "string" || !rootPaths["codex-home"] || canonicalRoot(withoutVerbatimPrefix(value.codexHome)) !== rootPaths["codex-home"]
    || !value.opencodexHomeIdentity || !value.codexHomeIdentity) {
    fail("Codex home ownership record does not match the Child group");
  }
  const recorded = ownerRecordIdentities(bytes);
  try {
    observedIdentities.value ??= readIdentities([homePath, rootPaths["codex-home"]]);
  } catch (error) {
    fail("Codex home directory identity could not be read: " + (error?.message ?? String(error)));
  }
  if (!sameDirectoryIdentity(recorded.opencodexHome, observedIdentities.value[0])
    || !sameDirectoryIdentity(recorded.codexHome, observedIdentities.value[1])) {
    fail("Codex home directory identity does not match its ownership record");
  }
}

function validateAbsentChildState({ entries, currentMarker, homePath, readRegular, safeJoin }) {
  const markerEntry = entries.find(({ entry }) => entry.storeId === "client-link-marker");
  const linkEntry = entries.find(({ entry }) => entry.storeId === "client-link-state");
  let expectedLinkId;
  for (const [record, label] of [[markerEntry, "snapshot client link marker"], [linkEntry, "snapshot client link state"]]) {
    if (!record || record.bytes === null) continue;
    let value;
    try { value = JSON.parse(record.bytes); } catch { fail(`${label} is invalid`); }
    if (record === linkEntry) validateLinkState(value, label);
    if (typeof value?.linkId !== "string" || !/^lnk_[0-9a-f]{16}$/.test(value.linkId)) fail("snapshot client link identity is invalid");
    if (expectedLinkId && expectedLinkId !== value.linkId) fail("snapshot client link identities do not match");
    expectedLinkId = value.linkId;
  }
  if (currentMarker) {
    let value;
    try { value = JSON.parse(currentMarker.bytes); } catch { fail("current Child marker is invalid"); }
    if (expectedLinkId && value?.linkId !== expectedLinkId) fail("current Child marker belongs to another link");
  }
  if (!expectedLinkId) return;
  const currentClient = readRegular(safeJoin(homePath, "link/client-link.json"));
  if (!currentClient) fail("current client link group has no live connection evidence");
  let value;
  try { value = JSON.parse(currentClient.bytes); } catch { fail("current client link state is invalid"); }
  validateLinkState(value, "current client link state");
  if (value?.linkId !== expectedLinkId) fail("current client link belongs to another link");
}

function validatePresentChildState({ state, entries, currentMarker, currentOwner, homePath, rootPaths, readRegular, safeJoin, readIdentities, canonicalRoot }) {
  let parsed;
  try { parsed = JSON.parse(state.bytes); } catch { fail("snapshot child state is invalid"); }
  if (!parsed || typeof parsed.tokenFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(parsed.tokenFingerprint)
    || typeof parsed.linkId !== "string" || !/^lnk_[0-9a-f]{16}$/.test(parsed.linkId)) fail("snapshot child state has no valid identity");
  const key = readRegular(join(homePath, "child/link-key"));
  if (!key) fail("current child link key is missing");
  const raw = key.bytes.toString("utf8").trim();
  if (sha256(Buffer.from(raw, "utf8")) !== parsed.tokenFingerprint) fail("current child link key does not match snapshot child state");
  const linkEntry = entries.find(({ entry }) => entry.storeId === "client-link-state");
  if (linkEntry?.bytes) {
    let linkValue;
    try { linkValue = JSON.parse(linkEntry.bytes); } catch { fail("snapshot client link state is invalid"); }
    validateLinkState(linkValue, "snapshot client link state");
    if (!linkValue || linkValue.linkId !== parsed.linkId) fail("snapshot link and child identities do not match");
  }
  const currentClient = readRegular(safeJoin(homePath, "link/client-link.json"));
  if (currentClient) {
    let currentClientValue;
    try { currentClientValue = JSON.parse(currentClient.bytes); } catch { fail("current client link state is invalid"); }
    validateLinkState(currentClientValue, "current client link state");
    if (currentClientValue?.linkId !== parsed.linkId) fail("current client link belongs to another link");
  }
  const observedIdentities = { value: undefined };
  if (currentMarker) {
    let value;
    try { value = JSON.parse(currentMarker.bytes); } catch { fail("current Child marker is invalid"); }
    if (value?.linkId !== parsed.linkId) fail("current Child marker belongs to another link");
  }
  if (currentOwner) {
    let value;
    try { value = JSON.parse(currentOwner.bytes); } catch { fail("current Codex owner record is invalid"); }
    validateChildOwner(value, currentOwner.bytes, parsed, homePath, rootPaths, readIdentities, canonicalRoot, observedIdentities);
    const ownerIdFile = readRegular(safeJoin(homePath, "child/codex-home-owner-id"));
    if (!ownerIdFile || ownerIdFile.bytes.toString("utf8").trim() !== value.ownerId) fail("current Codex owner id does not match its record");
  }
  const snapshotOwner = entries.find(({ entry }) => entry.storeId === "link-child-codex-owner");
  if (snapshotOwner?.bytes) {
    let value;
    try { value = JSON.parse(snapshotOwner.bytes); } catch { fail("snapshot Codex owner record is invalid"); }
    validateChildOwner(value, snapshotOwner.bytes, parsed, homePath, rootPaths, readIdentities, canonicalRoot, observedIdentities);
    const ownerIdFile = readRegular(safeJoin(homePath, "child/codex-home-owner-id"));
    if (!ownerIdFile || ownerIdFile.bytes.toString("utf8").trim() !== value.ownerId) fail("snapshot Codex owner id does not match the local owner id");
  }
  for (const id of ["client-link-marker", "link-child-codex-owner"]) {
    const record = entries.find(({ entry }) => entry.storeId === id);
    if (!record || record.bytes === null) continue;
    let value;
    try { value = JSON.parse(record.bytes); } catch { fail(`snapshot ${id} is invalid`); }
    if (id === "link-child-codex-owner") validateChildOwner(value, record.bytes, parsed, homePath, rootPaths, readIdentities, canonicalRoot, observedIdentities);
    else if (typeof value?.linkId !== "string" || value.linkId !== parsed.linkId) fail(`snapshot ${id} does not match the Child identity`);
  }
}

function validateChildGroup(homePath, rootPaths, entries, readIdentities, { safeJoin, readRegular, canonicalRoot }) {
  const state = entries.find(({ entry }) => entry.storeId === "link-child-state");
  const markerPath = safeJoin(homePath, "link/child-initiated.json");
  const ownerPath = rootPaths["codex-home"] ? safeJoin(rootPaths["codex-home"], ".ocx-child-owner.json") : undefined;
  const currentMarker = readRegular(markerPath);
  const currentOwner = ownerPath ? readRegular(ownerPath) : null;
  if (!state || state.bytes === null) return validateAbsentChildState({ entries, currentMarker, homePath, readRegular, safeJoin });
  return validatePresentChildState({ state, entries, currentMarker, currentOwner, homePath, rootPaths, readRegular, safeJoin, readIdentities, canonicalRoot });
}

function isSystemOneEndpointNode(value) {
  try {
    const raw = value.trim();
    const authority = raw.replace(/^[a-z][a-z\d+.-]*:[\\/]*/i, "").split(/[\\/]/, 1)[0] ?? "";
    if (/[?#]/.test(raw) || authority.includes("@")) return false;
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash || /[\u0000-\u001f\u007f]/.test(raw)) return false;
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname;
    const local = host === "localhost" || /^(?:(?:127|10)\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/.test(host)
      || /^\[::1\]$/.test(host) || /^\[::ffff:7f[\da-f]{2}/i.test(host) || /^\[f[cd][\da-f]{2}:/.test(host);
    return local && url.pathname.replace(/\/+$/, "").endsWith("/systemone");
  } catch { return false; }
}

export {
  assertProviderReferences,
  currentFormat,
  currentStoreIsIncompatible,
  entryFor,
  normalizeLegacyManifest,
  validateChildGroup,
  validateCurrentHome,
  validateManifestRows,
};
