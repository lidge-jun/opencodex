import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  persistCodexRuntime,
  resolveCodexRuntime,
  resolveCodexRuntimeAsync,
  setCodexRuntimeResolveCacheForTests,
  type ResolveCodexRuntimeDeps,
  type RuntimeExecFile,
} from "../../src/codex/runtime";
import {
  CODEX_PACKAGE_FAMILY,
  CODEX_STORE_PUBLISHER,
} from "../../src/codex/desktop-compatibility/windows-package-proof";
import {
  discoverWindowsStoreCodexAsync,
  discoverWindowsStoreCodexSync,
  parseWindowsStoreCodexDiscovery,
} from "../../src/codex/windows-store-codex";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await removeTreeWithRetry(dir);
});

function tempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-win-store-runtime-"));
  roots.push(dir);
  return dir;
}

const LOCAL_APP_DATA = "C:\\Users\\example\\AppData\\Local";
const LOCAL_BIN_ROOT = join(LOCAL_APP_DATA, "OpenAI", "Codex", "bin");
const OLD_STORE_EXE = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
const NEW_STORE_ROOT = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0";
const NEW_STORE_EXE = `${NEW_STORE_ROOT}\\app\\resources\\codex.exe`;
const LOCAL_LEFTOVER_EXE = join(LOCAL_BIN_ROOT, "old-hash", "codex.exe");

function localFs(hashes: Record<string, number>) {
  return {
    readdirSync: (path: string) => path === LOCAL_BIN_ROOT ? Object.keys(hashes) : [],
    statSync: (path: string) => {
      for (const [hash, mtimeMs] of Object.entries(hashes)) {
        if (path === join(LOCAL_BIN_ROOT, hash)) return { mtimeMs, isDirectory: () => true };
      }
      return { mtimeMs: 0, isDirectory: () => false };
    },
  };
}

function versionMap(versions: Record<string, string>): {
  execFileSync: RuntimeExecFile;
  execFile: NonNullable<ResolveCodexRuntimeDeps["execFile"]>;
  probed: string[];
} {
  const probed: string[] = [];
  const execFileSync: RuntimeExecFile = file => {
    const key = String(file);
    probed.push(key);
    const version = versions[key];
    if (!version) throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    return `codex-cli ${version}`;
  };
  return {
    execFileSync,
    execFile: async file => execFileSync(file, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 8_000,
      windowsHide: true,
    }),
    probed,
  };
}

describe("Windows Store Codex Desktop CLI discovery (#9669)", () => {
  test.each([false, true])(
    "selects the newer registered Store CLI over a leftover LocalAppData CLI after a Store update removes the old package (discoverAlternatives=%s)",
    async discoverAlternatives => {
      const configDir = tempConfigDir();
      persistCodexRuntime(
        { command: OLD_STORE_EXE, version: "0.177.2", source: "installed" },
        { configDir },
        "discovered",
      );
      const { execFileSync, execFile } = versionMap({
        [LOCAL_LEFTOVER_EXE]: "0.167.0-alpha.3.2",
        [NEW_STORE_EXE]: "0.177.4",
      });
      const deps: ResolveCodexRuntimeDeps = {
        configDir,
        env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
        platform: "win32",
        existsSync: path => path === LOCAL_LEFTOVER_EXE || path === NEW_STORE_EXE,
        ...localFs({ "old-hash": 2_000 }),
        discoverWindowsStoreCodex: () => NEW_STORE_EXE,
        discoverWindowsStoreCodexAsync: async () => NEW_STORE_EXE,
        execFileSync,
        execFile,
        discoverAlternatives,
      };
      const syncResult = resolveCodexRuntime(deps);
      expect(syncResult.runtime).toEqual({
        command: NEW_STORE_EXE,
        version: "0.177.4",
        source: "installed",
      });
      expect(syncResult.replacedConfigured?.from.command).toBe(OLD_STORE_EXE);
      expect(await resolveCodexRuntimeAsync(deps)).toEqual(syncResult);
    },
  );

  test.each([false, true])(
    "selects the newer Store CLI over both an older npm PATH CLI and an older LocalAppData CLI after a Store update (discoverAlternatives=%s)",
    discoverAlternatives => {
      const configDir = tempConfigDir();
      persistCodexRuntime(
        { command: OLD_STORE_EXE, version: "0.177.2", source: "installed" },
        { configDir },
        "discovered",
      );
      const pathDir = "/opt/npm-codex";
      const npmExe = join(pathDir, "codex.exe");
      const { execFileSync } = versionMap({
        [npmExe]: "0.156.1",
        [LOCAL_LEFTOVER_EXE]: "0.167.0-alpha.3.2",
        [NEW_STORE_EXE]: "0.177.4",
      });
      const result = resolveCodexRuntime({
        configDir,
        env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: pathDir },
        platform: "win32",
        existsSync: path => path === npmExe || path === LOCAL_LEFTOVER_EXE || path === NEW_STORE_EXE,
        ...localFs({ "old-hash": 2_000 }),
        discoverWindowsStoreCodex: () => NEW_STORE_EXE,
        execFileSync,
        discoverAlternatives,
      });
      expect(result.runtime).toEqual({
        command: NEW_STORE_EXE,
        version: "0.177.4",
        source: "installed",
      });
      expect(result.replacedConfigured?.from.command).toBe(OLD_STORE_EXE);
    },
  );

  test("supersedes a still-valid discovered LocalAppData CLI when the registered Store package is newer", () => {
    const configDir = tempConfigDir();
    persistCodexRuntime(
      { command: LOCAL_LEFTOVER_EXE, version: "0.167.0-alpha.3.2", source: "installed" },
      { configDir },
      "discovered",
    );
    const { execFileSync } = versionMap({
      [LOCAL_LEFTOVER_EXE]: "0.167.0-alpha.3.2",
      [NEW_STORE_EXE]: "0.177.4",
    });
    const result = resolveCodexRuntime({
      configDir,
      env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === LOCAL_LEFTOVER_EXE || path === NEW_STORE_EXE,
      ...localFs({ "old-hash": 2_000 }),
      discoverWindowsStoreCodex: () => NEW_STORE_EXE,
      execFileSync,
      discoverAlternatives: false,
    });
    expect(result.runtime).toEqual({
      command: NEW_STORE_EXE,
      version: "0.177.4",
      source: "installed",
    });
    expect(result.supersededDiscovered?.from.command).toBe(LOCAL_LEFTOVER_EXE);
    expect(result.supersededDiscovered?.to.command).toBe(NEW_STORE_EXE);
  });

  test("keeps a newer LocalAppData CLI when it outranks the registered Store CLI", () => {
    const configDir = tempConfigDir();
    persistCodexRuntime(
      { command: OLD_STORE_EXE, version: "0.177.0", source: "installed" },
      { configDir },
      "discovered",
    );
    const newerLocalExe = join(LOCAL_BIN_ROOT, "new-hash", "codex.exe");
    const { execFileSync } = versionMap({
      [newerLocalExe]: "0.180.0",
      [NEW_STORE_EXE]: "0.177.4",
    });
    const result = resolveCodexRuntime({
      configDir,
      env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === newerLocalExe || path === NEW_STORE_EXE,
      ...localFs({ "new-hash": 3_000 }),
      discoverWindowsStoreCodex: () => NEW_STORE_EXE,
      execFileSync,
      discoverAlternatives: false,
    });
    expect(result.runtime).toEqual({
      command: newerLocalExe,
      version: "0.180.0",
      source: "installed",
    });
  });

  test("discovers the Store CLI even when LOCALAPPDATA is unset", () => {
    const { execFileSync } = versionMap({ [NEW_STORE_EXE]: "0.177.4" });
    const result = resolveCodexRuntime({
      configDir: tempConfigDir(),
      env: { PATH: "" },
      platform: "win32",
      existsSync: path => path === NEW_STORE_EXE,
      discoverWindowsStoreCodex: () => NEW_STORE_EXE,
      execFileSync,
      discoverAlternatives: false,
    });
    expect(result.runtime).toEqual({
      command: NEW_STORE_EXE,
      version: "0.177.4",
      source: "installed",
    });
  });

  test("preserves CODEX_CLI_PATH and valid operator pins over a newer Store CLI", () => {
    const configDir = tempConfigDir();
    const pinned = "C:\\operator\\codex.exe";
    const override = "C:\\override\\codex.exe";
    persistCodexRuntime({ command: pinned, version: "0.160.0", source: "configured" }, { configDir }, "pinned");
    const { execFileSync } = versionMap({
      [pinned]: "0.160.0",
      [override]: "0.150.0",
      [NEW_STORE_EXE]: "0.177.4",
    });

    const pinnedResult = resolveCodexRuntime({
      configDir,
      env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === pinned || path === NEW_STORE_EXE,
      discoverWindowsStoreCodex: () => NEW_STORE_EXE,
      execFileSync,
      discoverAlternatives: true,
    });
    expect(pinnedResult.runtime).toEqual({ command: pinned, version: "0.160.0", source: "configured" });
    expect(pinnedResult.supersededDiscovered).toBeUndefined();
    expect(pinnedResult.newerAvailable?.command).toBe(NEW_STORE_EXE);

    const envResult = resolveCodexRuntime({
      configDir,
      env: { CODEX_CLI_PATH: override, LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === override || path === pinned || path === NEW_STORE_EXE,
      discoverWindowsStoreCodex: () => NEW_STORE_EXE,
      execFileSync,
      discoverAlternatives: true,
    });
    expect(envResult.runtime).toEqual({ command: override, version: "0.150.0", source: "environment" });
  });

  test("deferred exec-free resolution never invokes Store package discovery", () => {
    let calls = 0;
    const result = resolveCodexRuntime({
      configDir: tempConfigDir(),
      env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === LOCAL_LEFTOVER_EXE,
      ...localFs({ "old-hash": 2_000 }),
      discoverWindowsStoreCodex: () => {
        calls += 1;
        return NEW_STORE_EXE;
      },
      probeVersion: false,
      discoverAlternatives: false,
    });
    expect(calls).toBe(0);
    expect(result.runtime).toEqual({ command: LOCAL_LEFTOVER_EXE, version: null, source: "installed" });
  });

  test("fast-path CODEX_CLI_PATH and valid operator pins skip lazy Store discovery when discoverAlternatives is false", async () => {
    const configDir = tempConfigDir();
    const pinned = "C:\\operator\\codex.exe";
    const override = "C:\\override\\codex.exe";
    persistCodexRuntime({ command: pinned, version: "0.160.0", source: "configured" }, { configDir }, "pinned");
    const { execFileSync, execFile } = versionMap({ [pinned]: "0.160.0", [override]: "0.150.0" });
    let syncCalls = 0;
    let asyncCalls = 0;

    const pinnedDeps: ResolveCodexRuntimeDeps = {
      configDir,
      env: { LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      platform: "win32",
      existsSync: path => path === pinned,
      discoverWindowsStoreCodex: () => { syncCalls += 1; return NEW_STORE_EXE; },
      discoverWindowsStoreCodexAsync: async () => { asyncCalls += 1; return NEW_STORE_EXE; },
      execFileSync,
      execFile,
      discoverAlternatives: false,
    };
    expect(resolveCodexRuntime(pinnedDeps).runtime.command).toBe(pinned);
    expect((await resolveCodexRuntimeAsync(pinnedDeps)).runtime.command).toBe(pinned);

    const envDeps: ResolveCodexRuntimeDeps = {
      ...pinnedDeps,
      env: { CODEX_CLI_PATH: override, LOCALAPPDATA: LOCAL_APP_DATA, PATH: "" },
      existsSync: path => path === override,
    };
    expect(resolveCodexRuntime(envDeps).runtime.command).toBe(override);
    expect((await resolveCodexRuntimeAsync(envDeps)).runtime.command).toBe(override);

    // Valid CODEX_CLI_PATH also skips lazy Store discovery when the persisted record is unpinned ("discovered").
    const unpinnedDir = tempConfigDir();
    persistCodexRuntime({ command: OLD_STORE_EXE, version: "0.177.2", source: "installed" }, { configDir: unpinnedDir }, "discovered");
    const envWithUnpinned: ResolveCodexRuntimeDeps = { ...envDeps, configDir: unpinnedDir };
    expect(resolveCodexRuntime(envWithUnpinned).runtime.command).toBe(override);
    expect((await resolveCodexRuntimeAsync(envWithUnpinned)).runtime.command).toBe(override);
    expect(syncCalls).toBe(0);
    expect(asyncCalls).toBe(0);

    // A failing CODEX_CLI_PATH still falls back to lazy Store discovery.
    const failingOverrideDeps: ResolveCodexRuntimeDeps = {
      ...envWithUnpinned,
      existsSync: path => path === NEW_STORE_EXE,
      ...versionMap({ [NEW_STORE_EXE]: "0.177.4" }),
    };
    expect(resolveCodexRuntime(failingOverrideDeps).runtime.command).toBe(NEW_STORE_EXE);
    expect(syncCalls).toBe(1);
  });

  test("a skipped Store candidate earlier in PATH does not block forced Store discovery with discoverAlternatives=false", () => {
    const configDir = tempConfigDir();
    persistCodexRuntime({ command: OLD_STORE_EXE, version: "0.177.2", source: "installed" }, { configDir }, "discovered");
    const npmDir = "/opt/npm-codex";
    const storeResourcesDir = "/opt/store-resources";
    const npmExe = join(npmDir, "codex.exe");
    const storeExe = join(storeResourcesDir, "codex.exe");
    const { execFileSync } = versionMap({ [npmExe]: "0.156.1", [storeExe]: "0.177.4" });
    const result = resolveCodexRuntime({
      configDir,
      env: { PATH: `${npmDir}${process.platform === "win32" ? ";" : ":"}${storeResourcesDir}` },
      platform: "win32",
      existsSync: path => path === npmExe || path === storeExe,
      discoverWindowsStoreCodex: () => storeExe,
      execFileSync,
      discoverAlternatives: false,
    });
    expect(result.runtime).toEqual({ command: storeExe, version: "0.177.4", source: "installed" });
  });

  test("default Store discovery returns null without spawning host PowerShell when FS/exec seams are mocked", async () => {
    let execCalled = 0;
    const mockedDeps = { platform: "win32" as const, existsSync: () => true };
    expect(discoverWindowsStoreCodexSync(mockedDeps)).toBeNull();
    expect(await discoverWindowsStoreCodexAsync(mockedDeps, async () => {
      execCalled += 1;
      return "";
    })).toBeNull();
    expect(execCalled).toBe(0);
  });

  test("injected Store discovery hooks cannot populate the process memo", () => {
    const dummy = { runtime: { command: "codex", version: null, source: "fallback" as const }, failures: [] };
    expect(() => setCodexRuntimeResolveCacheForTests(dummy, { discoverWindowsStoreCodex: () => NEW_STORE_EXE }))
      .toThrow("Injected runtime dependencies");
    expect(() => setCodexRuntimeResolveCacheForTests(dummy, { discoverWindowsStoreCodexAsync: async () => NEW_STORE_EXE }))
      .toThrow("Injected runtime dependencies");
  });

  test("validates Store package registration identity and bundled executable path strictly", () => {
    const valid = {
      packageFamilyName: CODEX_PACKAGE_FAMILY,
      packageFullName: "OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0",
      publisher: CODEX_STORE_PUBLISHER,
      signatureKind: "Store",
      status: "Ok",
      isDevelopmentMode: false,
      installLocation: NEW_STORE_ROOT,
      executablePath: NEW_STORE_EXE,
    };
    expect(parseWindowsStoreCodexDiscovery(JSON.stringify(valid))).toBe(NEW_STORE_EXE);

    const invalidCases: Array<Record<string, unknown>> = [
      { ...valid, packageFamilyName: "Evil.Codex_2p2nqsd0c76g0" },
      { ...valid, publisher: "CN=Untrusted" },
      { ...valid, signatureKind: "Developer" },
      { ...valid, status: "Tampered" },
      { ...valid, isDevelopmentMode: true },
      { ...valid, packageFullName: "OpenAI.Codex_1.0_x64__wrong" },
      { ...valid, installLocation: "C:\\Program Files\\WindowsApps\\OtherPackage" },
      { ...valid, installLocation: "\\\\server\\share\\OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0" },
      { ...valid, executablePath: `${NEW_STORE_ROOT}\\app\\ChatGPT.exe` },
      { ...valid, executablePath: `${NEW_STORE_ROOT}\\..\\evil\\codex.exe` },
    ];
    for (const bad of invalidCases) {
      expect(parseWindowsStoreCodexDiscovery(JSON.stringify(bad))).toBeNull();
    }
    expect(parseWindowsStoreCodexDiscovery("")).toBeNull();
    expect(parseWindowsStoreCodexDiscovery("not-json")).toBeNull();
    expect(parseWindowsStoreCodexDiscovery(" ".repeat(40_000))).toBeNull();
  });
});
