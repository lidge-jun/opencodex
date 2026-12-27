/**
 * Binary discovery, executable identity tracking, and version probing for Grok Build (`grok`).
 *
 * Resolves an explicit absolute `OPENCODEX_GROK_ACP_BIN` override (a relative override is refused
 * and never falls back to discovery), then `grok` on `PATH`, then standard user install locations
 * (`~/.grok/bin`, `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`). Caches version verdicts
 * keyed by `(realpath, dev, ino, size, mtimeNs, ctimeNs)`; unreadable probes are never cached.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createAcpProcessRegistry, trackAcpChild, type AcpChildProcess } from "../acp-core/process";

/** Shared synchronous exit-time process registry for all `grok-acp` turn and probe children. */
export const grokProcessRegistry = createAcpProcessRegistry();
let grokExitHookInstalled = false;

export function ensureGrokExitHook(): void {
  if (grokExitHookInstalled) return;
  grokExitHookInstalled = true;
  process.once("exit", () => grokProcessRegistry.killAll());
}

export function trackGrokProcess(child: AcpChildProcess): () => void {
  ensureGrokExitHook();
  return trackAcpChild(child, grokProcessRegistry);
}

export const GROK_ACP_DEFAULT_BIN = "grok";
export const GROK_ACP_BIN_ENV = "OPENCODEX_GROK_ACP_BIN";
/** Default stdio ACP launch args: enforces default permission mode and disables shared interactive leader collision. */
export const GROK_ACP_DEFAULT_ARGS = ["--permission-mode", "default", "agent", "--no-leader", "stdio"] as const;
export const MAX_GROK_VERSION_OUTPUT_LENGTH = 4096;

export const GROK_ACP_INSTALL_HINT =
  "Install Grok Build CLI (`grok`) and sign in with `grok login`, or set OPENCODEX_GROK_ACP_BIN to an absolute path.";

export const GROK_NON_GROK_BINARY_MESSAGE =
  "This executable does not appear to be Grok Build (`grok`). Point Grok Build (ACP) at the `grok` binary.";

/** Extract a numeric version token from output such as `grok 1.0.116 (d45bc0d81417) [stable]`. */
export function parseGrokVersion(output: string): string | undefined {
  if (output.length > MAX_GROK_VERSION_OUTPUT_LENGTH) return undefined;
  for (const rawToken of output.split(/\s+/)) {
    const token = rawToken.replace(/^[^A-Za-z0-9.]+|[^A-Za-z0-9.]+$/g, "");
    const version = token.startsWith("v") ? token.slice(1) : token;
    const parts = version.split(".");
    const major = parts[0];
    const minor = parts[1];
    if (major && minor && /^\d+$/.test(major) && /^\d+$/.test(minor)) {
      return version;
    }
  }
  return undefined;
}

/** True when `--version` output clearly belongs to a standalone Cursor binary rather than Grok Build. */
export function isStandaloneCursorVersionOutput(output: string): boolean {
  const lower = output.toLowerCase();
  return lower.includes("cursor") && !lower.includes("grok");
}

/**
 * Inspect ACP `initialize` result and refuse if the agent explicitly identifies as a non-Grok
 * CLI (e.g., standalone `cursor-agent`, `vibe`, or `antigravity`). Note: `grok` 1.0.116 may omit
 * `agentInfo`, so an absent `agentInfo` is accepted after `--version` verification.
 */
export function grokInitializeRefusal(initResult: unknown): string | undefined {
  if (!initResult || typeof initResult !== "object" || Array.isArray(initResult)) return undefined;
  const r = initResult as Record<string, unknown>;
  const info = r.agentInfo && typeof r.agentInfo === "object" && !Array.isArray(r.agentInfo)
    ? r.agentInfo as Record<string, unknown>
    : undefined;
  const fields = [info?.name, info?.title, info?.version, r.agentName, r.agentTitle, r.agentVersion]
    .filter((f): f is string => typeof f === "string");
  if (fields.length === 0) return undefined;
  const joined = fields.join(" ").toLowerCase();
  if (!joined.includes("grok") && (joined.includes("cursor") || joined.includes("vibe") || joined.includes("antigravity"))) {
    return GROK_NON_GROK_BINARY_MESSAGE;
  }
  return undefined;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolve explicit absolute `OPENCODEX_GROK_ACP_BIN`, else `grok` on PATH or common install dirs. */
export function resolveGrokBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env[GROK_ACP_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;

  const onPath = which(GROK_ACP_DEFAULT_BIN);
  if (onPath) return onPath;

  const home = env.HOME || env.USERPROFILE;
  const names = platform === "win32" ? ["grok.exe", "grok.cmd", "grok"] : ["grok"];
  const dirs: string[] = [];
  if (home) {
    dirs.push(join(home, ".grok", "bin"));
    dirs.push(join(home, ".local", "bin"));
  }
  if (platform !== "win32") {
    dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  }
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface GrokExecutable {
  path: string;
  identity: string;
}

export function readGrokExecutable(binary: string): GrokExecutable | undefined {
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

export type GrokVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: "not_grok" | "unreadable"; message: string; version?: string };

export type RunGrokVersion = (binary: string) => Promise<string | undefined>;

const versionCache = new Map<string, { identity: string; verdict: GrokVersionProbe }>();

/**
 * Probe `grok --version` once per executable identity. Refuses standalone non-Grok binaries;
 * unreadable probes are never cached so a fixed install recovers immediately.
 */
export async function probeGrokVersion(
  binary: string,
  run: RunGrokVersion,
): Promise<GrokVersionProbe> {
  const executable = readGrokExecutable(binary);
  if (!executable) {
    return { ok: false, reason: "unreadable", message: GROK_ACP_INSTALL_HINT };
  }
  const cached = versionCache.get(executable.path);
  if (cached?.identity === executable.identity) return cached.verdict;

  const output = await run(executable.path);
  if (readGrokExecutable(binary)?.identity !== executable.identity) {
    return { ok: false, reason: "unreadable", message: "Grok Build CLI binary changed during startup." };
  }
  if (output === undefined) {
    return { ok: false, reason: "unreadable", message: "Grok Build CLI (`grok`) version could not be read." };
  }
  const version = parseGrokVersion(output);
  if (isStandaloneCursorVersionOutput(output)) {
    const verdict: GrokVersionProbe = {
      ok: false,
      reason: "not_grok",
      message: GROK_NON_GROK_BINARY_MESSAGE,
      ...(version ? { version } : {}),
    };
    versionCache.set(executable.path, { identity: executable.identity, verdict });
    return verdict;
  }
  if (!version) {
    return { ok: false, reason: "unreadable", message: "Grok Build CLI (`grok`) version could not be parsed." };
  }
  const verdict: GrokVersionProbe = { ok: true, version };
  versionCache.set(executable.path, { identity: executable.identity, verdict });
  return verdict;
}

export function clearGrokVersionCacheForTests(): void {
  versionCache.clear();
}
