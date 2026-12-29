import { readConfigAdmissionSnapshot } from "./diagnostics";
import { getConfigPath } from "./paths";
import { canonicalPlainData, copyPlainData, isPlainObject, ownDataKeys } from "../lib/plain-data";
import type { OcxConfig } from "../types";

/** A configuration a roster may be built from, detached from the object the caller holds. */
export interface ExportConfigAdmission {
  readonly config: OcxConfig;
}

/** What was true when an admission was captured, kept here rather than on the admission object. */
interface AdmissionEvidence {
  readonly path: string;
  readonly file: string;
  readonly data: string;
  readonly executors: ReadonlyMap<string, unknown>;
}

const evidence = new WeakMap<ExportConfigAdmission, AdmissionEvidence>();

/** Detach the configuration a roster is about to be built from, and record what it was. */
export function captureExportConfigAdmission(live: OcxConfig): ExportConfigAdmission | null {
  const path = getConfigPath();
  const file = admittedFileTerm();
  if (file === null) return null;
  const resident = detachConfig(live);
  if (resident === null) return null;
  const config = withExecutors(resident);
  if (config === null) return null;
  const admission: ExportConfigAdmission = { config };
  evidence.set(admission, { path, file, data: canonicalPlainData(resident.data), executors: resident.executors });
  return admission;
}

// The last matters as much as the others, because a pass that edited its own input and then
// published would be retaining a roster under a state that no longer describes even that input.
export function isExportConfigAdmissionCurrent(admission: ExportConfigAdmission, live: OcxConfig): boolean {
  const captured = evidence.get(admission);
  if (captured === undefined) return false;
  // A different configuration home is a different question, not a stale answer to this one.
  if (getConfigPath() !== captured.path) return false;
  const file = admittedFileTerm();
  if (file === null || file !== captured.file) return false;
  const resident = detachConfig(live);
  if (resident === null || canonicalPlainData(resident.data) !== captured.data) return false;
  if (!sameExecutors(resident.executors, captured.executors)) return false;
  const working = detachConfig(admission.config);
  return working !== null
    && canonicalPlainData(working.data) === captured.data
    && sameExecutors(working.executors, captured.executors);
}

/** A plain-data copy of a configuration for a consumer that must not observe later edits, or null. */
export function detachedConfigSnapshot(config: OcxConfig): OcxConfig | null {
  const detached = detachConfig(config);
  return detached === null ? null : withExecutors(detached);
}

/** The configuration file as an opaque term: its exact bytes, or the distinguished absence of one. */
function admittedFileTerm(): string | null {
  const snapshot = readConfigAdmissionSnapshot();
  const { source, error } = snapshot.diagnostics;
  if (snapshot.kind === "read") return source === "file" && error === null ? snapshot.contentSha256 : null;
  return source === "default" && error === null ? "absent" : null;
}

interface DetachedConfig {
  readonly data: Record<string, unknown>;
  readonly executors: ReadonlyMap<string, unknown>;
}

/** A configuration as plain data, with the transport executors kept out of it. */
function detachConfig(live: OcxConfig): DetachedConfig | null {
  const executors = new Map<string, unknown>();
  const root = live as unknown;
  if (!isPlainObject(root)) return null;
  const data: Record<string, unknown> = {};
  for (const key of ownDataKeys(root)) {
    if (key === null) return null;
    const value = root[key];
    if (value === undefined) continue;
    if (key !== "providers") {
      const copied = copyPlainData(value);
      if (!copied.ok) return null;
      data[key] = copied.value;
      continue;
    }
    if (!isPlainObject(value)) return null;
    const providers: Record<string, unknown> = {};
    for (const name of ownDataKeys(value)) {
      if (name === null) return null;
      const provider = value[name];
      if (provider === undefined) continue;
      if (!isPlainObject(provider)) return null;
      const copiedProvider: Record<string, unknown> = {};
      for (const field of ownDataKeys(provider)) {
        if (field === null) return null;
        const fieldValue = provider[field];
        if (fieldValue === undefined) continue;
        if (field === "fetch" && typeof fieldValue === "function") {
          executors.set(name, fieldValue);
          continue;
        }
        const copied = copyPlainData(fieldValue);
        if (!copied.ok) return null;
        copiedProvider[field] = copied.value;
      }
      providers[name] = copiedProvider;
    }
    data[key] = providers;
  }
  return { data, executors };
}

/** The copy a consumer runs against, with the executors put back by reference. */
function withExecutors(detached: DetachedConfig): OcxConfig | null {
  // A second copy, so what is compared later is never the object handed to a consumer.
  const copied = copyPlainData(detached.data);
  if (!copied.ok) return null;
  const config = copied.value;
  const providers = config.providers;
  if (isPlainObject(providers)) {
    for (const [name, executor] of detached.executors) {
      const provider = providers[name];
      if (isPlainObject(provider)) provider.fetch = executor;
    }
  }
  return config as unknown as OcxConfig;
}

function sameExecutors(left: ReadonlyMap<string, unknown>, right: ReadonlyMap<string, unknown>): boolean {
  if (left.size !== right.size) return false;
  for (const [name, executor] of left) {
    if (!right.has(name) || right.get(name) !== executor) return false;
  }
  return true;
}
