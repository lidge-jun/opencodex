/**
 * `state-manifest.json`: which on-disk formats this OpenCodex home was last written with.
 *
 * The file sits beside `config.json` and copies the store table in `formats.ts`, so another build can
 * learn what is on disk without opening a store. Nothing is written into a store itself; the
 * affinity database, for one, accepts only its exact table list.
 *
 * - A missing manifest means a home last used by a build that predates it.
 * - A corrupt one is rebuilt from the table, keeping the parts that are still readable. No store file
 *   is touched.
 * - A store this build does not know is copied through unchanged and is never a reason to refuse.
 * - A write that would lower a recorded format is refused and leaves the file as it is, unless the
 *   caller is an export that converted the store and says so.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { atomicWriteFile, isMissingPathError, type AtomicWriteHooks } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { assertSpendLedgerOwnerHeld } from "../lib/spend-ledger-owner";
import { heldHomeId } from "../runtime/home-lease";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "./formats";
import { isHomeId, STATE_MANIFEST_FILENAME } from "./home-id";

export { STATE_MANIFEST_FILENAME };
export const STATE_MANIFEST_SCHEMA = 1;
/** The server reads the manifest while it serves, so nothing at that path may block it or fill its memory. */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export type StateManifestStore = Pick<StateStoreFormat, "format" | "minReader" | "kind" | "rollback">;

export interface StateManifest {
  schema: typeof STATE_MANIFEST_SCHEMA;
  /** Random identity of this home, shared with the home lease and kept across rewrites. */
  homeId: string;
  writtenBy: { version: string; engine: string };
  /** Rows of stores this build does not know stay exactly as they were read. */
  stores: Record<string, unknown>;
}

export type StateManifestRead =
  | { kind: "missing" }
  /** `readable` holds what a rebuild must keep: the home id, unknown stores and valid known rows. */
  | { kind: "corrupt"; readable: Partial<StateManifest> }
  /** Written by a build with a later manifest layout. This build must not replace it. */
  | { kind: "unsupported"; schema: number }
  | { kind: "ready"; manifest: StateManifest; text: string };

export interface StateFormatDowngrade { id: string; recorded: number; requested: number }

export type StateManifestWrite =
  | { kind: "written"; previous: "missing" | "corrupt" | "ready" }
  | { kind: "unchanged" }
  | { kind: "refused"; downgrades: StateFormatDowngrade[] }
  | { kind: "unsupported"; schema: number };

export interface StateManifestWriteOptions {
  version: string;
  configDir?: string;
  stores?: readonly StateStoreFormat[];
  /** Set only by an export that has already converted the stores it lowers. */
  allowExportDowngrade?: boolean;
  hooks?: Omit<AtomicWriteHooks, "syncBeforeRename">;
}

export function stateManifestPath(configDir = getConfigDir()): string {
  return join(configDir, STATE_MANIFEST_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFormatNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function recordedFormat(stores: Record<string, unknown> | undefined, id: string): number | undefined {
  const row = stores && Object.hasOwn(stores, id) ? stores[id] : undefined;
  return isRecord(row) && isFormatNumber(row.format) ? row.format : undefined;
}

/** Throws only when an existing file cannot be read; its content is then unknown, not corrupt. */
export function readStateManifest(
  configDir = getConfigDir(), stores: readonly StateStoreFormat[] = STATE_STORE_FORMATS,
): StateManifestRead {
  let text: string;
  try { text = readBoundedRegularFileSync(stateManifestPath(configDir), MAX_MANIFEST_BYTES, { followFinalSymlink: true }).toString("utf8"); }
  catch (error) {
    if (isMissingPathError(error)) return { kind: "missing" };
    throw error;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { kind: "corrupt", readable: {} }; }
  if (!isRecord(raw)) return { kind: "corrupt", readable: {} };
  if (isFormatNumber(raw.schema) && raw.schema > STATE_MANIFEST_SCHEMA) return { kind: "unsupported", schema: raw.schema };
  const homeId = isHomeId(raw.homeId) ? raw.homeId : undefined;
  const recorded = isRecord(raw.stores) ? raw.stores : undefined;
  const writer = isRecord(raw.writtenBy) && typeof raw.writtenBy.version === "string" && typeof raw.writtenBy.engine === "string";
  // Only rows this build is responsible for are checked. The shape of an unknown row is not its business.
  const rowsValid = stores.every(({ id }) => !Object.hasOwn(recorded ?? {}, id) || recordedFormat(recorded, id) !== undefined);
  if (isFormatNumber(raw.schema) && homeId !== undefined && recorded && writer && rowsValid) {
    return { kind: "ready", manifest: raw as unknown as StateManifest, text };
  }
  return { kind: "corrupt", readable: { ...raw, homeId, stores: recorded } as Partial<StateManifest> };
}

let foundAtStartup: StateManifestRead["kind"] | null = null;

/**
 * What this process found when it recorded the manifest at its start. After "missing" and "corrupt" the rows
 * in the new manifest are this build's own, so they prove nothing about the stores on disk.
 */
export function stateManifestAtStartup(): StateManifestRead["kind"] | null {
  return foundAtStartup;
}

/** Bring the manifest in line with the store table. Throws when the file cannot be read or written. */
export function writeStateManifest(options: StateManifestWriteOptions): StateManifestWrite {
  const { version, configDir = getConfigDir(), stores = STATE_STORE_FORMATS, allowExportDowngrade = false, hooks } = options;
  const current = readStateManifest(configDir, stores);
  if (current.kind === "unsupported") return current;
  const previous: Partial<StateManifest> = current.kind === "ready" ? current.manifest
    : current.kind === "corrupt" ? current.readable : {};
  if (!allowExportDowngrade) {
    const downgrades = stores.flatMap(({ id, format }) => {
      const recorded = recordedFormat(previous.stores, id);
      return recorded !== undefined && recorded > format ? [{ id, recorded, requested: format }] : [];
    });
    if (downgrades.length > 0) return { kind: "refused", downgrades };
  }
  const known = stores.map(({ id, format, minReader, kind, rollback }) =>
    [id, { format, minReader, kind, rollback } satisfies StateManifestStore] as const);
  const knownIds = new Set(stores.map(({ id }) => id));
  const unknown = Object.entries(previous.stores ?? {}).filter(([id]) => !knownIds.has(id));
  const manifest: StateManifest = {
    ...previous,
    schema: STATE_MANIFEST_SCHEMA,
    homeId: previous.homeId ?? heldHomeId(configDir) ?? randomUUID(),
    writtenBy: { version, engine: "ts" },
    stores: Object.fromEntries([...known, ...unknown]),
  };
  const text = JSON.stringify(manifest, null, 2) + "\n";
  if (current.kind === "ready" && current.text === text) return { kind: "unchanged" };
  // Syncs the temporary file before the rename and, on POSIX, the directory after it.
  atomicWriteFile(stateManifestPath(configDir), text, undefined, { ...hooks, syncBeforeRename: true });
  return { kind: "written", previous: current.kind };
}

/**
 * Record this build's formats once the server owns the home. The spend-ledger lock is checked here,
 * so a second server that lost it cannot replace the live owner's manifest. The manifest is advice
 * for a later build: no outcome stops a server that is already running.
 */
export function recordStateManifestAtStartup(
  version: string, warn: (message: string) => void = message => console.warn(message),
): StateManifestWrite | null {
  try {
    assertSpendLedgerOwnerHeld();
    const result = writeStateManifest({ version });
    foundAtStartup = result.kind === "written" ? result.previous : result.kind === "unchanged" ? "ready" : null;
    if (result.kind === "refused") {
      const names = result.downgrades.map(({ id, recorded, requested }) => `${id} (${recorded}, this build writes ${requested})`);
      warn(`⚠️  ${STATE_MANIFEST_FILENAME} records newer data formats than this build writes: ${names.join(", ")}. The file was left unchanged.`);
    } else if (result.kind === "unsupported") {
      warn(`⚠️  ${STATE_MANIFEST_FILENAME} was written by a newer OpenCodex (schema ${result.schema}) and was left unchanged.`);
    } else if (result.kind === "written" && result.previous === "corrupt") {
      warn(`⚠️  ${STATE_MANIFEST_FILENAME} was damaged and has been rebuilt. No other state file was changed.`);
    }
    return result;
  } catch (error) {
    // The code only: a message can carry the home path, which can name the user.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    warn(`⚠️  Could not update ${STATE_MANIFEST_FILENAME}${typeof code === "string" ? ` (${code})` : ""}. The server continues without it.`);
    return null;
  }
}
