import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isEligibleConfiguredNativeOpenAiModel } from "../../codex/catalog/native-models";
import { isValidProviderName } from "../../config/provider-name";
import {
  isValidModelDiscoveryModelId,
  MODEL_DISCOVERY_MAX_MODELS,
  MODEL_DISCOVERY_MAX_RESPONSE_BYTES,
} from "../../providers/model-discovery-limits";
import { encodeRoutedModelId } from "../../providers/slug-codec";
import type { OcxCacheStoreId } from "./dao/cache";
import type {
  OcxLegacyImportCacheRow,
  OcxLegacyImportRejection,
  OcxLegacyParsedFile,
  OcxLegacyReadFile,
  OcxLegacyStoreImporter,
} from "./import";

const PRICE_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const PRICE_CATALOG_MAX_ROWS = 20_000;
const REASONING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REASONING_SUPPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AZURE_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const KIRO_LAST_GOOD_MS = 24 * 60 * 60 * 1000;
const DISCOVERED_NATIVE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const DISCOVERED_NATIVE_MAX_ROWS = 32;
const DISCOVERED_NATIVE_MAX_ROW_BYTES = 256 * 1024;
const DISCOVERED_NATIVE_MAX_FILE_BYTES = DISCOVERED_NATIVE_MAX_ROWS * (DISCOVERED_NATIVE_MAX_ROW_BYTES + 1024);
const LIVE_MODEL_MAX_PROVIDERS = 256;
const LIVE_MODEL_MAX_IDS = 2_000;
const LIVE_MODEL_MAX_ID_LENGTH = 256;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function isValidEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}
function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function containsLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.some(containsLoneSurrogate);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => LONE_SURROGATE.test(k) || containsLoneSurrogate(v));
}
function parseJsonObject(file: OcxLegacyReadFile): { ok: true; root: Record<string, unknown> } | { ok: false; result: OcxLegacyParsedFile } {
  try {
    const root = asRecord(JSON.parse(file.text));
    return root ? { ok: true, root } : { ok: false, result: { rows: [], rejected: [{ path: file.path, reason: "expected JSON object" }] } };
  } catch (error) {
    return { ok: false, result: { rows: [], rejected: [{ path: file.path, reason: error instanceof Error ? error.message : "invalid JSON" }] } };
  }
}
function listPrefixedJsonFiles(homeDir: string, prefix: string): string[] {
  try {
    return readdirSync(homeDir).filter(name => name.startsWith(prefix) && name.endsWith(".json")).sort().map(name => join(homeDir, name));
  } catch { return []; }
}
function cacheRow(namespace: OcxCacheStoreId, docKey: string, content: unknown, expiresAtMs: number | null, updatedAtMs: number): OcxLegacyImportCacheRow {
  return { target: "cache_doc", namespace, docKey, content, expiresAtMs, updatedAtMs };
}

function validPriceCost4(value: unknown): boolean {
  const cost = asRecord(value);
  if (!cost) return false;
  const fields = ["input", "output", "cacheRead", "cacheWrite"].every(field => {
    const n = cost[field];
    return typeof n === "number" && Number.isFinite(n) && n >= 0;
  });
  return fields && !((cost.input as number) === 0 && (cost.output as number) === 0);
}

function parsePriceCatalogLegacyFile(file: OcxLegacyReadFile, nowUnixMs: number): OcxLegacyParsedFile {
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  const { root } = parsed;
  if (root.version !== 1) return { rows: [], rejected: [{ path: file.path, reason: "unsupported price-catalog version" }] };

  const rejected: OcxLegacyImportRejection[] = [];
  const rows: OcxLegacyImportCacheRow[] = [];
  const sources = asRecord(root.sources);
  for (const sourceId of ["models-dev", "openrouter"] as const) {
    const rawSource = sources?.[sourceId];
    if (rawSource === undefined) continue;
    const src = asRecord(rawSource);
    const rawPrices = asRecord(src?.prices);
    if (!src || !isValidEpochMs(src.fetchedAt) || !rawPrices) {
      rejected.push({ path: file.path, entryKey: `source:${sourceId}`, reason: "invalid source snapshot" });
      continue;
    }
    const cleanPrices: Record<string, unknown> = Object.create(null);
    let keptCount = 0;
    for (const [key, entry] of Object.entries(rawPrices)) {
      const row = asRecord(entry);
      if (keptCount >= PRICE_CATALOG_MAX_ROWS || !row || typeof row.vendor !== "string" || typeof row.vendorModelId !== "string" || !validPriceCost4(row.cost4)) {
        rejected.push({ path: file.path, entryKey: `${sourceId}:${key}`, reason: "invalid price row" });
        continue;
      }
      const c = row.cost4 as Record<string, number>;
      cleanPrices[key] = {
        cost4: { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite },
        vendor: row.vendor,
        vendorModelId: row.vendorModelId,
        ...(isValidEpochMs(row.fetchedAt) ? { fetchedAt: row.fetchedAt } : {}),
      };
      keptCount += 1;
    }
    if (keptCount > 0) {
      rows.push(cacheRow("price-catalog", `source:${sourceId}`, { version: 1, fetchedAt: src.fetchedAt, prices: cleanPrices }, src.fetchedAt + PRICE_CATALOG_TTL_MS, src.fetchedAt));
    }
  }

  const rawCooldown = asRecord(root.missCooldown);
  if (rawCooldown) {
    const cleanCooldown: Record<string, number> = Object.create(null);
    let maxUntil = 0;
    for (const [key, until] of Object.entries(rawCooldown)) {
      if (typeof until !== "number" || !Number.isSafeInteger(until)) {
        rejected.push({ path: file.path, entryKey: `missCooldown:${key}`, reason: "invalid miss cooldown timestamp" });
        continue;
      }
      if (until > nowUnixMs) {
        cleanCooldown[key] = until;
        if (until > maxUntil) maxUntil = until;
      }
    }
    if (Object.keys(cleanCooldown).length > 0) {
      rows.push(cacheRow("price-catalog", "miss-cooldown", { version: 1, missCooldown: cleanCooldown }, maxUntil, file.mtimeMs));
    }
  }
  return { rows, rejected };
}

function parseReasoningMetadataFile(file: OcxLegacyReadFile, root: Record<string, unknown>): OcxLegacyParsedFile {
  if ((root.version !== 1 && root.version !== 2) || !isValidEpochMs(root.fetchedAt) || !asRecord(root.providers)) {
    return { rows: [], rejected: [{ path: file.path, reason: "invalid reasoning metadata snapshot" }] };
  }
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanProviders: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [providerKey, providerModels] of Object.entries(root.providers as Record<string, unknown>)) {
    const modelsObj = asRecord(providerModels);
    if (!modelsObj) {
      rejected.push({ path: file.path, entryKey: providerKey, reason: "invalid provider models map" });
      continue;
    }
    const cleanModels: Record<string, unknown> = Object.create(null);
    for (const [modelId, rawModel] of Object.entries(modelsObj)) {
      const model = asRecord(rawModel);
      if (!model || typeof model.reasoning !== "boolean" || !Array.isArray(model.options)) {
        rejected.push({ path: file.path, entryKey: `${providerKey}/${modelId}`, reason: "invalid reasoning model entry" });
        continue;
      }
      cleanModels[modelId] = model;
    }
    if (Object.keys(cleanModels).length > 0) cleanProviders[providerKey] = cleanModels;
  }
  const rows = Object.keys(cleanProviders).length > 0
    ? [cacheRow("reasoning-metadata", "metadata", {
        version: root.version,
        fetchedAt: root.fetchedAt,
        source: typeof root.source === "string" ? root.source : "",
        providers: cleanProviders,
        ...(asRecord(root.apis) ? { apis: root.apis } : {}),
      }, root.fetchedAt + REASONING_CACHE_TTL_MS, root.fetchedAt)]
    : [];
  return { rows, rejected };
}

function parseReasoningSupportFile(file: OcxLegacyReadFile, root: Record<string, unknown>, nowUnixMs: number): OcxLegacyParsedFile {
  if (root.version !== 2 || !asRecord(root.rows)) {
    return { rows: [], rejected: [{ path: file.path, reason: "invalid or unsupported reasoning support snapshot" }] };
  }
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanRows: Record<string, { effort: string; at: number; evidence?: string }> = Object.create(null);
  let maxAt = 0;
  for (const [key, rawRow] of Object.entries(root.rows as Record<string, unknown>)) {
    const row = asRecord(rawRow);
    if (!row || typeof row.effort !== "string" || !isValidEpochMs(row.at)) {
      rejected.push({ path: file.path, entryKey: key, reason: "invalid support entry" });
      continue;
    }
    if (nowUnixMs - row.at > REASONING_SUPPORT_TTL_MS) continue;
    cleanRows[key] = {
      effort: row.effort,
      at: row.at,
      ...(typeof row.evidence === "string" ? { evidence: row.evidence.slice(0, 240) } : {}),
    };
    if (row.at > maxAt) maxAt = row.at;
  }
  const rows = Object.keys(cleanRows).length > 0
    ? [cacheRow("reasoning-metadata", "support", { version: 2, rows: cleanRows }, maxAt + REASONING_SUPPORT_TTL_MS, file.mtimeMs)]
    : [];
  return { rows, rejected };
}

function parseReasoningLegacyFile(file: OcxLegacyReadFile, nowUnixMs: number): OcxLegacyParsedFile {
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  return file.name === "reasoning-metadata-cache.json"
    ? parseReasoningMetadataFile(file, parsed.root)
    : parseReasoningSupportFile(file, parsed.root, nowUnixMs);
}

function parseAzureMetadataLegacyFile(file: OcxLegacyReadFile): OcxLegacyParsedFile {
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  const { root } = parsed;
  const rawModels = asRecord(root.models);
  if (root.version !== 1 || !isPositiveInt(root.fetchedAt) || !rawModels) {
    return { rows: [], rejected: [{ path: file.path, reason: "invalid azure model metadata snapshot" }] };
  }
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanModels: Record<string, unknown> = Object.create(null);
  let keptCount = 0;
  for (const [id, entry] of Object.entries(rawModels)) {
    const row = asRecord(entry);
    if (keptCount >= MODEL_DISCOVERY_MAX_MODELS || !row || id.length === 0 || id.length > 256) {
      rejected.push({ path: file.path, entryKey: id, reason: "invalid azure model entry" });
      continue;
    }
    const input = Array.isArray(row.input)
      ? [...new Set(row.input.filter((item): item is string => item === "text" || item === "image" || item === "audio"))]
      : [];
    const contextWindow = isPositiveInt(row.contextWindow) ? row.contextWindow : undefined;
    const maxTokens = isPositiveInt(row.maxTokens) ? row.maxTokens : undefined;
    if (!input.length && contextWindow === undefined && maxTokens === undefined) {
      rejected.push({ path: file.path, entryKey: id, reason: "empty or invalid azure model metadata" });
      continue;
    }
    cleanModels[id.toLowerCase()] = {
      ...(input.length ? { input } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
    keptCount += 1;
  }
  const rows = keptCount > 0
    ? [cacheRow("azure-model-metadata", "models", { version: 1, fetchedAt: root.fetchedAt, models: cleanModels }, root.fetchedAt + AZURE_METADATA_TTL_MS, root.fetchedAt)]
    : [];
  return { rows, rejected };
}

function parseKiroCatalogLegacyFile(file: OcxLegacyReadFile, nowUnixMs: number): OcxLegacyParsedFile {
  const identity = file.name.slice("kiro-models-".length, -".json".length);
  if (!identity) return { rows: [], rejected: [{ path: file.path, reason: "empty kiro evidence identity" }] };
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  const { root } = parsed;
  if (root.nextToken || !isValidEpochMs(root.observedAt) || root.observedAt > nowUnixMs || !Array.isArray(root.models)) {
    return { rows: [], rejected: [{ path: file.path, reason: "invalid kiro catalog snapshot" }] };
  }
  if (nowUnixMs - root.observedAt >= KIRO_LAST_GOOD_MS) {
    return { rows: [], rejected: [{ path: file.path, reason: "expired kiro catalog snapshot" }] };
  }
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanModels: Array<{ modelId: string; tokenLimits?: { maxInputTokens?: number } }> = [];
  const seen = new Set<string>();
  for (const rawModel of root.models) {
    const item = asRecord(rawModel);
    const modelId = item?.modelId;
    if (cleanModels.length >= MODEL_DISCOVERY_MAX_MODELS || !item || !isValidModelDiscoveryModelId(modelId) || seen.has(modelId)) {
      rejected.push({ path: file.path, entryKey: typeof modelId === "string" ? modelId : undefined, reason: "invalid kiro model entry" });
      continue;
    }
    seen.add(modelId);
    const limits = asRecord(item.tokenLimits);
    const maxInputTokens = isPositiveInt(limits?.maxInputTokens) ? limits.maxInputTokens : undefined;
    cleanModels.push({ modelId, ...(maxInputTokens !== undefined ? { tokenLimits: { maxInputTokens } } : {}) });
  }
  if (cleanModels.length === 0) return { rows: [], rejected };
  return {
    rows: [cacheRow("kiro-model-catalog", identity, { observedAt: root.observedAt, models: cleanModels }, root.observedAt + KIRO_LAST_GOOD_MS, root.observedAt)],
    rejected,
  };
}

function parseAntigravityWireLegacyFile(file: OcxLegacyReadFile): OcxLegacyParsedFile {
  const key = file.name.slice("antigravity-wire-".length, -".json".length);
  if (!key) return { rows: [], rejected: [{ path: file.path, reason: "empty antigravity wire key" }] };
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  const { root } = parsed;
  const rawFamilies = asRecord(root.families);
  if (root.version !== 1 || typeof root.provider !== "string" || !isValidProviderName(root.provider) || !rawFamilies) {
    return { rows: [], rejected: [{ path: file.path, reason: "invalid antigravity wire snapshot" }] };
  }
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanFamilies: Record<string, Record<string, string>> = Object.create(null);
  let keptCount = 0;
  for (const [base, candidate] of Object.entries(rawFamilies)) {
    const map = asRecord(candidate);
    const low = `${base}-low`;
    const medium = `${base}-medium`;
    const high = `${base}-high`;
    const xhigh = `${base}-xhigh`;
    const validIds = isValidModelDiscoveryModelId(base)
      && isValidModelDiscoveryModelId(low)
      && isValidModelDiscoveryModelId(medium)
      && isValidModelDiscoveryModelId(high);
    const validCore = validIds && map !== undefined && map.low === low && map.medium === medium && map.high === high;
    const validXhigh = map?.xhigh === undefined || (map.xhigh === xhigh && isValidModelDiscoveryModelId(xhigh));
    if (keptCount >= MODEL_DISCOVERY_MAX_MODELS || !validCore || !validXhigh) {
      rejected.push({ path: file.path, entryKey: base, reason: "invalid antigravity suffix map" });
      continue;
    }
    cleanFamilies[base] = { low, medium, high, ...(map.xhigh ? { xhigh } : {}) };
    keptCount += 1;
  }
  if (keptCount === 0) return { rows: [], rejected };
  const content = { version: 1, provider: root.provider, families: cleanFamilies };
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > MODEL_DISCOVERY_MAX_RESPONSE_BYTES) {
    return { rows: [], rejected: [...rejected, { path: file.path, reason: "antigravity wire snapshot exceeds size limit" }] };
  }
  return {
    rows: [{ target: "cache_doc", namespace: "antigravity-wire-snapshot", docKey: key, content, expiresAtMs: null, updatedAtMs: file.mtimeMs }],
    rejected,
  };
}

function validDiscoveredNativeRow(row: Record<string, unknown>): boolean {
  if (
    typeof row.slug !== "string" || row.slug.length > 128
    || !isEligibleConfiguredNativeOpenAiModel(row.slug)
    || row.supported_in_api !== true || row.visibility === "hide"
    || typeof row.display_name !== "string" || !row.display_name.trim()
    || !Array.isArray(row.supported_reasoning_levels) || row.supported_reasoning_levels.length > 16
    || !row.supported_reasoning_levels.every(level => {
      const obj = asRecord(level);
      return obj !== undefined && typeof obj.effort === "string" && obj.effort.length > 0 && obj.effort.length <= 32
        && typeof obj.description === "string";
    })
  ) return false;
  if ([row.context_window, row.max_context_window].some(v => v !== undefined && v !== null && !isPositiveInt(v))) return false;
  try {
    const serialized = JSON.stringify(row);
    if (Buffer.byteLength(serialized, "utf8") > DISCOVERED_NATIVE_MAX_ROW_BYTES) return false;
    return !containsLoneSurrogate(JSON.parse(serialized));
  } catch {
    return false;
  }
}

function parseDiscoveredNativesFile(file: OcxLegacyReadFile, root: Record<string, unknown>, nowUnixMs: number): OcxLegacyParsedFile {
  if (!Array.isArray(root.models)) return { rows: [], rejected: [{ path: file.path, reason: "missing models array" }] };
  const rejected: OcxLegacyImportRejection[] = [];
  const valid = new Map<string, { slug: string; row: Record<string, unknown>; firstSeenAt: number; lastSeenAt: number; clientVersion: string }>();
  for (const candidate of root.models) {
    const entry = asRecord(candidate);
    const row = asRecord(entry?.row);
    if (
      !entry || !row || typeof entry.slug !== "string" || !validDiscoveredNativeRow(row) || entry.slug !== row.slug
      || !isValidEpochMs(entry.firstSeenAt) || !isValidEpochMs(entry.lastSeenAt)
      || entry.lastSeenAt < entry.firstSeenAt || entry.lastSeenAt > nowUnixMs
      || typeof entry.clientVersion !== "string" || entry.clientVersion.length > 64
    ) {
      rejected.push({ path: file.path, entryKey: typeof entry?.slug === "string" ? entry.slug : undefined, reason: "invalid discovered native entry" });
      continue;
    }
    if (entry.lastSeenAt < nowUnixMs - DISCOVERED_NATIVE_RETENTION_MS) continue;
    const prev = valid.get(entry.slug);
    if (!prev || entry.lastSeenAt >= prev.lastSeenAt) {
      valid.set(entry.slug, { slug: entry.slug, row, firstSeenAt: entry.firstSeenAt, lastSeenAt: entry.lastSeenAt, clientVersion: entry.clientVersion });
    }
  }
  const sorted = [...valid.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.slug.localeCompare(b.slug));
  for (const overflow of sorted.slice(DISCOVERED_NATIVE_MAX_ROWS)) {
    rejected.push({ path: file.path, entryKey: overflow.slug, reason: "exceeds discovered-native max rows" });
  }
  const cleanModels = sorted.slice(0, DISCOVERED_NATIVE_MAX_ROWS);
  if (cleanModels.length === 0) return { rows: [], rejected };
  const content = { version: 1, models: cleanModels };
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > DISCOVERED_NATIVE_MAX_FILE_BYTES) {
    return { rows: [], rejected: [...rejected, { path: file.path, reason: "discovered-native payload exceeds size limit" }] };
  }
  const maxSeenAt = cleanModels.reduce((max, item) => Math.max(max, item.lastSeenAt), 0);
  return {
    rows: [{ target: "cache_doc", namespace: "codex-discovered-models", docKey: "discovered-natives", content, expiresAtMs: maxSeenAt + DISCOVERED_NATIVE_RETENTION_MS, updatedAtMs: maxSeenAt }],
    rejected,
  };
}

function keepableLiveModelIds(rawIds: readonly unknown[]): string[] {
  const usable = [...new Set(rawIds.filter((v): v is string =>
    typeof v === "string" && v.length > 0 && v.length <= LIVE_MODEL_MAX_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(v)))];
  const owners = new Map<string, number>();
  for (const id of usable) {
    const encoded = encodeRoutedModelId(id);
    owners.set(encoded, (owners.get(encoded) ?? 0) + 1);
  }
  return usable
    .filter(id => (id.includes("/") || id.includes("--")) && owners.get(encodeRoutedModelId(id)) === 1)
    .sort()
    .slice(0, LIVE_MODEL_MAX_IDS);
}

function parseLiveModelIdsFile(file: OcxLegacyReadFile, root: Record<string, unknown>): OcxLegacyParsedFile {
  if (!Array.isArray(root.providers)) return { rows: [], rejected: [{ path: file.path, reason: "missing providers array" }] };
  const rejected: OcxLegacyImportRejection[] = [];
  const cleanProviders: Array<{ name: string; destination: string; ids: string[] }> = [];
  const seenNames = new Set<string>();
  for (const candidate of root.providers) {
    const row = asRecord(candidate);
    if (
      cleanProviders.length >= LIVE_MODEL_MAX_PROVIDERS
      || !row || typeof row.name !== "string" || row.name.length === 0 || seenNames.has(row.name)
      || typeof row.destination !== "string" || row.destination.length === 0
      || !Array.isArray(row.ids)
    ) {
      rejected.push({ path: file.path, entryKey: typeof row?.name === "string" ? row.name : undefined, reason: "invalid live-model-ids provider entry" });
      continue;
    }
    const kept = keepableLiveModelIds(row.ids);
    if (kept.length !== row.ids.length) {
      rejected.push({ path: file.path, entryKey: row.name, reason: "dropped invalid or ambiguous live model ids" });
    }
    if (kept.length === 0) continue;
    seenNames.add(row.name);
    cleanProviders.push({ name: row.name, destination: row.destination, ids: kept });
  }
  if (cleanProviders.length === 0) return { rows: [], rejected };
  return {
    rows: [{ target: "cache_doc", namespace: "codex-discovered-models", docKey: "live-model-ids", content: { version: 1, providers: cleanProviders }, expiresAtMs: null, updatedAtMs: file.mtimeMs }],
    rejected,
  };
}

function parseCodexDiscoveredLegacyFile(file: OcxLegacyReadFile, nowUnixMs: number): OcxLegacyParsedFile {
  const parsed = parseJsonObject(file);
  if (!parsed.ok) return parsed.result;
  if (parsed.root.version !== 1) return { rows: [], rejected: [{ path: file.path, reason: "unsupported codex discovered store version" }] };
  return file.name === "discovered-native-models.json"
    ? parseDiscoveredNativesFile(file, parsed.root, nowUnixMs)
    : parseLiveModelIdsFile(file, parsed.root);
}

export const LEGACY_CACHE_IMPORTERS: Readonly<Record<OcxCacheStoreId, OcxLegacyStoreImporter>> = Object.freeze({
  "price-catalog": {
    store: "price-catalog",
    target: "cache_doc",
    resolveFiles: homeDir => [join(homeDir, "price-catalog-cache.json")],
    parseFile: parsePriceCatalogLegacyFile,
  },
  "reasoning-metadata": {
    store: "reasoning-metadata",
    target: "cache_doc",
    resolveFiles: homeDir => [join(homeDir, "reasoning-metadata-cache.json"), join(homeDir, "reasoning-support-cache.json")],
    parseFile: parseReasoningLegacyFile,
  },
  "azure-model-metadata": {
    store: "azure-model-metadata",
    target: "cache_doc",
    resolveFiles: homeDir => [join(homeDir, "azure-model-metadata-cache.json")],
    parseFile: file => parseAzureMetadataLegacyFile(file),
  },
  "kiro-model-catalog": {
    store: "kiro-model-catalog",
    target: "cache_doc",
    resolveFiles: homeDir => listPrefixedJsonFiles(homeDir, "kiro-models-"),
    parseFile: parseKiroCatalogLegacyFile,
  },
  "antigravity-wire-snapshot": {
    store: "antigravity-wire-snapshot",
    target: "cache_doc",
    resolveFiles: homeDir => listPrefixedJsonFiles(homeDir, "antigravity-wire-"),
    parseFile: file => parseAntigravityWireLegacyFile(file),
  },
  "codex-discovered-models": {
    store: "codex-discovered-models",
    target: "cache_doc",
    resolveFiles: homeDir => [join(homeDir, "discovered-native-models.json"), join(homeDir, "live-model-ids.json")],
    parseFile: parseCodexDiscoveredLegacyFile,
  },
});
