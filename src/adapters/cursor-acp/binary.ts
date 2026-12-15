/**
 * Locating the official Cursor CLI (`cursor-agent`), checking its executable identity, and
 * refusing the unified Grok Build binary when it shadows `cursor-agent`.
 *
 * Mirrors GOAT2 `goat2-engine-cursor` (`args.rs`, `probe.rs`, `unified.rs`, `flavor.rs`):
 * - Default binary is `cursor-agent` (never bare `agent`), overrideable via an absolute
 *   `OPENCODEX_CURSOR_ACP_BIN` path.
 * - A version verdict is cached per `(realpath, dev/ino/size/mtime/ctime)` identity so a replaced
 *   binary is always re-probed; unreadable probes are never cached.
 * - Grok Build detection runs on `--version` output (with canonical path + SHA-256 comparison
 *   against `grok` binaries on PATH / `~/.grok/bin` / `~/.local/bin` without executing them) AND
 *   again on ACP `initialize` `agentInfo`.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const CURSOR_ACP_DEFAULT_BIN = "cursor-agent";
export const CURSOR_ACP_BIN_ENV = "OPENCODEX_CURSOR_ACP_BIN";
export const CURSOR_ACP_DEFAULT_ARGS = ["--disable-auto-update", "acp"] as const;
export const MAX_CURSOR_VERSION_OUTPUT_LENGTH = 4096;
/** Maximum binary size hashed when checking whether `cursor-agent` is byte-identical to `grok`. */
const MAX_GROK_HASH_BYTES = 256 * 1024 * 1024;

export const CURSOR_ACP_INSTALL_HINT =
  "Install Cursor CLI (cursor-agent) from https://cursor.com/cli and sign in with `cursor-agent login`, or set CURSOR_API_KEY / OPENCODEX_CURSOR_ACP_BIN.";

export const GROK_REFUSAL_MESSAGE =
  "This program is Grok Build, not the Cursor CLI. Point the Cursor ACP provider at cursor-agent.";

export const UNIFIED_GROK_REFUSAL_MESSAGE =
  "The Cursor program is unified with Grok Build (the same binary as grok on this machine). Use the Grok provider, or install the standalone Cursor CLI (cursor-agent) for Cursor.";

/** Extract a numeric version token from output such as `cursor-agent v2026.12.01` or `1.2.3`. */
export function parseCursorVersion(output: string): string | undefined {
  if (output.length > MAX_CURSOR_VERSION_OUTPUT_LENGTH) return undefined;
  for (const rawToken of output.split(/\s+/)) {
    const token = rawToken.replace(/^[^A-Za-z0-9.]+|[^A-Za-z0-9.]+$/g, "");
    const version = token.startsWith("v") ? token.slice(1) : token;
    const parts = version.split(".");
    const major = parts[0];
    const minor = parts[1];
    if (
      major && minor
      && /^\d+$/.test(major)
      && /^\d+$/.test(minor)
    ) {
      return version;
    }
  }
  return undefined;
}

/** True when `--version` output identifies Grok Build instead of Cursor CLI. */
export function isGrokVersionOutput(output: string): boolean {
  return output.toLowerCase().includes("grok");
}

/**
 * Inspect ACP `initialize` result for Grok Build identity (`agentInfo.name`, `agentInfo.title`,
 * `agentInfo.version`, or flat `agentName` / `agentTitle` / `agentVersion`).
 */
export function cursorInitializeRefusal(initResult: unknown): string | undefined {
  if (!initResult || typeof initResult !== "object" || Array.isArray(initResult)) return undefined;
  const r = initResult as Record<string, unknown>;
  const info = r.agentInfo && typeof r.agentInfo === "object" && !Array.isArray(r.agentInfo)
    ? r.agentInfo as Record<string, unknown>
    : undefined;
  const fields = [
    info?.name,
    info?.title,
    info?.version,
    r.agentName,
    r.agentTitle,
    r.agentVersion,
  ];
  for (const field of fields) {
    if (typeof field === "string" && field.toLowerCase().includes("grok")) {
      return GROK_REFUSAL_MESSAGE;
    }
  }
  return undefined;
}

/** Resolve the configured absolute override, else `cursor-agent` on PATH. */
export function resolveCursorBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
): string | undefined {
  const override = env[CURSOR_ACP_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;
  return which(CURSOR_ACP_DEFAULT_BIN) ?? undefined;
}

export interface CursorExecutable {
  path: string;
  identity: string;
}

export function readCursorExecutable(binary: string): CursorExecutable | undefined {
  try {
    const path = realpathSync(binary);
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      path,
      identity: [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0"),
    };
  } catch {
    return undefined;
  }
}

function fileSha256(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_GROK_HASH_BYTES) return undefined;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

function discoverGrokPaths(pathEnv: string | undefined, home: string | undefined, platform: NodeJS.Platform): string[] {
  const names = platform === "win32" ? ["grok.exe", "grok.cmd", "grok"] : ["grok"];
  const dirs: string[] = [];
  if (pathEnv) {
    for (const entry of pathEnv.split(delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) dirs.push(trimmed);
    }
  }
  if (home) {
    dirs.push(join(home, ".grok", "bin"));
    dirs.push(join(home, ".local", "bin"));
  }
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        const real = realpathSync(candidate);
        if (seen.has(real)) continue;
        if (statSync(real).isFile()) {
          seen.add(real);
          found.push(real);
        }
      } catch { /* absent or unreadable */ }
    }
  }
  return found;
}

/**
 * Determine whether `programPath` is the same executable as any `grok` binary on `PATH`,
 * `~/.grok/bin`, or `~/.local/bin`, by canonical path or SHA-256 digest. Nothing discovered here is
 * executed.
 */
export function sharesGrokBuildBinary(
  programPath: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let cursorReal: string;
  try {
    cursorReal = realpathSync(programPath);
    if (!statSync(cursorReal).isFile()) return false;
  } catch {
    return false;
  }
  const home = env.HOME || env.USERPROFILE;
  const grokPaths = discoverGrokPaths(env.PATH, home, platform);
  if (grokPaths.length === 0) return false;
  if (grokPaths.includes(cursorReal)) return true;
  const cursorHash = fileSha256(cursorReal);
  if (!cursorHash) return false;
  for (const grokPath of grokPaths) {
    if (fileSha256(grokPath) === cursorHash) return true;
  }
  return false;
}

export type CursorVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: "grok_unified" | "grok_binary"; message: string; version?: string }
  | { ok: false; reason: "unreadable"; message: string };

export type RunCursorVersion = (binary: string) => Promise<string | undefined>;

const versionCache = new Map<string, { identity: string; verdict: CursorVersionProbe }>();

/**
 * Probe `cursor-agent --version` once per executable identity. Refuses Grok Build binaries
 * immediately; unreadable probes are never cached so a fixed install recovers.
 */
export async function probeCursorVersion(
  binary: string,
  run: RunCursorVersion,
  checkUnifiedGrok: (path: string) => boolean = path => sharesGrokBuildBinary(path),
): Promise<CursorVersionProbe> {
  const executable = readCursorExecutable(binary);
  if (!executable) {
    return { ok: false, reason: "unreadable", message: CURSOR_ACP_INSTALL_HINT };
  }
  const cached = versionCache.get(executable.path);
  if (cached?.identity === executable.identity) return cached.verdict;
  // Check canonical path / SHA-256 against local `grok` binaries BEFORE spawning `--version`,
  // so a unified Grok Build binary cannot slip past even if its `--version` omits the word "grok".
  if (checkUnifiedGrok(executable.path)) {
    const verdict: CursorVersionProbe = {
      ok: false,
      reason: "grok_unified",
      message: UNIFIED_GROK_REFUSAL_MESSAGE,
    };
    versionCache.set(executable.path, { identity: executable.identity, verdict });
    return verdict;
  }
  const output = await run(executable.path);
  if (readCursorExecutable(binary)?.identity !== executable.identity) {
    return { ok: false, reason: "unreadable", message: "Cursor CLI binary changed during startup." };
  }
  if (output === undefined) {
    return { ok: false, reason: "unreadable", message: "Cursor CLI (cursor-agent) version could not be read." };
  }
  const version = parseCursorVersion(output);
  if (isGrokVersionOutput(output)) {
    const verdict: CursorVersionProbe = {
      ok: false,
      reason: "grok_binary",
      message: GROK_REFUSAL_MESSAGE,
      ...(version ? { version } : {}),
    };
    versionCache.set(executable.path, { identity: executable.identity, verdict });
    return verdict;
  }
  if (!version) {
    return { ok: false, reason: "unreadable", message: "Cursor CLI (cursor-agent) version could not be parsed." };
  }
  const verdict: CursorVersionProbe = { ok: true, version };
  versionCache.set(executable.path, { identity: executable.identity, verdict });
  return verdict;
}

export function clearCursorVersionCacheForTests(): void {
  versionCache.clear();
}
