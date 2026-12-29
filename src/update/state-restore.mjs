/**
 * Pure Node state restore for a completed update snapshot.
 *
 * Restoration is deliberately conservative. It validates every snapshot entry before
 * publishing the first target file, preserves a differing live file inside the attempt,
 * and records a durable fence so a later invocation can resume idempotently.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep, toNamespacedPath } from "node:path";
import { homedir } from "node:os";
import { icaclsNamesPath } from "../lib/icacls-output.mjs";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";
import { ownerRecordIdentities, readDirectoryIdentities, sameDirectoryIdentity, withoutVerbatimPrefix } from "./directory-identity.mjs";
import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";
import { RESTORABLE_STATE_STORES, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_RECEIPT_FILENAME } from "./state-snapshot-registry.mjs";
import { readSnapshotManifest, snapshotPath } from "./state-snapshot.mjs";

const MAX_FILE_BYTES = 256 * 1024 * 1024;
const ROOT_NAMES = new Set(["opencodex-home", "codex-home", "user-home"]);
const TRUSTED_AUTHORITATIVE = new Set(["config", ...RESTORABLE_STATE_STORES.map(store => store.id)]);
const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;
const STATE_KINDS = new Set(["authoritative", "credential", "derived"]);
const KNOWN_ADAPTERS = new Set(["openai", "m365-copilot", "workbuddy-ai", "codebuddy", "command-code", "openai-chat", "ollama-native", "anthropic", "openai-responses", "google", "kiro", "azure", "azure-openai", "cursor", "cursor-acp", "devin", "zed", "mimo-free", "qoder", "agy-acp", "vibe-acp", "claude-cli", "step-cli", "dsh-account", "codex-app-server", "grok-acp", "jev-decision"]);
const ROUTING_TOP_LEVEL_FIELDS = [
  "combos", "customModels", "routingProfiles", "fallback", "injectionModel", "injectionEffort",
  "subagentModels", "subagentModelsVersion", "subagentModelFallbackByModel", "providerContextCaps", "providerContextCapValues",
  "comboSuggestionExcludedProviders", "blockedModelRedirects", "deniedModels",
  "subagentModelFallback", "contextCapValue", "defaultModelAliases", "disabledModels",
  "proxy", "noProxy", "pool", "credentialGroups",
  "codexPool", "codexMainAccountHardLock", "codexMainAccountHardLockThresholds", "codexMainAccountHardLockFallback",
  "codexFailureWindow", "codexPinnedTransientPolicy", "activeCodexAccountPinned", "codexAccountPriorities",
  "codexAccountPriorityFailback", "creditCodexAccountIds", "codexUseRemainingQuotaAccountIds", "codexAccountPauseState",
  "codexQuotaAutoRefresh", "codexQuotaActivationHolds",
  "codexAuthMethod", "resetCreditAutoRedeem", "codexWsReuseAcrossTurns", "codexWsIncrementalUpload", "upstreamHostCircuitThreshold",
  "codexDesktopAuthless", "codexReserveMigration",
  "chatgptDesktop",
  "runtimeRole", "client",
  "ultraFastTier", "ultraFastAccountIds", "codexReserveEnabled",
  "codexAccountAutoSwitchThresholds", "activeCodexAccountId", "autoSwitchThreshold", "codexPreserveSignedInAccount",
  "accountPoolStickyLimit", "upstreamFailoverThreshold", "accountAutoPausePolicyRevisions", "anthropicAccountPool", "oauthAccountFailover",
  "modelPickerOrder", "modelPickerOrderMode", "codexModelVisibility", "codexRoleTiers", "modelPinnedEfforts",
  "subscriptionReserve",
  "spend", "spendPoolAliases",
  "accountPoolStrategy",
];
const PROVIDER_FIELDS_SAFE_TO_ADD = new Set([
  "adapter", "baseUrl", "authMode", "apiKeyTransport", "headers", "apiKey", "apiKeyPool", "apiKeySelectionRevision",
  "anthropicAccountPool", "oauthAccountFailover", "codexAccountMode", "responsesPath", "chatCompletionsPath", "tlsProfile",
  "proxy", "noProxy", "githubCopilotHost", "anthropicOAuthInstance", "allowPrivateNetwork", "googleMode", "project", "location",
  "apiKeyPoolStrategy", "upstreamHttpVersion", "upstreamWebsocket", "upstreamWebsocketCooldown", "directGeminiWireRenames",
  "accountPoolStrategy",
  "googleToolSchemaPolicy", "projectContext", "modelDiscovery", "xaiResponsesXSearch", "xaiResponsesDefaultVersion", "zaiResponsesDefaultVersion",
  "alias", "disabled", "models", "defaultModel", "modelAliases", "modelDisplayNames", "modelAdapters", "modelCosts",
  "modelPriceReferences", "priceMultiplier", "forwardClientHeaders", "modelPreferHostedTools", "modelMaxInputTokens",
  "modelAutoCompactTokenLimits", "modelSupportsReasoningSummaries", "modelSupportsVerbosity", "modelReasoningSummaryDelivery",
  "minMaxOutputTokens", "creditPriceUsd", "defaultMaxOutputTokens", "modelMaxOutputTokens", "accountAutoPause",
  "cacheAffinity", "pinnedReasoningEffort", "modelPinnedReasoningEfforts",
]);
const STATE_ROLLBACKS = new Set(["keep", "never", "rebuild", "restore"]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{7,127}$/;

function fail(message, code = "ESTATERESTORE") {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function assertRel(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0") || value.startsWith("/")) fail("invalid restore path");
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) fail("restore path escapes root");
  return value;
}

function safeJoin(root, rel) {
  assertRel(rel);
  const base = resolve(root);
  let current = base;
  try { if (lstatSync(current).isSymbolicLink()) fail("restore root is a symbolic link"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  for (const part of rel.split("/").slice(0, -1)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) fail("restore path contains a symbolic link"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const target = resolve(base, ...rel.split("/"));
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (target !== base && !target.startsWith(prefix)) fail("restore path escapes root");
  return target;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function syncDirectory(path) {
  if (process.platform === "win32") return;
  let fd;
  try { fd = openSync(path, "r"); fsyncSync(fd); }
  catch (error) { if (!["EINVAL", "ENOTSUP", "EBADF"].includes(error?.code)) throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function syncDirectoryChain(root, path) {
  let current = path;
  for (;;) {
    syncDirectory(current);
    if (current === root || dirname(current) === current) return;
    current = dirname(current);
  }
}

function applyWindowsPrivateAcl(path, aclDeadline = Date.now() + 10_000) {
  if (process.platform !== "win32") return;
  const targetPath = toNamespacedPath(resolve(path));
  const trustedSystem32 = realpathSync(resolve(trustedWindowsSystemDirectory()));
  if (basename(trustedSystem32).toLowerCase() !== "system32") fail("Windows system directory is not trusted", "EACL");
  const executable = name => {
    const target = join(trustedSystem32, name);
    let stat;
    try { stat = lstatSync(target); } catch { fail(`Windows ACL tool is unavailable: ${name}`, "EACL"); }
    if (!stat?.isFile() || stat.isSymbolicLink()) fail(`Windows ACL tool is not a regular file: ${name}`, "EACL");
    return target;
  };
  const statusDetail = result => {
    const parts = [];
    if (Number.isInteger(result.status)) parts.push(`exit ${result.status}`);
    if (typeof result.signal === "string" && /^[A-Z0-9_]+$/.test(result.signal)) parts.push(`signal ${result.signal}`);
    const code = typeof result.error?.code === "string" && /^[A-Z0-9_]+$/.test(result.error.code) ? result.error.code : null;
    if (code) parts.push(`error ${code}`);
    else if (result.error) parts.push("spawn error");
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  const run = (name, args, label = name) => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable(name), args, { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL command failed: ${label}${statusDetail(result)}`, "EACL");
    return String(result.stdout ?? "");
  };
  const findSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/findsid", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL SID verification failed${statusDetail(result)}`, "EACL");
    return icaclsNamesPath(String(result.stdout ?? ""), targetPath);
  };
  const removeSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/remove:g", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || !Number.isInteger(result.status)) fail(`Windows ACL removal failed${statusDetail(result)}`, "EACL");
    if (result.status !== 0 && findSid(sid)) fail(`Windows ACL broad grant remains${statusDetail(result)}`, "EACL");
  };
  const identity = run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/S-\d-\d+(?:-\d+)+/i)?.[0];
  if (!identity) fail("Windows user SID is unavailable", "EACL");
  run("icacls.exe", [targetPath, "/inheritance:r"], "icacls.exe /inheritance:r");
  const grant = statSync(targetPath).isDirectory() ? `*${identity}:(OI)(CI)(F)` : `*${identity}:(F)`;
  run("icacls.exe", [targetPath, "/grant:r", grant], "icacls.exe /grant:r");
  for (const sid of ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"]) removeSid(sid);
  if (!findSid(identity)) fail("Windows ACL owner grant could not be verified", "EACL");
  if (["S-1-1-0", "S-1-5-32-545", "S-1-5-11"].some(findSid)) fail("Windows ACL broad grant remains", "EACL");
}

/** `root` exists already; every directory created below it is synced up to there. */
function writeAtomic(root, path, bytes, mode = 0o600, privateAcl = false, aclDeadline) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  syncDirectoryChain(root, dirname(path));
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", mode);
  try {
    if (privateAcl) applyWindowsPrivateAcl(temp, aclDeadline);
    if (process.platform !== "win32") chmodSync(temp, mode & 0o7777);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(temp, path);
  syncDirectory(dirname(path));
}

function writeJsonAtomic(path, value) {
  writeAtomic(dirname(path), path, Buffer.from(JSON.stringify(value) + "\n", "utf8"), 0o600);
}

function readRegular(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`restore target is not a regular file: ${path}`);
  if (stat.size > MAX_FILE_BYTES) fail(`restore target is too large: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size) fail(`restore target changed while reading: ${path}`, "EAGAIN");
  return { stat, bytes };
}

function sourceEntry(snapshotDir, entry) {
  if (!ROOT_NAMES.has(entry.root)) fail("unknown snapshot root");
  if (entry.present === false) {
    if (entry.snapshot !== null) fail(`absent snapshot entry has a path: ${entry.source}`);
    return null;
  }
  if (entry.snapshot !== `files/${entry.root}/${entry.source}`) fail(`snapshot entry path mismatch: ${entry.source}`);
  const source = safeJoin(snapshotDir, entry.snapshot);
  const current = readRegular(source);
  if (!current || current.bytes.byteLength !== entry.size || sha256(current.bytes) !== entry.sha256) fail(`snapshot entry hash mismatch: ${entry.source}`);
  return current.bytes;
}

export function readCurrentManifest(root) {
  const path = join(root, "state-manifest.json");
  const current = readRegular(path);
  if (!current) return null;
  let value;
  try { value = JSON.parse(current.bytes); } catch { fail("current state-manifest.json is corrupt"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Number.isSafeInteger(value.schema)) fail("current state-manifest.json is invalid");
  if (value.schema !== 1) fail("current state-manifest.json has an unsupported schema");
  if (typeof value.homeId !== "string" || !HOME_ID.test(value.homeId)
    || !value.writtenBy || typeof value.writtenBy !== "object" || Array.isArray(value.writtenBy)
    || typeof value.writtenBy.version !== "string" || typeof value.writtenBy.engine !== "string") fail("current state-manifest.json has invalid identity metadata");
  if (!value.stores || typeof value.stores !== "object" || Array.isArray(value.stores)) fail("current state-manifest.json has no stores");
  value = normalizeLegacyManifest(value);
  validateManifestRows(value);
  for (const storeId of Object.keys(PRE_CONTRACT_HOME)) {
    if (!Object.hasOwn(value.stores, storeId)) fail(`current state-manifest.json is missing ${storeId}`);
  }
  return value;
}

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
    // Mirror stateCompatibilityRefusal. A known store keeps the fixed pre-contract
    // classification, while an unknown derived row is safe to leave untouched.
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

function mergeProtectedConfig(snapshotBytes, currentBytes) {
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
  if (Object.hasOwn(current, "quotaResetNotify")) {
    const currentNotify = current.quotaResetNotify;
    if (!currentNotify || typeof currentNotify !== "object" || Array.isArray(currentNotify)) fail("current quotaResetNotify has an ambiguous shape");
    const baseNotify = base.quotaResetNotify && typeof base.quotaResetNotify === "object" && !Array.isArray(base.quotaResetNotify)
      ? { ...base.quotaResetNotify } : {};
    if (Object.hasOwn(currentNotify, "webhookUrl")) baseNotify.webhookUrl = currentNotify.webhookUrl;
    else delete baseNotify.webhookUrl;
    merged.quotaResetNotify = baseNotify;
  } else delete merged.quotaResetNotify;
  if (Object.hasOwn(current, "providers")) {
    if (!current.providers || typeof current.providers !== "object" || Array.isArray(current.providers)) fail("current providers have an ambiguous shape");
    merged.providers = {};
    for (const [name, provider] of Object.entries(current.providers)) {
      if (!provider || typeof provider !== "object" || Array.isArray(provider)) fail("a current provider has an ambiguous shape");
      const baseProvider = base.providers?.[name];
      if (typeof provider.adapter !== "string" || provider.adapter.length === 0) fail("a current provider: adapter has an invalid shape");
      if (!KNOWN_ADAPTERS.has(provider.adapter)) fail("a current provider: adapter is unknown to N-1");
      if (typeof provider.baseUrl !== "string" || provider.baseUrl.length === 0) fail("a current provider: baseUrl has an invalid shape");
      if (Object.hasOwn(provider, "apiKeyTransport") && provider.apiKeyTransport !== "x-api-key" && provider.apiKeyTransport !== "bearer") {
        fail("a current provider: apiKeyTransport has an invalid value");
      }
      if (Object.hasOwn(provider, "authMode") && !["key", "forward", "oauth", "local"].includes(provider.authMode)) fail("a current provider: authMode has an invalid value");
      if (Object.hasOwn(provider, "allowPrivateNetwork") && typeof provider.allowPrivateNetwork !== "boolean") fail("a current provider: allowPrivateNetwork has an invalid value");
      if (Object.hasOwn(provider, "googleToolSchemaPolicy") && !["compatible", "reject-lossy"].includes(provider.googleToolSchemaPolicy)) fail("a current provider: googleToolSchemaPolicy has an invalid value");
      if (Object.hasOwn(provider, "upstreamHttpVersion") && provider.upstreamHttpVersion !== null && !["auto", "http1.1", "h1", "http2", "h2"].includes(provider.upstreamHttpVersion)) fail("a current provider: upstreamHttpVersion has an invalid value");
      if (Object.hasOwn(provider, "upstreamWebsocket") && typeof provider.upstreamWebsocket !== "boolean") fail("a current provider: upstreamWebsocket has an invalid value");
      if (Object.hasOwn(provider, "upstreamWebsocketCooldown") && typeof provider.upstreamWebsocketCooldown !== "boolean") fail("a current provider: upstreamWebsocketCooldown has an invalid value");
      if (Object.hasOwn(provider, "cacheAffinity") && !["auto", "session", "turn", "off"].includes(provider.cacheAffinity)) fail("a current provider: cacheAffinity has an invalid value");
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
        || Object.values(provider.modelAliases).some(value => typeof value !== "string" || value.length === 0))) {
        fail("a current provider: modelAliases has an invalid shape");
      }
      if (Object.hasOwn(provider, "modelAdapters") && (!provider.modelAdapters || typeof provider.modelAdapters !== "object" || Array.isArray(provider.modelAdapters)
        || Object.values(provider.modelAdapters).some(value => value !== "openai-chat" && value !== "openai-responses"))) {
        fail("a current provider: modelAdapters has an invalid shape");
      }
      const knownKeys = baseProvider && typeof baseProvider === "object" && !Array.isArray(baseProvider) ? baseProvider : {};
      const unsupported = Object.keys(provider).filter(key => !Object.hasOwn(knownKeys, key) && !PROVIDER_FIELDS_SAFE_TO_ADD.has(key));
      if (unsupported.length) fail("a current provider has fields N-1 cannot prove compatible");
      // An existing provider is an authentication and routing unit. Keep current
      // values and deletions for protected fields, while retaining only old fields
      // that N-1 already knew. New fields outside the explicit safe set fail closed.
      const restored = { ...provider };
      if (Object.hasOwn(provider, "headers")) {
        if (!provider.headers || typeof provider.headers !== "object" || Array.isArray(provider.headers)) fail("a current provider: headers have an ambiguous shape");
        restored.headers = { ...provider.headers };
      } else delete restored.headers;
      merged.providers[name] = restored;
    }
    if (Object.hasOwn(current, "defaultProvider")) merged.defaultProvider = current.defaultProvider;
    else {
      delete merged.defaultProvider;
      if (Object.hasOwn(base, "defaultProvider") && (!Object.hasOwn(merged.providers, "openai") || merged.providers.openai?.disabled === true)) fail("current config omitted its effective defaultProvider");
    }
    if (Object.hasOwn(merged, "defaultProvider") && (typeof merged.defaultProvider !== "string" || !Object.hasOwn(merged.providers, merged.defaultProvider))) {
      fail("restored config defaultProvider does not name a retained provider");
    }
  } else if (Object.hasOwn(base, "providers")) {
    fail("current config removed the providers section");
  } else delete merged.providers;
  for (const key of ROUTING_TOP_LEVEL_FIELDS) {
    if (Object.hasOwn(current, key)) merged[key] = current[key];
    else delete merged[key];
  }
  assertProviderReferences(merged);
  const baseCapability = base.codexRoleCapability;
  const currentCapability = current.codexRoleCapability;
  if (Object.hasOwn(current, "codexRoleCapability") && (!currentCapability || typeof currentCapability !== "object" || Array.isArray(currentCapability))) {
    fail("current codexRoleCapability has an ambiguous shape");
  }
  if (currentCapability && typeof currentCapability === "object" && !Array.isArray(currentCapability)) {
    const capability = baseCapability && typeof baseCapability === "object" && !Array.isArray(baseCapability) ? { ...baseCapability } : {};
    const currentArtificial = currentCapability.artificialAnalysis;
    if (Object.hasOwn(currentCapability, "artificialAnalysis") && (!currentArtificial || typeof currentArtificial !== "object" || Array.isArray(currentArtificial))) {
      fail("current artificialAnalysis has an ambiguous shape");
    }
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
  validateConfigShape(Buffer.from(JSON.stringify(merged), "utf8"));
  return Buffer.from(JSON.stringify(merged) + "\n", "utf8");
}

/** Its errors reach the fence and the logs, so they name the section and never a name or value from the config. */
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
        if (key === "provider" && typeof child === "string" && !knownProvider(child)) {
          fail(`${path}.provider references a removed provider`);
        }
        if (key === "provider" && typeof child === "string" && providerForSelector(child) && config.providers[providerForSelector(child)]?.adapter === "jev-decision") fail(`${path}.provider cannot target a JEV decision provider`);
        if (key === "decisionProvider" && typeof child === "string" && child !== "jev" && !Object.hasOwn(config.providers, child)) {
          fail(`${path}.decisionProvider references a removed provider`);
        }
        if (key === "decisionProvider" && child === "jev" && Object.hasOwn(value, "decisionModel") && value.decisionModel !== null && value.decisionModel !== undefined) {
          fail(`${path} cannot contain both decisionProvider and decisionModel`);
        }
        if (key === "decisionProvider" && typeof child === "string" && child !== "jev") {
          const decision = config.providers[child];
          if (!decision || decision.disabled === true || decision.adapter !== "jev-decision" || typeof decision.baseUrl !== "string" || !isSystemOneEndpointNode(decision.baseUrl)
            || (!decision.defaultModel && (!Array.isArray(decision.models) || !decision.models.length))) fail(`${path}.decisionProvider is not a usable JEV decision provider`);
          if (Object.hasOwn(value, "decisionModel") && value.decisionModel !== null && value.decisionModel !== undefined) fail(`${path} cannot contain both decisionProvider and decisionModel`);
        }
        if (key === "decisionModel" && typeof child === "string") {
          const slash = child.indexOf("/");
          const provider = slash > 0 ? child.slice(0, slash) : "";
          if (provider && !knownProvider(provider) && !child.startsWith("combo/") && !child.startsWith("policy/")) {
            fail(`${path}.decisionModel references a removed provider`);
          }
          if (provider && providerForSelector(provider) && config.providers[providerForSelector(provider)]?.adapter === "jev-decision") {
            fail(`${path}.decisionModel cannot target a JEV decision provider`);
          }
        }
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

function mergeStateManifest(snapshotBytes, currentBytes, restoredStoreIds) {
  let snapshot;
  try { snapshot = JSON.parse(snapshotBytes); } catch { fail("snapshot state-manifest.json is not valid JSON"); }
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || snapshot.schema !== 1
    || typeof snapshot.homeId !== "string" || !HOME_ID.test(snapshot.homeId)
    || !snapshot.writtenBy || typeof snapshot.writtenBy !== "object" || Array.isArray(snapshot.writtenBy)
    || typeof snapshot.writtenBy.version !== "string" || typeof snapshot.writtenBy.engine !== "string"
    || !snapshot.stores || typeof snapshot.stores !== "object") {
    fail("snapshot state-manifest.json is invalid");
  }
  snapshot = normalizeLegacyManifest(snapshot);
  validateManifestRows(snapshot);
  let current;
  try { current = currentBytes ? JSON.parse(currentBytes) : null; } catch { fail("current state-manifest.json is corrupt"); }
  if (current && (typeof current !== "object" || Array.isArray(current) || current.schema !== 1
    || typeof current.homeId !== "string" || !HOME_ID.test(current.homeId)
    || !current.writtenBy || typeof current.writtenBy !== "object" || Array.isArray(current.writtenBy)
    || typeof current.writtenBy.version !== "string" || typeof current.writtenBy.engine !== "string"
    || !current.stores || typeof current.stores !== "object")) fail("current state-manifest.json is invalid");
  if (current) {
    current = normalizeLegacyManifest(current);
    validateManifestRows(current);
  }
  if (current && current.homeId !== snapshot.homeId) fail("current and snapshot state manifests belong to different homes");
  const merged = current && typeof current === "object" && !Array.isArray(current) ? { ...snapshot, ...current } : { ...snapshot };
  merged.stores = { ...snapshot.stores, ...(current?.stores ?? {}) };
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
  for (const storeId of Object.keys(PRE_CONTRACT_HOME)) {
    if (!merged.stores[storeId]) fail(`merged state-manifest.json is missing ${storeId}`);
  }
  return Buffer.from(JSON.stringify(merged) + "\n", "utf8");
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

function preserveLive(snapshotDir, root, rel, bytes, mode, aclDeadline) {
  const preservation = safeJoin(snapshotDir, `live/${root}/${rel}`);
  if (existsSync(preservation)) {
    const current = readRegular(preservation);
    if (current && sha256(current.bytes) === sha256(bytes)) return preservation;
    fail(`live preservation already exists with different bytes: ${rel}`, "EEXIST");
  }
  writeAtomic(snapshotDir, preservation, bytes, mode, rel === "config.json", aclDeadline);
  return preservation;
}

function targetRoot(rootPaths, root) {
  const target = rootPaths[root];
  if (!target) fail(`restore root is not configured: ${root}`);
  return target;
}

function canonicalRoot(value) {
  const expanded = value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
  const absolute = resolve(expanded);
  try { return realpathSync.native(absolute); } catch { return absolute; }
}

function validateChildGroup(homePath, rootPaths, entries, readIdentities) {
  const state = entries.find(({ entry }) => entry.storeId === "link-child-state");
  const markerPath = safeJoin(homePath, "link/child-initiated.json");
  const ownerPath = rootPaths["codex-home"] ? safeJoin(rootPaths["codex-home"], ".ocx-child-owner.json") : undefined;
  const currentMarker = readRegular(markerPath);
  let currentOwner = ownerPath ? readRegular(ownerPath) : null;
  const validateLinkState = (value, label) => {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !["linkId", "alias", "hubHostKeyFingerprint", "peerListenerPort", "tunnelPort"].includes(key))
      || typeof value.linkId !== "string" || !/^lnk_[0-9a-f]{16}$/.test(value.linkId)
      || typeof value.alias !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._@%+:\[\]-]{0,252}$/.test(value.alias)
      || typeof value.hubHostKeyFingerprint !== "string" || !/^[A-Z0-9]+:[A-Za-z0-9+/=]{16,128}$/.test(value.hubHostKeyFingerprint)
      || !Number.isInteger(value.peerListenerPort) || value.peerListenerPort < 1 || value.peerListenerPort > 65535
      || !Number.isInteger(value.tunnelPort) || value.tunnelPort < 1024 || value.tunnelPort > 65535) fail(`${label} is invalid`);
  };
  if (!state || state.bytes === null) {
    currentOwner = null;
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
      let value; try { value = JSON.parse(currentMarker.bytes); } catch { fail("current Child marker is invalid"); }
      if (expectedLinkId && value?.linkId !== expectedLinkId) fail("current Child marker belongs to another link");
    }
    if (expectedLinkId) {
      const currentClient = readRegular(safeJoin(homePath, "link/client-link.json"));
      if (!currentClient) fail("current client link group has no live connection evidence");
      let value; try { value = JSON.parse(currentClient.bytes); } catch { fail("current client link state is invalid"); }
      validateLinkState(value, "current client link state");
      if (value?.linkId !== expectedLinkId) fail("current client link belongs to another link");
    }
    return;
  }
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
  let observedIdentities;
  const validateOwner = (value, bytes) => {
    if (!value || (value.linkId !== undefined && (typeof value.linkId !== "string" || value.linkId !== parsed.linkId)) || typeof value.ownerId !== "string" || !value.ownerId
      || typeof value.opencodexHome !== "string" || canonicalRoot(withoutVerbatimPrefix(value.opencodexHome)) !== homePath
      || typeof value.codexHome !== "string" || !rootPaths["codex-home"] || canonicalRoot(withoutVerbatimPrefix(value.codexHome)) !== rootPaths["codex-home"]
      || !value.opencodexHomeIdentity || !value.codexHomeIdentity) {
      fail("Codex home ownership record does not match the Child group");
    }
    const recorded = ownerRecordIdentities(bytes);
    try { observedIdentities ??= readIdentities([homePath, rootPaths["codex-home"]]); }
    catch (error) { fail("Codex home directory identity could not be read: " + (error?.message ?? String(error))); }
    if (!sameDirectoryIdentity(recorded.opencodexHome, observedIdentities[0]) || !sameDirectoryIdentity(recorded.codexHome, observedIdentities[1])) {
      fail("Codex home directory identity does not match its ownership record");
    }
  };
  if (currentMarker) {
    let value; try { value = JSON.parse(currentMarker.bytes); } catch { fail("current Child marker is invalid"); }
    if (value?.linkId !== parsed.linkId) fail("current Child marker belongs to another link");
  }
  if (currentOwner) {
    let value; try { value = JSON.parse(currentOwner.bytes); } catch { fail("current Codex owner record is invalid"); }
    validateOwner(value, currentOwner.bytes);
    const ownerIdFile = readRegular(safeJoin(homePath, "child/codex-home-owner-id"));
    if (!ownerIdFile || ownerIdFile.bytes.toString("utf8").trim() !== value.ownerId) fail("current Codex owner id does not match its record");
  }
  const snapshotOwner = entries.find(({ entry }) => entry.storeId === "link-child-codex-owner");
  if (snapshotOwner?.bytes) {
    let value; try { value = JSON.parse(snapshotOwner.bytes); } catch { fail("snapshot Codex owner record is invalid"); }
    validateOwner(value, snapshotOwner.bytes);
    const ownerIdFile = readRegular(safeJoin(homePath, "child/codex-home-owner-id"));
    if (!ownerIdFile || ownerIdFile.bytes.toString("utf8").trim() !== value.ownerId) fail("snapshot Codex owner id does not match the local owner id");
  }
  for (const id of ["client-link-marker", "link-child-codex-owner"]) {
    const record = entries.find(({ entry }) => entry.storeId === id);
    if (!record || record.bytes === null) continue;
    let value;
    try { value = JSON.parse(record.bytes); } catch { fail(`snapshot ${id} is invalid`); }
    if (id === "link-child-codex-owner") validateOwner(value, record.bytes);
    else if (typeof value?.linkId !== "string" || value.linkId !== parsed.linkId) fail(`snapshot ${id} does not match the Child identity`);
  }
}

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

/** What v2.100.38 accepts as a pinned effort (isDeclaredReasoningEffort in its src/reasoning-effort.ts). */
const DECLARED_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
/** The rules of modelPinnedEffortsConfigError in v2.100.38 (src/config/provider-validation.ts). */
function validModelPins(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const models = Object.keys(value).map(key => key.trim());
  return new Set(models).size === models.length
    && models.every(model => model && !["__proto__", "prototype", "constructor"].includes(model))
    && Object.values(value).every(effort => DECLARED_REASONING_EFFORTS.has(effort));
}

function validateConfigShape(bytes) {
  let config;
  try { config = JSON.parse(bytes); } catch { fail("current config.json is invalid JSON"); }
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("current config.json is not an object");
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
  validateStrictPolicies(config);
  if (!Object.hasOwn(config, "providers")) {
    if (Object.hasOwn(config, "defaultProvider")) fail("current config.json providers are missing");
  } else {
  if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) fail("current config.json providers are invalid");
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) fail("a current provider has an ambiguous shape");
    if (typeof provider.adapter !== "string" || provider.adapter.length === 0) fail("a current provider: adapter has an invalid shape");
    if (!KNOWN_ADAPTERS.has(provider.adapter)) fail("a current provider: adapter is unknown to N-1");
    if (typeof provider.baseUrl !== "string" || provider.baseUrl.length === 0) fail("a current provider: baseUrl has an invalid shape");
    try {
      const url = new URL(provider.baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    } catch { fail("a current provider: baseUrl has an invalid value"); }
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
  if (Object.hasOwn(config, "defaultProvider") && (typeof config.defaultProvider !== "string" || !Object.hasOwn(config.providers, config.defaultProvider) || config.providers[config.defaultProvider]?.disabled === true)) {
    fail("current config.json defaultProvider does not name a provider");
  }
  }
  if (Object.hasOwn(config, "proxy") && !validGlobalProxyValue(config.proxy)) fail("current config.json proxy has an invalid value");
  if (Object.hasOwn(config, "noProxy") && !validNoProxyValue(config.noProxy)) fail("current config.json noProxy has an invalid value");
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
  if (Object.hasOwn(config, "pool") && (!config.pool || typeof config.pool !== "object" || Array.isArray(config.pool)
    || (Object.hasOwn(config.pool, "kernel") && typeof config.pool.kernel !== "boolean")
    || (Object.hasOwn(config.pool, "cacheAffinity") && typeof config.pool.cacheAffinity !== "boolean"))) fail("current config.json pool has an invalid value");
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
  if (config.routingProfiles !== undefined) {
    if (!config.routingProfiles || typeof config.routingProfiles !== "object" || Array.isArray(config.routingProfiles)) fail("current config.json routingProfiles has an invalid value");
    for (const profile of Object.values(config.routingProfiles)) {
      if (!profile || typeof profile !== "object" || !Array.isArray(profile.candidates) || !profile.candidates.length
        || profile.candidates.some(candidate => !candidate || typeof candidate !== "object" || typeof candidate.provider !== "string" || !candidate.provider.trim() || typeof candidate.model !== "string" || !candidate.model.trim())) fail("current config.json routingProfiles has an invalid candidate list");
    }
  }
  if (!Object.hasOwn(config, "defaultProvider") && config.providers && Object.keys(config.providers).length > 0 && !Object.hasOwn(config.providers, "openai")) fail("current config.json has no effective defaultProvider");
  return config;
}

function targetNeedsRestore({ entry, target, manifest }) {
  if (!target) return true;
  if (entry.storeId === "config") {
    validateConfigShape(target?.bytes ?? Buffer.alloc(0));
    if (currentStoreIsIncompatible(manifest, "config")) return true;
    return false;
  }
  if (entry.storeId === "state-manifest") return true;
  return Boolean(entry.storeId);
}

function publishedBytesFor(entry, bytes, target, manifest, restoredStoreIds) {
  if (bytes === null) return null;
  if (entry.storeId === "config" && !target) fail("current config is missing and cannot preserve credentials");
  return entry.storeId === "config" && target
    ? mergeProtectedConfig(bytes, target?.bytes ?? Buffer.alloc(0))
    : entry.storeId === "state-manifest"
      ? mergeStateManifest(bytes, target?.bytes, [...restoredStoreIds])
      : bytes;
}

/**
 * How far the restore of a finished snapshot got: "not-started", "interrupted" or "restored". Read-only,
 * and it throws for an attempt that cannot be read. "interrupted" means that some stores may be back and
 * others not, so the home must not be started before restoreState ran again and returned ok. The npm
 * launcher and the CLI refuse such a start.
 */
export function inspectStateRestore(snapshotDir) {
  const { attemptId } = readSnapshotManifest(snapshotDir);
  const record = filename => {
    const file = readRegular(join(snapshotDir, filename));
    return file ? JSON.parse(file.bytes) : null;
  };
  if (record(SNAPSHOT_FENCE_FILENAME)?.state !== "complete") return { attemptId, state: "interrupted" };
  return { attemptId, state: record(SNAPSHOT_RECEIPT_FILENAME)?.state === "complete" ? "restored" : "not-started" };
}

/** Whether this fence belongs to this attempt and to a snapshot that was finished once. */
function finishedSnapshot(fencePath, attemptId) {
  try {
    const fence = JSON.parse(readRegular(fencePath)?.bytes ?? "null");
    return fence?.attemptId === attemptId && ["complete", "in-progress", "failed"].includes(fence.state);
  } catch { return false; }
}

/** The state of an attempt that is still being made, or was given up before its swap. */
function neverFinished(fencePath) {
  try { return ["creating", "incomplete"].includes(JSON.parse(readRegular(fencePath)?.bytes ?? "null")?.state); }
  catch { return false; }
}

/**
 * Check everything that a restore relies on, and decide per file what it does. Reads only.
 *
 * The registered link records are checked and put back as one group. By default that happens whatever their
 * format is. With `onlyIncompatible` they stay as they are unless the reader cannot read one of them.
 * `currentFormats` names formats a caller found in the files themselves. A later one counts instead of the
 * manifest's.
 */
function planRestore({ homePath, rootPaths, snapshotDir, manifest, onlyIncompatible = false, currentFormats = {}, deps }) {
  const currentManifest = readCurrentManifest(homePath);
  const compatibilityManifest = currentManifest ?? { stores: Object.fromEntries(Object.entries(PRE_CONTRACT_HOME).map(([id, row]) => [id, { format: row.format, kind: row.kind }])) };
  compatibilityManifest.__reader = manifest.reader;
  for (const [id, format] of Object.entries(currentFormats)) {
    const row = compatibilityManifest.stores[id];
    if (row && format > row.format) compatibilityManifest.stores[id] = { ...row, format };
  }

  let entries = manifest.entries.map(entry => ({ entry, bytes: sourceEntry(snapshotDir, entry) }));
  for (const storeId of ["config", "state-manifest"]) {
    if (!entryFor(entries, storeId)) fail(`snapshot is missing required ${storeId} entry`);
  }
  for (const [root, recorded] of Object.entries(manifest.roots ?? {})) {
    if (!ROOT_NAMES.has(root) || typeof recorded !== "string" || resolve(recorded) !== rootPaths[root]) fail(`snapshot root does not match restore root: ${root}`);
  }
  const snapshotStateEntry = entries.find(({ entry }) => entry.storeId === "state-manifest");
  let snapshotStateManifest;
  if (snapshotStateEntry.bytes !== null) {
    try { snapshotStateManifest = JSON.parse(snapshotStateEntry.bytes); } catch { fail("snapshot state-manifest.json is not valid JSON"); }
  }
  if (!currentManifest && snapshotStateEntry.bytes !== null) fail("current state-manifest.json is missing, so snapshot home identity cannot be verified");
  if (currentManifest && snapshotStateManifest && currentManifest.homeId !== snapshotStateManifest.homeId) fail("current and snapshot state manifests belong to different homes");
  if (onlyIncompatible && !RESTORABLE_STATE_STORES.some(({ id }) => currentStoreIsIncompatible(compatibilityManifest, id))) {
    entries = entries.filter(({ entry }) => entry.storeId === "config" || entry.storeId === "state-manifest");
  }
  validateChildGroup(homePath, rootPaths, entries, deps.readDirectoryIdentities ?? readDirectoryIdentities);
  if (!entries.some(({ entry }) => entry.storeId === "link-child-state" && entry.present !== false)) {
    entries = entries.filter(({ entry }) => entry.storeId !== "link-child-codex-owner");
  }
  validateCurrentHome(compatibilityManifest, entries);
  const configTarget = readRegular(join(homePath, "config.json"));
  if (!configTarget && currentFormat(compatibilityManifest, "config") !== undefined && !entryFor(entries, "config")) {
    fail("current config.json is missing and no snapshot is available");
  }
  const restoredStoreIds = new Set();
  for (const { entry } of entries) {
    if (!entry.storeId || entry.storeId === "state-manifest") continue;
    const root = targetRoot(rootPaths, entry.root);
    const target = readRegular(safeJoin(root, entry.source));
    if (targetNeedsRestore({ entry, target, manifest: compatibilityManifest })) restoredStoreIds.add(entry.storeId);
  }
  const plans = entries.map(({ entry, bytes }) => {
    const root = targetRoot(rootPaths, entry.root);
    const target = readRegular(safeJoin(root, entry.source));
    const contentNeeds = targetNeedsRestore({ entry, target, manifest: compatibilityManifest });
    const mode = Number.isSafeInteger(entry.mode) ? entry.mode : 0o600;
    const modeNeeds = process.platform !== "win32" && (entry.source === "config.json" && target && (target.stat.mode & 0o7777) !== 0o600
      || entry.source !== "config.json" && target && (target.stat.mode & 0o7777) !== mode);
    const needs = contentNeeds || modeNeeds;
    return { entry, bytes, target, needs, contentNeeds, publishedBytes: needs ? (contentNeeds ? publishedBytesFor(entry, bytes, target, compatibilityManifest, restoredStoreIds) : target.bytes) : null };
  });
  for (const { entry, bytes, target, needs } of plans) {
    if (!needs) continue;
    if (bytes === null && target && entry.storeId === "config") fail("restore conflict cannot preserve newer state evidence");
    if (bytes === null && target && entry.storeId === "state-manifest"
      && (!currentManifest || Object.keys(currentManifest.stores).some(storeId => currentStoreIsIncompatible(compatibilityManifest, storeId)))) {
      fail("current state manifest has no snapshot and may contain newer format evidence");
    }
    if (!target) continue;
    const preservation = safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`);
    const existing = readRegular(preservation);
    const publishedBytes = plans.find(plan => plan.entry === entry)?.publishedBytes;
    const targetAlreadyPublished = publishedBytes !== null && publishedBytes !== undefined && sha256(target.bytes) === sha256(publishedBytes);
    if (existing && !targetAlreadyPublished && sha256(existing.bytes) !== sha256(target.bytes)) {
      fail(`live preservation already exists with different bytes: ${entry.source}`, "EEXIST");
    }
  }
  return { currentManifest, compatibilityManifest, entries, plans };
}

/** The files that an earlier attempt of this restore created. Throws for a receipt that a restore cannot go on from. */
function earlierCreations(snapshotDir) {
  const receipt = readRegular(join(snapshotDir, SNAPSHOT_RECEIPT_FILENAME));
  if (!receipt) return [];
  let names;
  try { names = JSON.parse(receipt.bytes)?.createdByRestore; } catch { /* invalid as well */ }
  if (!Array.isArray(names)) fail("the receipt of an earlier restore attempt is invalid");
  return names;
}

/**
 * Whether the version from before the update can read the state as it is now, so that a restore would change
 * no file. Read-only, and it throws when that cannot be told or when a restore would be refused. `roots` are the
 * places a caller would restore to, by default those that the snapshot records.
 */
export function previousVersionReadsState(snapshotDir, deps = {}, { roots, onlyIncompatible, currentFormats } = {}) {
  const manifest = readSnapshotManifest(snapshotDir);
  const rootPaths = Object.fromEntries(Object.entries(roots ?? manifest.roots).map(([root, path]) => [root, canonicalRoot(path)]));
  const { plans } = planRestore({ homePath: rootPaths["opencodex-home"], rootPaths, snapshotDir, manifest, onlyIncompatible, currentFormats, deps });
  const readsState = plans.every(({ entry, bytes, target, contentNeeds, publishedBytes }) => !contentNeeds
    // As restoreState decides: nothing to remove, a manifest that the previous version ignores, or the same bytes.
    || (bytes === null ? !target || entry.storeId === "state-manifest" : target !== null && sha256(target.bytes) === sha256(publishedBytes)));
  if (!readsState) earlierCreations(snapshotDir); // refuses what restoreState would only find after it has begun
  return readsState;
}

/**
 * Restore a completed snapshot. The fence says "in-progress" from before the first check until every
 * store is back, and "failed" after any failure, also one that changed nothing yet: the caller wanted the
 * previous state, so nothing may start or repair the package without it. Running it again after a failure or
 * an interruption at any point finishes the same restore.
 */
export function restoreState(options) {
  const { home, roots = {}, snapshot: relativeSnapshot, snapshotDir: explicitSnapshotDir, onlyIncompatible, currentFormats, deps = {} } = options ?? {};
  if (typeof home !== "string" || !isAbsolute(home)) fail("restore home must be absolute");
  const homePath = canonicalRoot(home);
  const rootPaths = {
    "opencodex-home": homePath,
    "codex-home": roots["codex-home"] ? canonicalRoot(roots["codex-home"]) : undefined,
    "user-home": roots["user-home"] ? canonicalRoot(roots["user-home"]) : undefined,
  };
  const snapshotDir = explicitSnapshotDir ? resolve(explicitSnapshotDir) : snapshotPath(homePath, relativeSnapshot);
  const fencePath = join(snapshotDir, SNAPSHOT_FENCE_FILENAME);
  const receiptPath = join(snapshotDir, SNAPSHOT_RECEIPT_FILENAME);
  const fence = { schema: 1, attemptId: basename(snapshotDir).replace(/^update-/, ""), state: "in-progress", startedAt: new Date().toISOString() };
  const recordFailure = error => {
    fence.state = "failed";
    fence.error = String(error?.message ?? error);
    try { writeJsonAtomic(fencePath, fence); } catch { /* the fence on disk says in-progress, which blocks a start as well, or the home cannot be written */ }
  };
  // Before anything of the snapshot is read. A snapshot that was never finished belongs to no swap.
  const own = dirname(snapshotDir) === join(homePath, "backups");
  if (own && finishedSnapshot(fencePath, fence.attemptId)) writeJsonAtomic(fencePath, fence);
  let manifest;
  try { manifest = readSnapshotManifest(snapshotDir); }
  catch (error) {
    if (own && !neverFinished(fencePath)) recordFailure(error);
    throw error;
  }
  if (resolve(manifest.home) !== homePath) {
    const error = Object.assign(new Error("snapshot belongs to another OpenCodex home"), { code: "EINVAL" });
    if (own) recordFailure(error);
    throw error;
  }
  if (!own) writeJsonAtomic(fencePath, fence);
  let planned;
  try { planned = planRestore({ homePath, rootPaths, snapshotDir, manifest, onlyIncompatible, currentFormats, deps }); }
  catch (error) { recordFailure(error); throw error; }
  const { currentManifest, compatibilityManifest, entries, plans } = planned;
  // Starts after validation, because the Windows identity query can take seconds of its own.
  const aclDeadline = process.platform === "win32" ? Date.now() + 30_000 : undefined;
  const receipt = { schema: 1, attemptId: manifest.attemptId, createdByRestore: [], entries: {} };
  let changed = 0, receiptKnown = false;
  try {
    // "live" keeps what a restore replaces, but a file that the new version did not have leaves nothing there. So its
    // name is on disk before the first change, and a repeated restore keeps the names that an interrupted one wrote.
    const names = earlierCreations(snapshotDir);
    receiptKnown = true;
    receipt.createdByRestore = [...new Set([...names, ...plans.filter(({ needs, bytes, target }) => needs && bytes !== null && !target).map(({ entry }) => entry.root + "/" + entry.source)])].sort();
    writeJsonAtomic(receiptPath, receipt);
    for (const plan of plans) {
      const { entry, bytes, target, needs, publishedBytes } = plan;
      const root = targetRoot(rootPaths, entry.root);
      const targetPath = safeJoin(root, entry.source);
      if (!needs) {
        receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "current-readable" };
        continue;
      }
      const mode = Number.isSafeInteger(entry.mode) ? entry.mode : 0o600;
      if (bytes === null) {
        if (entry.storeId === "config" && target) fail("current config has no snapshot and cannot preserve credentials");
        if (entry.storeId === "state-manifest" && target) {
          if (!currentManifest || Object.keys(currentManifest.stores).some(storeId => currentStoreIsIncompatible(compatibilityManifest, storeId))) fail("current state manifest has no snapshot and may contain newer format evidence");
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "current-compatible" };
          continue;
        }
        if (target) {
          const preservation = safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`);
          const existing = readRegular(preservation);
          if (!existing || sha256(existing.bytes) !== sha256(target.bytes)) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
          unlinkSync(targetPath);
          syncDirectory(dirname(targetPath));
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "removed" };
          changed += 1;
          writeJsonAtomic(receiptPath, receipt);
        } else receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "absent-before-update" };
        continue;
      }
      if (target && sha256(publishedBytes) === sha256(target.bytes)) {
        if (process.platform !== "win32" && (target.stat.mode & 0o7777) !== mode) {
          // The content stays, so a copy that an earlier restore kept of other content is no conflict.
          if (!readRegular(safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`))) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
          writeAtomic(root, targetPath, target.bytes, entry.source === "config.json" ? 0o600 : mode, entry.source === "config.json", aclDeadline);
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "published", reason: "mode-repaired", sha256: sha256(publishedBytes) };
          changed += 1;
          writeJsonAtomic(receiptPath, receipt);
          continue;
        }
        receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "hash-matches" };
        continue;
      }
      if (target && sha256(target.bytes) !== sha256(publishedBytes)) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
      writeAtomic(root, targetPath, publishedBytes, entry.source === "config.json" ? 0o600 : mode, entry.source === "config.json", aclDeadline);
      receipt.entries[`${entry.root}:${entry.source}`] = { state: "published", sha256: sha256(publishedBytes) };
      changed += 1;
      writeJsonAtomic(receiptPath, receipt);
    }
    receipt.completedAt = new Date().toISOString();
    receipt.state = "complete";
    writeJsonAtomic(receiptPath, receipt);
    fence.state = "complete";
    fence.completedAt = receipt.completedAt;
    writeJsonAtomic(fencePath, fence);
    return { ok: true, attemptId: manifest.attemptId, changed, skipped: entries.length - changed, relativePath: `backups/update-${manifest.attemptId}` };
  } catch (error) {
    receipt.state = "failed";
    receipt.error = String(error?.message ?? error);
    try { if (receiptKnown) writeJsonAtomic(receiptPath, receipt); } catch { /* the fence below decides, the receipt only explains */ }
    recordFailure(error);
    return { ok: false, attemptId: manifest.attemptId, changed, error: receipt.error, relativePath: `backups/update-${manifest.attemptId}` };
  }
}

/** Without a journal binding there must be exactly one possible restore to resume. */
export function interruptedSnapshot(home) {
  if (typeof home !== "string" || !isAbsolute(home)) fail("restore home must be absolute");
  const root = canonicalRoot(home);
  const backups = join(root, "backups");
  let entries;
  try {
    if (lstatSync(backups).isSymbolicLink()) fail("snapshot backups directory is a symbolic link");
    entries = readdirSync(backups, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let found = null;
  for (const entry of entries) {
    if (!entry.name.startsWith("update-")) continue;
    if (entry.isSymbolicLink()) fail("snapshot directory is a symbolic link");
    if (!entry.isDirectory()) continue;
    const relative = `backups/${entry.name}`;
    const dir = snapshotPath(root, relative);
    const file = readRegular(join(dir, SNAPSHOT_FENCE_FILENAME));
    if (!file) {
      // A crash before the first fence can leave an empty directory or just its temporary file.
      if (readdirSync(dir).every(name => name.startsWith(SNAPSHOT_FENCE_FILENAME + ".tmp-"))) continue;
      fail("snapshot fence is missing");
    }
    const fence = JSON.parse(file.bytes);
    if (fence?.schema !== 1 || !SAFE_ID.test(fence.attemptId) || entry.name !== `update-${fence.attemptId}`) fail("invalid snapshot fence");
    const receiptFile = readRegular(join(dir, SNAPSHOT_RECEIPT_FILENAME));
    if (receiptFile) {
      const receipt = JSON.parse(receiptFile.bytes);
      if (receipt?.schema !== 1 || receipt.attemptId !== fence.attemptId || ["creating", "incomplete"].includes(fence.state)
        || (fence.state === "complete" && receipt.state !== "complete")) fail("snapshot receipt conflicts with fence");
    }
    if (["creating", "incomplete", "complete"].includes(fence.state)) continue;
    if (!["failed", "in-progress"].includes(fence.state)) fail("unknown snapshot fence state");
    if (found) fail("multiple interrupted state restores");
    const manifest = readSnapshotManifest(dir);
    if (resolve(manifest.home) !== root) fail("snapshot belongs to another OpenCodex home");
    for (const item of manifest.entries) sourceEntry(dir, item);
    found = relative;
  }
  return found;
}
