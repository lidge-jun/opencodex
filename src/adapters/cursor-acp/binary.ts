/**
 * Locating the official Cursor CLI (`cursor-agent`), checking its executable identity, and refusing
 * the unified Grok Build binary when it shadows `cursor-agent`. Version verdicts are cached per
 * executable identity via `acp-core/binary.ts`; live Grok-sharing checks always run before cache hits.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
  createAcpVersionProbeCache,
  parseNumericVersionToken,
  readAcpExecutable,
  type AcpExecutable,
} from "../acp-core/binary";
import { extractAcpAgentIdentityFields } from "../acp-core/framing";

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

export type { AcpExecutable as CursorExecutable };
export { readAcpExecutable as readCursorExecutable };

/** Extract a numeric version token from output such as `cursor-agent v2026.12.01` or `1.2.3`. */
export function parseCursorVersion(output: string): string | undefined {
  return parseNumericVersionToken(output, MAX_CURSOR_VERSION_OUTPUT_LENGTH);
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
  return extractAcpAgentIdentityFields(initResult).some(field => field.toLowerCase().includes("grok"))
    ? GROK_REFUSAL_MESSAGE
    : undefined;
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
    dirs.push(join(home, ".grok", "bin"), join(home, ".local", "bin"));
  }
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const name of names) {
      try {
        const real = realpathSync(join(dir, name));
        if (!seen.has(real) && statSync(real).isFile()) {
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
 * `~/.grok/bin`, or `~/.local/bin`, by canonical path or SHA-256 digest.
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
  const grokPaths = discoverGrokPaths(env.PATH, env.HOME || env.USERPROFILE, platform);
  if (grokPaths.length === 0) return false;
  if (grokPaths.includes(cursorReal)) return true;
  const cursorHash = fileSha256(cursorReal);
  return Boolean(cursorHash && grokPaths.some(grokPath => fileSha256(grokPath) === cursorHash));
}

export type CursorVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: "grok_unified" | "grok_binary"; message: string; version?: string }
  | { ok: false; reason: "unreadable"; message: string };

export type RunCursorVersion = (binary: string) => Promise<string | undefined>;

const versionCache = createAcpVersionProbeCache<CursorVersionProbe>();

/** Probe `cursor-agent --version` once per executable identity. */
export function probeCursorVersion(
  binary: string,
  run: RunCursorVersion,
  checkUnifiedGrok: (path: string) => boolean = path => sharesGrokBuildBinary(path),
): Promise<CursorVersionProbe> {
  return versionCache.probe({
    binary,
    run,
    onMissing: () => ({ ok: false, reason: "unreadable", message: CURSOR_ACP_INSTALL_HINT }),
    onChanged: () => ({ ok: false, reason: "unreadable", message: "Cursor CLI binary changed during startup." }),
    onUnreadable: () => ({ ok: false, reason: "unreadable", message: "Cursor CLI (cursor-agent) version could not be read." }),
    // Evaluate canonical path / SHA-256 against current local `grok` binaries BEFORE any cache hit.
    beforeCache: executable => (checkUnifiedGrok(executable.path)
      ? { ok: false, reason: "grok_unified", message: UNIFIED_GROK_REFUSAL_MESSAGE }
      : undefined),
    evaluate: output => {
      const version = parseCursorVersion(output);
      if (isGrokVersionOutput(output)) {
        return {
          verdict: { ok: false, reason: "grok_binary", message: GROK_REFUSAL_MESSAGE, ...(version ? { version } : {}) },
          cache: true,
        };
      }
      if (!version) {
        return {
          verdict: { ok: false, reason: "unreadable", message: "Cursor CLI (cursor-agent) version could not be parsed." },
          cache: false,
        };
      }
      return { verdict: { ok: true, version }, cache: true };
    },
  });
}

export function clearCursorVersionCacheForTests(): void {
  versionCache.clear();
}
