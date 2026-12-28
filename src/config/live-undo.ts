/** Takes the unsaved edits of one refused request back out of a live config. */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import type { OcxConfig } from "../types";
import { liveConfigSavedState, rebaseAdoptedValue } from "./live-reconcile";
import { LIVE_TOPOLOGY_KEYS } from "./live-topology";
import { readableNewerConfig } from "./newer-config-view";
import { newerConfigVersion } from "./newer-version";
import { getConfigPath } from "./paths";
import { readQuietly } from "./persist-unlocked";
import { captureConfigTopLevelRollback } from "./rebase-provenance";

type ConfigRecord = Record<string, unknown>;
type Path = readonly string[];
interface UnsavedEdit {
  path: Path;
  value: unknown;
  /** What the baseline had there. */
  saved: unknown;
  /** What the text of the file had there. Another value later means that someone saved it since. */
  file: unknown;
}

function isRecord(value: unknown): value is ConfigRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const own = (value: unknown, key: string): unknown => isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const keyOf = (path: Path): string => JSON.stringify(path);
const at = (root: unknown, path: Path): unknown => path.reduce<unknown>(own, root);
const isWithin = (path: Path, parent: Path): boolean => parent.every((key, index) => path[index] === key);

/** A provider row can carry a function, which cannot be cloned. */
function copy(value: unknown): unknown {
  try { return structuredClone(value); } catch { return value; }
}

function define(target: ConfigRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** Every value of the live config that differs from the baseline, at the deepest object that has both. */
function unsavedEdits(config: OcxConfig): UnsavedEdit[] {
  const found: UnsavedEdit[] = [];
  const walk = (live: ConfigRecord, saved: ConfigRecord, path: Path): void => {
    for (const key of new Set([...Object.keys(live), ...Object.keys(saved)])) {
      const [ours, theirs] = [own(live, key), own(saved, key)];
      if (Bun.deepEquals(ours, theirs)) continue;
      const here = [...path, key];
      if (isRecord(ours) && isRecord(theirs)) walk(ours, theirs, here);
      else found.push({ path: here, value: copy(ours), saved: copy(theirs), file: undefined });
    }
  };
  const saved = liveConfigSavedState(config);
  if (saved) walk(config as unknown as ConfigRecord, saved, []);
  if (found.length === 0) return found;
  const document = savedDocument();
  return found.map(edit => ({ ...edit, file: at(document, edit.path) }));
}

/** Requests in flight that may have to be undone, per live config. */
const inFlight = new WeakMap<OcxConfig, Set<Map<string, UnsavedEdit>>>();
const currentRequest = new AsyncLocalStorage<Map<string, UnsavedEdit>>();

/**
 * Call after a proxied request made a choice at `paths` that holds in memory only. A management request
 * that is refused while this happens leaves it alone. A choice that request made itself is part of it.
 */
export function keepUnsavedEdits(config: OcxConfig, paths: readonly Path[]): void {
  const others = [...inFlight.get(config) ?? []].filter(kept => kept !== currentRequest.getStore());
  if (others.length === 0) return;
  for (const edit of unsavedEdits(config)) {
    if (paths.some(path => isWithin(edit.path, path))) for (const kept of others) kept.set(keyOf(edit.path), edit);
  }
}

/** The file as it is. The readers in persist-unlocked refuse one from a later build, which is the usual case here. */
function savedDocument(): ConfigRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(getConfigPath(), "utf8").replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

interface SavedFile {
  raw: ConfigRecord;
  /** This build's reading of it. */
  read: unknown;
  newer: boolean;
}

function readSavedFile(): SavedFile | undefined {
  const raw = savedDocument();
  if (!raw) return undefined;
  const newer = newerConfigVersion(raw);
  if (newer) return { raw, read: readableNewerConfig(raw, newer), newer: true };
  const reading = readQuietly(raw);
  return reading.source === "file" || reading.salvaged ? { raw, read: reading.config, newer: false } : undefined;
}

/**
 * Take each edit back in place, because routing holds references to the nested objects. The value to go
 * back to is, in this order, what was unsaved before the request and not saved over since, what the file
 * has if it was saved since the baseline, and the baseline. The file counts because several writers save a
 * setting without moving the baseline, and a key missing from both would be dropped by the next save.
 */
function undoEdits(config: OcxConfig, kept: ReadonlyMap<string, UnsavedEdit>): void {
  const saved = liveConfigSavedState(config);
  if (!saved) return;
  const file = readSavedFile();

  const isCurrent = (edit: UnsavedEdit, baseline: unknown, live: unknown): boolean => {
    if (!Bun.deepEquals(edit.saved, baseline)) return false;
    if (!file || LIVE_TOPOLOGY_KEYS.has(edit.path[0]!) || Bun.deepEquals(edit.file, at(file.raw, edit.path))) return true;
    // A later build may have changed the value. Memory agrees with it only if this process saved it.
    return file.newer && !Bun.deepEquals(live, at(file.read, edit.path));
  };

  const savedValue = (baseline: unknown, read: unknown, raw: unknown, live: unknown, path: Path): unknown => {
    // The live listener settings describe the open socket, and the file the next start.
    if (!file || LIVE_TOPOLOGY_KEYS.has(path[0]!)) return baseline;
    // In the file, but not readable for this build.
    if (read === undefined && raw !== undefined) return baseline;
    // A running server keeps its own values beside a later build's file.
    if (file.newer && baseline !== undefined && !Bun.deepEquals(live, read)) return baseline;
    return read;
  };

  /** `value` with the edits inside it that were unsaved before the request. */
  const withPending = (value: unknown, path: Path, live: unknown): unknown => {
    const result = copy(value);
    if (isRecord(result)) for (const edit of kept.values()) {
      if (edit.path.length <= path.length || !isWithin(edit.path, path)) continue;
      const inner = edit.path.slice(path.length);
      const parent = at(result, inner.slice(0, -1));
      if (!isRecord(parent) || !isCurrent(edit, own(parent, inner.at(-1)!), at(live, inner))) continue;
      if (edit.value === undefined) delete parent[inner.at(-1)!];
      else define(parent, inner.at(-1)!, copy(edit.value));
    }
    return result;
  };

  const walk = (live: ConfigRecord, baseline: ConfigRecord, read: unknown, raw: unknown, path: Path): void => {
    let added = false;
    for (const key of new Set([...Object.keys(live), ...Object.keys(baseline)])) {
      const [ours, theirs, here] = [own(live, key), own(baseline, key), [...path, key]];
      if (Bun.deepEquals(ours, theirs)) continue;
      const pending = kept.get(keyOf(here));
      if (isRecord(ours) && isRecord(theirs) && !pending) {
        walk(ours, theirs, own(read, key), own(raw, key), here);
        continue;
      }
      const value = pending && isCurrent(pending, theirs, ours) ? copy(pending.value)
        : withPending(savedValue(theirs, own(read, key), own(raw, key), ours, here), here, ours);
      // Memory and file agree now, so a later change of the file is an outside edit and not a conflict.
      if (read !== undefined && !LIVE_TOPOLOGY_KEYS.has(here[0]!) && Bun.deepEquals(value, own(read, key))) rebaseAdoptedValue(config, here, value);
      if (Bun.deepEquals(ours, value)) continue;
      if (value === undefined) delete live[key];
      else {
        added ||= !Object.hasOwn(live, key);
        define(live, key, value);
      }
    }
    if (!added) return;
    // The order of providers and combos decides ties, so a row that comes back takes its old place.
    const entries = new Map(Object.keys(live).map(key => [key, live[key]]));
    for (const key of entries.keys()) delete live[key];
    for (const key of new Set([...Object.keys(baseline), ...entries.keys()])) if (entries.has(key)) define(live, key, entries.get(key));
  };
  walk(config as unknown as ConfigRecord, saved, file?.read, file?.raw, []);
}

/** Run one request. `refused` decides whether its error means that the edits it made must go. */
export async function withUnsavedEditUndo<T>(config: OcxConfig, refused: (error: unknown) => boolean, run: () => Promise<T>): Promise<T> {
  const kept = new Map(unsavedEdits(config).map(edit => [keyOf(edit.path), edit]));
  const restoreDeletionIntent = captureConfigTopLevelRollback(config, []);
  const requests = inFlight.get(config) ?? new Set();
  inFlight.set(config, requests.add(kept));
  try {
    return await currentRequest.run(kept, run);
  } catch (error) {
    if (refused(error)) {
      restoreDeletionIntent();
      undoEdits(config, kept);
    }
    throw error;
  } finally {
    requests.delete(kept);
  }
}
