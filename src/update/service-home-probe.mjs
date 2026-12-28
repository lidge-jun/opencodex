import { bunProbeFlags, probeOptions } from "./bun-probe-policy.mjs";
import { parseUpdateHomeProbe, UPDATE_PACKAGE_ONLY_PROTOCOL_VERSION } from "./service-home-policy.mjs";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const UPDATE_HOME_PROBE_ARGS = ["__update-home-probe"];

/** A trusted installed-file compatibility claim, not a tamper attestation.
 * Never execute an old launcher merely to ask whether it supports this protocol.
 * @param {string} launcher @param {(path: string) => string} [read] */
export function supportsUpdateHomeProbe(launcher, read = path => {
  if (statSync(path).size > 4096) throw new Error("oversized declaration");
  return readFileSync(path, "utf8");
}) {
  try {
    const value = JSON.parse(read(join(dirname(launcher), "..", "src", "update", "service-home-protocol.json")));
    return value?.schemaVersion === 1 && value?.launcherProtocolVersion === 1
      && value?.entry === "__update-home-probe" && Object.keys(value).length === 3;
  } catch { return false; }
}

/** Preserve user/home/auth inputs; remove only internal launch/service/delegation tokens.
 * @param {Record<string, string | undefined>} env
 * @param {{ codexHome: string, opencodexHome: string }} homes */
export function updateHomeProbeEnvironment(env, homes) {
  const clean = { ...env, CODEX_HOME: homes.codexHome, OPENCODEX_HOME: homes.opencodexHome };
  for (const key of ["OCX_NODE_LAUNCH_CONTEXT", "OCX_PRE_BUN_ANTHROPIC_ENV", "OCX_SERVICE", "OCX_SERVICE_MANAGED",
    "OCX_UPDATE_RESTART_CHILD", "OCX_OWNERSHIP_MUTATION_LEASE_TOKEN", "OCX_SIBLING_OF_PORT", "OCX_SIBLING_HANDOFF_NONCE",
    "OCX_BUN_RUNTIME_SOURCE", "OCX_BUN_RUNTIME_PATH"]) delete clean[key];
  return clean;
}

/** @param {string} launcher @param {Parameters<typeof probeUpdateServiceHome>[0]} run
 * @param {string} node @param {Record<string, string | undefined>} env
 * @param {(path: string) => string} [read] */
export function probeUpdateLauncherHome(launcher, run, node, env, read) {
  if (!supportsUpdateHomeProbe(launcher, read)) return { kind: "unknown" };
  return probeUpdateServiceHome(run, node, [launcher], { requireLauncher: true, env });
}

// The running package may already have been replaced. Use the target's own
// resolvers from its src/update directory, without requiring it to ship a new
// helper or duplicating TOML, WSL home selection or physical alias semantics.
// This fixed program consumes no source text from argv, config or the caller.
const LEGACY_HOME_CHECK = `
  import { isAbsolute, parse } from "node:path";
  import { readFileSync } from "node:fs";
  import { inspectUpdateServiceHome } from "./service-home-authority.ts";
  import { resolveCodexSqliteHome } from "../codex/paths.ts";
  import { compareServicePathToInstall, currentServiceHomes, inspectServiceStateEvidence, resolveServiceState } from "../service/state.ts";
  import { inspectRecordedServiceOwnership } from "../integrations/native/ownership-preflight.ts";
  import { inspectServiceManagerInstallation } from "../service-manager-probe.ts";

  function rejectRelative() { throw new Error("relative sqlite_home"); }

  // v2.100.38 ignores the cwd hook. Independently verify the returned verdict
  // with the guarded SQLite read last, so no unguarded comparison follows it.
  function independent(kind) {
    const evidence = inspectServiceStateEvidence();
    const selected = resolveServiceState(evidence);
    if (selected.kind !== "state") return false;
    const absolute = value => isAbsolute(value) && (process.platform !== "win32" || parse(value).root.length > 1);
    for (const item of evidence) {
      if (item.kind === "valid" && (!absolute(item.state.codexHome) || !absolute(item.state.opencodexHome))) return false;
    }
    const homes = currentServiceHomes();
    const recorded = inspectRecordedServiceOwnership({ currentHomes: homes });
    // A different recorded home decides ownership before manager or SQLite reads.
    if (recorded) return recorded.ownership === "foreign" && kind === "foreign";
    const manager = inspectServiceManagerInstallation({ configDir: homes.opencodexHome, statePaths: evidence.map(e => e.path) });
    if (manager.kind === "present") {
      for (const claim of manager.claims) {
        if (Object.values(claim.homes).some(path => path !== null && !absolute(path))) return false;
      }
    } else if (manager.kind !== "absent") return false;
    if (selected.state.codexSqliteHome !== undefined) {
      if (!absolute(selected.state.codexSqliteHome)) return false;
      // Older resolvers may use the probe drive or its working directory
      // without asking for cwd. Check both Windows forms at the config read.
      const readConfig = path => {
        const text = readFileSync(path, "utf8");
        const raw = Bun.TOML.parse(text).sqlite_home?.trim();
        if (raw && isAbsolute(raw) && !absolute(raw)) throw new Error("missing drive");
        if (raw && !isAbsolute(raw) && parse(raw).root.length === 2) rejectRelative();
        return text;
      };
      const sqlite = resolveCodexSqliteHome({
        codexHome: homes.codexHome, readConfig: process.platform === "win32" ? readConfig : undefined,
        cwd: rejectRelative,
      });
      const comparison = compareServicePathToInstall(selected.state.codexSqliteHome, sqlite);
      return comparison === "same" ? kind === "same" : comparison === "different" && kind === "foreign";
    }
    return kind === "same";
  }
  const authority = inspectUpdateServiceHome({ cwd: rejectRelative });
  if (independent(authority.kind)) console.log(JSON.stringify({ schemaVersion: 1, ...authority }));
`;

/** A narrow local subprocess protocol. It never falls back to ordinary status.
 * @param {(bin: string, args: string[], options: object) => { status: number | null, stdout?: unknown, error?: unknown, signal?: unknown }} run
 * @param {string} bin @param {string[]} prefix
 * @param {{ requireLauncher?: boolean, requireLegacy?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {import('./service-home-policy.mjs').UpdateServiceHomeAuthority} */
export function probeUpdateServiceHome(run, bin, prefix, { requireLauncher = false, requireLegacy = false, env } = {}) {
  try {
    const entry = prefix.at(-1);
    if (!entry || !isAbsolute(entry)) return { kind: "unknown" };
    const cwd = dirname(entry);
    const args = requireLauncher ? prefix : [...bunProbeFlags(cwd), ...prefix];
    const options = requireLauncher ? { env } : probeOptions(env, cwd);
    if (!requireLauncher) {
      options.env.OCX_UPDATE_PROBE_CWD = process.cwd();
      if (process.platform === "win32") {
        // Windows hides =D: entries from environment enumeration. Read them
        // directly before spawning Bun in a potentially different volume.
        for (const key of Object.keys(options.env)) {
          if (key.toUpperCase() === "OCX_UPDATE_PROBE_DRIVE_CWDS") delete options.env[key];
        }
        const drives = {};
        for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
          const drive = letter + ":";
          const saved = process.env["=" + drive] ?? process.env["=" + drive.toLowerCase()];
          if (saved !== undefined) drives[drive] = saved;
        }
        options.env.OCX_UPDATE_PROBE_DRIVE_CWDS = JSON.stringify(drives);
      }
    }
    const deadline = performance.now() + 8_000;
    const result = run(bin, [...args, ...UPDATE_HOME_PROBE_ARGS], {
      encoding: "utf8", timeout: 8_000, maxBuffer: 4096, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], ...options,
    });
    if (result.status !== 0 || result.error || result.signal || typeof result.stdout !== "string"
      || Buffer.byteLength(result.stdout, "utf8") > 4096) return { kind: "unknown" };
    const response = JSON.parse(result.stdout);
    // Older Windows probes acknowledged the caller cwd but could still fall
    // back to their own drive directory for a path like D:sqlite.
    const cwdAware = !requireLauncher && response.cwdAware === true;
    const driveAware = cwdAware && process.platform === "win32" && response.driveAware === true;
    if (cwdAware) delete response.cwdAware;
    if (driveAware) delete response.driveAware;
    const aware = cwdAware && (process.platform !== "win32" || driveAware);
    const authority = parseUpdateHomeProbe(response, { requireLauncher });
    if (requireLauncher || (aware && !requireLegacy) || (authority.kind !== "same" && authority.kind !== "foreign")) return authority;
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) return { kind: "unknown" };
    const check = run(bin, [...bunProbeFlags(cwd), "--no-install", "-e", LEGACY_HOME_CHECK], {
      encoding: "utf8", timeout, maxBuffer: 4096, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], ...options,
    });
    if (check.status !== 0 || check.error || check.signal || typeof check.stdout !== "string"
      || Buffer.byteLength(check.stdout, "utf8") > 4096) return { kind: "unknown" };
    // The compatibility check cannot confer authority or change the original verdict.
    const confirmed = parseUpdateHomeProbe(JSON.parse(check.stdout));
    return confirmed.kind === authority.kind && confirmed.subject === authority.subject ? authority : { kind: "unknown" };
  } catch { return { kind: "unknown" }; }
}

/** Separate capability: keep the original home-probe declaration readable by running v1 updaters.
 * @param {string} launcher @param {Parameters<typeof probeUpdateServiceHome>[0]} run
 * @param {string} node @param {Record<string, string | undefined>} env
 * @param {(path: string) => string} [read] */
export function probeUpdatePackageOnlyLauncher(launcher, run, node, env, read = path => {
  if (statSync(path).size > 4096) throw new Error("oversized declaration");
  return readFileSync(path, "utf8");
}) {
  if (!supportsUpdateHomeProbe(launcher, read)) return false;
  try {
    const declaration = JSON.parse(read(join(dirname(launcher), "..", "src", "update", "service-home-package-only-protocol.json")));
    if (declaration?.schemaVersion !== 1 || declaration?.packageOnlyProtocolVersion !== UPDATE_PACKAGE_ONLY_PROTOCOL_VERSION
      || declaration?.entry !== "__update-package-only-probe" || Object.keys(declaration).length !== 3) return false;
    const result = run(node, [launcher, "__update-package-only-probe"], {
      encoding: "utf8", timeout: 8_000, maxBuffer: 4096, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], env,
    });
    if (result.status !== 0 || result.error || result.signal || typeof result.stdout !== "string"
      || Buffer.byteLength(result.stdout, "utf8") > 4096) return false;
    const response = JSON.parse(result.stdout);
    return response?.schemaVersion === 1 && response?.packageOnlyProtocolVersion === UPDATE_PACKAGE_ONLY_PROTOCOL_VERSION && Object.keys(response).length === 2;
  } catch { return false; }
}
