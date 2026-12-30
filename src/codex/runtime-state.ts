import { mkdirSync, unlinkSync } from "node:fs";
import { atomicWriteFile, getConfigDir } from "../config";
import { initializeConfigOwnership } from "../lib/config-ownership";
import { redactSecretString, redactUserPath } from "../lib/redact";
import {
  beginCodexCliSelectionParentWrite,
  CodexCliSelectionMutationBusyError,
  withCodexCliSelectionParentWriteAsync,
} from "./cli-update-selection-gate";
import { withConfigWriteLock } from "./config-write-lock";
import { windowsInstallRoot } from "./runtime-install-candidates";
import {
  cloneAndDeepFreeze, codexRuntimeStatePath, displayCodexRuntimePath, isCodexRuntimePinOrigin,
  isCodexRuntimeSource, PATH_MISSING_REASON, readUtf8, type CodexRuntimePinOrigin,
  type CodexRuntimeProcessCachePeek, type CodexRuntimeSelectionStamp, type DeepReadonly,
  type PersistedCodexRuntimeState, type ResolveCodexRuntimeDeps, type ResolveCodexRuntimeResult,
  type ResolvedCodexRuntime, type RestoreRuntimeSelection, type RuntimeDiscovery,
} from "./runtime-types";

export const RESOLVE_CACHE_MS = 15_000;
export const SETTINGS_VERSION_REFRESH_MS = 5 * 60_000;

export interface ResolveCacheMemo {
  readonly key: string;
  readonly selectedProbedAt: number | null;
  readonly at: number;
  readonly epoch: number;
  readonly valueIdentity: string;
  readonly value: DeepReadonly<ResolveCodexRuntimeResult>;
}

export interface DeferredResolveCacheMemo {
  readonly key: string;
  readonly at: number;
  readonly value: DeepReadonly<ResolveCodexRuntimeResult>;
}

export interface AsyncRuntimeObservation extends RuntimeDiscovery {
  readonly inputs: string;
  readonly epoch: number | null;
}

export interface AsyncResolveInflight {
  readonly key: string;
  readonly epoch: number;
  readonly promise: Promise<AsyncRuntimeObservation>;
}

const INJECTED_DEP_KEYS: readonly (keyof ResolveCodexRuntimeDeps)[] = [
  "signal", "arch", "execFileSync", "execFile", "existsSync", "readFileSync", "readBundleIdentifier",
  "macBundleTrustReason", "macBundleTrustReasonAsync", "executable", "realpath", "readdirSync",
  "statSync", "discoverWindowsStoreCodex", "discoverWindowsStoreCodexAsync", "configDir", "now",
];

let resolveCacheEpoch = 0;
let resolveCache: ResolveCacheMemo | null = null;
let deferredResolveCache: DeferredResolveCacheMemo | null = null;
let asyncResolveInflight: AsyncResolveInflight | null = null;

/** Bumped whenever persisted runtime state is replaced or process authority is cleared. */
export const codexRuntimeStateEpoch = (): number => resolveCacheEpoch;
export const getResolveCache = (): ResolveCacheMemo | null => resolveCache;
export const getDeferredResolveCache = (): DeferredResolveCacheMemo | null => deferredResolveCache;
export const setDeferredResolveCache = (memo: DeferredResolveCacheMemo | null): void => { deferredResolveCache = memo; };
export const getAsyncResolveInflight = (): AsyncResolveInflight | null => asyncResolveInflight;
export const setAsyncResolveInflight = (flight: AsyncResolveInflight | null): void => { asyncResolveInflight = flight; };

export function publishResolveCache(key: string, { result, selectedProbedAt }: RuntimeDiscovery): void {
  const epoch = ++resolveCacheEpoch;
  resolveCache = { key, at: Date.now(), selectedProbedAt, epoch, valueIdentity: `runtime:${epoch}`, value: cloneAndDeepFreeze(result) };
}

export function clearCodexRuntimeResolveCache(): void {
  resolveCacheEpoch += 1;
  resolveCache = null;
  deferredResolveCache = null;
}

/** Observe the successful process memo; never resolves or probes. */
export function peekCodexRuntimeProcessCache(): CodexRuntimeProcessCachePeek {
  const memo = resolveCache;
  const refreshing = memo !== null && asyncResolveInflight !== null
    && asyncResolveInflight.key === memo.key && asyncResolveInflight.epoch === resolveCacheEpoch
    && resolveCacheKey({}) === memo.key;
  if (!memo || (Date.now() - memo.at >= RESOLVE_CACHE_MS && !refreshing)) {
    return Object.freeze({ kind: "unavailable" as const, epoch: resolveCacheEpoch });
  }
  return Object.freeze({ kind: "available" as const, epoch: memo.epoch, valueIdentity: memo.valueIdentity, value: cloneAndDeepFreeze(memo.value) });
}

function persistedRuntimeCacheStamp(deps: ResolveCodexRuntimeDeps): string {
  const configDir = deps.configDir ?? getConfigDir();
  try {
    return readUtf8(deps, codexRuntimeStatePath(configDir));
  } catch {
    return "";
  }
}

export function resolveCacheKey(deps: ResolveCodexRuntimeDeps): string | null {
  if (INJECTED_DEP_KEYS.some(key => Boolean(deps[key]))) return null;
  return codexRuntimeSelectionIdentity(deps);
}

/** Exec-free input identity, including pin changes made by another process. */
export function codexRuntimeSelectionIdentity(deps: ResolveCodexRuntimeDeps = {}): string {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  return JSON.stringify({
    configDir: deps.configDir ?? getConfigDir(),
    cli: env.CODEX_CLI_PATH ?? "",
    path: env.PATH ?? "",
    platform,
    discover: deps.discoverAlternatives !== false,
    probeVersion: deps.probeVersion !== false,
    localAppData: (platform === "win32" ? windowsInstallRoot(env, "LOCALAPPDATA") : env.LOCALAPPDATA)?.trim() ?? "",
    appData: platform === "win32" ? windowsInstallRoot(env, "APPDATA") : undefined,
    homeDir: env.HOME?.trim() ?? "",
    userProfile: env.USERPROFILE?.trim() ?? "",
    codexHome: env.CODEX_HOME?.trim() ?? "",
    home: process.env.OPENCODEX_HOME ?? "",
    persisted: persistedRuntimeCacheStamp(deps),
  });
}

export function resetCodexRuntimeResolveCacheForTests(): void {
  clearCodexRuntimeResolveCache();
}

export function setCodexRuntimeResolveCacheForTests(value: ResolveCodexRuntimeResult, deps: ResolveCodexRuntimeDeps = {}): void {
  const key = resolveCacheKey(deps);
  if (!key) throw new TypeError("Injected runtime dependencies cannot populate the process memo.");
  publishResolveCache(key, { result: value, selectedProbedAt: Date.now() });
}

export function parsePersistedCodexRuntime(bytes: string | Uint8Array): DeepReadonly<PersistedCodexRuntimeState> | null {
  try {
    const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
    const raw = JSON.parse(text) as Partial<PersistedCodexRuntimeState>;
    if (raw.version !== 1 || typeof raw.command !== "string" || !raw.command.trim()) return null;
    if (!isCodexRuntimeSource(raw.source) || typeof raw.updatedAt !== "string") return null;
    if (raw.selectedVersion !== undefined && raw.selectedVersion !== null && typeof raw.selectedVersion !== "string") return null;
    if (raw.origin !== undefined && !isCodexRuntimePinOrigin(raw.origin)) return null;
    return cloneAndDeepFreeze(raw as PersistedCodexRuntimeState);
  } catch {
    return null;
  }
}

export function loadPersistedCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): DeepReadonly<PersistedCodexRuntimeState> | null {
  const configDir = deps.configDir ?? getConfigDir();
  try {
    return parsePersistedCodexRuntime(readUtf8(deps, codexRuntimeStatePath(configDir)));
  } catch {
    return null;
  }
}

/** True only when the operator intentionally pinned this runtime. */
export function persistedCodexRuntimeIsPinned(state: DeepReadonly<PersistedCodexRuntimeState> | null | undefined): boolean {
  return state?.origin === "pinned";
}

function withSelectionWrite<T>(deps: ResolveCodexRuntimeDeps, commit: () => T, onMissingParent?: () => T): T {
  // Check the selection gate before mkdir or cache invalidation so a busy refusal changes nothing.
  const selectionWrite = beginCodexCliSelectionParentWrite(deps.configDir);
  if (!selectionWrite.entered) throw new CodexCliSelectionMutationBusyError();
  try {
    const dir = deps.configDir ?? getConfigDir();
    if (!onMissingParent) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      initializeConfigOwnership(dir);
    }
    const result = withConfigWriteLock(codexRuntimeStatePath(dir), commit);
    if (result.ok) return result.value;
    if (result.error === "locked") throw new CodexCliSelectionMutationBusyError();
    if (onMissingParent && result.error === "missing-parent") return onMissingParent();
    throw new Error("Cannot lock the Codex runtime selection file.");
  } finally {
    selectionWrite.exit();
  }
}

function runtimeSelectionBytes(runtime: ResolvedCodexRuntime, deps: ResolveCodexRuntimeDeps, origin: CodexRuntimePinOrigin): string {
  const payload: PersistedCodexRuntimeState = {
    version: 1, command: runtime.command, source: runtime.source,
    selectedVersion: runtime.version, updatedAt: new Date((deps.now ?? Date.now)()).toISOString(), origin,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function writeCodexRuntimeSelection(bytes: string | null, deps: ResolveCodexRuntimeDeps): void {
  const path = codexRuntimeStatePath(deps.configDir ?? getConfigDir());
  clearCodexRuntimeResolveCache();
  if (bytes === null) unlinkSync(path);
  else atomicWriteFile(path, bytes);
}

export function persistCodexRuntime(
  runtime: ResolvedCodexRuntime,
  deps: ResolveCodexRuntimeDeps = {},
  origin: CodexRuntimePinOrigin = "pinned",
): void {
  withSelectionWrite(deps, () => writeCodexRuntimeSelection(runtimeSelectionBytes(runtime, deps, origin), deps));
}

/** Capture bytes and override before probes so a later writer cannot be overwritten. */
export function observeCodexRuntimeSelection(deps: ResolveCodexRuntimeDeps = {}): CodexRuntimeSelectionStamp {
  let bytes: string | null;
  try {
    bytes = readUtf8(deps, codexRuntimeStatePath(deps.configDir ?? getConfigDir()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    bytes = null;
  }
  return { bytes, envPath: (deps.env ?? process.env).CODEX_CLI_PATH };
}

export function persistCodexRuntimeIfUnchanged(
  runtime: ResolvedCodexRuntime,
  observed: CodexRuntimeSelectionStamp,
  deps: ResolveCodexRuntimeDeps = {},
  origin: CodexRuntimePinOrigin = "pinned",
  confirmSaved?: () => boolean,
  onConfirmed?: (restore: RestoreRuntimeSelection) => void,
): boolean {
  return withSelectionWrite(deps, () => {
    const bytes = runtimeSelectionBytes(runtime, deps, origin);
    const current = observeCodexRuntimeSelection(deps);
    if (current.bytes !== observed.bytes || current.envPath !== observed.envPath) return false;
    writeCodexRuntimeSelection(bytes, deps);
    if (!confirmSaved) return true;
    let accepted = false;
    try {
      const saved = observeCodexRuntimeSelection(deps);
      accepted = saved.bytes === bytes && saved.envPath === observed.envPath && confirmSaved();
    } finally {
      const after = observeCodexRuntimeSelection(deps);
      if (after.bytes !== bytes) accepted = false;
      else if (!accepted || after.envPath !== observed.envPath) {
        writeCodexRuntimeSelection(observed.bytes, deps);
        accepted = false;
      }
    }
    if (accepted && onConfirmed && bytes !== observed.bytes) {
      let used = false;
      const target = { configDir: deps.configDir ?? getConfigDir() };
      onConfirmed(() => {
        if (used) return false;
        used = true;
        return withSelectionWrite(target, () => {
          if (observeCodexRuntimeSelection(target).bytes !== bytes) return false;
          writeCodexRuntimeSelection(observed.bytes, target);
          return true;
        });
      });
    }
    return accepted;
  });
}

export function clearPersistedCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): void {
  withSelectionWrite(deps, () => {
    const path = codexRuntimeStatePath(deps.configDir ?? getConfigDir());
    clearCodexRuntimeResolveCache();
    try {
      unlinkSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return;
      console.warn(
        `[opencodex] Could not remove the stale Codex runtime pin at ${displayCodexRuntimePath(path)}`
        + ` (${code ?? "unknown error"}). It will be re-probed until the file is removed.`,
      );
    }
  }, clearCodexRuntimeResolveCache);
}

export async function persistCodexRuntimeAsync(
  runtime: ResolvedCodexRuntime,
  deps: ResolveCodexRuntimeDeps = {},
  origin: CodexRuntimePinOrigin = "pinned",
): Promise<void> {
  await withCodexCliSelectionParentWriteAsync(() => persistCodexRuntime(runtime, deps, origin), deps);
}

export async function clearPersistedCodexRuntimeAsync(deps: ResolveCodexRuntimeDeps = {}): Promise<void> {
  await withCodexCliSelectionParentWriteAsync(() => clearPersistedCodexRuntime(deps), deps);
}

export function resolvedRuntimeMutation(
  result: ResolveCodexRuntimeResult,
  deps: ResolveCodexRuntimeDeps,
  persisted = loadPersistedCodexRuntime(deps),
): "persist" | "clear" | null {
  const unchanged = persisted !== null && persisted.command === result.runtime.command
    && persisted.source === result.runtime.source && (persisted.selectedVersion ?? null) === (result.runtime.version ?? null);
  if (result.runtime.command && result.runtime.source !== "fallback" && !unchanged) return "persist";
  if (result.runtime.source === "fallback" && persisted?.command && result.failures.some(failure =>
    failure.command.trim() === persisted.command.trim() && failure.reason === PATH_MISSING_REASON)) return "clear";
  return null;
}

export function persistResolvedCodexRuntime(
  result: ResolveCodexRuntimeResult,
  deps: ResolveCodexRuntimeDeps,
): ResolveCodexRuntimeResult {
  const persisted = loadPersistedCodexRuntime(deps);
  const action = resolvedRuntimeMutation(result, deps, persisted);
  if (action === "persist") {
    try {
      const keepPin = persisted?.origin === "pinned" && persisted.command === result.runtime.command;
      persistCodexRuntime(result.runtime, deps, keepPin ? "pinned" : "discovered");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const persistError = redactUserPath(redactSecretString(message)).slice(0, 200);
      console.warn(`[opencodex] Failed to persist Codex runtime selection: ${persistError}`);
      return cloneAndDeepFreeze({ ...result, persistError });
    }
  } else if (action === "clear") {
    clearPersistedCodexRuntime(deps);
  }
  return result;
}
