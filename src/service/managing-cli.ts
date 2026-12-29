import { existsSync, statSync } from "node:fs";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { delimiter, posix, win32 } from "node:path";
import { parseStrictSemver } from "../lib/strict-semver";
import { packageVersion } from "../lib/package-version";
import {
  registeredManagingCliInvocation,
  type ManagingCliObservation,
  type ManagingCliRole,
} from "./ownership-compatibility";
import type { ServiceInstallState } from "./state";

const VERSION_PROBE_TIMEOUT_MS = 5000;
/**
 * A `--version` spawn is the only evidence for a PATH shim; a transient timeout or a
 * busy cold start turns an unchanged manager into `unknown`, which flips both the
 * takeover answer and the compatibility token the next resolve compares. One bounded
 * retry keeps the observation stable while remaining fail-closed on a real failure.
 */
const VERSION_PROBE_ATTEMPTS = 2;

export interface ManagingCliDeps {
  /** Environment to scan PATH/PATHEXT in. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Spawn seam. Defaults to `spawnSync`. */
  spawn?: typeof spawnSync;
  /** The running binary, for the never-spawn-yourself rule. Defaults to `process.execPath`. */
  execPath?: string;
  /** This binary's own version, for the self-observation shortcut. */
  ownVersion?: () => string;
  /** Filesystem existence seam. */
  exists?: (path: string) => boolean;
  isFile?: (path: string) => boolean;
  /** Host platform override for tests. */
  platform?: NodeJS.Platform;
}

/** The first strict-semver token in a `--version` line (`opencodex 2.61.0` → `2.61.0`). */
function versionFromOutput(stdout: string): string | null {
  for (const token of stdout.trim().split(/\s+/)) {
    if (parseStrictSemver(token)) return token;
  }
  return null;
}

function probeVersionOnce(
  executable: string,
  args: readonly string[],
  deps: Required<Pick<ManagingCliDeps, "spawn" | "platform" | "env">>,
  identity: string,
): ManagingCliObservation {
  let result: SpawnSyncReturns<string>;
  try {
    const windowsShim =
      deps.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    if (windowsShim && [executable, ...args].some(part => /[&|<>^%!"()]/.test(part))) {
      return { status: "unknown", reason: "the selected Windows command shim invocation cannot be probed safely" };
    }
    // cmd /c re-parses the remainder of its command line: with more than one quoted
    // part it strips the outer quotes and truncates at the first space, so every part
    // must be quoted individually inside one wrapping pair, passed verbatim.
    const shimCommand = `"${[executable, ...args, "--version"].map(part => `"${part}"`).join(" ")}"`;
    result = deps.spawn(
      windowsShim ? (deps.env?.ComSpec ?? "cmd.exe") : executable,
      windowsShim ? ["/c", shimCommand] : [...args, "--version"],
      {
        timeout: VERSION_PROBE_TIMEOUT_MS, encoding: "utf8", stdio: "pipe",
        env: { ...deps.env, OCX_NO_DESKTOP_HANDOFF: "1" },
        windowsHide: true, ...(windowsShim ? { windowsVerbatimArguments: true } : {}),
      },
    ) as SpawnSyncReturns<string>;
  } catch (error) {
    return {
      status: "unknown",
      reason: `${identity} --version could not run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (result.error) {
    return {
      status: "unknown",
      reason: `${identity} --version did not finish: ${result.error.message}`,
    };
  }
  if (result.status !== 0) {
    return { status: "unknown", reason: `${identity} --version exited ${result.status ?? "without a code"}` };
  }
  const version = versionFromOutput(result.stdout ?? "");
  return version === null
    ? { status: "unknown", reason: `${identity} --version printed no semver` }
    : { status: "observed", version, identity };
}

function probeVersion(
  executable: string,
  args: readonly string[],
  deps: Required<Pick<ManagingCliDeps, "spawn" | "platform" | "env">>,
): ManagingCliObservation {
  const identity = [executable, ...args].join(" ");
  let observation = probeVersionOnce(executable, args, deps, identity);
  // One bounded retry, Windows only (the platform the flake family was verified on):
  // a single shim-timeout answer must not flip the fingerprint of an unchanged CLI.
  const attempts = deps.platform === "win32" ? VERSION_PROBE_ATTEMPTS : 1;
  for (let attempt = 1; observation.status !== "observed" && attempt < attempts; attempt += 1) {
    observation = probeVersionOnce(executable, args, deps, identity);
  }
  return observation;
}

/**
 * Where `ocx` resolves on PATH without spawning `where`/`which`.
 *
 * Returns the absolute candidate or null. On Windows every PATHEXT extension is tried (and
 * the bare name, for extensionless shims); elsewhere the bare name only.
 */
function findOcxOnPath(
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? env.path;
  if (!pathValue) return null;
  const pathApi = platform === "win32" ? win32 : posix;
  const extensions = platform === "win32"
    ? [...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => /^\.[A-Za-z0-9]+$/.test(ext)), ""]
    : [""];
  for (const directory of pathValue.split(platform === "win32" ? ";" : delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = pathApi.join(directory, `ocx${extension}`);
      if (exists(candidate)) return pathApi.resolve(candidate);
    }
  }
  return null;
}

function observeServiceRegistration(
  state: ServiceInstallState | null,
  deps: Required<Pick<ManagingCliDeps, "spawn" | "platform" | "env">>,
): ManagingCliObservation {
  const invocation = registeredManagingCliInvocation(state);
  if (invocation.status !== "resolved") return invocation;
  return probeVersion(invocation.executable, invocation.args, deps);
}

function observePathCli(
  deps: Required<Pick<ManagingCliDeps, "spawn" | "platform" | "env" | "execPath" | "ownVersion" | "exists" | "isFile">>,
): ManagingCliObservation {
  const found = findOcxOnPath(deps.env, deps.exists, deps.platform);
  if (!found) return { status: "absent" };
  if (!deps.isFile(found)) {
    return { status: "unknown", reason: "the selected managing CLI is not a readable file" };
  }
  const self = (deps.platform === "win32" ? win32 : posix).resolve(deps.execPath);
  if (found === self || (deps.platform === "win32" && found.toLowerCase() === self.toLowerCase())) {
    // Never spawn ourselves for our own version: the answer is already in hand, and the
    // recursion that produced it is the #5418 regression.
    return { status: "observed", version: deps.ownVersion(), identity: found };
  }
  return probeVersion(found, [], deps);
}

export function observeManagingClis(
  state: ServiceInstallState | null,
  deps: ManagingCliDeps = {},
): Readonly<Record<ManagingCliRole, ManagingCliObservation>> {
  const resolved = {
    spawn: deps.spawn ?? spawnSync,
    platform: deps.platform ?? process.platform,
    env: deps.env ?? (process.env as Record<string, string | undefined>),
    execPath: deps.execPath ?? process.execPath,
    ownVersion: deps.ownVersion ?? packageVersion,
    exists: deps.exists ?? existsSync,
    isFile: deps.isFile ?? ((path: string) => {
      try { return statSync(path).isFile(); } catch { return false; }
    }),
  };
  return {
    "service-registration": observeServiceRegistration(state, resolved),
    path: observePathCli(resolved),
  };
}
