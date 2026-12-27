import type { ConfigDiagnostics } from "./diagnostics";
import { configFieldShape } from "./schema/unknown-field-shapes";
import { hasUnknownFields, restoreUnknownFields, stripUnknownFields, unknownFieldPaths } from "./unknown-fields";

type ConfigRecord = Record<string, unknown>;

const reported = new Set<string>();

/**
 * Prepare a freshly parsed document for the sanitizers and the schema: unknown keys go only where one
 * would cost more than its own block. Without `warn`, each distinct set of paths is logged once per
 * process.
 */
export function ignoreUnknownConfigFields(parsed: unknown, warn?: (message: string) => void): void {
  const paths = unknownFieldPaths(configFieldShape(), parsed);
  if (paths.length === 0) return;
  stripUnknownFields(configFieldShape(), parsed);
  const message = "config.json has fields this OpenCodex does not know. They stay in the file, but a setting "
    + `beside one of them may read as unset: ${paths.join(", ")}`;
  if (warn) warn(message);
  else if (!reported.has(message)) {
    reported.add(message);
    console.warn(`⚠️  ${message}`);
  }
}

/** One top-level block of the raw file without its unknown keys, for callers that validate it alone. */
export function knownConfigBlock(raw: ConfigRecord, key: string): unknown {
  const shape = configFieldShape().fields.get(key);
  if (!shape || raw[key] === undefined) return raw[key];
  const block = structuredClone(raw[key]);
  stripUnknownFields(shape, block);
  return block;
}

/** Top-level blocks of a raw file that hold an unknown field. */
export function configBlocksWithUnknownFields(raw: ConfigRecord): string[] {
  return Object.keys(raw).filter(key => {
    const shape = configFieldShape().fields.get(key);
    return shape !== undefined && hasUnknownFields(shape, raw[key]);
  });
}

/**
 * Version markers this build reads as absent when a later build raised them. Losing or lowering one
 * would make the later build repeat its own migration.
 */
const FORWARD_ONLY_MARKERS: Readonly<Record<string, number>> = { googleAntigravityStaticCatalogVersion: 2 };

/** Sections whose entries a load can leave out one by one (see `salvageConfigCandidate`). */
const SALVAGED_SECTIONS = ["combos", "routingProfiles", "claudeCode"] as const;

export interface ConfigWriterIntent {
  /** Top-level keys the writer deleted since its last save. */
  deleted?: ReadonlySet<string>;
  /** Top-level keys the writer ever held, when it knows. */
  held?: ReadonlySet<string>;
}

interface RestoreOptions extends ConfigWriterIntent {
  deleted: ReadonlySet<string>;
  /** This build's reading of a document. */
  read: (document: ConfigRecord) => ConfigDiagnostics;
}

function isRecord(value: unknown): value is ConfigRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Put back the entries the load left out, unless the document would then lose another entry. */
function restoreSalvagedEntries(
  raw: ConfigRecord, next: ConfigRecord, dropped: readonly string[], { deleted, read }: RestoreOptions,
): ConfigRecord {
  const restored = { ...next };
  for (const path of dropped) {
    const section = path.slice(0, path.indexOf("."));
    const id = path.slice(section.length + 1);
    const before = raw[section];
    const after = restored[section] ?? {};
    if (deleted.has(section) || !isRecord(before) || !Object.hasOwn(before, id) || !isRecord(after) || Object.hasOwn(after, id)) continue;
    restored[section] = Object.defineProperty({ ...after }, id, { value: before[id], enumerable: true, configurable: true, writable: true });
  }
  const reading = read(restored);
  const known = new Set(dropped);
  return reading.source === "file" || reading.salvaged?.every(path => known.has(path)) ? restored : next;
}

/** The document to write: `candidate` plus everything in the file this build could not read. */
export function restoreUnknownConfigFields<T extends object>(
  raw: ConfigRecord | undefined, candidate: T, options: RestoreOptions,
): T {
  if (!raw) return candidate;
  const next = candidate as ConfigRecord;
  let view: ConfigDiagnostics | undefined;
  const reading = (): ConfigDiagnostics => view ??= options.read(raw);
  const deleted = new Set(options.deleted);
  // carryPersistedTelemetry already decided from this same file whether the block stays.
  if (next.telemetry === undefined) deleted.add("telemetry");
  // The two Batch settings are alternatives, and a file with both turns Batch off.
  if (next.openaiBatchAccess !== undefined) deleted.add("openaiBatch");
  let restored = restoreUnknownFields(configFieldShape(), raw, next, {
    deleted, held: options.held,
    // Without a reading of its own, the load gave the writer defaults, and nothing tells what it saw.
    loaded: () => reading().source === "file" || reading().salvaged ? reading().config : null,
  }) as ConfigRecord;
  if (SALVAGED_SECTIONS.some(section => raw[section] !== undefined)) {
    const dropped = reading().salvaged;
    if (dropped) restored = restoreSalvagedEntries(raw, restored, dropped, { ...options, deleted });
  }
  for (const [key, supported] of Object.entries(FORWARD_ONLY_MARKERS)) {
    const marker = raw[key];
    if (typeof marker === "number" && Number.isInteger(marker) && marker > supported && !deleted.has(key)) {
      restored = { ...restored, [key]: marker };
    }
  }
  return restored as T;
}
