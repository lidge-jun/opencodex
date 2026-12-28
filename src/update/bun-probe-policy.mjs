import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUN_PROBE_CWD = dirname(fileURLToPath(import.meta.url));

// A staged or newly swapped older package may lack our dedicated config.
// Only use Bun's cwd default there if no local config exists, even as a symlink.
function checkProbeDirectory(cwd) {
  if (lstatSync(join(cwd, "bunfig.toml"), { throwIfNoEntry: false })) {
    throw new Error("Unexpected Bun configuration in the probe directory");
  }
}

export function launcherProbeDirectory(launcher) {
  return launcher ? join(dirname(launcher), "..", "src", "update") : BUN_PROBE_CWD;
}

export function bunProbeFlags(cwd = BUN_PROBE_CWD) {
  const config = join(cwd, "bun-probe.toml");
  // Bun requires the equals sign. A separate path can be treated as the entry.
  if (lstatSync(config, { throwIfNoEntry: false })?.isFile()) return ["--no-env-file", `--config=${config}`];
  checkProbeDirectory(cwd);
  return ["--no-env-file"];
}

// Preserve the caller's home selection before changing directory. Leave tilde
// expansion and the default-home rules to the runtime's own resolvers.
export function probeOptions(input = process.env, cwd = BUN_PROBE_CWD) {
  const env = { ...input };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    // Offline systemd discovery also reads XDG roots. A relative HOME can
    // otherwise move both the default Codex home and the legacy state mirror.
    // WSL uses USERPROFILE as a Windows profile identifier, not a POSIX path.
    const systemRoot = name === "HOME" || (process.platform === "win32" && name === "USERPROFILE")
      || name === "XDG_CONFIG_HOME" || name === "XDG_DATA_HOME";
    if (!systemRoot && name !== "OPENCODEX_HOME" && name !== "CODEX_HOME" && name !== "CODEX_SQLITE_HOME") continue;
    const path = env[key]?.trim();
    // Match getConfigDir in src/config/config-dir.ts before resolve hides an invalid value.
    if (name === "OPENCODEX_HOME" && (path === "undefined" || path === "./undefined")) {
      throw new Error('OPENCODEX_HOME resolved to "undefined"');
    }
    if (path && (process.platform === "win32" || !isAbsolute(path)) && (systemRoot || !/^~(?:[\\/]|$)/.test(path))) {
      // Prefer the actual caller directory to a stale same-drive =X: entry.
      env[key] = isAbsolute(path) ? resolve(path) : resolve(process.cwd(), path);
    }
  }
  return { cwd, env };
}

// Only a Bun script host can pass Bun flags to itself. A compiled CLI's
// virtual module directory is not a working directory on the host.
export const selfProbeUsesBun = !!process.versions.bun && !/^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(BUN_PROBE_CWD);

// The updated Node launcher forwards its cwd to the ordinary Bun status CLI.
export function statusProbeOptions(launcher) {
  const cwd = launcherProbeDirectory(launcher);
  checkProbeDirectory(cwd);
  const options = probeOptions(process.env, cwd);
  const override = process.env.OPENCODEX_BUN_PATH?.trim();
  if (override) options.env.OPENCODEX_BUN_PATH = resolve(override);
  return options;
}
