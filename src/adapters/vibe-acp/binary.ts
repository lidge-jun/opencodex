/**
 * Locating Mistral Vibe's ACP executable (`vibe-acp`, `mistral-vibe-acp`) for one local turn.
 *
 * An absolute `OPENCODEX_VIBE_ACP_BIN` wins and is never replaced by discovery; a relative one is
 * refused. Otherwise PATH is searched across ACP-speaking executables only (`vibe-acp` first, then
 * `mistral-vibe-acp` — never plain `vibe` TUI), then standard POSIX install directories for
 * minimal-PATH Desktop/service launches. A candidate counts only as an executable regular file.
 * Windows uses PATH only.
 */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export const VIBE_ACP_BIN_ENV = "OPENCODEX_VIBE_ACP_BIN";
export const VIBE_ACP_COMMAND = "vibe-acp";
export const VIBE_ACP_COMMANDS = ["vibe-acp", "mistral-vibe-acp"] as const;
export const VIBE_ACP_BINARY_NAME_PATTERN = /^(?:mistral-)?vibe-acp(?:\.exe|\.cmd)?$/i;
export const VIBE_ACP_INSTALL_HINT = "Install Mistral Vibe (`uv tool install mistral-vibe`), sign in once by running `vibe`, or set OPENCODEX_VIBE_ACP_BIN to the absolute path of vibe-acp.";

/** True when a discovered path basename matches an ACP-speaking Mistral Vibe executable. */
export function isRecognizedVibeAcpBinaryName(binaryPath: string): boolean {
  const base = basename(binaryPath.trim());
  return base.length > 0 && VIBE_ACP_BINARY_NAME_PATTERN.test(base);
}

/** POSIX install locations tried after PATH, in order. */
export function vibeAcpInstallCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [];
  const envHome = env.HOME?.trim();
  const home = envHome && isAbsolute(envHome) ? envHome : homedir();
  const shared = [`/usr/local/bin/${VIBE_ACP_COMMAND}`, `/opt/homebrew/bin/${VIBE_ACP_COMMAND}`];
  return isAbsolute(home) ? [join(home, ".local", "bin", VIBE_ACP_COMMAND), ...shared] : shared;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The configured absolute override, else ACP executable on PATH (`vibe-acp` first), else first executable install candidate. */
export function resolveVibeAcpBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env[VIBE_ACP_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;
  for (const command of VIBE_ACP_COMMANDS) {
    const found = which(command);
    if (found && isRecognizedVibeAcpBinaryName(found)) return found;
  }
  return vibeAcpInstallCandidates(env, platform).find(isExecutableFile);
}

/** The real path of an executable regular file, or undefined. */
export function readVibeAcpExecutable(binary: string): string | undefined {
  try {
    const path = realpathSync(binary);
    if (!statSync(path).isFile()) return undefined;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}
