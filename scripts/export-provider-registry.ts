import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { adapterDefinitions } from "../src/adapters/registry";
import { isCanonicalOpenRouterTarget } from "../src/providers/openrouter-routing-contract";
import {
  PROVIDER_REGISTRY,
  PROVIDER_REGISTRY_SHA256,
  providerRegistryFastWireError,
  type ProviderRegistryEntry,
} from "../src/providers/registry";
import { loadProviderRegistry, SUPPORTED_ADAPTERS } from "../src/providers/registry/load";
import { REGISTRY_FIELD_MODEL_ID_ROLES } from "../src/providers/registry/model-ids";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REGISTRY_REL = "data/providers/registry.v1.json";
const SCHEMA_REL = "data/providers/registry.schema.json";
const CAPABILITY_MAP_REL = "data/providers/capability-map.json";
const GUARD_KEY = "modelServiceTierCapabilityBaseUrlGuard";
const CANONICAL_GUARD_RULE = "openrouter-canonical";
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const META_KEYS = new Set(["requires", "evidence", "metadata"]);

export interface ProviderRegistryRowJson {
  id: string;
  requires: string[];
  evidence: string[];
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProviderRegistryDocumentJson {
  schemaVersion: 1;
  providers: ProviderRegistryRowJson[];
}

export interface RegistryParityOptions {
  rawRegistryText: string;
  rawSchemaText: string;
  rawCapabilityMapText: string;
  packageJsonText: string;
  liveEntries: readonly ProviderRegistryEntry[];
  expectedSha256?: string;
}

export interface RegistryParityResult {
  ok: boolean;
  sha256: string;
  canonicalSha256: string;
  providerCount: number;
  errors: string[];
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function sha256LfHex(text: string): string {
  return createHash("sha256").update(normalizeLf(text), "utf8").digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = cloneJsonValue(v);
    }
    return out;
  }
  return value;
}

function ownCapability(capabilityMap: Readonly<Record<string, unknown>>, key: string): string | undefined {
  if (!Object.hasOwn(capabilityMap, key)) return undefined;
  const value = capabilityMap[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function serializeRegistryEntry(
  entry: ProviderRegistryEntry,
  capabilityMap: Readonly<Record<string, string>>,
  meta: { evidence: readonly string[]; metadata?: Record<string, unknown> },
): ProviderRegistryRowJson {
  const row: Record<string, unknown> = {};
  const requires: string[] = [];
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined) continue;
    const capability = ownCapability(capabilityMap, key);
    if (!capability) {
      throw new Error(`Missing capability mapping for ${entry.id}.${key}`);
    }
    if (key === GUARD_KEY) {
      if (value !== isCanonicalOpenRouterTarget) {
        throw new Error(`Unsupported baseUrl guard function on ${entry.id}`);
      }
      row[key] = CANONICAL_GUARD_RULE;
    } else if (typeof value === "function") {
      throw new Error(`Non-serializable function field ${entry.id}.${key}`);
    } else {
      row[key] = cloneJsonValue(value);
    }
    requires.push(capability);
  }
  row.requires = requires;
  row.evidence = [...meta.evidence];
  if (meta.metadata !== undefined) {
    row.metadata = cloneJsonValue(meta.metadata) as Record<string, unknown>;
  }
  return row as ProviderRegistryRowJson;
}

export function buildRegistryExportDocument(
  liveEntries: readonly ProviderRegistryEntry[],
  sourceDoc: { providers?: readonly Record<string, unknown>[] },
  capabilityMap: Readonly<Record<string, string>>,
): ProviderRegistryDocumentJson {
  const metaById = new Map<string, { evidence: string[]; metadata?: Record<string, unknown> }>();
  for (const row of sourceDoc.providers ?? []) {
    if (typeof row?.id !== "string") continue;
    const evidence = Array.isArray(row.evidence)
      ? row.evidence.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    const metadata = isPlainRecord(row.metadata) ? row.metadata : undefined;
    metaById.set(row.id, { evidence, metadata });
  }
  const providers = liveEntries.map(entry => {
    const meta = metaById.get(entry.id) ?? { evidence: [] };
    return serializeRegistryEntry(entry, capabilityMap, meta);
  });
  return { schemaVersion: 1, providers };
}

function formatProviderRow(row: ProviderRegistryRowJson): string {
  const lines: string[] = ["    {"];
  let current = "      ";
  const entries = Object.entries(row);
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    const suffix = i < entries.length - 1 ? "," : "";
    const pair = `${JSON.stringify(key)}: ${JSON.stringify(value)}${suffix}`;
    if (current.length > 6 && current.length + 1 + pair.length > 160) {
      lines.push(current);
      current = `      ${pair}`;
    } else if (current.length === 6) {
      current += pair;
    } else {
      current += ` ${pair}`;
    }
  }
  if (current.trim().length > 0) lines.push(current);
  lines.push("    }");
  return lines.join("\n");
}

export function formatRegistryDocument(doc: ProviderRegistryDocumentJson): string {
  const rows = doc.providers.map(formatProviderRow).join(",\n");
  return `{\n  "schemaVersion": ${doc.schemaVersion},\n  "providers": [\n${rows}\n  ]\n}\n`;
}

function canonicalPayloadDigest(doc: unknown): string {
  return createHash("sha256").update(JSON.stringify(doc), "utf8").digest("hex");
}

function validateStaticContracts(
  schema: Record<string, unknown>,
  capabilityMap: Record<string, unknown>,
  pkg: Record<string, unknown>,
  errors: string[],
): void {
  if (schema.$schema !== DRAFT_2020_12) {
    errors.push(`${SCHEMA_REL} must declare $schema ${DRAFT_2020_12}`);
  }
  const roleFields = Object.keys(REGISTRY_FIELD_MODEL_ID_ROLES).sort();
  const capFields = Object.keys(capabilityMap).sort();
  if (JSON.stringify(capFields) !== JSON.stringify(roleFields)) {
    errors.push(`${CAPABILITY_MAP_REL} keys diverge from REGISTRY_FIELD_MODEL_ID_ROLES`);
  }
  for (const field of roleFields) {
    if (ownCapability(capabilityMap, field) !== `provider.${field}`) {
      errors.push(`${CAPABILITY_MAP_REL} invalid mapping for ${field}`);
    }
  }
  const supportedIds = Object.keys(SUPPORTED_ADAPTERS).sort();
  const definedIds = adapterDefinitions().map(([id]) => id).sort();
  if (JSON.stringify(supportedIds) !== JSON.stringify(definedIds)) {
    errors.push("SUPPORTED_ADAPTERS diverges from adapterDefinitions()");
  }
  const pkgFiles = Array.isArray(pkg.files) ? pkg.files : [];
  if (!pkgFiles.some(item => item === "data/providers" || item === "data/providers/")) {
    errors.push('package.json "files" must include "data/providers"');
  }
}

function validateRowParity(
  rawRow: unknown,
  liveEntry: ProviderRegistryEntry,
  capabilityMap: Readonly<Record<string, string>>,
  index: number,
  errors: string[],
): void {
  if (!isPlainRecord(rawRow)) {
    errors.push(`provider row at index ${index} must be a JSON object`);
    return;
  }
  if (rawRow.id !== liveEntry.id) {
    errors.push(`order mismatch at index ${index}: json=${String(rawRow.id)} live=${liveEntry.id}`);
    return;
  }
  const evidence = rawRow.evidence;
  if (!Array.isArray(evidence) || evidence.length === 0 || !evidence.every(item => typeof item === "string" && item.trim().length > 0)) {
    errors.push(`${liveEntry.id}: evidence must be a non-empty string[]`);
  }
  const dataKeys = Object.keys(rawRow).filter(key => !META_KEYS.has(key));
  const expectedRequires: string[] = [];
  for (const key of dataKeys) {
    const capability = ownCapability(capabilityMap, key);
    if (!capability) {
      errors.push(`${liveEntry.id}.${key}: unmapped registry field`);
    } else {
      expectedRequires.push(capability);
    }
  }
  if (!Array.isArray(rawRow.requires) || JSON.stringify(rawRow.requires) !== JSON.stringify(expectedRequires)) {
    errors.push(`${liveEntry.id}: requires[] does not match exact deterministic field capabilities`);
  }
  let expectedRow: ProviderRegistryRowJson;
  try {
    expectedRow = serializeRegistryEntry(liveEntry, capabilityMap, {
      evidence: Array.isArray(evidence) ? evidence.filter((item): item is string => typeof item === "string") : [],
      metadata: isPlainRecord(rawRow.metadata) ? rawRow.metadata : undefined,
    });
  } catch (err) {
    errors.push(`${liveEntry.id}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const expectedDataKeys = Object.keys(expectedRow).filter(key => !META_KEYS.has(key));
  if (JSON.stringify(dataKeys) !== JSON.stringify(expectedDataKeys)) {
    errors.push(`${liveEntry.id}: field key set or order drifted from live PROVIDER_REGISTRY`);
    return;
  }
  for (const key of expectedDataKeys) {
    if (JSON.stringify(rawRow[key]) !== JSON.stringify(expectedRow[key])) {
      errors.push(`${liveEntry.id}.${key}: value drifted from live PROVIDER_REGISTRY`);
    }
  }
}

export function verifyProviderRegistryParity(options: RegistryParityOptions): RegistryParityResult {
  const errors: string[] = [];
  const raw = options.rawRegistryText;
  const sha256 = sha256LfHex(raw);

  if (raw.startsWith("\uFEFF")) errors.push(`${REGISTRY_REL} must not contain a UTF-8 BOM`);
  if (raw.includes("\r")) errors.push(`${REGISTRY_REL} must use LF line endings only`);
  if (!raw.endsWith("\n")) errors.push(`${REGISTRY_REL} must end with a trailing newline`);
  if (options.expectedSha256 !== undefined && sha256 !== options.expectedSha256) {
    errors.push(`${REGISTRY_REL} SHA-256 mismatch: expected ${options.expectedSha256}, got ${sha256}`);
  }

  let parsedDoc: unknown;
  let parsedSchema: unknown;
  let parsedCapMap: unknown;
  let parsedPkg: unknown;
  try {
    parsedDoc = JSON.parse(raw);
    parsedSchema = JSON.parse(options.rawSchemaText);
    parsedCapMap = JSON.parse(options.rawCapabilityMapText);
    parsedPkg = JSON.parse(options.packageJsonText);
  } catch (err) {
    errors.push(`JSON parse failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, sha256, canonicalSha256: "", providerCount: 0, errors };
  }

  if (!isPlainRecord(parsedSchema)) errors.push(`${SCHEMA_REL} must be a JSON object`);
  if (!isPlainRecord(parsedCapMap)) errors.push(`${CAPABILITY_MAP_REL} must be a JSON object`);
  if (!isPlainRecord(parsedPkg)) errors.push("package.json must be a JSON object");
  if (!isPlainRecord(parsedSchema) || !isPlainRecord(parsedCapMap) || !isPlainRecord(parsedPkg)) {
    return { ok: false, sha256, canonicalSha256: canonicalPayloadDigest(parsedDoc), providerCount: 0, errors };
  }

  const capabilityMap = parsedCapMap as Record<string, string>;
  validateStaticContracts(parsedSchema, parsedCapMap, parsedPkg, errors);

  if (!isPlainRecord(parsedDoc) || parsedDoc.schemaVersion !== 1 || !Array.isArray(parsedDoc.providers)) {
    errors.push(`${REGISTRY_REL} must be an object with schemaVersion: 1 and providers[]`);
    return { ok: false, sha256, canonicalSha256: canonicalPayloadDigest(parsedDoc), providerCount: 0, errors };
  }

  const rawProviders = parsedDoc.providers as Record<string, unknown>[];
  try {
    const loaded = loadProviderRegistry(parsedDoc, capabilityMap);
    if (loaded.unavailable.size > 0) {
      errors.push(`unavailable providers in shipped registry: ${[...loaded.unavailable.keys()].join(", ")}`);
    }
    for (const entry of loaded.ordered) {
      const fastWireError = providerRegistryFastWireError(entry);
      if (fastWireError) errors.push(`${entry.id}: invalid fastWire (${fastWireError})`);
    }
  } catch (err) {
    errors.push(`schema/loader validation failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const seenLower = new Set<string>();
  const rawIds: string[] = [];
  for (const row of rawProviders) {
    const id = typeof row?.id === "string" ? row.id : "";
    const lowered = id.toLowerCase();
    if (!id) {
      errors.push("provider row missing string id");
    } else if (seenLower.has(lowered)) {
      errors.push(`duplicate provider id: ${id}`);
    } else {
      seenLower.add(lowered);
    }
    rawIds.push(id);
  }

  const liveIds = options.liveEntries.map(entry => entry.id);
  const rawIdSet = new Set(rawIds);
  const liveIdSet = new Set(liveIds);
  for (const id of liveIds) {
    if (!rawIdSet.has(id)) errors.push(`missing provider id in ${REGISTRY_REL}: ${id}`);
  }
  for (const id of rawIds) {
    if (id && !liveIdSet.has(id)) errors.push(`extra provider id in ${REGISTRY_REL}: ${id}`);
  }

  if (rawProviders.length === options.liveEntries.length) {
    for (let i = 0; i < rawProviders.length; i++) {
      validateRowParity(rawProviders[i]!, options.liveEntries[i]!, capabilityMap, i, errors);
    }
  }

  return {
    ok: errors.length === 0,
    sha256,
    canonicalSha256: canonicalPayloadDigest(parsedDoc),
    providerCount: rawProviders.length,
    errors,
  };
}

export function checkProviderRegistry(repoRoot = REPO_ROOT): RegistryParityResult {
  return verifyProviderRegistryParity({
    rawRegistryText: readFileSync(join(repoRoot, REGISTRY_REL), "utf8"),
    rawSchemaText: readFileSync(join(repoRoot, SCHEMA_REL), "utf8"),
    rawCapabilityMapText: readFileSync(join(repoRoot, CAPABILITY_MAP_REL), "utf8"),
    packageJsonText: readFileSync(join(repoRoot, "package.json"), "utf8"),
    liveEntries: PROVIDER_REGISTRY,
    expectedSha256: PROVIDER_REGISTRY_SHA256,
  });
}

export function writeProviderRegistry(
  repoRoot = REPO_ROOT,
  targetPath = join(repoRoot, REGISTRY_REL),
): { wrote: boolean; sha256: string; providerCount: number } {
  const rawSchemaText = readFileSync(join(repoRoot, SCHEMA_REL), "utf8");
  const rawCapabilityMapText = readFileSync(join(repoRoot, CAPABILITY_MAP_REL), "utf8");
  const packageJsonText = readFileSync(join(repoRoot, "package.json"), "utf8");
  const capabilityMap = JSON.parse(rawCapabilityMapText) as Record<string, string>;
  const sourcePath = join(repoRoot, REGISTRY_REL);
  const sourceRaw = existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : '{"schemaVersion":1,"providers":[]}';
  const sourceDoc = JSON.parse(sourceRaw) as { providers?: Record<string, unknown>[] };

  const exportedDoc = buildRegistryExportDocument(PROVIDER_REGISTRY, sourceDoc, capabilityMap);
  const formatted = formatRegistryDocument(exportedDoc);
  const candidateCheck = verifyProviderRegistryParity({
    rawRegistryText: formatted,
    rawSchemaText,
    rawCapabilityMapText,
    packageJsonText,
    liveEntries: PROVIDER_REGISTRY,
  });
  if (!candidateCheck.ok) {
    throw new Error(`Refusing to write invalid registry:\n${candidateCheck.errors.map(e => `  - ${e}`).join("\n")}`);
  }

  if (existsSync(targetPath)) {
    const existingRaw = readFileSync(targetPath, "utf8");
    const existingCheck = verifyProviderRegistryParity({
      rawRegistryText: existingRaw,
      rawSchemaText,
      rawCapabilityMapText,
      packageJsonText,
      liveEntries: PROVIDER_REGISTRY,
    });
    if (existingCheck.ok && existingCheck.canonicalSha256 === candidateCheck.canonicalSha256) {
      return { wrote: false, sha256: existingCheck.sha256, providerCount: exportedDoc.providers.length };
    }
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tempPath, formatted, { encoding: "utf8", flag: "wx" });
  try {
    renameSync(tempPath, targetPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return { wrote: true, sha256: sha256LfHex(formatted), providerCount: exportedDoc.providers.length };
}

function parseArgs(argv: readonly string[]): { mode: "stdout" | "check" | "write"; outputPath?: string } {
  if (argv.length === 0) return { mode: "stdout" };
  if (argv.length === 1 && argv[0] === "--check") return { mode: "check" };
  if (argv.length === 1 && argv[0] === "--write") return { mode: "write" };
  if (argv.length === 3 && argv[0] === "--write" && argv[1] === "--output" && argv[2]) {
    return { mode: "write", outputPath: resolve(argv[2]) };
  }
  console.error(`unknown arguments: ${argv.join(" ")} (expected no args, --check, --write, or --write --output <path>)`);
  process.exit(1);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.mode === "check") {
    const result = checkProviderRegistry(REPO_ROOT);
    if (!result.ok) {
      for (const err of result.errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log(
      `provider registry check passed (${result.providerCount} providers, sha256=${result.sha256})`,
    );
    return;
  }
  if (parsed.mode === "write") {
    const result = writeProviderRegistry(REPO_ROOT, parsed.outputPath);
    console.log(
      `${result.wrote ? "wrote" : "up-to-date"} provider registry (${result.providerCount} providers, sha256=${result.sha256})`,
    );
    return;
  }
  const capabilityMap = JSON.parse(readFileSync(join(REPO_ROOT, CAPABILITY_MAP_REL), "utf8")) as Record<string, string>;
  const sourceDoc = JSON.parse(readFileSync(join(REPO_ROOT, REGISTRY_REL), "utf8")) as { providers?: Record<string, unknown>[] };
  const doc = buildRegistryExportDocument(PROVIDER_REGISTRY, sourceDoc, capabilityMap);
  await Bun.write(Bun.stdout, formatRegistryDocument(doc));
}

if (import.meta.main) {
  await main();
}
