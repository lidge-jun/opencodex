import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { loadCases } from "../../native/ocx-e2e/compare/load";
import { assertSafePort, assertTemporaryHome } from "../../native/ocx-e2e/drive/guards";
import {
  validateRequiredCoverageManifest,
  type ManagementRoutesContractDoc,
  type RequiredCoverageManifest,
} from "../../native/ocx-e2e/cases/switch/coverage-gate";
import {
  loadDrillSpec,
  resolveOcxHostBinary,
  runEngineSwitchDrill,
  verifyRequiredCoverageManifests,
} from "../../scripts/ci/engine-switch-drill";
import { repoPath } from "../helpers/repo-root";

const RUST_BIN = resolveOcxHostBinary();

function loadContract(): ManagementRoutesContractDoc {
  return JSON.parse(
    readFileSync(repoPath("contracts/management-routes.json"), "utf8"),
  ) as ManagementRoutesContractDoc;
}

function loadManifest(relPath: string): RequiredCoverageManifest {
  return JSON.parse(readFileSync(repoPath(relPath), "utf8")) as RequiredCoverageManifest;
}

describe("engine switch drill coverage gate", () => {
  test("required coverage manifests match contracts/management-routes.json 1:1 with explicit phase and blocker attribution", () => {
    const result = verifyRequiredCoverageManifests();
    expect(result.checked).toEqual([
      "native/ocx-e2e/coverage/required/phase-13.json",
      "native/ocx-e2e/coverage/required/phase-14.json",
    ]);
    expect(result.errors).toEqual([]);

    const contract = loadContract();
    const p13 = loadManifest("native/ocx-e2e/coverage/required/phase-13.json");
    const p14 = loadManifest("native/ocx-e2e/coverage/required/phase-14.json");

    expect(p13.targetPhase).toBe("13");
    expect(p14.targetPhase).toBe("14");
    expect(p13.contractSummary.totalEndpoints).toBe(
      contract.routes.length + contract.nonRegistryPaths.length,
    );
    expect(p14.contractSummary).toEqual(p13.contractSummary);
    expect(p13.phaseSummary.rustPorted).toBeGreaterThan(0);
    expect(p13.phaseSummary.tsOnlyWithBlocker).toBeGreaterThan(0);
    expect(p14.phaseSummary.rustPorted).toBeGreaterThan(0);
    expect(p14.phaseSummary.tsOnlyWithBlocker).toBeGreaterThan(0);
  });

  test("coverage manifest validator rejects unknown phases, unowned routes, missing blockers, and drift", () => {
    const contract = loadContract();
    const p13 = loadManifest("native/ocx-e2e/coverage/required/phase-13.json");

    const unknownPhaseContract: ManagementRoutesContractDoc = {
      ...contract,
      routes: [
        ...contract.routes,
        {
          method: "GET",
          path: "/api/synthetic/unknown-phase",
          module: "server/management/system-routes",
          mutates: false,
          auth: "management",
          phase: "99",
          engine: "ts",
        },
      ],
    };
    const unknownPhaseErrors = validateRequiredCoverageManifest(p13, unknownPhaseContract);
    expect(unknownPhaseErrors.some((e) => e.includes("unknown phase"))).toBe(true);

    const unownedContract: ManagementRoutesContractDoc = {
      ...contract,
      routes: [
        ...contract.routes,
        {
          method: "GET",
          path: "/api/synthetic/unowned",
          module: "server/management/system-routes",
          mutates: false,
          auth: "management",
          engine: "ts",
        },
      ],
    };
    const unownedErrors = validateRequiredCoverageManifest(p13, unownedContract);
    expect(unownedErrors.some((e) => e.includes("unowned contract routes entry"))).toBe(true);

    const missingBlockerIdContract: ManagementRoutesContractDoc = {
      ...contract,
      routes: [
        ...contract.routes,
        {
          method: "GET",
          path: "/api/synthetic/blocked-no-id",
          module: "server/management/system-routes",
          mutates: false,
          auth: "management",
          phase: "blocked",
          engine: "blocked",
        },
      ],
    };
    const blockedNoIdErrors = validateRequiredCoverageManifest(p13, missingBlockerIdContract);
    expect(blockedNoIdErrors.some((e) => e.includes("missing blockerId"))).toBe(true);

    const missingRouteBlocker = structuredClone(p13);
    const unportedEntry = missingRouteBlocker.requiredRoutes.find((r) => r.rustStatus !== "ported")!;
    delete unportedEntry.blocker;
    const missingBlockerErrors = validateRequiredCoverageManifest(missingRouteBlocker, contract);
    expect(missingBlockerErrors.some((e) => e.includes("requires explicit blocker attribution"))).toBe(true);

    const portedWithBlocker = structuredClone(p13);
    const portedEntry = portedWithBlocker.requiredRoutes.find((r) => r.rustStatus === "ported")!;
    portedEntry.blocker = { id: "spurious", ownerPhase: "13", reason: "should fail" };
    const spuriousBlockerErrors = validateRequiredCoverageManifest(portedWithBlocker, contract);
    expect(spuriousBlockerErrors.some((e) => e.includes("ported route must not declare a blocker"))).toBe(true);
  });

  test("switch drill declarative case conforms to parity caseSchema and drill spec schema", () => {
    const loaded = loadCases(
      [repoPath("native/ocx-e2e/cases/switch/switch.ts_rust_ts_handoff/case.json")],
      { root: repoPath("native/ocx-e2e") },
    );
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.value.id).toBe("switch.ts_rust_ts_handoff");
    expect(loaded[0]!.value.targets).toEqual({ ts: "supported", rust: "supported" });

    const spec = loadDrillSpec();
    expect(spec.caseId).toBe("switch.ts_rust_ts_handoff");
    expect(spec.expectedUnportedStatus).toBe(501);
    expect(spec.expectedUnportedCode).toBe("engine_route_unported");
    expect(spec.unportedRouteProbes.length).toBeGreaterThanOrEqual(4);
  });

  test("switch drill refuses real user home and port 10100 before launching any engine", async () => {
    expect(() => assertSafePort(10_100)).toThrow("Refusing port 10100");
    expect(() => assertTemporaryHome(userInfo().homedir)).toThrow("Refusing");
    if (RUST_BIN) {
      await expect(
        runEngineSwitchDrill({ rustBin: RUST_BIN, port: 10_100, allowOpenEgress: true }),
      ).rejects.toThrow("Refusing port 10100");
    }
  });
});

describe.skipIf(!RUST_BIN || process.platform === "win32")("live TS <-> Rust engine switch drill", () => {
  test("verifies clean lease handoff, state continuity, 501 unported routes, dual-engine refusal, and emergency rollback", async () => {
    const spec = loadDrillSpec();
    const result = await runEngineSwitchDrill({
      rustBin: RUST_BIN!,
      allowOpenEgress: true,
    });

    expect(result.staleLockFilesAfterStops).toEqual([]);
    expect(result.tsEpochInitial).toBeGreaterThanOrEqual(1);
    expect(result.tsEpochReturn).toBeGreaterThan(result.tsEpochInitial);
    expect(result.configPreserved).toBe(true);
    expect(result.adminTokenPreserved).toBe(true);
    expect(result.usageLinesAfterTsInitial).toBeGreaterThanOrEqual(1);
    expect(result.usageLinesAfterRust).toBeGreaterThan(result.usageLinesAfterTsInitial);
    expect(result.usageLinesAfterTsReturn).toBeGreaterThan(result.usageLinesAfterRust);
    expect(result.rustObservedUsageRequests).toBeGreaterThanOrEqual(result.usageLinesAfterTsInitial);
    expect(result.tsReturnObservedUsageRequests).toBeGreaterThanOrEqual(result.usageLinesAfterRust);

    expect(result.unportedProbes).toHaveLength(spec.unportedRouteProbes.length);
    for (const probe of result.unportedProbes) {
      expect(probe.status, `${probe.method} ${probe.path}`).toBe(501);
      expect(probe.code, `${probe.method} ${probe.path}`).toBe("engine_route_unported");
      expect(probe.type, `${probe.method} ${probe.path}`).toBe("not_implemented");
      expect(probe.retryAfter, `${probe.method} ${probe.path}`).toBeNull();
    }
    expect(result.unknownProbeStatus).toBe(404);
    expect(result.unknownProbeCode).toBe("not_found");

    expect(result.refusals.map((r) => r.direction)).toEqual([
      "rust-while-ts-active",
      "ts-while-rust-active",
      "rust-while-rust-active-diff-port",
    ]);
    for (const refusal of result.refusals) {
      expect(refusal.exitCode, refusal.direction).not.toBe(0);
      expect(refusal.exitCode, refusal.direction).not.toBeNull();
      expect(refusal.homeMutated, refusal.direction).toBe(false);
      expect(refusal.survivorCount, refusal.direction).toBe(0);
      expect(refusal.incumbentHealthy, refusal.direction).toBe(true);
    }

    expect(result.rollbackElapsedMs).toBeLessThanOrEqual(spec.rollbackBudgetMs);
    expect(result.rollbackUsageLines).toBeGreaterThanOrEqual(2);
  }, /* Spawns sequential live TS and Rust engine processes for full switch and rollback drills. */ 90_000);
});
