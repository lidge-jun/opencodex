import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
// Type-only: runtime.ts imports this module, so a value import here would close an import cycle.
import type { ResolveCodexRuntimeDeps } from "./runtime";

/** Injected Windows environments can be plain objects with the original key casing. */
export function windowsInstallRoot(env: NodeJS.ProcessEnv, name: "LOCALAPPDATA" | "APPDATA"): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const key = Object.keys(env).find(key => key.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/** Release directory names carry a plain x.y.z prefix (the regex below), so numeric order is exact. */
function compareReleaseVersions(a: string, b: string): number {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return 0;
}

/** Existing native installations only. Release directories and npm vendor binaries are enumerated only
 * for full discovery (a hot path with discoverAlternatives: false probes just each root's `current`
 * link). Releases are capped at three per root; if those three are broken, older releases are
 * deliberately not considered. npm global roots are per platform: Windows never looks under POSIX
 * prefixes, which would add probes for paths that cannot hold a Windows install. */
export function nativeCodexInstallCandidates(deps: ResolveCodexRuntimeDeps = {}, includePath = true): string[] {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  const readDir = deps.readdirSync ?? ((path: string) => readdirSync(path));
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const candidates: string[] = [];
  const existing = () => [...new Set(candidates.filter(path => exists(path)))];
  if (platform !== "win32") {
    for (const name of ["app-server-daemon", "standalone"]) {
      const root = join(home, ".codex", "packages", name);
      candidates.push(join(root, "current", "bin", "codex"));
      if (deps.discoverAlternatives === false) continue;
      const releases = join(root, "releases");
      let names: string[];
      try { names = readDir(releases); } catch { names = []; }
      const versions = names.map(name => ({ name, version: name.match(/^(\d+\.\d+\.\d+)(?:-|$)/)?.[1] }))
        .filter((item): item is { name: string; version: string } => Boolean(item.version))
        .sort((a, b) => compareReleaseVersions(b.version, a.version) || a.name.localeCompare(b.name));
      candidates.push(...versions.slice(0, 3).map(item => join(releases, item.name, "bin", "codex")));
    }
  }
  if (deps.discoverAlternatives === false) return existing();
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
  const os = platform === "linux" ? "unknown-linux-musl" : platform === "darwin" ? "apple-darwin" : platform === "win32" ? "pc-windows-msvc" : null;
  if (cpu && os) {
    const triple = `${cpu}-${os}`;
    const pkg = `@openai/codex-${platform === "win32" ? "win32" : platform}-${arch}`;
    const binary = platform === "win32" ? "codex.exe" : "codex";
    const pathRoots = includePath ? (env.PATH ?? "").split(delimiter).filter(Boolean).flatMap(dir => platform === "win32"
      ? [dir, join(dir, "node_modules")] : [join(dir, "..", "lib", "node_modules")]) : [];
    const appData = platform === "win32" ? windowsInstallRoot(env, "APPDATA") : undefined;
    const roots = platform === "win32"
      ? [...pathRoots, ...(appData ? [join(appData, "npm", "node_modules")] : [])]
      : [...pathRoots, join(home, ".npm-global/lib/node_modules"), join(home, ".local/lib/node_modules"),
        "/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules", "/usr/lib/node_modules"];
    for (const root of roots) {
      for (const base of [join(root, "@openai/codex/node_modules", pkg), join(root, pkg), join(root, "@openai/codex")]) {
        candidates.push(join(base, "vendor", triple, "bin", binary));
      }
    }
  }
  return existing();
}
