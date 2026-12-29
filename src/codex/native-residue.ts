import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  readSync,
  statSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { sameFileIdentity } from "../lib/file-identity";
import { basename, dirname, join, resolve } from "node:path";

import { Database } from "bun:sqlite";

import { getConfigDir } from "../config";
import { catalogHasRoutedEntries, parseCatalogJson } from "./catalog/parsing";
import { hasOcxRoutedAuthorship } from "./catalog/ownership";
import { journalIsBlank } from "./journal-file";
import { codexHistoryBackupId, legacyCodexHistoryBackupId, validateCodexHistoryBackupManifest } from "./history-manifest";
import {
  hasInjectedCodexRouting,
  OCX_SECTION_MARKER,
  providerTableString,
  rootTomlString,
} from "./injected-marker";
import {
  CODEX_CONFIG_PATH,
  CODEX_MODELS_CACHE_PATH,
  CODEX_PROFILE_PATH,
  DEFAULT_CATALOG_PATH,
  getCodexHome,
  readRootTomlString,
  resolveCodexCatalogPath,
  resolveCodexStateDbPath,
} from "./paths";

export type NativeResidueSurface =
  | "config"
  | "profile"
  | "catalog"
  | "models-cache"
  | "journal"
  | "partial-write"
  | "history"
  | "history-backup";

export type NativeRoutedResidueResult =
  | { kind: "clean" }
  | { kind: "residue"; surface: NativeResidueSurface; path: string }
  | { kind: "indeterminate"; surface: NativeResidueSurface; path: string; reason: string };

type ReadResult =
  | { kind: "absent" }
  | { kind: "content"; content: string; path: string }
  | { kind: "indeterminate"; reason: string };

type PathResult =
  | { kind: "absent" }
  | { kind: "path"; path: string; stat: BigIntStats }
  | { kind: "indeterminate"; reason: string };

type CatalogTarget = {
  path: string;
  configured: boolean;
};

type ConfigObservation = {
  classification: NativeRoutedResidueResult;
  catalogTargets: CatalogTarget[];
};

type RolloutReference = {
  id: string;
  path: string;
};

const CONFIG_FILE_NAME = basename(CODEX_CONFIG_PATH);
const PROFILE_FILE_NAME = basename(CODEX_PROFILE_PATH);
const CATALOG_FILE_NAME = basename(DEFAULT_CATALOG_PATH);
const MODELS_CACHE_FILE_NAME = basename(CODEX_MODELS_CACHE_PATH);
const JOURNAL_FILE_NAME = "opencodex-journal.json";
const MAX_ROLLOUT_INSPECTION_BYTES = 64 * 1024 * 1024;
const ROLLOUT_READ_CHUNK_BYTES = 64 * 1024;
// Bound one observation across every referenced rollout, not just each file.
const MAX_TOTAL_ROLLOUT_INSPECTION_BYTES = 64 * 1024 * 1024;
type RolloutInspectionBudget = { remainingBytes: number };

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function milliseconds(ns: bigint): number {
  return Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;
}

function sameStat(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return sameFileIdentity(left, right)
    && Number(left.size) === Number(right.size)
    && milliseconds(left.mtimeNs) === milliseconds(right.mtimeNs);
}

function resolveRegularFile(path: string): PathResult {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "absent" };
    return { kind: "indeterminate", reason: errorReason(error) };
  }

  let target = path;
  if (entry.isSymbolicLink()) {
    try {
      target = realpathSync.native(path);
    } catch (error) {
      return { kind: "indeterminate", reason: `unresolvable symlink: ${errorReason(error)}` };
    }
  }

  try {
    const before = statSync(target, { bigint: true });
    if (!before.isFile()) {
      return { kind: "indeterminate", reason: "surface is not a regular file" };
    }
    return { kind: "path", path: target, stat: before };
  } catch (error) {
    return { kind: "indeterminate", reason: errorReason(error) };
  }
}

function readRegularFile(path: string): ReadResult {
  const resolved = resolveRegularFile(path);
  if (resolved.kind !== "path") return resolved;
  // Root can read a chmod(000) file on Linux, which made the residue verdict
  // depend on who ran the suite. No read bit means the configured surface is
  // operationally unreadable to an ordinary Codex process and must remain
  // indeterminate even when the inspector itself has elevated privileges.
  if (process.platform !== "win32" && (Number(resolved.stat.mode) & 0o444) === 0) {
    return { kind: "indeterminate", reason: "EACCES: surface has no read permission bits" };
  }
  try {
    const content = readFileSync(resolved.path, "utf8");
    const after = statSync(resolved.path, { bigint: true });
    if (!sameStat(resolved.stat, after)) {
      return { kind: "indeterminate", reason: "surface changed while it was being observed" };
    }
    return { kind: "content", content, path: resolved.path };
  } catch (error) {
    return { kind: "indeterminate", reason: errorReason(error) };
  }
}

function indeterminate(
  surface: NativeResidueSurface,
  path: string,
  reason: string,
): NativeRoutedResidueResult {
  return { kind: "indeterminate", surface, path, reason };
}

function rolloutSessionMetaPayload(
  line: string,
): { kind: "payload"; payload: Record<string, unknown> | null } | { kind: "malformed"; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return { kind: "malformed", reason: `malformed rollout JSONL: ${errorReason(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "malformed", reason: "rollout JSONL record is not an object" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.type !== "session_meta") return { kind: "payload", payload: null };
  if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
    return { kind: "malformed", reason: "session_meta payload has an unknown shape" };
  }
  return { kind: "payload", payload: record.payload as Record<string, unknown> };
}

function consumeRolloutLines(
  surface: "history" | "history-backup",
  path: string,
  partial: string,
  first: Record<string, unknown> | undefined,
  latest: Record<string, unknown> | undefined,
): NativeRoutedResidueResult | { kind: "continue"; partial: string; first: Record<string, unknown> | undefined; latest: Record<string, unknown> | undefined } {
  let rest = partial;
  let newline = rest.indexOf("\n");
  while (newline !== -1) {
    const line = rest.slice(0, newline);
    rest = rest.slice(newline + 1);
    if (line.trim()) {
      const payload = rolloutSessionMetaPayload(line);
      if (payload.kind === "malformed") {
        return indeterminate(surface, path, payload.reason);
      }
      if (payload.payload !== null) {
        first ??= payload.payload;
        latest = payload.payload;
      }
    }
    newline = rest.indexOf("\n");
  }
  return { kind: "continue", partial: rest, first, latest };
}

function classifyToml(
  surface: "config" | "profile",
  path: string,
  classify: (content: string) => "clean" | "residue" | "indeterminate",
): NativeRoutedResidueResult {
  const read = readRegularFile(path);
  if (read.kind === "absent") return { kind: "clean" };
  if (read.kind === "indeterminate") return indeterminate(surface, path, read.reason);
  try {
    Bun.TOML.parse(read.content);
  } catch (error) {
    return indeterminate(surface, path, `malformed TOML: ${errorReason(error)}`);
  }
  const result = classify(read.content);
  if (result === "residue") return { kind: "residue", surface, path: read.path };
  if (result === "indeterminate") {
    return indeterminate(surface, read.path, "OpenCodex-shaped TOML does not match a complete routed grammar");
  }
  return { kind: "clean" };
}

function catalogPathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function catalogTargets(
  configPath: string,
  configuredPaths: readonly string[] = [],
): CatalogTarget[] {
  const targets = new Map<string, CatalogTarget>();
  const add = (path: string, configured: boolean) => {
    const key = catalogPathKey(path);
    const existing = targets.get(key);
    targets.set(key, { path: resolve(path), configured: configured || existing?.configured === true });
  };
  for (const configuredPath of configuredPaths) {
    add(resolveCodexCatalogPath(configPath, configuredPath), true);
  }
  add(join(dirname(configPath), CATALOG_FILE_NAME), false);
  return [...targets.values()];
}

function inspectConfig(path: string): ConfigObservation {
  const read = readRegularFile(path);
  if (read.kind === "absent") {
    return { classification: { kind: "clean" }, catalogTargets: catalogTargets(path) };
  }
  if (read.kind === "indeterminate") {
    return {
      classification: indeterminate("config", path, read.reason),
      catalogTargets: catalogTargets(path),
    };
  }

  const productionConfiguredPath = readRootTomlString(read.content, "model_catalog_json");
  const productionConfiguredPaths = productionConfiguredPath === null
    ? []
    : [productionConfiguredPath];
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(read.content.replace(/^\uFEFF/, ""));
  } catch (error) {
    return {
      classification: indeterminate("config", read.path, `malformed TOML: ${errorReason(error)}`),
      catalogTargets: catalogTargets(path, productionConfiguredPaths),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      classification: indeterminate("config", read.path, "TOML root is not a table"),
      catalogTargets: catalogTargets(path, productionConfiguredPaths),
    };
  }

  const document = parsed as Record<string, unknown>;
  let targets: CatalogTarget[];
  if (!Object.hasOwn(document, "model_catalog_json")) {
    targets = catalogTargets(path, productionConfiguredPaths);
  } else if (typeof document.model_catalog_json !== "string" || !document.model_catalog_json.trim()) {
    return {
      classification: indeterminate("config", read.path, "model_catalog_json must be one non-empty string"),
      catalogTargets: catalogTargets(path, productionConfiguredPaths),
    };
  } else {
    try {
      targets = catalogTargets(path, [
        ...productionConfiguredPaths,
        document.model_catalog_json,
      ]);
    } catch (error) {
      return {
        classification: indeterminate("config", read.path, `model_catalog_json cannot be resolved: ${errorReason(error)}`),
        catalogTargets: catalogTargets(path, productionConfiguredPaths),
      };
    }
  }

  let classification: NativeRoutedResidueResult = { kind: "clean" };
  if (hasInjectedCodexRouting(read.content)) {
    classification = { kind: "residue", surface: "config", path: read.path };
  } else {
    const hasMarker = read.content.includes(OCX_SECTION_MARKER);
    const provider = rootTomlString(read.content, "model_provider");
    const providerBaseUrl = providerTableString(read.content, "opencodex", "base_url");
    if (hasMarker || provider === "opencodex" || providerBaseUrl !== null) {
      classification = indeterminate(
        "config",
        read.path,
        "OpenCodex-shaped TOML does not match a complete routed grammar",
      );
    }
  }
  return { classification, catalogTargets: targets };
}

function classifyProfile(path: string): NativeRoutedResidueResult {
  return classifyToml("profile", path, content => {
    const generatedFallback = content.startsWith("# OpenCodex proxy fallback config (Design B)")
      && rootTomlString(content, "openai_base_url") !== null;
    const generatedNamedProfile = content.startsWith("# OpenCodex proxy profile — use with:")
      && hasInjectedCodexRouting(content);
    if (generatedFallback || generatedNamedProfile) return "residue";
    return "indeterminate";
  });
}

function isOcxRoutedCatalogEntry(entry: Record<string, unknown>): boolean {
  return hasOcxRoutedAuthorship(entry);
}

function classifyCatalogLike(
  surface: "catalog" | "models-cache",
  path: string,
  configured = false,
): NativeRoutedResidueResult {
  const read = readRegularFile(path);
  if (read.kind === "absent") {
    return configured
      ? indeterminate(surface, path, "configured catalog target is absent")
      : { kind: "clean" };
  }
  if (read.kind === "indeterminate") return indeterminate(surface, path, read.reason);
  const catalog = parseCatalogJson(read.content);
  if (!catalog) return indeterminate(surface, path, "malformed catalog JSON");
  if ((catalog.models ?? []).some(isOcxRoutedCatalogEntry)) {
    return { kind: "residue", surface, path: read.path };
  }
  if (catalogHasRoutedEntries(catalog)) {
    return indeterminate(surface, read.path, "routed catalog rows lack the OpenCodex authorship signature");
  }
  return { kind: "clean" };
}

function isJournal(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const journal = value as Record<string, unknown>;
  return journal.version === 1
    && typeof journal.originalConfig === "string"
    && (journal.originalProfile === null || typeof journal.originalProfile === "string")
    && typeof journal.pid === "number"
    && Number.isInteger(journal.pid)
    && typeof journal.timestamp === "string";
}

function classifyJournal(path: string): NativeRoutedResidueResult {
  const read = readRegularFile(path);
  if (read.kind === "absent") return { kind: "clean" };
  if (read.kind === "indeterminate") return indeterminate("journal", path, read.reason);
  if (journalIsBlank(path)) return { kind: "clean" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch (error) {
    return indeterminate("journal", read.path, `malformed journal JSON: ${errorReason(error)}`);
  }
  return isJournal(parsed)
    ? { kind: "residue", surface: "journal", path: read.path }
    : indeterminate("journal", read.path, "journal JSON has an unknown or partial shape");
}

function classifyPartialWrites(targetPaths: string[]): NativeRoutedResidueResult {
  const targetsByParent = new Map<string, { path: string; names: Set<string> }>();
  const addTarget = (path: string) => {
    const parent = dirname(path);
    const key = catalogPathKey(parent);
    const observed = targetsByParent.get(key) ?? { path: parent, names: new Set<string>() };
    observed.names.add(basename(path));
    targetsByParent.set(key, observed);
  };
  for (const path of targetPaths) {
    addTarget(path);
    const resolved = resolveRegularFile(path);
    if (resolved.kind === "path") addTarget(resolved.path);
  }

  for (const target of targetsByParent.values()) {
    let names: string[];
    try {
      names = readdirSync(target.path);
    } catch (error) {
      return indeterminate("partial-write", target.path, errorReason(error));
    }
    for (const name of names) {
      const match = /^(.*)\.ocx\.\d+\.\d+\.tmp$/.exec(name);
      if (match?.[1] && target.names.has(match[1])) {
        return indeterminate("partial-write", join(target.path, name), "OpenCodex atomic-write artifact is still present");
      }
    }
  }
  return { kind: "clean" };
}

function classifyReferencedRollout(
  surface: "history" | "history-backup",
  reference: RolloutReference,
  budget: RolloutInspectionBudget,
): NativeRoutedResidueResult {
  const resolved = resolveRegularFile(reference.path);
  if (resolved.kind === "absent") {
    return indeterminate(surface, reference.path, "referenced rollout is absent");
  }
  if (resolved.kind === "indeterminate") return indeterminate(surface, reference.path, resolved.reason);

  let handle: number;
  try {
    handle = openSync(resolved.path, "r");
  } catch (error) {
    return indeterminate(surface, resolved.path, `unreadable rollout: ${errorReason(error)}`);
  }

  let first: Record<string, unknown> | undefined;
  let latest: Record<string, unknown> | undefined;
  let partial = "";
  let totalRead = 0;
  try {
    const opened = fstatSync(handle);
    if (opened.size > MAX_ROLLOUT_INSPECTION_BYTES) {
      return indeterminate(
        surface,
        resolved.path,
        `referenced rollout exceeds the ${MAX_ROLLOUT_INSPECTION_BYTES} byte inspection limit`,
      );
    }
    if (opened.size > budget.remainingBytes) {
      return indeterminate(
        surface,
        resolved.path,
        `referenced rollouts exceed the ${MAX_TOTAL_ROLLOUT_INSPECTION_BYTES} byte aggregate inspection limit`,
      );
    }
    budget.remainingBytes -= opened.size;
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const buffer = Buffer.allocUnsafe(ROLLOUT_READ_CHUNK_BYTES);
    while (totalRead < opened.size) {
      const remaining = Math.min(buffer.length, opened.size - totalRead);
      const count = readSync(handle, buffer, 0, remaining, totalRead);
      if (count === 0) {
        return indeterminate(surface, resolved.path, "rollout read ended before the observed size");
      }
      if (count < 0) {
        return indeterminate(surface, resolved.path, "rollout read ended before the observed size");
      }
      totalRead += count;
      partial += decoder.decode(buffer.subarray(0, count), { stream: true });
      const consumed = consumeRolloutLines(surface, resolved.path, partial, first, latest);
      if (consumed.kind !== "continue") return consumed;
      partial = consumed.partial;
      first = consumed.first;
      latest = consumed.latest;
    }
    partial += decoder.decode();
    const consumed = consumeRolloutLines(surface, resolved.path, partial, first, latest);
    if (consumed.kind !== "continue") return consumed;
    partial = consumed.partial;
    first = consumed.first;
    latest = consumed.latest;
    if (partial.trim()) {
      const payload = rolloutSessionMetaPayload(partial);
      if (payload.kind === "malformed") {
        return indeterminate(surface, resolved.path, payload.reason);
      }
      if (payload.payload !== null) {
        first ??= payload.payload;
        latest = payload.payload;
      }
    }
    const after = fstatSync(handle, { bigint: true });
    if (!sameStat(resolved.stat, after)) {
      return indeterminate(surface, resolved.path, "rollout changed while it was being observed");
    }
    const pathAfter = statSync(resolved.path, { bigint: true });
    if (!sameStat(resolved.stat, pathAfter)) {
      return indeterminate(surface, resolved.path, "rollout pathname was replaced while it was being observed");
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return indeterminate(surface, resolved.path, "referenced rollout is absent");
    }
    return indeterminate(surface, resolved.path, `unreadable rollout: ${errorReason(error)}`);
  } finally {
    try {
      closeSync(handle);
    } catch {
      // Closing an already-closed descriptor cannot affect the classification.
    }
  }

  if (!first || !latest) {
    return indeterminate(surface, resolved.path, "referenced rollout has no session_meta metadata");
  }
  let hasOpenCodexProvider = false;
  for (const [position, payload] of [["first", first], ["latest", latest]] as const) {
    if (payload.id !== reference.id) {
      return indeterminate(surface, resolved.path, `${position} session_meta does not identify the referenced thread`);
    }
    if (typeof payload.model_provider !== "string" || !payload.model_provider) {
      return indeterminate(surface, resolved.path, `${position} session_meta has no provider metadata`);
    }
    hasOpenCodexProvider = hasOpenCodexProvider || payload.model_provider === "opencodex";
  }
  return hasOpenCodexProvider
    ? { kind: "residue", surface, path: resolved.path }
    : { kind: "clean" };
}

function classifyReferencedRollouts(
  surface: "history" | "history-backup",
  references: RolloutReference[],
  budget: RolloutInspectionBudget,
): NativeRoutedResidueResult {
  for (const reference of references) {
    const result = classifyReferencedRollout(surface, reference, budget);
    if (result.kind !== "clean") return result;
  }
  return { kind: "clean" };
}

function classifyHistoryDatabase(path: string, budget: RolloutInspectionBudget): NativeRoutedResidueResult {
  const resolved = resolveRegularFile(path);
  if (resolved.kind === "absent") {
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = resolveRegularFile(`${path}${suffix}`);
      if (sidecar.kind !== "absent") {
        const reason = sidecar.kind === "indeterminate"
          ? sidecar.reason
          : "SQLite sidecar exists without its history database";
        return indeterminate("history", `${path}${suffix}`, reason);
      }
    }
    return { kind: "clean" };
  }
  if (resolved.kind === "indeterminate") return indeterminate("history", path, resolved.reason);
  let database: Database | undefined;
  try {
    database = new Database(resolved.path, { readonly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database.query<{ id: string; rollout_path: string; model_provider: string }, []>(`
      SELECT id, rollout_path, model_provider
      FROM threads
    `).all();
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id || typeof row.rollout_path !== "string" || !row.rollout_path) {
        return indeterminate("history", resolved.path, "history row has an unknown rollout reference");
      }
      if (typeof row.model_provider !== "string" || !row.model_provider) {
        return indeterminate("history", resolved.path, "history row has no provider metadata");
      }
    }
    // A bare opencodex row is not proof that OpenCodex owns a reversible transition: it may
    // belong to any routed provider and has no native target without the backup manifest.
    // Keep detecting interrupted metadata on native rows, but let the manifest classifier
    // below be the authority for provenance-backed routed rows.
    const rollouts = classifyReferencedRollouts(
      "history",
      rows
        .filter(row => row.model_provider !== "opencodex")
        .map(row => ({ id: row.id, path: row.rollout_path })),
      budget,
    );
    if (rollouts.kind !== "clean") return rollouts;
    const after = statSync(resolved.path, { bigint: true });
    if (!sameStat(resolved.stat, after)) {
      return indeterminate("history", resolved.path, "history database changed while it was being observed");
    }
    return { kind: "clean" };
  } catch (error) {
    return indeterminate("history", resolved.path, `unreadable history database: ${errorReason(error)}`);
  } finally {
    try { database?.close(); } catch { /* the observation already failed closed */ }
  }
}

function historyBackupPath(stateDatabasePath: string): string {
  const canonical = join(getConfigDir(), `codex-history-backup-${codexHistoryBackupId(stateDatabasePath)}.json`);
  if (existsSync(canonical)) return canonical;
  // A database path spelled with the Win32 extended-length prefix hashed to a different
  // manifest name before #4442; that manifest still shadows the database (and a canonical
  // file always wins over it, with the legacy one left in place).
  const legacy = join(getConfigDir(), `codex-history-backup-${legacyCodexHistoryBackupId(stateDatabasePath)}.json`);
  return legacy !== canonical && existsSync(legacy) ? legacy : canonical;
}

function classifyHistoryBackup(path: string, stateDatabasePath: string, budget: RolloutInspectionBudget): NativeRoutedResidueResult {
  const read = readRegularFile(path);
  if (read.kind === "absent") return { kind: "clean" };
  if (read.kind === "indeterminate") return indeterminate("history-backup", path, read.reason);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch (error) {
    return indeterminate("history-backup", read.path, `malformed history backup JSON: ${errorReason(error)}`);
  }
  const validated = validateCodexHistoryBackupManifest(parsed, stateDatabasePath);
  if (!validated.ok && validated.reason === "foreign-database") {
    return indeterminate("history-backup", read.path, "history backup names a different state database");
  }
  if (!validated.ok) {
    return indeterminate(
      "history-backup",
      read.path,
      validated.scope === "entry-shape"
        ? "history backup entry has an unknown shape"
        : validated.scope === "entry-provenance"
          ? "history backup entry has invalid provenance metadata"
          : "history backup has an unknown shape",
    );
  }
  const entries = Object.entries(validated.manifest.entries);
  const references: RolloutReference[] = [];
  for (const entry of Object.values(validated.manifest.entries)) {
    references.push({ id: entry.id, path: entry.rolloutPath });
  }
  const rollouts = classifyReferencedRollouts("history-backup", references, budget);
  if (rollouts.kind !== "clean") return rollouts;
  return entries.length > 0
    ? { kind: "residue", surface: "history-backup", path: read.path }
    : { kind: "clean" };
}

/** Read-only, fail-closed observation of every OpenCodex-routed Codex surface. */
export function classifyNativeRoutedResidue(): NativeRoutedResidueResult {
  let codexHome: string;
  try {
    codexHome = getCodexHome();
  } catch (error) {
    const unresolved = process.env.CODEX_HOME?.trim() || "CODEX_HOME";
    return indeterminate("partial-write", unresolved, `CODEX_HOME cannot be resolved: ${errorReason(error)}`);
  }

  const configPath = join(codexHome, CONFIG_FILE_NAME);
  let stateDatabasePath: string;
  try {
    stateDatabasePath = resolveCodexStateDbPath({ codexHome });
  } catch (error) {
    // Residue classification is a total, read-only safety boundary. An
    // indeterminate SQLite authority must refuse coordination without escaping
    // as an exception or falling through to a different state database.
    return indeterminate(
      "config",
      configPath,
      `SQLite home cannot be resolved: ${errorReason(error)}`,
    );
  }
  const profilePath = join(codexHome, PROFILE_FILE_NAME);
  const modelsCachePath = join(codexHome, MODELS_CACHE_FILE_NAME);
  const journalPath = join(codexHome, JOURNAL_FILE_NAME);
  const config = inspectConfig(configPath);
  const atomicWriteTargets = [
    configPath,
    profilePath,
    modelsCachePath,
    journalPath,
    ...config.catalogTargets.map(target => target.path),
  ];
  const budget = { remainingBytes: MAX_TOTAL_ROLLOUT_INSPECTION_BYTES };
  const classifiers = [
    () => classifyPartialWrites(atomicWriteTargets),
    () => config.classification,
    () => classifyProfile(profilePath),
    ...config.catalogTargets.map(target => () => classifyCatalogLike("catalog", target.path, target.configured)),
    () => classifyCatalogLike("models-cache", modelsCachePath),
    () => classifyJournal(journalPath),
    () => classifyHistoryDatabase(stateDatabasePath, budget),
    () => classifyHistoryBackup(historyBackupPath(stateDatabasePath), stateDatabasePath, budget),
  ];
  let firstResidue: NativeRoutedResidueResult = { kind: "clean" };
  for (const classify of classifiers) {
    const result = classify();
    if (result.kind === "indeterminate") return result;
    if (result.kind === "residue" && firstResidue.kind === "clean") firstResidue = result;
  }
  return firstResidue;
}
