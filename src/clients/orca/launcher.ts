import { execFile, spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { atomicWriteFileNoFollow } from "../../config/atomic-write";
import { getConfigDir } from "../../config/paths";
import { isStandaloneBinary } from "../../lib/standalone";
import { helperEntry, prepareOrcaHelper } from "./launcher-build";
import { nativeCodex, routeMode, routeVariable, type OrcaMode } from "./route";

const run = promisify(execFile);
const file = () => join(getConfigDir(), "orca-route.json");

function regular(path: string) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function installation() {
  const { LOCALAPPDATA, APPDATA, SystemRoot } = process.env;
  if (process.platform !== "win32" || process.arch !== "x64" || isStandaloneBinary()
    || !LOCALAPPDATA || !APPDATA || !SystemRoot
    || ![LOCALAPPDATA, APPDATA, SystemRoot, getConfigDir()].every(p => /^[a-z]:[\\/]/i.test(p) && !p.includes(";"))) return;
  const app = join(LOCALAPPDATA, "Programs", "orca", "Orca.exe");
  const tasklist = join(SystemRoot, "System32", "tasklist.exe");
  if (![app, helperEntry, tasklist].every(regular) || !nativeCodex(APPDATA)) return;
  return { app, tasklist };
}

export function readOrcaMode(): boolean {
  try {
    const path = file();
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 256) throw new Error("Invalid Orca route file");
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (typeof data?.enabled !== "boolean") throw new Error("Invalid Orca route");
    return data.enabled;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function saveOrcaMode(enabled: boolean) {
  atomicWriteFileNoFollow(file(), JSON.stringify({ enabled }) + "\n");
}

// A service may have secrets and command-line flags in its environment. Pass
// only the Windows desktop variables, never its provider or administration keys.
const desktopKeys = new Set([
  "allusersprofile", "appdata", "commonprogramfiles", "commonprogramfiles(x86)", "commonprogramw6432",
  "computername", "comspec", "driverdata", "homedrive", "homepath", "localappdata", "logonserver",
  "number_of_processors", "onedrive", "onedriveconsumer", "os", "pathext", "processor_architecture",
  "processor_identifier", "processor_level", "processor_revision", "programdata", "programfiles",
  "programfiles(x86)", "programw6432", "psmodulepath", "public", "sessionname", "systemdrive",
  "systemroot", "temp", "tmp", "userdomain", "userdomain_roamingprofile", "username", "userprofile", "windir",
]);

export function desktopEnvironment(source: NodeJS.ProcessEnv, bridgeDir: string, mode: OrcaMode) {
  const env: NodeJS.ProcessEnv = {};
  let path = "";
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === "path" && value) path = value;
    if (desktopKeys.has(key.toLowerCase())) env[key] = value;
  }
  if (!path || !routeMode(String(mode))) throw new Error("Missing desktop path or route");
  env.Path = [bridgeDir, path].join(";");
  env[routeVariable] = String(mode);
  return env;
}

let launching = false;
let lastLaunch = 0;

export const orcaLauncher = {
  supported: () => !!installation(),
  read: readOrcaMode,
  save: saveOrcaMode,
  async launch(enabled: boolean, port: number, current: () => boolean) {
    const install = installation();
    if (!install) return "unsupported";
    if (launching || Date.now() - lastLaunch < 5000) return "running";
    launching = true;
    try {
      const running = async () => {
        const { stdout } = await run(install.tasklist, ["/FI", "IMAGENAME eq Orca.exe", "/NH", "/FO", "CSV"],
          { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 });
        return /^"Orca\.exe",/im.test(stdout);
      };
      if (await running()) return "running";
      if (readOrcaMode() !== enabled) return "changed";
      if (!current()) return "forbidden";
      const bridge = await prepareOrcaHelper(getConfigDir());
      if (await running()) return "running";
      if (readOrcaMode() !== enabled) return "changed";
      if (!current()) return "forbidden";
      const env = desktopEnvironment(process.env, bridge, enabled ? port : "direct");
      // Single instance. Never kill or signal an existing Orca or change a shortcut.
      const child = spawn(install.app, [], { cwd: dirname(install.app), env, detached: true, stdio: "ignore" });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
      child.unref();
      lastLaunch = Date.now();
      return "started";
    } finally {
      launching = false;
    }
  },
} as const;
