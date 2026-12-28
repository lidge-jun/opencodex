/**
 * Locating the official `codex` CLI binary for the `codex-app-server` provider adapter.
 *
 * An explicit absolute `OPENCODEX_CODEX_APP_SERVER_BIN` override wins and is never replaced by
 * discovery; a relative override is refused fail-closed. Otherwise PATH is searched, followed by
 * standard POSIX user/homebrew install locations for minimal-PATH service environments. Only an
 * executable regular file (verified after symlink resolution) is accepted; the original absolute
 * path is preserved for execution so multi-command launchers (such as `codex -> vp`) keep their
 * `argv[0]` command identity.
 */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const CODEX_APP_SERVER_BIN_ENV = "OPENCODEX_CODEX_APP_SERVER_BIN";
export const CODEX_APP_SERVER_COMMAND = "codex";
export const CODEX_APP_SERVER_INSTALL_HINT =
  "Install Codex CLI (`npm i -g @openai/codex`), sign in via an isolated profile, or set OPENCODEX_CODEX_APP_SERVER_BIN to an absolute path.";

/** Standard POSIX install locations tried after PATH, in order. */
export function codexAppServerInstallCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") return [];
  const envHome = env.HOME?.trim();
  const home = envHome && isAbsolute(envHome) ? envHome : homedir();
  const shared = [`/usr/local/bin/${CODEX_APP_SERVER_COMMAND}`, `/opt/homebrew/bin/${CODEX_APP_SERVER_COMMAND}`];
  return isAbsolute(home) ? [join(home, ".local", "bin", CODEX_APP_SERVER_COMMAND), ...shared] : shared;
}

function isExecutableRegularFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const resolved = realpathSync(candidate);
    if (!statSync(resolved).isFile()) return false;
    if (platform !== "win32") accessSync(resolved, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the configured absolute override, else `codex` on PATH, else a standard POSIX candidate. */
export function resolveCodexAppServerBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env[CODEX_APP_SERVER_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;
  return which(CODEX_APP_SERVER_COMMAND)
    ?? codexAppServerInstallCandidates(env, platform).find(candidate => isExecutableRegularFile(candidate, platform));
}

/**
 * Validate that `binary` resolves to an executable regular file, returning its original absolute
 * path (preserving symlink command names for multi-call launchers like `codex -> vp`), or undefined.
 */
export function readCodexAppServerExecutable(
  binary: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = binary.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  try {
    const resolved = realpathSync(trimmed);
    if (!statSync(resolved).isFile()) return undefined;
    if (platform !== "win32") accessSync(resolved, constants.X_OK);
    return resolve(trimmed);
  } catch {
    return undefined;
  }
}
