import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertNoBigIntInGeneratedTs,
  emitContractBundle,
  resolveCargoEnv,
  syncContractFiles,
  type GeneratedBundle,
} from "../../scripts/generate-contracts";
import {
  CONTRACT_SCHEMA_VERSION,
  ENGINE_ROUTE_UNPORTED_CODE,
  ENGINE_ROUTE_UNPORTED_STATUS,
  type ApiErrorEnvelope,
  type EngineBlocker,
  type EngineBlockerKind,
  type EngineIdentity,
  type EngineKind,
  type EngineRouteUnportedEnvelope,
  type EngineSelection,
  type EngineSelectionResponse,
  type HealthStatus,
  type HealthzResponse,
  type ManagementErrorEnvelope,
  type ReadyzResponse,
  type ReadyzStatus,
  type SystemHealthResponse,
} from "../../src/generated/contracts";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

describe.skipIf(skipped)("ocx-contracts codegen and Rust round-trip", () => {
  let cargoEnv: Record<string, string | undefined>;
  let genBinary: string;
  let bundle: GeneratedBundle;

  beforeAll(() => {
    cargoEnv = resolveCargoEnv(cargo.env);
    const cargoExe = cargo.bin ?? "cargo";
    const manifest = repoPath("native", "ocx-contracts", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargoExe, "build", "--locked", "--manifest-path", manifest, "--bin", "ocx-contracts-gen"],
      { cwd: repoRoot(), env: cargoEnv, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
    );
    expect(build.success, build.stderr.toString() + cargo.describe()).toBe(true);
    const exe = process.platform === "win32" ? "ocx-contracts-gen.exe" : "ocx-contracts-gen";
    const cargoTargetDir = cargoEnv.CARGO_TARGET_DIR?.trim();
    const targetDir = cargoTargetDir ? resolve(repoRoot(), cargoTargetDir) : repoPath("native", "target");
    genBinary = join(targetDir, "debug", exe);
    bundle = emitContractBundle(repoRoot(), cargoEnv, cargoExe);
  }, 150_000);

  test("checked-in TS contracts and JSON schemas have zero drift and zero bigint", () => {
    const check = syncContractFiles(repoRoot(), bundle, "check");
    expect(check).toEqual({ ok: true, diffs: [] });
    expect(() => assertNoBigIntInGeneratedTs(bundle.ts)).not.toThrow();
    expect(() => assertNoBigIntInGeneratedTs({ "bad.ts": "export type X = bigint;\n" })).toThrow("bigint");
    expect(() => assertNoBigIntInGeneratedTs({ "bad.ts": "export const x = BigInt(1);\n" })).toThrow("bigint");
    expect(CONTRACT_SCHEMA_VERSION).toBe(1);
    expect(ENGINE_ROUTE_UNPORTED_CODE).toBe("engine_route_unported");
    expect(ENGINE_ROUTE_UNPORTED_STATUS).toBe(501);
  });

  test("drift checker reports missing, modified, extra files, and stray directories", () => {
    const scratch = mkdtempSync(join(tmpdir(), "ocx-contracts-drift-"));
    try {
      expect(syncContractFiles(scratch, bundle, "check").ok).toBe(false);
      expect(syncContractFiles(scratch, bundle, "write").ok).toBe(false);
      expect(syncContractFiles(scratch, bundle, "check")).toEqual({ ok: true, diffs: [] });

      writeFileSync(join(scratch, "schemas", "stale.json"), "{}\n", "utf8");
      mkdirSync(join(scratch, "schemas", "stray-dir"));
      writeFileSync(join(scratch, "src", "generated", "contracts", "error.ts"), "// drifted\n", "utf8");
      rmSync(join(scratch, "schemas", "health.schema.json"));

      const drifted = syncContractFiles(scratch, bundle, "check");
      expect(drifted.ok).toBe(false);
      expect(drifted.diffs).toContain("extra file: schemas/stale.json");
      expect(drifted.diffs).toContain("extra entry: schemas/stray-dir");
      expect(drifted.diffs).toContain("drifted file: src/generated/contracts/error.ts");
      expect(drifted.diffs).toContain("missing file: schemas/health.schema.json");

      syncContractFiles(scratch, bundle, "write");
      expect(syncContractFiles(scratch, bundle, "check")).toEqual({ ok: true, diffs: [] });
    } finally {
      removeTreeWithRetry(scratch);
    }
  });

  test("manifest enforces Layer-1 metadata and safety lints", () => {
    const manifest = Bun.TOML.parse(
      readFileSync(repoPath("native", "ocx-contracts", "Cargo.toml"), "utf8"),
    ) as {
      package?: { metadata?: { ocx?: { layer?: number } } };
      lints?: { rust?: { unsafe_code?: string }; clippy?: { disallowed_methods?: string } };
    };
    expect(manifest.package?.metadata?.ocx?.layer).toBe(1);
    expect(manifest.lints?.rust?.unsafe_code).toBe("forbid");
    expect(manifest.lints?.clippy?.disallowed_methods).toBe("deny");
  });

  test("JSON schemas declare Draft 2020-12 definitions and matching open/closed semantics", () => {
    const names = ["contracts.schema.json", "engine.schema.json", "error.schema.json", "health.schema.json"];
    for (const name of names) {
      const text = readFileSync(repoPath("schemas", name), "utf8");
      expect(text).not.toMatch(/\bbigint\b/i);
      const schema = JSON.parse(text) as {
        $schema?: string;
        $id?: string;
        $defs?: Record<string, { additionalProperties?: boolean }>;
      };
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(schema.$id).toBe(`https://opencodex.dev/schemas/${name}`);
      expect(Object.keys(schema.$defs ?? {}).length).toBeGreaterThan(0);
    }
    const bundleSchema = JSON.parse(
      readFileSync(repoPath("schemas", "contracts.schema.json"), "utf8"),
    ) as { $defs: Record<string, { additionalProperties?: boolean }> };
    expect(bundleSchema.$defs.HealthzResponse?.additionalProperties).toBe(true);
    expect(bundleSchema.$defs.ReadyzResponse?.additionalProperties).toBe(true);
    expect(bundleSchema.$defs.SystemHealthResponse?.additionalProperties).toBe(true);
    expect(bundleSchema.$defs.ApiErrorEnvelope?.additionalProperties).toBe(false);
    expect(bundleSchema.$defs.EngineRouteUnportedEnvelope?.additionalProperties).toBe(false);
    expect(bundleSchema.$defs.EngineSelectionResponse?.additionalProperties).toBe(false);
  });

  test("golden JSON payloads and enums round-trip identically through Rust ocx-contracts", () => {
    const roundtrip = (contractType: string, payload: unknown) => {
      const res = Bun.spawnSync([genBinary, "roundtrip", contractType], {
        stdin: Buffer.from(JSON.stringify(payload)),
        stdout: "pipe",
        stderr: "pipe",
      });
      return { ok: res.success, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
    };

    const healthz: HealthzResponse = {
      status: "ok",
      service: "opencodex",
      version: "0.1.0-rust-m1",
      uptime: 42.5,
      pid: 1234,
      port: 10100,
      engine: "rust-m1",
      buildSha: "0123456789abcdef0123456789abcdef01234567",
      buildShaSource: "git",
      buildDirty: false,
      instanceId: "inst-42",
      bootId: "boot-42",
      stateSchema: 1,
    };
    const readyz: ReadyzResponse = {
      service: "opencodex",
      version: "0.1.0-rust-m1",
      uptime: 42.5,
      pid: 1234,
      port: 10100,
      status: "ready",
      protocol: 1,
      minimumClientProtocol: 1,
      managementUrl: "http://127.0.0.1:10100",
      features: [],
    };
    const readyzDraining: ReadyzResponse = {
      ...readyz,
      status: "pending",
      managementUrl: null,
    };
    const systemHealth: SystemHealthResponse = {
      status: "ok",
      service: "opencodex",
      version: "2.100.0",
      uptime: 10.25,
      pid: 4321,
      engineSelection: {
        requested: "ts",
        engine: "ts",
        blockers: [],
      },
      engineSelectionUnavailable: false,
    };
    const blocker: EngineBlocker = {
      kind: "version",
      id: "rust-engine",
      message: "Rust is unavailable in this version. The proxy uses TypeScript.",
    };
    const engineIdentity: EngineIdentity = {
      engine: "ts",
      version: "2.100.0",
      buildSha: null,
      pid: 4321,
      port: 10100,
    };
    const engineSelection: EngineSelection = {
      requested: "rust",
      engine: "ts",
      blockers: [blocker],
      requestedTruncated: true,
    };
    const engineSelectionResponse: EngineSelectionResponse = {
      ok: false,
      engineSelection,
      code: "engine_blocked",
      error: "Engine change blocked. Configuration was not changed.",
    };
    const apiError: ApiErrorEnvelope = {
      error: {
        type: "invalid_request_error",
        message: "Unknown field: model",
        code: "invalid_field",
        param: "model",
      },
    };
    const managementError: ManagementErrorEnvelope = {
      error: "opencodex admin token required",
      code: "unauthorized",
    };
    const unportedError: EngineRouteUnportedEnvelope = {
      error: {
        type: "not_implemented",
        code: ENGINE_ROUTE_UNPORTED_CODE,
        message: "Route POST /v1/messages is not ported on rust-m1",
        engine: "rust-m1",
        method: "POST",
        path: "/v1/messages",
        fallbackEngine: "ts",
      },
    };

    const engineKinds: EngineKind[] = ["ts", "rust", "rust-m1"];
    const blockerKinds: EngineBlockerKind[] = ["version", "home", "provider"];
    const healthStatuses: HealthStatus[] = ["ok", "restart_required"];
    const readyzStatuses: ReadyzStatus[] = ["ready", "pending", "failed"];

    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ["HealthzResponse", healthz],
      ["ReadyzResponse", readyz],
      ["ReadyzResponse", readyzDraining],
      ["SystemHealthResponse", systemHealth],
      ["EngineBlocker", blocker],
      ["EngineIdentity", engineIdentity],
      ["EngineSelection", engineSelection],
      ["EngineSelectionResponse", engineSelectionResponse],
      ["ApiErrorEnvelope", apiError],
      ["ManagementErrorEnvelope", managementError],
      ["EngineRouteUnportedEnvelope", unportedError],
      ...engineKinds.map((v) => ["EngineKind", v] as const),
      ...blockerKinds.map((v) => ["EngineBlockerKind", v] as const),
      ...healthStatuses.map((v) => ["HealthStatus", v] as const),
      ...readyzStatuses.map((v) => ["ReadyzStatus", v] as const),
    ];

    for (const [contractType, payload] of cases) {
      const result = roundtrip(contractType, payload);
      expect(result.ok, `${contractType}: ${result.stderr}`).toBe(true);
      expect(JSON.parse(result.stdout)).toEqual(payload);
    }

    const liveTsHealthz = roundtrip("HealthzResponse", {
      ...healthz,
      buildSha: null,
      restartCapability: 1,
      providerReloadCapability: 1,
    });
    expect(liveTsHealthz.ok, liveTsHealthz.stderr).toBe(true);

    expect(roundtrip("HealthzResponse", { status: "bogus" }).ok).toBe(false);
    expect(roundtrip("HealthzResponse", { status: "ok", service: "opencodex", version: "1", uptime: 1, pid: 1, port: 1 }).ok).toBe(false);
    expect(roundtrip("ApiErrorEnvelope", { error: { type: "bad", message: "bad", extra: true } }).ok).toBe(false);
    expect(roundtrip("EngineBlocker", { kind: "version", id: "x", message: "y", extra: 1 }).ok).toBe(false);
  });
});
