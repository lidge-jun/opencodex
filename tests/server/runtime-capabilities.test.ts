import { expect, test, beforeEach, afterEach } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { startServer } from "../../src/server";
import { readRuntimePort, writeRuntimePort, getRuntimePortPath } from "../../src/config/process-state";
import { isOpencodexHealthz, proxyIdentityAt } from "../../src/server/proxy-liveness";
import { createLocalAttestationSecret } from "../../src/lib/local-management-attestation";
import { STATE_MANIFEST_SCHEMA } from "../../src/state/manifest";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { packageVersion } from "../../src/lib/package-version";
import { PROTOCOL_CONTRACT_VERSION } from "../../src/protocols/contract";
import { OCX_CORE_ABI_VERSION } from "../../src/lib/ocx-wasm-bridge";

let home: TempHome;
beforeEach(() => { home = createTempHome("ocx-runtime-capabilities-"); });
afterEach(() => home.remove());

test("runtime-port preserves older records and foreign engines and stamps the serving engine", () => {
  const old = { pid: process.pid, port: 12345 };
  writeFileSync(getRuntimePortPath(), JSON.stringify(old));
  expect(readRuntimePort()).toEqual(old);
  writeRuntimePort({ ...old, pid: process.pid + 1, engine: "custom" });
  expect(readRuntimePort()?.engine).toBe("custom");
  writeRuntimePort(old);
  expect(readRuntimePort()?.engine).toBe("ts");
  const { pid, port } = JSON.parse(readFileSync(getRuntimePortPath(), "utf8"));
  expect({ pid, port }).toEqual(old);
});

test("health remains additive and the authenticated endpoint describes the actual serving build", async () => {
  const secret = createLocalAttestationSecret();
  const server = startServer(0, { localAttestationSecret: secret });
  try {
    const port = server.port!;
    writeRuntimePort({ pid: process.pid, port, attestationSecret: secret });
    const health = await fetch(new URL("/healthz", server.url)).then(r => r.json());
    expect(isOpencodexHealthz(health)).toBe(true);
    expect(health).toMatchObject({ service: "opencodex", status: "ok", engine: "ts", pid: process.pid,
      port, stateSchema: STATE_MANIFEST_SCHEMA, version: packageVersion() });
    expect(health.buildSha === null || /^[a-f0-9]{40}$/.test(health.buildSha)).toBe(true);
    for (const key of ["required", "optional", "stateRead", "abi", "attestationSecret"]) expect(health).not.toHaveProperty(key);
    const url = new URL("/api/system/capabilities", server.url);
    const denied = await fetch(url);
    expect([401, 503]).toContain(denied.status);
    expect(await denied.text()).not.toContain("stateRead");
    const identity = await proxyIdentityAt(port);
    expect(identity).toMatchObject({ engine: "ts", buildSha: health.buildSha, bootId: health.bootId });
    const { discoverRuntimeCapabilities } = await import("../../src/server/runtime-discovery");
    const result = await discoverRuntimeCapabilities({ ...identity!, port, source: "runtime" });
    expect(result).toEqual({
      schema: 1, component: "proxy", version: packageVersion(), engine: "ts", buildSha: health.buildSha,
      protocol: PROTOCOL_CONTRACT_VERSION, required: ["management-read/1"], optional: ["system-restart/1", "expected-build/1"],
      stateRead: Object.fromEntries(STATE_STORE_FORMATS.map(row => [row.id, [row.oldestReadable, row.format]])),
      abi: { "core-wasm": OCX_CORE_ABI_VERSION },
    });
  } finally { await server.stop(true); }
});

test("build identity comes only from a valid contract matching the package version", async () => {
  const { readRuntimeBuildSha } = await import("../../src/server/runtime-capabilities");
  const { buildUpdateContract } = await import("../../scripts/update-contract");
  const buildSha = "a".repeat(40);
  const version = packageVersion();
  expect(readRuntimeBuildSha(home.root, version)).toBeNull();
  writeFileSync(home.path("update-contract.json"), JSON.stringify(buildUpdateContract({ version, buildSha })));
  expect(readRuntimeBuildSha(home.root, version)).toBe(buildSha);
  expect(readRuntimeBuildSha(home.root, "0.0.0-bad")).toBeNull();
  writeFileSync(home.path("update-contract.json"), "{");
  expect(readRuntimeBuildSha(home.root, version)).toBeNull();
});
