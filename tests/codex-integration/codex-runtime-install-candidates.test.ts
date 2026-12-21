import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { nativeCodexInstallCandidates } from "../../src/codex/runtime-install-candidates";

describe("native Codex install discovery", () => {
  test("returns existing releases newest first and the native npm vendor binary", () => {
    const home = "/test-home";
    const releases = join(home, ".codex/packages/app-server-daemon/releases");
    const newest = join(releases, "0.178.0-x86_64-unknown-linux-musl/bin/codex");
    const older = join(releases, "0.177.4-x86_64-unknown-linux-musl/bin/codex");
    const vendor = join(home, ".local/lib/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex");
    const candidates = nativeCodexInstallCandidates({
      env: { HOME: home, PATH: "" }, platform: "linux", arch: "x64",
      existsSync: path => [newest, older, vendor].includes(path),
      readdirSync: path => path === releases ? ["0.177.4-x86_64-unknown-linux-musl", "0.178.0-x86_64-unknown-linux-musl"] : [],
    });
    expect(candidates).toEqual([newest, older, vendor]);
  });
});

test("only three newest releases per root are offered, even if they later fail to run", () => {
  const root = join("/test-home", ".codex/packages/app-server-daemon/releases");
  const names = ["0.175.0-x", "0.176.0-x", "0.177.0-x", "0.178.0-x"];
  const candidates = nativeCodexInstallCandidates({ env: { HOME: "/test-home", PATH: "" }, platform: "linux", arch: "x64",
    existsSync: path => names.some(name => path === join(root, name, "bin/codex")),
    readdirSync: path => path === root ? names : [],
  });
  expect(candidates).toEqual(names.slice(1).reverse().map(name => join(root, name, "bin/codex")));
});

test("a priority-only resolve probes each root's current link but no release directories", () => {
  const home = "/test-home";
  const daemon = join(home, ".codex/packages/app-server-daemon");
  const current = join(daemon, "current/bin/codex");
  const release = join(daemon, "releases/0.178.0-x/bin/codex");
  let listed = 0;
  const candidates = nativeCodexInstallCandidates({ env: { HOME: home, PATH: "" }, platform: "linux", arch: "x64",
    discoverAlternatives: false,
    existsSync: path => path === current || path === release,
    readdirSync: () => { listed++; return ["0.178.0-x"]; },
  });
  expect(candidates).toEqual([current]);
  expect(listed).toBe(0);
});

test("a priority-only resolve adds no npm vendor paths, and Windows never probes POSIX npm prefixes", () => {
  const everything = { existsSync: () => true, readdirSync: () => [] };
  // Mirrors scripts/diagnostics/windows-version-control async contracts: every path "exists", no PATH.
  expect(nativeCodexInstallCandidates({ env: { PATH: "" }, platform: "win32", arch: "x64", discoverAlternatives: false, ...everything })).toEqual([]);
  expect(nativeCodexInstallCandidates({ env: { PATH: "" }, platform: "win32", arch: "x64", ...everything })).toEqual([]);
  const roaming = join("D:/fixture", "AppData", "Roaming");
  const appData = nativeCodexInstallCandidates({ env: { PATH: "", APPDATA: roaming }, platform: "win32", arch: "x64", ...everything });
  expect(appData.length).toBeGreaterThan(0);
  expect(appData.every(path => path.startsWith(roaming))).toBe(true);
  const posixHot = nativeCodexInstallCandidates({ env: { HOME: "/h", PATH: "/usr/bin" }, platform: "linux", arch: "x64", discoverAlternatives: false, ...everything });
  expect(posixHot.every(path => path.endsWith(join("current", "bin", "codex")))).toBe(true);
});
