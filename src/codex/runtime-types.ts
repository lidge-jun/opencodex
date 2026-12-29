import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { redactUserPath } from "../lib/redact";

export type CodexRuntimeSource = "environment" | "configured" | "shim" | "installed" | "path" | "fallback";

export type DeepReadonly<T> =
  T extends (...args: never[]) => unknown ? T
    : T extends readonly (infer U)[] ? readonly DeepReadonly<U>[]
      : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
        : T;

export interface ResolvedCodexRuntime {
  readonly command: string;
  readonly version: string | null;
  readonly source: CodexRuntimeSource;
}

export interface RuntimeProbeFailure {
  readonly command: string;
  readonly source: CodexRuntimeSource;
  readonly reason: string;
}

export interface EffortClampDiagnostic {
  readonly runtimePath: string;
  readonly runtimeVersion: string | null;
  readonly removedEfforts: readonly string[];
  readonly affectedModels: readonly string[];
}

export interface ResolveCodexRuntimeResult {
  readonly runtime: ResolvedCodexRuntime;
  readonly failures: readonly RuntimeProbeFailure[];
  readonly replacedConfigured?: Readonly<{ from: ResolvedCodexRuntime; reason: string }>;
  readonly supersededDiscovered?: Readonly<{ from: ResolvedCodexRuntime; to: ResolvedCodexRuntime; reason: string }>;
  readonly newerAvailable?: ResolvedCodexRuntime;
  readonly persistError?: string;
}

export type RuntimeExecFile = (
  file: string,
  args: string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    timeout: number;
    windowsHide: boolean;
    shell?: boolean;
    windowsVerbatimArguments?: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxBuffer?: number;
  },
) => string;

/** Async twin of RuntimeExecFile, used by resolveCodexRuntimeAsync; resolves with stdout. */
export type RuntimeExecFileAsync = (...args: Parameters<RuntimeExecFile>) => Promise<string>;

export interface ResolveCodexRuntimeDeps {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  configDir?: string;
  execFileSync?: RuntimeExecFile;
  execFile?: RuntimeExecFileAsync;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: "utf8") => string;
  readBundleIdentifier?: (infoPlistPath: string) => string | null;
  macBundleTrustReason?: (bundleRoot: string, binary: string) => string | null;
  macBundleTrustReasonAsync?: (bundleRoot: string, binary: string, signal?: AbortSignal) => Promise<string | null>;
  executable?: (path: string) => boolean;
  realpath?: (path: string) => string | null;
  now?: () => number;
  discoverAlternatives?: boolean;
  /** When false, select a spawnable candidate without running `codex --version`. */
  probeVersion?: boolean;
  /** Injected directory/stat seams bypass the process memo via resolveCacheKey. */
  readdirSync?: (path: string) => string[];
  statSync?: (path: string) => { mtimeMs: number; isDirectory(): boolean };
  discoverWindowsStoreCodex?: () => string | null;
  discoverWindowsStoreCodexAsync?: (signal?: AbortSignal) => Promise<string | null>;
}

export type CodexRuntimePinOrigin = "pinned" | "discovered";

export interface PersistedCodexRuntimeState {
  readonly version: 1;
  readonly command: string;
  readonly source: CodexRuntimeSource;
  readonly selectedVersion?: string | null;
  readonly updatedAt: string;
  readonly origin?: CodexRuntimePinOrigin;
}

export interface CodexRuntimeSelectionStamp {
  readonly bytes: string | null;
  readonly envPath: string | undefined;
}

export type RestoreRuntimeSelection = () => boolean;

export type CodexRuntimeProcessCachePeek =
  | Readonly<{ kind: "available"; epoch: number; valueIdentity: string; value: DeepReadonly<ResolveCodexRuntimeResult> }>
  | Readonly<{ kind: "unavailable"; epoch: number }>;

export type VersionProbeResult = { ok: true; version: string | null; macAppBundle?: boolean } | { ok: false; reason: string };
export interface RankedCandidate { command: string; source: CodexRuntimeSource; }
export interface RuntimeDiscovery { readonly result: ResolveCodexRuntimeResult; readonly selectedProbedAt: number | null; }
export interface CatalogDiscovery {
  valid: ResolvedCodexRuntime[];
  unverifiedInstall: boolean;
  trusted: (path: string) => boolean;
  proposed?: ResolvedCodexRuntime;
}

export const PERSIST_FILE = "codex-runtime.json";
export const CLAMP_PERSIST_FILE = "codex-runtime-clamp.json";
export const PATH_MISSING_REASON = "path does not exist";
/** Probe rejection when the selected command cannot even be spawned. */
export const CODEX_PROGRAM_NOT_FOUND_REASON = "program not found (ENOENT)";

const RUNTIME_SOURCES: ReadonlySet<string> = new Set(["environment", "configured", "shim", "installed", "path", "fallback"]);
/** Rungs OpenCodex no longer clamps; persisted diagnostics naming only these are inert. */
export const UNCLAMPABLE_REASONING_EFFORTS: ReadonlySet<string> = new Set(["max", "ultra"]);

export function codexRuntimeIsUnresolved(runtime: Pick<ResolvedCodexRuntime, "source" | "version">): boolean {
  return runtime.source === "fallback" && runtime.version === null;
}

export function cloneAndDeepFreeze<T>(value: T): DeepReadonly<T> {
  const clone = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(clone);
    if (current && typeof current === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(current)) out[key] = clone(child);
      return out;
    }
    return current;
  };
  const freeze = (current: unknown): unknown => {
    if (!current || typeof current !== "object" || Object.isFrozen(current)) return current;
    for (const child of Object.values(current)) freeze(child);
    return Object.freeze(current);
  };
  return freeze(clone(value)) as DeepReadonly<T>;
}

export const isCodexRuntimeSource = (value: unknown): value is CodexRuntimeSource =>
  typeof value === "string" && RUNTIME_SOURCES.has(value);

export const isCodexRuntimePinOrigin = (value: unknown): value is CodexRuntimePinOrigin =>
  value === "pinned" || value === "discovered";

export function readUtf8(deps: ResolveCodexRuntimeDeps, path: string): string {
  return (deps.readFileSync ?? ((target, encoding) => readFileSync(target, encoding)))(path, "utf8");
}

export const sameRuntimeCommand = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
export function codexRuntimeStatePath(configDir: string = getConfigDir()): string {
  return join(configDir, PERSIST_FILE);
}
export function codexRuntimeClampStatePath(configDir: string = getConfigDir()): string {
  return join(configDir, CLAMP_PERSIST_FILE);
}

interface PersistedClampState extends EffortClampDiagnostic { version: 1; updatedAt: string; }
interface LoadedEffortClampDiagnostic {
  runtimePath: string; runtimeVersion: string | null; removedEfforts: string[]; affectedModels: string[];
}

export function loadLastEffortClamp(deps: ResolveCodexRuntimeDeps = {}): LoadedEffortClampDiagnostic | null {
  const configDir = deps.configDir ?? getConfigDir();
  try {
    const raw = JSON.parse(readUtf8(deps, codexRuntimeClampStatePath(configDir))) as PersistedClampState;
    if (raw?.version !== 1 || !Array.isArray(raw.removedEfforts)) return null;
    return {
      runtimePath: typeof raw.runtimePath === "string" ? raw.runtimePath : "codex",
      runtimeVersion: typeof raw.runtimeVersion === "string" ? raw.runtimeVersion : null,
      removedEfforts: raw.removedEfforts.filter((item): item is string => typeof item === "string"),
      affectedModels: Array.isArray(raw.affectedModels) ? raw.affectedModels.filter((item): item is string => typeof item === "string") : [],
    };
  } catch {
    return null;
  }
}

export function persistEffortClamp(diagnostic: EffortClampDiagnostic | null, deps: ResolveCodexRuntimeDeps = {}): boolean {
  const configDir = deps.configDir ?? getConfigDir();
  const path = codexRuntimeClampStatePath(configDir);
  if (!diagnostic || diagnostic.removedEfforts.length === 0) {
    try { unlinkSync(path); } catch { /* absent is fine */ }
    return false;
  }
  const previous = loadLastEffortClamp(deps);
  const setKey = (values: readonly string[]) => JSON.stringify([...new Set(values)].sort());
  if (previous && previous.runtimePath === diagnostic.runtimePath && previous.runtimeVersion === diagnostic.runtimeVersion
    && setKey(previous.removedEfforts) === setKey(diagnostic.removedEfforts)
    && setKey(previous.affectedModels) === setKey(diagnostic.affectedModels)) return false;
  const payload: PersistedClampState = {
    version: 1,
    updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    runtimePath: diagnostic.runtimePath,
    runtimeVersion: diagnostic.runtimeVersion,
    removedEfforts: diagnostic.removedEfforts,
    affectedModels: diagnostic.affectedModels,
  };
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return true;
}

export const displayCodexRuntimePath = (command: string): string => (command === "codex" ? "codex" : redactUserPath(command));

export function parseCodexVersionOutput(raw: string): string | null {
  const text = String(raw || "").trim();
  if (!text) return null;
  return text.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

/** Compare dotted Codex versions. Returns negative if a < b. */
export function compareCodexVersions(a: string | null, b: string | null): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const parse = (value: string) => {
    const dash = value.indexOf("-");
    const core = dash < 0 ? value : value.slice(0, dash);
    const pre = dash < 0 ? "" : value.slice(dash + 1);
    return {
      parts: core.split(".").map(part => Number.parseInt(part, 10) || 0),
      preParts: pre ? pre.split(".").map(part => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part)) : [],
    };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.parts.length, right.parts.length); i += 1) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.preParts.length === 0 && right.preParts.length > 0) return 1;
  if (left.preParts.length > 0 && right.preParts.length === 0) return -1;
  for (let i = 0; i < Math.max(left.preParts.length, right.preParts.length); i += 1) {
    const lp = left.preParts[i];
    const rp = right.preParts[i];
    if (lp === undefined) return -1;
    if (rp === undefined) return 1;
    if (typeof lp === "number" && typeof rp === "number") {
      if (lp !== rp) return lp - rp;
      continue;
    }
    if (typeof lp === "number") return -1;
    if (typeof rp === "number") return 1;
    if (lp !== rp) return lp < rp ? -1 : 1;
  }
  return 0;
}

export const codexVersionSupportsPersistent = (version: string | null): boolean => compareCodexVersions(version, "0.177.0") >= 0;
export const codexVersionSupportsCustomEfforts = (version: string | null): boolean => compareCodexVersions(version, "0.138.0") >= 0;

export function liveRemovedEfforts(diagnostic: EffortClampDiagnostic | null | undefined): readonly string[] {
  return diagnostic ? diagnostic.removedEfforts.filter(effort => !UNCLAMPABLE_REASONING_EFFORTS.has(effort)) : [];
}

/** True when a persisted clamp diagnostic still applies to the selected runtime (known version mismatch wins over path match). */
export function effortClampAppliesToRuntime(
  diagnostic: EffortClampDiagnostic | null | undefined,
  runtime: Pick<ResolvedCodexRuntime, "command" | "version">,
): boolean {
  if (!diagnostic || liveRemovedEfforts(diagnostic).length === 0) return false;
  if (sameRuntimeCommand(diagnostic.runtimePath, runtime.command)) {
    return diagnostic.runtimeVersion && runtime.version ? diagnostic.runtimeVersion === runtime.version : true;
  }
  return Boolean(diagnostic.runtimeVersion && runtime.version && diagnostic.runtimeVersion === runtime.version);
}

export function formatRuntimeLogLine(runtime: ResolvedCodexRuntime): string {
  return `[opencodex] Codex runtime: ${displayCodexRuntimePath(runtime.command)} (version=${runtime.version ?? "unknown"}, source=${runtime.source})`;
}

export function formatClampLogLines(diagnostic: EffortClampDiagnostic): string[] {
  return [`[opencodex] Removed unsupported reasoning efforts: ${diagnostic.removedEfforts.join(", ")}`];
}
