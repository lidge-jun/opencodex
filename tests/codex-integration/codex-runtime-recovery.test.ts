import { expect, test } from "bun:test";
import { assertClientCatalogCompatible, ClientCatalogIncompatibleError } from "../../src/client/catalog-compatibility";

const body = JSON.stringify({ models: [{ slug: "example", supported_reasoning_levels: [{ effort: "persistent" }] }] });

test("a catalog incompatibility can recover only with a compatible ladder", () => {
  let calls = 0;
  assertClientCatalogCompatible(body, {
    supportedEfforts: () => new Set(["high"]),
    recoverRuntime: accepts => { calls++; return accepts(new Set(["persistent"])); },
  });
  expect(calls).toBe(1);
  expect(() => assertClientCatalogCompatible(body, {
    supportedEfforts: () => new Set(["high"]), recoverRuntime: accepts => accepts(new Set(["high"])),
  })).toThrow(ClientCatalogIncompatibleError);
});

test("a compatible catalog never invokes recovery", () => {
  let calls = 0;
  assertClientCatalogCompatible(body, { supportedEfforts: () => new Set(["persistent"]), recoverRuntime: () => { calls++; return true; } });
  expect(calls).toBe(0);
});

import { afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recoverCodexRuntimeForCatalog } from "../../src/codex/runtime-recovery";
import { loadPersistedCodexRuntime, persistCodexRuntime, resolveCodexRuntime } from "../../src/codex/runtime";

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture(origin: "pinned" | "discovered" = "pinned") {
  const root = mkdtempSync(join(tmpdir(), "ocx-recovery-test-")); cleanup.push(root);
  const configDir = join(root, "config"), home = join(root, "home");
  const old = join(root, "old", "codex");
  const newer = join(home, ".codex/packages/app-server-daemon/releases/0.178.0-x86_64-unknown-linux-musl/bin/codex");
  for (const path of [old, newer]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "binary"); chmodSync(path, 0o755); }
  persistCodexRuntime({ command: old, version: "0.177.3", source: "configured" }, { configDir }, origin);
  const deps = { configDir, env: { HOME: home, PATH: "" }, platform: "linux" as const, arch: "x64",
    execFileSync: (file: string) => {
      if (file === old) return "codex-cli 0.177.3";
      if (file === newer) return "codex-cli 0.178.0";
      throw new Error("Missing optional dependency");
    },
    supportedEfforts: (runtime: { command: string }) => new Set(runtime.command === newer ? ["persistent"] : ["high"]),
  };
  return { root, configDir, home, old, newer, deps };
}

test("a pinned incompatible runtime is replaced only by a compatible newer candidate", () => {
  const f = fixture();
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), f.deps).kind).toBe("repinned");
  const saved = loadPersistedCodexRuntime(f.deps);
  expect(saved?.command).toBe(f.newer); expect(saved?.selectedVersion).toBe("0.178.0"); expect(saved?.origin).toBe("discovered");
});

test("a valid environment override leaves the pin untouched", () => {
  const f = fixture(); const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), { ...f.deps, env: { ...f.deps.env, CODEX_CLI_PATH: f.old } }).kind).toBe("environment-override");
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test("no compatible candidate leaves the pin untouched", () => {
  const f = fixture(); const before = readFileSync(join(f.configDir, "codex-runtime.json"), "utf8");
  expect(recoverCodexRuntimeForCatalog(() => false, f.deps).kind).toBe("none");
  expect(readFileSync(join(f.configDir, "codex-runtime.json"), "utf8")).toBe(before);
});

test("a concurrent selection change is not overwritten", () => {
  const f = fixture();
  const result = recoverCodexRuntimeForCatalog(() => {
    persistCodexRuntime({ command: f.old, version: "0.177.3", source: "configured" }, f.deps, "discovered");
    return true;
  }, f.deps);
  expect(result).toEqual({ kind: "none", reason: "selection_changed" });
  expect(loadPersistedCodexRuntime(f.deps)?.command).toBe(f.old);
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
  const { supportedEfforts: _unused, ...deps } = f.deps;
  expect(recoverCodexRuntimeForCatalog(s => s.has("persistent"), deps).kind).toBe("repinned");
  expect(loadPersistedCodexRuntime(deps)?.command).toBe(f.newer);
});
