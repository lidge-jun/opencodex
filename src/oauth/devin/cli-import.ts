import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** Absolute-path override, for a CLI installed somewhere this resolver does not model. */
export const DEVIN_CLI_CREDENTIALS_ENV = "OPENCODEX_DEVIN_CLI_CREDENTIALS";

export interface DevinCliLoginDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  read?: (path: string) => string;
}

/**
 * Where the CLI keeps its own credential.
 *
 * Measured on a live install: `$XDG_DATA_HOME/devin/credentials.toml`, i.e.
 * `~/.local/share/devin/...`, which `devin auth status` prints. Note this is the
 * DATA dir, not the config dir — an earlier draft guessed `~/.config` and was
 * wrong. The Windows branch mirrors the CLI's own installer.
 */
export function devinCliCredentialsPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env[DEVIN_CLI_CREDENTIALS_ENV]?.trim();
  // Absolute only. A relative override would resolve against whatever directory
  // the proxy happens to be running in, which is not a location a user can mean.
  if (override && (override.startsWith("/") || /^[A-Za-z]:[\\/]/.test(override))) return override;
  const paths = platform === "win32" ? win32 : posix;
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || paths.join(homedir(), "AppData", "Roaming");
    return paths.join(appData, "devin", "credentials.toml");
  }
  const dataHome = env.XDG_DATA_HOME?.trim() || paths.join(homedir(), ".local", "share");
  return paths.join(dataHome, "devin", "credentials.toml");
}

export interface DevinCliCredentialFile {
  apiKey: string;
  apiServerUrl: string;
}

/**
 * Upper bound on the credential file we are willing to parse.
 *
 * The measured file is four short lines. Reading an arbitrarily large file into
 * a string and running two global-ish regexes over it is work we never need to
 * do, and a file this size is not the CLI's.
 */
const DEVIN_CLI_CREDENTIALS_MAX_BYTES = 64 * 1024;

export type DevinCliCredentialOutcome =
  | { kind: "ok"; file: DevinCliCredentialFile }
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "incomplete" };

export function readDevinCliCredentialOutcome(deps: DevinCliLoginDeps = {}): DevinCliCredentialOutcome {
  const path = devinCliCredentialsPath(deps.env, deps.platform);
  const exists = deps.exists ?? existsSync;
  if (!exists(path)) return { kind: "missing" };
  let raw: string;
  try {
    raw = (deps.read ?? ((p: string) => readFileSync(p, "utf8")))(path);
  } catch {
    // Nothing from the error is repeated: it carries the path, and an EACCES
    // message is not worth the risk of echoing anything read off disk.
    return { kind: "unreadable" };
  }
  if (raw.length > DEVIN_CLI_CREDENTIALS_MAX_BYTES) return { kind: "unreadable" };
  const apiKey = raw.match(/^\s*windsurf_api_key\s*=\s*"([^"]+)"/m)?.[1]?.trim();
  const apiServerUrl = raw.match(/^\s*api_server_url\s*=\s*"([^"]+)"/m)?.[1]?.trim();
  if (!apiKey || !apiServerUrl) return { kind: "incomplete" };
  return { kind: "ok", file: { apiKey, apiServerUrl } };
}

// A line matcher is therefore enough and a TOML dependency is not, and the quoted form is required
// rather than optional — an unquoted matcher would pass its own fixtures and miss the real file.
export function readDevinCliCredentialFile(deps: DevinCliLoginDeps = {}): DevinCliCredentialFile | undefined {
  const outcome = readDevinCliCredentialOutcome(deps);
  return outcome.kind === "ok" ? outcome.file : undefined;
}

/** True when a signed-in CLI credential is readable. Used for status, never for auth. */
export function devinCliSignedIn(deps: DevinCliLoginDeps = {}): boolean {
  return readDevinCliCredentialFile(deps) !== undefined;
}
