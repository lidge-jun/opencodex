/**
 * Binary discovery, executable identity tracking, and version probing for Grok Build (`grok`).
 * Delegates executable identity reading, numeric version parsing, and identity-keyed caching to
 * `acp-core/binary.ts`.
 */
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  createAcpVersionProbeCache,
  parseNumericVersionToken,
  readAcpExecutable,
  type AcpExecutable,
} from "../acp-core/binary";
import { extractAcpAgentIdentityFields } from "../acp-core/framing";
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

export type { AcpExecutable as GrokExecutable };
export { readAcpExecutable as readGrokExecutable };

/** Extract a numeric version token from output such as `grok 1.0.116 (d45bc0d81417) [stable]`. */
export function parseGrokVersion(output: string): string | undefined {
  return parseNumericVersionToken(output, MAX_GROK_VERSION_OUTPUT_LENGTH);
}

/** True when `--version` output clearly belongs to a standalone Cursor binary rather than Grok Build. */
export function isStandaloneCursorVersionOutput(output: string): boolean {
  const lower = output.toLowerCase();
  return lower.includes("cursor") && !lower.includes("grok");
}

/**
 * Inspect ACP `initialize` result and refuse if the agent explicitly identifies as a non-Grok CLI
 * (e.g., standalone `cursor-agent`, `vibe`, or `antigravity`).
 */
export function grokInitializeRefusal(initResult: unknown): string | undefined {
  const fields = extractAcpAgentIdentityFields(initResult);
  if (fields.length === 0) return undefined;
  const joined = fields.join(" ").toLowerCase();
  return !joined.includes("grok") && (joined.includes("cursor") || joined.includes("vibe") || joined.includes("antigravity"))
    ? GROK_NON_GROK_BINARY_MESSAGE
    : undefined;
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
  if (home) dirs.push(join(home, ".grok", "bin"), join(home, ".local", "bin"));
  if (platform !== "win32") dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export type GrokVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: "not_grok" | "unreadable"; message: string; version?: string };

export type RunGrokVersion = (binary: string) => Promise<string | undefined>;

const versionCache = createAcpVersionProbeCache<GrokVersionProbe>();

/** Probe `grok --version` once per executable identity. */
export function probeGrokVersion(binary: string, run: RunGrokVersion): Promise<GrokVersionProbe> {
  return versionCache.probe({
    binary,
    run,
    onMissing: () => ({ ok: false, reason: "unreadable", message: GROK_ACP_INSTALL_HINT }),
    onChanged: () => ({ ok: false, reason: "unreadable", message: "Grok Build CLI binary changed during startup." }),
    onUnreadable: () => ({ ok: false, reason: "unreadable", message: "Grok Build CLI (`grok`) version could not be read." }),
    evaluate: output => {
      const version = parseGrokVersion(output);
      if (isStandaloneCursorVersionOutput(output)) {
        return {
          verdict: { ok: false, reason: "not_grok", message: GROK_NON_GROK_BINARY_MESSAGE, ...(version ? { version } : {}) },
          cache: true,
        };
      }
      if (!version) {
        return {
          verdict: { ok: false, reason: "unreadable", message: "Grok Build CLI (`grok`) version could not be parsed." },
          cache: false,
        };
      }
      return { verdict: { ok: true, version }, cache: true };
    },
  });
}

export function clearGrokVersionCacheForTests(): void {
  versionCache.clear();
}
