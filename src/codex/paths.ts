import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { expandUserPath } from "../config";
import { defaultCodexHome } from "./home";
import { codexHomeIsAbsent } from "./codex-home-owner";
import { rootAssignmentKey, rootSourceLines, sourceAssignment } from "./toml-source-lines";

function resolveCodexHome(): string {
  const raw = process.env.CODEX_HOME?.trim();
  if (raw) {
    const path = resolve(expandUserPath(raw));
    let stat;
    try {
      stat = statSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && codexHomeIsAbsent(path)) return path;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`CODEX_HOME points to ${raw}, but that path could not be read: ${message}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`CODEX_HOME points to ${raw}, but that path is not a directory`);
    }
    return realpathSync.native(path);
  }

  return defaultCodexHome();
}

export const CODEX_HOME = resolveCodexHome();
export const CODEX_CONFIG_PATH = join(CODEX_HOME, "config.toml");
export const CODEX_PROFILE_PATH = join(CODEX_HOME, "opencodex.config.toml");
export const DEFAULT_CATALOG_PATH = join(CODEX_HOME, "opencodex-catalog.json");
export const CODEX_MODELS_CACHE_PATH = join(CODEX_HOME, "models_cache.json");

/** Runtime CODEX_HOME lookup (honors CODEX_HOME env changes after import). */
export function getCodexHome(): string {
  return resolveCodexHome();
}

export interface CodexSqliteHomeDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: () => string;
  driveCwd?: (drive: string) => string | undefined;
  codexHome?: string;
  readConfig?: (path: string) => string;
}

type RootTomlStringState =
  | { kind: "absent" }
  | { kind: "value"; value: string }
  | { kind: "invalid" };

/**
 * Parse the authoritative SQLite setting without changing the tolerant helper
 * used by injection/catalog readers. History ownership must distinguish a
 * missing key from a present value that Codex cannot interpret as a path.
 */
function readAuthoritativeRootTomlString(content: string, key: string): RootTomlStringState {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(content);
  } catch {
    return { kind: "invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "invalid" };
  const root = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(root, key)) return { kind: "absent" };
  const value = root[key];
  if (typeof value !== "string" || value.trim() === "") return { kind: "invalid" };
  return { kind: "value", value: value.trim() };
}

/**
 * Resolve Codex's SQLite state root at call time.
 *
 * Codex permits SQLite-backed state to live outside CODEX_HOME, especially for
 * Windows Desktop sessions whose app-server runs in WSL. Keep the precedence
 * identical to Codex: root config, then environment, then the effective home.
 */
export function resolveCodexSqliteHome(deps: CodexSqliteHomeDeps = {}): string {
  const codexHome = deps.codexHome ?? getCodexHome();
  const readConfig = deps.readConfig ?? (path => readFileSync(path, "utf8"));
  const configPath = join(codexHome, "config.toml");
  let configured: RootTomlStringState = { kind: "absent" };
  try {
    configured = readAuthoritativeRootTomlString(readConfig(configPath), "sqlite_home");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new Error(
        `Codex config could not be read while resolving sqlite_home: ${configPath}`,
        { cause },
      );
    }
    // A genuinely absent config cannot contain the authoritative root override,
    // so only ENOENT may continue to the documented environment/home fallback.
  }
  if (configured.kind === "invalid") {
    throw new Error(`Codex config has an invalid sqlite_home setting: ${configPath}`);
  }
  const raw = configured.kind === "value"
    ? configured.value
    : (deps.env ?? process.env).CODEX_SQLITE_HOME?.trim() || "";
  if (!raw) return codexHome;
  const expanded = expandUserPath(raw);
  const root = process.platform === "win32" ? win32.parse(expanded).root : "";
  const driveRelative = /^[a-z]:$/i.test(root);
  if (driveRelative || root.length === 1) {
    // Both D:sqlite and a rooted path without a drive need the caller's
    // context. The isolated Bun process may be running on a different drive.
    const caller = (deps.cwd ?? process.cwd)();
    if (!win32.isAbsolute(caller) || win32.parse(caller).root.length <= 1) {
      throw new Error("Cannot resolve sqlite_home without the caller's Windows volume");
    }
    const drive = root.toUpperCase();
    if (!driveRelative || caller.slice(0, 2).toUpperCase() === drive) return win32.resolve(caller, expanded);

    // A mismatched caller drive would let win32.resolve fall back to the
    // probe cwd. Supply a verified base on the requested drive instead.
    const env = deps.env ?? process.env;
    const saved = deps.driveCwd ? deps.driveCwd(drive) : env[`=${drive}`] ?? env[`=${drive.toLowerCase()}`];
    const base = saved ?? `${drive}\\`;
    if (!win32.isAbsolute(base) || base.slice(0, 2).toUpperCase() !== drive) {
      throw new Error("Invalid Windows drive directory for sqlite_home");
    }
    return win32.resolve(base, expanded);
  }
  return isAbsolute(expanded) ? resolve(expanded) : resolve((deps.cwd ?? process.cwd)(), expanded);
}

/** Active Codex thread-state database, derived from the call-time SQLite root. */
export function resolveCodexStateDbPath(deps: CodexSqliteHomeDeps = {}): string {
  return join(resolveCodexSqliteHome(deps), "state_5.sqlite");
}

/** Active Codex diagnostic-log database, derived from the call-time SQLite root. */
export function resolveCodexLogsDbPath(deps: CodexSqliteHomeDeps = {}): string {
  return join(resolveCodexSqliteHome(deps), "logs_2.sqlite");
}

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function parseTomlString(raw: string): string {
  if (raw.startsWith("\"")) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw.slice(1, -1);
}

export function readRootTomlString(content: string, key: string): string | null {
  const { lines, rootEnd } = rootSourceLines(content);
  for (let i = 0; i < rootEnd; i++) {
    if (!lines[i].structural || rootAssignmentKey(lines[i].text) !== key) continue;
    const value = sourceAssignment(lines, i, rootEnd)?.value;
    if (typeof value === "string") return value;
  }
  return null;
}

export function resolveCodexConfigPath(path: string): string {
  return isAbsolute(path) ? path : join(CODEX_HOME, path);
}

// ---------------------------------------------------------------------------
// Active Codex home resolution.
//
// These resolve `CODEX_HOME` at call time rather than at import time, which is
// what lets a test or a sibling-home probe point fixture state somewhere else
// after this module has already loaded. They live here, next to the constants
// they fall back to, so a caller that only needs a path never has to reach the
// catalog parser.
// ---------------------------------------------------------------------------

export function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function activeCodexHome(): string | null {
  const raw = process.env.CODEX_HOME?.trim();
  if (!raw) return null;
  const path = resolve(expandUserPath(raw));
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export function activeCodexConfigPath(): string {
  const home = activeCodexHome();
  return home ? join(home, "config.toml") : CODEX_CONFIG_PATH;
}

export function activeDefaultCatalogPath(): string {
  const home = activeCodexHome();
  return home ? join(home, "opencodex-catalog.json") : DEFAULT_CATALOG_PATH;
}

export function activeCodexModelsCachePath(): string {
  const home = activeCodexHome();
  return home ? join(home, "models_cache.json") : CODEX_MODELS_CACHE_PATH;
}

export function resolveActiveCodexConfigPath(path: string): string {
  const home = activeCodexHome();
  return home ? resolve(home, path) : resolveCodexConfigPath(path);
}

export function isDefaultCatalogPath(path: string): boolean {
  return samePath(path, activeDefaultCatalogPath());
}

function catalogPathApi(configPath: string) {
  return process.platform === "win32" || /^(?:[a-z]:[\\/]|\\\\)/i.test(configPath) ? win32 : posix;
}

/** Resolve a catalog binding against the config directory, with Codex's POSIX home expansion. */
export function resolveCodexCatalogPath(configPath: string, binding: string): string {
  const path = catalogPathApi(configPath);
  if (path === posix && (binding === "~" || binding.startsWith("~/"))) {
    const home = homedir();
    if (home) binding = path.join(home, binding.slice(2));
  }
  return path.resolve(path.dirname(configPath), binding);
}

export function defaultCodexCatalogPathForConfig(configPath: string): string {
  return resolveCodexCatalogPath(configPath, basename(DEFAULT_CATALOG_PATH));
}

/** Compare resolved catalog paths, including legacy Windows spellings and aliases of the config directory. */
export function sameCodexCatalogPath(configPath: string, left: string, right: string): boolean {
  const path = catalogPathApi(configPath);
  const a = resolveCodexCatalogPath(configPath, left);
  const b = resolveCodexCatalogPath(configPath, right);
  const windows = path === win32;
  const comparable = (value: string) => windows ? win32.toNamespacedPath(value).toLowerCase() : value;
  if (comparable(a) === comparable(b)) return true;
  // Canonicalize the parent only. A catalog-file symlink cannot identify a managed binding.
  const aName = path.basename(a), bName = path.basename(b);
  if (windows !== (process.platform === "win32")
    || (windows ? aName.toLowerCase() !== bName.toLowerCase() : aName !== bName)) return false;
  try {
    return comparable(realpathSync.native(path.dirname(a))) === comparable(realpathSync.native(path.dirname(b)));
  } catch {
    return false;
  }
}

/** The sibling form works in both Windows and WSL when they share a Codex home. */
export function codexCatalogBindingForPath(configPath: string, catalogPath: string): string {
  const name = catalogPathApi(configPath).basename(catalogPath);
  return sameCodexCatalogPath(configPath, name, catalogPath) ? name : catalogPath;
}

/** Read the configured binding, with no fallback when it cannot be read or is absent. */
export function readCodexCatalogBinding(configPath?: string, configText?: string): string | null {
  try {
    configPath ??= activeCodexConfigPath();
    const binding = readRootTomlString(configText ?? readFileSync(configPath, "utf8"), "model_catalog_json");
    return binding ? resolveCodexCatalogPath(configPath, binding) : null;
  } catch { return null; }
}

/** Only an absent file or a readable, valid root without a binding proves the hub catalog is unbound. */
export function hasUnboundCodexCatalog(configPath: string): boolean {
  try {
    const root = Bun.TOML.parse(readFileSync(configPath, "utf8"));
    return !Object.hasOwn(root, "model_catalog_json");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function readCodexCatalogPath(): string {
  const configPath = activeCodexConfigPath();
  return readCodexCatalogBinding(configPath) ?? defaultCodexCatalogPathForConfig(configPath);
}

/**
 * Resolve the configured catalog without consulting ambient CODEX_HOME again.
 *
 * `configText` is for a caller that has already read that same `config.toml` under
 * its own constraints - the prompt-text probe reads it bounded, on the request
 * thread - so resolving the catalog does not cost a second, unbounded read of the
 * file the caller is holding. Omitting it keeps the original behaviour.
 */
export function readCodexCatalogPathForHome(codexHome: string, configText?: string): string {
  const configPath = join(codexHome, "config.toml");
  return readCodexCatalogBinding(configPath, configText) ?? defaultCodexCatalogPathForConfig(configPath);
}
