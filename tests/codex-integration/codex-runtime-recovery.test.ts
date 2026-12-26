import { expect, spyOn, test } from "bun:test";
import { assertClientCatalogCompatible, ClientCatalogIncompatibleError, inspectClientCatalogReadiness } from "../../src/client/catalog-compatibility";

const body = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [{ effort: "persistent" }] }] });

test("a catalog incompatibility can recover only with a compatible ladder", () => {
  let calls = 0;
  assertClientCatalogCompatible(body, {
    supportedEfforts: () => new Set(["high"]),
    recoverRuntime: accepts => { calls++; return accepts(new Set(["persistent"]), null); },
  });
  expect(calls).toBe(1);
  expect(() => assertClientCatalogCompatible(body, {
    supportedEfforts: () => new Set(["high"]), recoverRuntime: accepts => accepts(new Set(["high"]), null),
  })).toThrow(ClientCatalogIncompatibleError);
});

test("a compatible catalog never invokes recovery", () => {
  let calls = 0;
  assertClientCatalogCompatible(body, { supportedEfforts: () => new Set(["persistent"]), recoverRuntime: () => { calls++; return true; } });
  expect(calls).toBe(0);
});

import { afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { recoverCodexRuntimeForCatalog, runtimeRecoveryResolved } from "../../src/codex/runtime-recovery";
import { loadPersistedCodexRuntime, persistCodexRuntime, resolveCodexRuntime } from "../../src/codex/runtime";

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture(origin: "pinned" | "discovered" = "pinned", oldVersion = "0.177.3", newVersion = "0.178.0", candidateHasMax = false) {
  const root = mkdtempSync(join(tmpdir(), "ocx-recovery-test-")); cleanup.push(root);
  const configDir = join(root, "config"), home = join(root, "home");
  const old = join(root, "old", "codex");
  const newer = join(home, `.codex/packages/app-server-daemon/releases/${newVersion}-x86_64-unknown-linux-musl/bin/codex`);
  for (const path of [old, newer]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "binary"); chmodSync(path, 0o755); }
  persistCodexRuntime({ command: old, version: oldVersion, source: "configured" }, { configDir }, origin);
  const deps = { configDir, env: { HOME: home, PATH: "" }, platform: "linux" as const, arch: "x64",
    existsSync: (command: string) => command.startsWith(root) && existsSync(command),
    trustedInstall: (command: string) => command.startsWith(root),
    execFileSync: (file: string) => {
      if (file === old) return `codex-cli ${oldVersion}`;
      if (file === newer) return `codex-cli ${newVersion}`;
      throw new Error("Missing optional dependency");
    },
    supportedEfforts: (runtime: { command: string }) => new Set(runtime.command === newer ? (candidateHasMax ? ["persistent", "max"] : ["persistent"]) : ["high"]),
  };
  return { root, configDir, home, old, newer, deps };
}

test("a pinned incompatible runtime is replaced only by a compatible newer candidate", () => {
  const f = fixture();
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), f.deps).kind).toBe("repinned");
  const saved = loadPersistedCodexRuntime(f.deps);
  expect(saved?.command).toBe(f.newer); expect(saved?.selectedVersion).toBe("0.178.0"); expect(saved?.origin).toBe("discovered");
});

test("recovery evaluates custom levels using each candidate's own version", async () => {
  const { catalogEffortCompatibility } = await import("../../src/codex/catalog/effort");
  const f = fixture("pinned", "0.137.0", "0.138.0");
  const models = [{ slug: "example", supported_reasoning_levels: [{ effort: "future" }] }];
  const seen: Array<string | null> = [];
  const result = recoverCodexRuntimeForCatalog((supported, version) => {
    seen.push(version);
    return catalogEffortCompatibility(models, supported, version).compatible;
  }, { ...f.deps, incumbentVersion: "0.137.0" });
  expect(result.kind).toBe("repinned");
  expect(seen).toContain("0.137.0");
  expect(seen).toContain("0.138.0");
  expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.newer);
});

test("a valid environment override leaves the pin untouched", () => {
  const f = fixture(); const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  const probed: string[] = [];
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, env: { ...f.deps.env, CODEX_CLI_PATH: f.old },
    execFileSync(file) { probed.push(file); return f.deps.execFileSync(file); },
  });
  expect(result.kind).toBe("environment-override");
  expect(probed).toEqual([]);
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test("connected sync refuses an incompatible override without replacing the saved pin", async () => {
  const f = fixture("pinned", "0.135.0", "0.136.0");
  const path = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(path, "utf8");
  const bundled = await import("../../src/codex/catalog/bundled");
  const recovery = await import("../../src/codex/runtime-recovery");
  const observe = bundled.loadBundledCatalogObservation, recover = recovery.recoverCodexRuntimeForCatalog;
  const env = { ...f.deps.env, CODEX_CLI_PATH: f.newer };
  const probes: string[] = [];
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env,
    execFileSync(file, args) {
      if (args[0] !== "debug") return f.deps.execFileSync(file);
      probes.push(file);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        supported_reasoning_levels: [{ effort: "high" }] }] });
    },
  }));
  const handover = spyOn(recovery, "recoverCodexRuntimeForCatalog")
    .mockImplementation((accepts, opts) => recover(accepts, { ...f.deps, ...opts, env }));
  try {
    const catalog = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [{ effort: "max" }] }] });
    expect(() => assertClientCatalogCompatible(catalog)).toThrow(ClientCatalogIncompatibleError);
    expect(probes).toEqual([f.newer]);
    expect(handover.mock.calls[0]?.[1]?.incumbentVersion).toBe("0.136.0");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(inspectClientCatalogReadiness("present", catalog).kind).toBe("incompatible");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(resolveCodexRuntime(f.deps).runtime.command).toBe(f.old);
  } finally {
    handover.mockRestore(); observation.mockRestore();
  }
});

test("connected sync makes a compatible override available to consumers without the override", async () => {
  const f = fixture();
  const catalog = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [], default_reasoning_level: "max" }] });
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const env: NodeJS.ProcessEnv = { ...f.deps.env, CODEX_CLI_PATH: f.newer };
  const probes: string[] = [];
  const debugEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env,
    execFileSync(file, args, options) {
      probes.push(file);
      if (args[0] !== "debug") return f.deps.execFileSync(file);
      debugEnvs.push(options.env);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: file === f.newer ? "max" : "high" }] });
    },
  }));
  try {
    expect(inspectClientCatalogReadiness("present", catalog).kind).toBe("ready");
    expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.old);
    probes.length = 0;
    const undo = assertClientCatalogCompatible(catalog);
    // Version and bundled catalog both with, then without, the temporary override.
    expect(probes).toEqual([f.newer, f.newer, f.newer, f.newer]);
    expect(debugEnvs.at(-1)).toEqual(f.deps.env);
    expect(loadPersistedCodexRuntime(f.deps)).toMatchObject({
      command: f.newer, selectedVersion: "0.178.0", origin: "discovered",
    });
    delete env.CODEX_CLI_PATH;
    expect(inspectClientCatalogReadiness("present", catalog).kind).toBe("ready");
    expect(undo?.()).toBe(true);
    expect(loadPersistedCodexRuntime(f.deps)).toMatchObject({ command: f.old, origin: "pinned" });
    expect(undo?.()).toBe(false);
  } finally {
    observation.mockRestore();
  }
});

test("connected sync confirms the effective selection without the override before sharing the catalog", async () => {
  const { catalogObserver } = await import("../../src/cli/connect");
  const f = fixture("pinned", "0.135.0", "0.136.0");
  const state = join(f.configDir, "codex-runtime.json");
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const contender = join(f.home, ".local", "bin", "codex");
  mkdirSync(dirname(contender), { recursive: true });
  writeFileSync(contender, "fixture"); chmodSync(contender, 0o755);
  const env = { ...f.deps.env, CODEX_CLI_PATH: f.newer };
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env,
    execFileSync(file, args) {
      if (args[0] !== "debug") return file === contender ? "codex-cli 0.137.0" : f.deps.execFileSync(file);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: file === contender ? "high" : "max" }] });
    },
  }));
  try {
    const catalog = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [], default_reasoning_level: "max" }] });
    const before = readFileSync(state, "utf8");
    expect(() => assertClientCatalogCompatible(catalog)).toThrow("shared catalog");
    expect(readFileSync(state, "utf8")).toBe(before);
    // Both Hub and Link supply this observer to the same write gate.
    const observer = catalogObserver({ selectedCodexRuntime: { command: f.newer, version: "0.136.0", source: "environment" } });
    expect(() => assertClientCatalogCompatible(catalog, observer)).toThrow("shared catalog");
    expect(readFileSync(state, "utf8")).toBe(before);
    rmSync(state);
    expect(() => assertClientCatalogCompatible(catalog)).toThrow("shared catalog");
    expect(existsSync(state)).toBe(false);
  } finally {
    observation.mockRestore();
  }
});

test("connected sync shares a compatible absolute PATH discovery with other launches on a fresh profile", async () => {
  const { catalogObserver } = await import("../../src/cli/connect");
  const f = fixture();
  rmSync(join(f.configDir, "codex-runtime.json"));
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const env = { ...f.deps.env, PATH: [dirname(f.old), dirname(f.newer)].join(delimiter) };
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env,
    execFileSync(file, args) {
      if (args[0] !== "debug") return f.deps.execFileSync(file);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: file === f.old ? "max" : "high" }] });
    },
  }));
  try {
    const catalog = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [], default_reasoning_level: "max" }] });
    // A normal Hub/Link enrollment must not turn the first PATH hit into an
    // unpinned discovery that a later full resolve would immediately replace.
    expect(assertClientCatalogCompatible(catalog, catalogObserver(undefined))).toBeUndefined();
    expect(loadPersistedCodexRuntime(f.deps)).toBeNull();
    expect(resolveCodexRuntime({ ...f.deps, env }).runtime.command).toBe(f.old);
    const rollback = assertClientCatalogCompatible(catalog);
    expect(loadPersistedCodexRuntime(f.deps)).toMatchObject({ command: f.old, origin: "discovered" });
    env.PATH = dirname(f.newer);
    expect(inspectClientCatalogReadiness("present", catalog).kind).toBe("ready");
    persistCodexRuntime({ command: f.newer, version: "0.178.0", source: "configured" }, f.deps);
    expect(rollback?.()).toBe(false);
    expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.newer);
  } finally {
    observation.mockRestore();
  }
});

test("connected sync accepts an unchanged bare configured command without publishing a new one", async () => {
  const f = fixture();
  persistCodexRuntime({ command: "codex", source: "environment", version: "0.178.0" }, f.deps, "discovered");
  const path = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(path, "utf8");
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts,
    execFileSync(file, args) {
      if (file !== "codex") throw new Error("unexpected command");
      return args[0] === "debug" ? JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: "persistent" }] }) : "codex-cli 0.178.0";
    },
  }));
  try {
    assertClientCatalogCompatible(body);
    expect(readFileSync(path, "utf8")).toBe(before);
  } finally {
    observation.mockRestore();
  }
});

test("connected sync preserves a matching pin and refuses to share a PATH-dependent override", async () => {
  const f = fixture();
  const path = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(path, "utf8");
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const env = { ...f.deps.env, CODEX_CLI_PATH: f.old };
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env,
    execFileSync(file, args) {
      if (args[0] !== "debug") return file === "codex" ? "codex-cli 0.178.0" : f.deps.execFileSync(file);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: "persistent" }] });
    },
  }));
  try {
    assertClientCatalogCompatible(body);
    expect(readFileSync(path, "utf8")).toBe(before);
    env.CODEX_CLI_PATH = "codex";
    expect(() => assertClientCatalogCompatible(body)).toThrow("absolute CODEX_CLI_PATH");
    expect(readFileSync(path, "utf8")).toBe(before);
  } finally {
    observation.mockRestore();
  }
});

test("connected sync refuses a compatible override when the saved selection changes during its probe", async () => {
  const f = fixture();
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const other = join(f.root, "other", "codex");
  const observation = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
    ...f.deps, ...opts, env: { ...f.deps.env, CODEX_CLI_PATH: f.newer },
    execFileSync(file, args) {
      if (args[0] !== "debug") return f.deps.execFileSync(file);
      persistCodexRuntime({ command: other, version: "0.179.0", source: "configured" }, f.deps);
      return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
        default_reasoning_level: "persistent" }] });
    },
  }));
  try {
    expect(() => assertClientCatalogCompatible(body)).toThrow("Codex runtime selection changed");
    expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(other);
  } finally {
    observation.mockRestore();
  }
});

test("recovery restricts both discovery and confirmation to the pin and trusted installs", () => {
  const f = fixture();
  const pathDir = join(f.root, "other", "bin");
  const vendor = join(pathDir, "../lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex");
  const shim = join(f.root, "shim/codex");
  for (const path of [join(pathDir, "codex"), vendor, shim]) {
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "fixture"); chmodSync(path, 0o755);
  }
  writeFileSync(join(f.configDir, "codex-shim.json"), JSON.stringify({ originalPath: shim }));
  const checked = new Set<string>(), probed = new Set<string>();
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, env: { ...f.deps.env, PATH: pathDir },
    trustedInstall(file) { checked.add(file); return file === f.newer; },
    execFileSync(file) { probed.add(file); return f.deps.execFileSync(file); },
  });
  expect(result.kind).toBe("repinned");
  for (const path of [vendor, shim, join(pathDir, "codex"), "codex"]) expect(checked.has(path)).toBe(false);
  expect(probed).toEqual(new Set([f.old, f.newer]));
});

test("priority-only resolution after recovery skips newer PATH launchers and PATH-only npm vendors", () => {
  const f = fixture("discovered");
  const bin = join(f.root, "path", "bin");
  const launcher = join(bin, "codex");
  const vendor = join(bin, "../lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex");
  for (const path of [launcher, vendor]) {
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "fixture"); chmodSync(path, 0o755);
  }
  const probed = new Set<string>();
  const deps = {
    ...f.deps, env: { ...f.deps.env, PATH: bin },
    execFileSync(file: string) {
      probed.add(file);
      return file === launcher || file === vendor ? "codex-cli 0.190.0" : f.deps.execFileSync(file);
    },
  };
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps).kind).toBe("repinned");
  expect(loadPersistedCodexRuntime(deps)?.origin).toBe("discovered");
  expect(resolveCodexRuntime({ ...deps, discoverAlternatives: false }).runtime.command).toBe(f.newer);
  expect(probed).toEqual(new Set([f.old, f.newer]));
  // Positive control: both incompatible binaries are visible to full discovery.
  expect(resolveCodexRuntime({ ...deps, discoverAlternatives: true }).runtime.version).toBe("0.190.0");
  expect(probed.has(launcher)).toBe(true);
  expect(probed.has(vendor)).toBe(true);
});

test("another CLI cannot pin, clear or replace a tentative selection before rollback", async () => {
  const f = fixture();
  const runtime = await import("../../src/codex/runtime");
  const before = runtime.observeCodexRuntimeSelection(f.deps);
  const chosen = { command: f.newer, version: "0.178.0", source: "installed" as const };
  const accepted = runtime.persistCodexRuntimeIfUnchanged(chosen, before, f.deps, "discovered", () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import * as api from ${JSON.stringify(import.meta.resolve("../../src/codex/runtime.ts"))};
      const d = { configDir: ${JSON.stringify(f.configDir)} };
      const other = { command: "another-cli", version: "0.180.0", source: "configured" };
      const actions = [
        () => api.persistCodexRuntime(other, d),
        () => api.clearPersistedCodexRuntime(d),
        () => api.persistCodexRuntimeIfUnchanged(other, api.observeCodexRuntimeSelection(d), d),
      ];
      for (const write of actions) {
        try { write(); process.exit(2); }
        catch (e) { if (e.name !== "CodexCliSelectionMutationBusyError") throw e; }
      }
    `], { timeout: 10000, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    return false;
  });
  expect(accepted).toBe(false);
  expect(runtime.observeCodexRuntimeSelection(f.deps)).toEqual(before);
  persistCodexRuntime(chosen, f.deps);
  expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.newer);
}, 15000);

test("no verified selection leaves the catalog and saved discovery alone", () => {
  const f = fixture("discovered");
  const calls: string[] = [];
  const result = recoverCodexRuntimeForCatalog(() => true, {
    ...f.deps, trustedInstall: () => false,
    execFileSync(file) { calls.push(file); return f.deps.execFileSync(file); },
    supportedEfforts(runtime) { calls.push(runtime.command); return new Set(["high"]); },
  });
  expect(result).toEqual({ kind: "none", reason: "selection_unverified" });
  expect(calls).toEqual([]);
  expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.old);
});

test("an unverified saved discovery cannot be downgraded to an older trusted CLI", () => {
  const f = fixture("discovered");
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  const probed: string[] = [];
  const deps = {
    ...f.deps,
    trustedInstall: (file: string) => file === f.newer,
    execFileSync(file: string) { probed.push(file); return "codex-cli 0.170.0"; },
  };
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps))
    .toEqual({ kind: "none", reason: "selection_unverified" });
  expect(probed).not.toContain(f.old);
  expect(readFileSync(state, "utf8")).toBe(before);
  const unknownVersion = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, execFileSync: file => file === f.old ? "unknown" : "codex-cli 0.170.0",
  });
  expect(unknownVersion).toEqual({ kind: "none", reason: "selection_unverified" });
  expect(readFileSync(state, "utf8")).toBe(before);
  // Once removed, the saved 0.177.3 no longer sets the floor. The gate observed 0.169.0 instead.
  rmSync(f.old);
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), { ...deps, incumbentVersion: "0.169.0" }).kind)
    .toBe("already-compatible");
  expect(loadPersistedCodexRuntime(deps)?.command).toBe(f.newer);
});

test("mixed-case Windows install roots participate in recovery without searching PATH", () => {
  const f = fixture();
  const old = join(f.root, "old", "codex.exe");
  const env = { LocalAppData: join(f.root, "local"), AppData: join(f.root, "roaming"), PATH: join(f.root, "other") };
  const app = join(env.LocalAppData, "OpenAI", "Codex", "bin", "v1", "codex.exe");
  const vendor = "@openai/codex/vendor/x86_64-pc-windows-msvc/bin/codex.exe";
  const npm = join(env.AppData, "npm", "node_modules", vendor);
  const pathVendor = join(env.PATH, vendor);
  for (const file of [old, app, npm, pathVendor]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
  }
  persistCodexRuntime({ command: old, version: "0.177.3", source: "configured" }, f.deps);
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  const checked = new Set<string>(), probed = new Set<string>();
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, platform: "win32", env, discoverWindowsStoreCodex: () => null,
    trustedInstall(file) { checked.add(file); return file === npm; },
    execFileSync(file) { probed.add(file); return file === old ? "codex-cli 0.177.3" : "codex-cli 0.178.0"; },
    supportedEfforts: runtime => new Set(runtime.command === npm ? ["persistent"] : ["high"]),
  });
  // The npm replacement passes full discovery. The Desktop installation could supersede it.
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(checked).toEqual(new Set([app, npm]));
  expect(probed).toEqual(new Set([old, npm]));
  expect(readFileSync(state, "utf8")).toBe(before);
});

test("confirmation rechecks the selected installation before accepting the catalog", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  let checks = 0;
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, trustedInstall(file) {
      if (file !== f.newer) return false;
      expect(readFileSync(state, "utf8")).toBe(before);
      return ++checks === 1;
    },
  });
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(readFileSync(state, "utf8")).toBe(before);
});

test("confirmation rejects a different version at the proposed path before changing the pin", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  let probes = 0;
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps,
    execFileSync: file => file === f.newer && ++probes > 1 ? "codex-cli 0.170.0" : f.deps.execFileSync(file),
  });
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(readFileSync(state, "utf8")).toBe(before);
});

test("failed confirmation of a compatible discovery neither creates a selection nor replaces a broken pin", () => {
  for (const brokenPin of [false, true]) {
    const f = fixture();
    const state = join(f.configDir, "codex-runtime.json");
    if (brokenPin) rmSync(f.old);
    else rmSync(state);
    const selection = () => existsSync(state) ? readFileSync(state, "utf8") : null;
    const before = selection();
    let checks = 0;
    const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
      ...f.deps, incumbentVersion: "0.170.0", trustedInstall: file => file === f.newer && ++checks === 1,
    });
    expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
    expect(selection()).toBe(before);
  }
});

test("removal at commit blocks catalog authorization and restores the pin or absence", () => {
  for (const pinned of [true, false]) {
    const f = fixture("pinned", "0.135.0", "0.136.0", true);
    const state = join(f.configDir, "codex-runtime.json");
    if (!pinned) rmSync(state);
    const selection = () => existsSync(state) ? readFileSync(state, "utf8") : null;
    const before = selection();
    expect(() => assertClientCatalogCompatible(body.replace("persistent", "max"), {
      supportedEfforts: () => new Set(["high"]),
      recoverRuntime: accepts => runtimeRecoveryResolved(recoverCodexRuntimeForCatalog(accepts, {
        ...f.deps, incumbentVersion: "0.135.0",
        now() { rmSync(f.newer); return Date.now(); },
      })),
    })).toThrow(ClientCatalogIncompatibleError);
    expect(existsSync(f.newer)).toBe(false);
    expect(selection()).toBe(before);
  }
});

test("the saved runtime must still report a compatible ladder at authorization", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps,
    supportedEfforts: runtime => loadPersistedCodexRuntime(f.deps)?.command === f.newer
      ? new Set(["high"]) : f.deps.supportedEfforts(runtime),
  });
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(readFileSync(state, "utf8")).toBe(before);
});

test("a selection written by another process during final confirmation survives rejection", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  const other = JSON.stringify({ ...loadPersistedCodexRuntime(f.deps), updatedAt: "2026-01-01T00:00:00.000Z" });
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps,
    supportedEfforts(runtime) {
      if (loadPersistedCodexRuntime(f.deps)?.command === f.newer) writeFileSync(state, other);
      return f.deps.supportedEfforts(runtime);
    },
  });
  expect(result).toEqual({ kind: "none", reason: "selection_changed" });
  expect(readFileSync(state, "utf8")).toBe(other);
});

test("no compatible candidate leaves the pin untouched", () => {
  const f = fixture(); const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  expect(recoverCodexRuntimeForCatalog(() => false, f.deps).kind).toBe("none");
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test("a concurrent selection change is not overwritten", () => {
  const f = fixture();
  const result = recoverCodexRuntimeForCatalog(supported => {
    if (!supported.has("persistent")) return false;
    persistCodexRuntime({ command: f.old, version: "0.177.3", source: "configured" }, f.deps, "discovered");
    return true;
  }, f.deps);
  expect(result).toEqual({ kind: "none", reason: "selection_changed" });
  expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.old);
});

test("a selection that is compatible when re-checked after the stamp is not replaced", () => {
  const f = fixture(); const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  // The caller's verdict came from an earlier selection; the stamped one already accepts the catalog.
  const result = recoverCodexRuntimeForCatalog(() => true, f.deps);
  expect(result.kind).toBe("already-compatible");
  expect(runtimeRecoveryResolved(result)).toBe(true);
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test("a broken pinned runtime resolves to the newest working candidate, not an older PATH entry", () => {
  const f = fixture();
  const pathDir = join(f.root, "bin"); const onPath = join(pathDir, "codex");
  mkdirSync(pathDir, { recursive: true }); writeFileSync(onPath, "binary"); chmodSync(onPath, 0o755);
  rmSync(f.old);
  const deps = { ...f.deps, env: { ...f.deps.env, PATH: pathDir },
    execFileSync: (file: string) => file === onPath ? "codex-cli 0.170.0" : f.deps.execFileSync(file) };
  const result = resolveCodexRuntime(deps);
  expect(result.replacedConfigured?.from.command).toBe(f.old);
  expect(result.runtime.command).toBe(f.newer);
});

test("the connect observer carries the PATH version from the rejected catalog into fresh-home recovery", async () => {
  const { catalogObserver } = await import("../../src/cli/connect");
  const runtime = await import("../../src/codex/runtime");
  const recovery = await import("../../src/codex/runtime-recovery");
  const bundled = await import("../../src/codex/catalog/bundled");
  const observe = bundled.loadBundledCatalogObservation;
  const resolve = runtime.resolveCodexRuntime, recover = recovery.recoverCodexRuntimeForCatalog;
  const catalog = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [{ effort: "max" }] }] });
  for (const [version, override, preselected, upgrade] of [
    ["0.130.0", false, false, true], ["0.130.0", false, true, true],
    ["0.137.0", false, false, false], ["0.130.0", true, false, false],
  ] as const) {
    const f = fixture("pinned", "0.129.0", "0.136.0");
    const path = join(f.configDir, "codex-runtime.json");
    rmSync(path);
    let probes = 0;
    const isolated = {
      ...f.deps, env: { ...f.deps.env, PATH: dirname(f.old), ...(override ? { CODEX_CLI_PATH: f.old } : {}) },
      supportedEfforts: (runtime: { command: string }) => new Set(runtime.command === f.newer ? ["max"] : ["high"]),
      execFileSync(file: string) {
        if (file === f.old) { probes++; return `codex-cli ${version}`; }
        return f.deps.execFileSync(file);
      },
    };
    // Run both real drivers against one disposable home. The observer supplies the version.
    const resolution = spyOn(runtime, "resolveCodexRuntime").mockImplementation(opts => resolve({ ...opts, ...isolated }));
    const handover = spyOn(recovery, "recoverCodexRuntimeForCatalog")
      .mockImplementation((accepts, opts) => recover(accepts, { ...isolated, ...opts }));
    const ladder = spyOn(bundled, "loadBundledCatalogObservation").mockImplementation(opts => observe({
      ...isolated, ...opts,
      execFileSync(file, args) {
        if (args[0] !== "debug") return isolated.execFileSync(file);
        return JSON.stringify({ models: [{ slug: "fixture", base_instructions: "fixture",
          supported_reasoning_levels: (file === f.newer ? ["max", "persistent"] : ["high"]).map(effort => ({ effort })) }] });
      },
    }));
    try {
      const state = { repinned: false };
      // A status selection can predate the sync. It must not authorize a write or a downgrade.
      const observer = catalogObserver(preselected
        ? { selectedCodexRuntime: { command: f.newer, version: "0.136.0", source: "installed" } }
        : undefined, state);
      const check = () => assertClientCatalogCompatible(catalog, observer);
      const undo = upgrade ? check() : undefined;
      if (!upgrade) expect(check).toThrow(ClientCatalogIncompatibleError);
      expect(probes).toBe(1);
      expect(handover.mock.calls[0]?.[1]?.incumbentVersion).toBe(version);
      expect(state.repinned).toBe(upgrade);
      if (upgrade) {
        expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.newer);
        // The candidate ladder explicitly advertises both values.
        expect(observer.supportedEfforts?.()).toEqual(new Set(["max", "persistent"]));
        expect(undo?.()).toBe(true);
        expect(existsSync(path)).toBe(false);
      } else expect(existsSync(path)).toBe(false);
    } finally {
      ladder.mockRestore(); handover.mockRestore(); resolution.mockRestore();
    }
  }
});

test("a compatible install cannot downgrade or tie an excluded PATH incumbent on first connection", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  rmSync(state);
  const pathDir = join(f.root, "bin"), onPath = join(pathDir, "codex");
  mkdirSync(pathDir); writeFileSync(onPath, "binary"); chmodSync(onPath, 0o755);
  const probes: string[] = [];
  const deps = { ...f.deps, env: { ...f.deps.env, PATH: pathDir },
    supportedEfforts: (runtime: { command: string }) => new Set(runtime.command === f.newer ? ["max"] : ["high"]),
    execFileSync(file: string) {
      probes.push(file);
      return file === onPath ? "codex-cli 0.179.0" : f.deps.execFileSync(file);
    },
  };
  const incumbent = resolveCodexRuntime({ ...deps, discoverAlternatives: false }).runtime;
  expect(incumbent.command).toBe(onPath);
  expect(deps.supportedEfforts(incumbent).has("max")).toBe(false);
  probes.length = 0;
  for (const incumbentVersion of [incumbent.version, "0.178.0", null, undefined]) {
    const recovery = { ...deps, incumbentVersion };
    const result = recoverCodexRuntimeForCatalog(s => s.has("max"), recovery);
    expect(result).toEqual({ kind: "none", reason: incumbentVersion ? "no_compatible_newer_runtime" : "selection_unverified" });
    expect(existsSync(state)).toBe(false);
  }
  expect(probes).not.toContain(onPath);
});

test("the candidate loop respects both the observed version and a still-valid pin", () => {
  const f = fixture();
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  // 0.178.0 beats the 0.177.3 pin but would downgrade the CLI observed at the gate.
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), {
    ...f.deps, incumbentVersion: "0.179.0",
  });
  expect(result).toEqual({ kind: "none", reason: "no_compatible_newer_runtime" });
  expect(readFileSync(state, "utf8")).toBe(before);
});

test("a compatible replacement chosen by full discovery is persisted for priority-only resolves", () => {
  const f = fixture();
  const pathDir = join(f.root, "bin"); const onPath = join(pathDir, "codex");
  mkdirSync(pathDir, { recursive: true }); writeFileSync(onPath, "binary"); chmodSync(onPath, 0o755);
  rmSync(f.old);
  const deps = { ...f.deps, env: { ...f.deps.env, PATH: pathDir },
    execFileSync: (file: string) => file === onPath ? "codex-cli 0.170.0" : f.deps.execFileSync(file) };
  // Before recovery the priority-only resolver (catalog gate, readiness) still lands on the older PATH CLI.
  const incumbent = resolveCodexRuntime({ ...deps, discoverAlternatives: false }).runtime;
  expect(incumbent.command).toBe(onPath);
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), { ...deps, incumbentVersion: incumbent.version });
  expect(result.kind).toBe("already-compatible");
  expect(loadPersistedCodexRuntime(deps)?.command).toBe(f.newer);
  expect(resolveCodexRuntime({ ...deps, discoverAlternatives: false }).runtime.command).toBe(f.newer);
});

test("an unpinned discovery is superseded by the daemon release", () => {
  const f = fixture("discovered");
  const result = resolveCodexRuntime(f.deps);
  expect(result.runtime.command).toBe(f.newer);
  expect(result.supersededDiscovered?.from.version).toBe("0.177.3");
});

test("a broken npm shim is skipped in favor of a valid daemon binary", () => {
  const f = fixture();
  const shim = join(f.home, ".local/bin/codex"); mkdirSync(dirname(shim), { recursive: true }); writeFileSync(shim, "broken"); chmodSync(shim, 0o755);
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), f.deps);
  expect(result.kind).toBe("repinned"); expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.newer);
});

test("three broken newest releases do not fall through to an older fourth", () => {
  const f = fixture(); const root = join(f.home, ".codex/packages/app-server-daemon/releases");
  for (const version of ["0.179.0", "0.180.0", "0.181.0"]) {
    const path = join(root, `${version}-x86_64-unknown-linux-musl/bin/codex`);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "broken"); chmodSync(path, 0o755);
  }
  const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), f.deps).kind).toBe("none");
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test.skipIf(process.platform === "win32")("recovery reads the replacement's actual bundled catalog", () => {
  const f = fixture();
  writeFileSync(f.newer, "#!/bin/sh\nprintf '%s\\n' '{\"models\":[{\"slug\":\"fixture\",\"base_instructions\":\"fixture\",\"supported_reasoning_levels\":[{\"effort\":\"high\"},{\"effort\":\"persistent\"}]}]}'\n");
  // The selected runtime's own ladder is re-read after the stamp, so it needs a real catalog too.
  writeFileSync(f.old, "#!/bin/sh\nprintf '%s\\n' '{\"models\":[{\"slug\":\"fixture\",\"base_instructions\":\"fixture\",\"supported_reasoning_levels\":[{\"effort\":\"high\"}]}]}'\n");
  // 0.167.0, as on the fleet: from 0.177.0 the ladder grants Persistent regardless of the bundled catalog.
  const { supportedEfforts: _unused, ...rest } = f.deps;
  const deps = { ...rest, execFileSync: (file: string) => file === f.old ? "codex-cli 0.167.0" : rest.execFileSync(file) };
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps).kind).toBe("repinned");
  expect(loadPersistedCodexRuntime(deps)?.command).toBe(f.newer);
});

test("an unverified installed CLI blocks confirmation of a discovery without being probed", () => {
  const f = fixture("pinned", "0.135.0", "0.136.0", true);
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  const newest = join(f.home, ".local/bin/codex");
  mkdirSync(dirname(newest), { recursive: true }); writeFileSync(newest, "binary"); chmodSync(newest, 0o755);
  const probed = new Set<string>(), checked = new Set<string>();
  const deps = { ...f.deps,
    trustedInstall(file: string) { checked.add(file); return file === f.newer; },
    execFileSync(file: string) {
      probed.add(file);
      return file === newest ? "codex-cli 0.137.0" : f.deps.execFileSync(file);
    },
    supportedEfforts(runtime: { command: string }) {
      probed.add(runtime.command);
      return f.deps.supportedEfforts(runtime);
    },
  };
  // A compatible operator pin cannot be superseded by the installed candidate.
  expect(recoverCodexRuntimeForCatalog(() => true, deps).kind).toBe("already-compatible");
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps);
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(runtimeRecoveryResolved(result)).toBe(false);
  expect(readFileSync(state, "utf8")).toBe(before);
  expect(() => assertClientCatalogCompatible(body.replace("persistent", "max"), { supportedEfforts: () => new Set(["high"]),
    recoverRuntime: accepts => runtimeRecoveryResolved(recoverCodexRuntimeForCatalog(accepts, deps)) })).toThrow(ClientCatalogIncompatibleError);
  expect(checked.has(newest)).toBe(true);
  expect(probed).toEqual(new Set([f.old, f.newer]));
});

test("recovery does not report success when a newer incompatible install would supersede its choice", () => {
  const f = fixture("pinned", "0.135.0", "0.136.0");
  const state = join(f.configDir, "codex-runtime.json");
  const before = readFileSync(state, "utf8");
  // ~/.local/bin is on the fixed installed list, so the priority-only resolver probes it for an unpinned record.
  const newest = join(f.home, ".local/bin/codex");
  mkdirSync(dirname(newest), { recursive: true }); writeFileSync(newest, "binary"); chmodSync(newest, 0o755);
  const deps = { ...f.deps,
    execFileSync: (file: string) => file === newest ? "codex-cli 0.137.0" : f.deps.execFileSync(file),
    supportedEfforts: (runtime: { command: string }) => new Set(runtime.command === f.newer ? ["persistent", "max"] : ["high"]) };
  const result = recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps);
  expect(result).toEqual({ kind: "none", reason: "unstable_selection" });
  expect(runtimeRecoveryResolved(result)).toBe(false);
  expect(readFileSync(state, "utf8")).toBe(before);
  expect(() => assertClientCatalogCompatible(body.replace("persistent", "max"), { supportedEfforts: () => new Set(["high"]),
    recoverRuntime: accepts => runtimeRecoveryResolved(recoverCodexRuntimeForCatalog(accepts, deps)) })).toThrow(ClientCatalogIncompatibleError);
});

