import { withUnreadableEgressRestored } from "../lib/provider-egress";
import { publishCredentialSync } from "../local-credentials/generation";
import { osStoreAccounts } from "../local-credentials/references";
import { normalizeAccountAutoPauseRevisions, observeAccountAutoPauseRevisions, snapshotAutoPauseFingerprints } from "./account-auto-pause-revisions";
import { existsSync, readFileSync } from "node:fs";
import { configReasoningPinsConfigError } from "./provider-validation";
import type { OcxConfig } from "../types";
import { withPreservedDiskOnlyProviders } from "../usage/user-cost-overlays";
import { refreshConfigDerivedRegistries } from "./derived-registries";
import { atomicWriteFile, isMissingPathError } from "./atomic-write";
import { getConfigPath } from "./paths";
import { assertWriterEpoch } from "../runtime/home-lease";
import { configRebaseDeletionKeys, pendingConfigDeletionKeys, projectConfigRebaseProvenance } from "./rebase-provenance";
import { clientConnectionSchema } from "./schema/leaf-validators";
import { spendFields } from "./schema/spend";
import { projectRemovedOpenCodeFreeSnapshot } from "./removed-opencode-free-backup";
import { configDiagnosticsFromRaw } from "./diagnostics";
import { assertConfigNotNewer } from "./newer-version";
import { knownConfigBlock, restoreUnknownConfigFields, type ConfigWriterIntent } from "./unknown-config-fields";

export const readQuietly = (document: object): ReturnType<typeof configDiagnosticsFromRaw> =>
  configDiagnosticsFromRaw(JSON.stringify(document), { warn: () => {} });

/** The requested bytes are current; callers must not roll back only live state. */
export class ConfigWritePublishedError extends Error {
  constructor(cause: unknown) {
    super("Config was published, but post-publication bookkeeping failed", { cause });
    this.name = "ConfigWritePublishedError";
  }
}

/** The bytes stay out of the error itself, because they hold keys and an error may be logged. */
const publishedBytes = new WeakMap<ConfigWritePublishedError, string>();

export function rememberPublishedBytes(error: ConfigWritePublishedError, bytes: string): void {
  publishedBytes.set(error, bytes);
}

export function publishedConfigOf(error: ConfigWritePublishedError): OcxConfig | undefined {
  const bytes = publishedBytes.get(error);
  const diagnostics = bytes === undefined ? undefined : readQuietly(JSON.parse(bytes) as object);
  return diagnostics?.source === "file" ? diagnostics.config : undefined;
}

/** The literal file, with no schema merge or default injection; preserve-only leaves it unprojected. */
export function readRawConfigJson(projectRetired: boolean | "preserve-only" = false): Record<string, unknown> | undefined {
  return readConfigDocument(projectRetired)?.value;
}

function readConfigDocument(projectRetired: boolean | "preserve-only") {
  let configPath: string;
  let raw: string;
  let bytes: Buffer;
  let parsed: unknown;
  try {
    configPath = getConfigPath();
    if (!existsSync(configPath)) return undefined;
    bytes = readFileSync(configPath);
    raw = bytes.toString("utf-8").replace(/^\uFEFF/, "");
    parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  } catch {
    // Unreadable or corrupt: behave exactly as before. Never fail a save over protection.
    return undefined;
  }
  // Both projections belong to a write and may publish a recovery copy first.
  if (projectRetired) assertConfigNotNewer(parsed, configPath);
  if (projectRetired === "preserve-only") {
    // Preservation is optional; its failure must not discard the parsed snapshot that the
    // client-state guard and OS-store reference accounting depend on.
    try {
      projectRemovedOpenCodeFreeSnapshot(structuredClone(parsed), { path: configPath, bytes });
    } catch {
      console.warn("[opencodex] Could not check config.json for retired OpenCode Free entries before saving; no recovery copy was made.");
    }
  } else if (projectRetired) {
    try {
      projectRemovedOpenCodeFreeSnapshot(parsed, { path: configPath, bytes });
    } catch {
      // The in-place projection may be partial; keep the previous unreadable result.
      return undefined;
    }
  }
  return { value: parsed as Record<string, unknown>, raw };
}

function failClosedClientPersistenceError(
  raw: Record<string, unknown> | undefined,
  candidate: OcxConfig,
): string | null {
  if (!raw) return null;
  const rawHasClient = Object.hasOwn(raw, "client") && raw.client !== undefined;
  const rawRole = raw.runtimeRole;
  const rawRoleValid = rawRole === undefined
    || rawRole === "standalone"
    || rawRole === "hub"
    || rawRole === "client";
  const rawClientValid = !rawHasClient || clientConnectionSchema.safeParse(knownConfigBlock(raw, "client")).success;
  const rawPairValid = rawRoleValid
    && ((rawRole === "client" && rawHasClient && rawClientValid)
      || (rawRole !== "client" && !rawHasClient));
  if (rawPairValid) return null;

  const candidateValid = candidate.runtimeRole === "client"
    && clientConnectionSchema.safeParse(candidate.client).success;
  const deletions = configRebaseDeletionKeys(candidate);
  const explicitClear = deletions.has("client") && deletions.has("runtimeRole");
  if (candidateValid || explicitClear) return null;
  return "config write refused: malformed or mismatched remote client state must be repaired or explicitly cleared";
}

/**
 * Atomic config.json write WITHOUT the mutation lock; callers must hold
 * `withConfigMutationLockSync`. Returns true when bytes changed. Refreshes the
 * cost-overlay registry from the persisted config so runtime estimates follow
 * every save path. Refuses a file from a later build, and keeps the fields of the file that this
 * build does not know.
 */
export function persistConfigUnlocked(
  config: OcxConfig, {
    deleted = pendingConfigDeletionKeys(config), held, removed, writerBaseline, editsChecked = writerBaseline !== undefined,
    replaceEngine, replaceProviderSpendLimits, onPublished,
  }: ConfigWriterIntent & {
    writerBaseline?: Pick<OcxConfig, "providerSpendLimits">;
    replaceEngine?: boolean;
    replaceProviderSpendLimits?: boolean;
    /** Called with the bytes of the file once they are in place, before any step that can still fail. */
    onPublished?: (bytes: string) => void;
  } = {},
): boolean {
  const pinError = configReasoningPinsConfigError(config);
  if (pinError) throw new Error(pinError);
  const configPath = getConfigPath();
  // Protect late disk edits from these same bytes, retaining raw rows for guards and credential accounting.
  const snapshot = readConfigDocument("preserve-only");
  const rawBeforeWrite = snapshot?.value;
  const clientPersistenceError = failClosedClientPersistenceError(rawBeforeWrite, config);
  if (clientPersistenceError) throw new Error(clientPersistenceError);
  // External editors can add provider rows the live config deliberately does
  // not route with yet; merge them at the serialization boundary so an
  // unrelated in-process save cannot erase the provider or its overlay.
  // Provider preservation reads symbol-keyed live-owner state, which structuredClone
  // intentionally drops. Resolve that ownership before projecting JSON provenance.
  const provenanceProjection = projectConfigRebaseProvenance(config);
  const persisted = withPreservedDiskOnlyProviders(config);
  if (provenanceProjection.configRebaseProvenance === undefined) delete persisted.configRebaseProvenance;
  else persisted.configRebaseProvenance = provenanceProjection.configRebaseProvenance;
  normalizeAccountAutoPauseRevisions(rawBeforeWrite, persisted);
  const beforeFingerprints = snapshotAutoPauseFingerprints(rawBeforeWrite ?? {});
  // Only the file gets the fields this build does not know. Runtime registries keep the typed view.
  const document = withUnreadableEgressRestored(restoreUnknownConfigFields(rawBeforeWrite, persisted, {
    deleted, held, removed, editsChecked, read: readQuietly,
  }), rawBeforeWrite);
  // Whole snapshots can predate an engine set or reset. Only a scoped change or an
  // explicit, admitted import owns this slot. Leave the live projection untouched.
  const output: Record<string, unknown> = { ...document };
  // An unrelated save must preserve invalid edits, including edits made after startup.
  // Without a readable snapshot retain the blocking marker rather than disabling limits.
  const edited = replaceProviderSpendLimits || (writerBaseline && !Bun.deepEquals(writerBaseline.providerSpendLimits, config.providerSpendLimits));
  if (deleted.has("providerSpendLimits")) delete output.providerSpendLimits;
  else if (config.providerSpendLimits === null ||
    (!edited && !spendFields.providerSpendLimits.safeParse(rawBeforeWrite?.providerSpendLimits).success)) {
    output.providerSpendLimits = rawBeforeWrite ? rawBeforeWrite.providerSpendLimits : null;
  }
  let opaqueEngine: string | undefined;
  if (snapshot && !replaceEngine && !deleted.has("engine")) {
    const { value, raw } = snapshot;
    if (typeof value.engine === "string") output.engine = value.engine;
    else {
      delete output.engine;
      if (Object.hasOwn(value, "engine")) opaqueEngine = opaqueEngineJson(raw);
    }
  }
  const json = JSON.stringify(output, null, 2);
  const bytes = opaqueEngine === undefined ? json + "\n"
    : `{\n  "engine": ${opaqueEngine}${json === "{}" ? "\n}" : "," + json.slice(1)}\n`;
  let unchanged = false;
  try {
    unchanged = readFileSync(configPath, "utf8") === bytes;
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
  // Keep the runtime overlay registry in sync with EVERY persist path,
  // including byte-identical saves: a cooperating CLI process may have written
  // the same bytes (e.g. before a proxy notification), and Logs/Usage must
  // adopt the overlay without waiting for a changed save or restart.
  let published = unchanged;
  let observedPublication = false;
  try {
    if (!unchanged) {
      publishCredentialSync(() => atomicWriteFile(configPath, bytes, undefined, {
        // The last step before the bytes become the config: a process that slept until now is refused here.
        beforeRename: () => { assertWriterEpoch(); },
        afterRename: () => { published = true; },
      }),
        { references: [...new Set([...osStoreAccounts(rawBeforeWrite), ...osStoreAccounts(document)])] });
      published = true;
    }
    onPublished?.(bytes);
    // Publication, not successful cache refresh, is the rollback boundary. A
    // byte-identical save already has the requested state on disk as well.
    observeAccountAutoPauseRevisions(persisted, persisted, beforeFingerprints);
    observedPublication = true;
    refreshConfigDerivedRegistries(persisted);
    return !unchanged;
  } catch (error) {
    if (published) {
      if (!observedPublication) observeAccountAutoPauseRevisions(persisted, persisted, beforeFingerprints);
      const failure = new ConfigWritePublishedError(error);
      rememberPublishedBytes(failure, bytes);
      throw failure;
    }
    throw error;
  }
}

function opaqueEngineJson(raw: string): string {
  let depth = 0, keyStart = 0, valueStart = -1;
  let result: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === '"') {
      while (++i < raw.length && raw[i] !== '"') {
        if (raw[i] === "\\") i++;
      }
      continue;
    }
    if (depth === 1 && char === ":" && JSON.parse(raw.slice(keyStart, i)) === "engine") {
      valueStart = i + 1;
    }
    if (depth === 1 && (char === "," || char === "}")) {
      if (valueStart !== -1) result = raw.slice(valueStart, i).trim();
      valueStart = -1;
      keyStart = i + 1;
    }
    if (char === "{" || char === "[") {
      if (depth === 0) keyStart = i + 1;
      depth++;
    } else if (char === "}" || char === "]") depth--;
  }
  if (result === undefined) throw new Error("Could not preserve the engine field in config.json");
  return result;
}
