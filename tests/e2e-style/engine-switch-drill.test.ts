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
  SYNTHETIC_INPUT_TOKENS,
  SYNTHETIC_OUTPUT_TOKENS,
  SYNTHETIC_TOTAL_TOKENS,
} from "../../native/ocx-e2e/cases/switch/runner";
import {
  evaluateSwitchDrillFailures,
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

  test("coverage manifest validator rejects unknown phases, unowned routes, missing blockers, duplicates, and engine/method drift", () => {
    const contract = loadContract();
    const p13 = loadManifest("native/ocx-e2e/coverage/required/phase-13.json");

    const unknownPhaseErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/unknown-phase", module: "m", mutates: false, auth: "management", phase: "99", engine: "ts" },
      ],
    });
    expect(unknownPhaseErrors.some((e) => e.includes("unknown phase"))).toBe(true);

    const unownedErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/unowned", module: "m", mutates: false, auth: "management", engine: "ts" },
      ],
    });
    expect(unownedErrors.some((e) => e.includes("unowned contract routes entry"))).toBe(true);

    const blockedNoIdErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/blocked-no-id", module: "m", mutates: false, auth: "management", phase: "blocked", engine: "blocked" },
      ],
    });
    expect(blockedNoIdErrors.some((e) => e.includes("missing blockerId"))).toBe(true);

    const blockedWrongEngineErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/blocked-ts", module: "m", mutates: false, auth: "management", phase: "blocked", engine: "ts", blockerId: "lab-automation" },
      ],
    });
    expect(blockedWrongEngineErrors.some((e) => e.includes('must have engine "blocked"'))).toBe(true);

    const nonTargetMissingEngineErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/p15-no-engine", module: "m", mutates: false, auth: "management", phase: "15" },
      ],
    });
    expect(nonTargetMissingEngineErrors.some((e) => e.includes("has invalid engine"))).toBe(true);

    const strayBlockerErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/p15-stray-blocker", module: "m", mutates: false, auth: "management", phase: "15", engine: "ts", blockerId: "lab-automation" },
      ],
    });
    expect(strayBlockerErrors.some((e) => e.includes("must not declare blockerId"))).toBe(true);

    const lowercaseMethodErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "get", path: "/api/synthetic/lower", module: "m", mutates: false, auth: "management", phase: "15", engine: "ts" },
      ],
    });
    expect(lowercaseMethodErrors.some((e) => e.includes("invalid or non-uppercase method"))).toBe(true);

    const dupNonTarget = contract.routes.find((r) => r.phase === "15")!;
    const dupErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      routes: [...contract.routes, dupNonTarget],
    });
    expect(dupErrors.some((e) => e.includes("duplicate contract routes entry"))).toBe(true);

    const overlapErrors = validateRequiredCoverageManifest(p13, {
      ...contract,
      nonRegistryPaths: [...contract.nonRegistryPaths, dupNonTarget],
    });
    expect(overlapErrors.some((e) => e.includes("overlapping contract entry"))).toBe(true);

    const missingRouteBlocker = structuredClone(p13);
    delete missingRouteBlocker.requiredRoutes.find((r) => r.rustStatus !== "ported")!.blocker;
    expect(validateRequiredCoverageManifest(missingRouteBlocker, contract).some((e) => e.includes("requires explicit blocker attribution"))).toBe(true);

    const wrongOwnerPhase = structuredClone(p13);
    wrongOwnerPhase.requiredRoutes.find((r) => r.rustStatus !== "ported")!.blocker!.ownerPhase = "14";
    expect(validateRequiredCoverageManifest(wrongOwnerPhase, contract).some((e) => e.includes("must match targetPhase"))).toBe(true);

    const blockedInTarget = structuredClone(p13);
    blockedInTarget.requiredRoutes.find((r) => r.rustStatus !== "ported")!.rustStatus = "blocked";
    expect(validateRequiredCoverageManifest(blockedInTarget, contract).some((e) => e.includes('cannot have rustStatus "blocked"'))).toBe(true);

    const portedWithBlocker = structuredClone(p13);
    portedWithBlocker.requiredRoutes.find((r) => r.rustStatus === "ported")!.blocker = { id: "spurious", ownerPhase: "13", reason: "should fail" };
    expect(validateRequiredCoverageManifest(portedWithBlocker, contract).some((e) => e.includes("ported route must not declare a blocker"))).toBe(true);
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
    expect(spec.unportedRouteProbes.some((p) => p.method === "PUT")).toBe(true);
    expect(spec.unportedRouteProbes.some((p) => p.path === "/api/tags")).toBe(true);
  });

  test("switch drill refuses real user home and port 10100 before launching any engine", async () => {
    expect(() => assertSafePort(10_100)).toThrow("Refusing port 10100");
    expect(() => assertTemporaryHome(userInfo().homedir)).toThrow("Refusing");
    if (RUST_BIN) {
      await expect(
        runEngineSwitchDrill({ rustBin: RUST_BIN, port: 10_100, allowOpenEgress: true }),
      ).rejects.toThrow("Refusing port 10100");
      await expect(
        runEngineSwitchDrill({ rustBin: RUST_BIN, homesParent: userInfo().homedir, allowOpenEgress: true }),
      ).rejects.toThrow("Refusing");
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

    expect(evaluateSwitchDrillFailures(result, spec)).toEqual([]);
    expect(result.staleLockFilesAfterStops).toEqual([]);
    expect(result.tsEpochInitial).toBeGreaterThanOrEqual(1);
    expect(result.tsEpochReturn).toBeGreaterThan(result.tsEpochInitial);
    expect(result.configPreserved).toBe(true);
    expect(result.adminTokenPreserved).toBe(true);
    expect(result.usageLinesAfterTsInitial).toBeGreaterThanOrEqual(1);
    expect(result.usageLinesAfterRust).toBeGreaterThan(result.usageLinesAfterTsInitial);
    expect(result.usageLinesAfterTsReturn).toBeGreaterThan(result.usageLinesAfterRust);

    expect(result.rustObservedUsage).toEqual({
      requests: result.usageLinesAfterTsInitial,
      inputTokens: result.usageLinesAfterTsInitial * SYNTHETIC_INPUT_TOKENS,
      outputTokens: result.usageLinesAfterTsInitial * SYNTHETIC_OUTPUT_TOKENS,
      totalTokens: result.usageLinesAfterTsInitial * SYNTHETIC_TOTAL_TOKENS,
    });
    expect(result.tsReturnObservedUsage).toEqual({
      requests: result.usageLinesAfterRust,
      inputTokens: result.usageLinesAfterRust * SYNTHETIC_INPUT_TOKENS,
      outputTokens: result.usageLinesAfterRust * SYNTHETIC_OUTPUT_TOKENS,
      totalTokens: result.usageLinesAfterRust * SYNTHETIC_TOTAL_TOKENS,
    });

    expect(result.unportedProbes).toHaveLength(spec.unportedRouteProbes.length);
    for (const probe of result.unportedProbes) {
      expect(probe.status, `${probe.method} ${probe.path}`).toBe(501);
      expect(probe.code, `${probe.method} ${probe.path}`).toBe("engine_route_unported");
      expect(probe.type, `${probe.method} ${probe.path}`).toBe("not_implemented");
      expect(probe.contentType?.toLowerCase(), `${probe.method} ${probe.path}`).toContain("application/json");
      expect(probe.message?.trim().length ?? 0, `${probe.method} ${probe.path}`).toBeGreaterThan(0);
      expect(probe.retryAfter, `${probe.method} ${probe.path}`).toBeNull();
    }
    expect(result.unknownProbeStatus).toBe(404);
    expect(result.unknownProbeCode).toBe("not_found");

    expect(result.refusals.map((r) => r.direction)).toEqual([
      "rust-while-ts-same-port",
      "ts-while-rust-same-port",
      "rust-while-rust-same-home-diff-port",
    ]);
    for (const refusal of result.refusals) {
      expect(refusal.exitCode, refusal.direction).not.toBe(0);
      expect(refusal.exitCode, refusal.direction).not.toBeNull();
      expect(refusal.homeMutated, refusal.direction).toBe(false);
      expect(refusal.unexpectedHomeDiff, refusal.direction).toEqual({ added: [], modified: [], removed: [] });
      expect(refusal.survivorCount, refusal.direction).toBe(0);
      expect(refusal.incumbentHealthy, refusal.direction).toBe(true);
    }
    expect(result.refusals[1]!.homeDiff).toEqual({ added: [], modified: [], removed: [] });
    expect(result.refusals[2]!.homeDiff).toEqual({ added: [], modified: [], removed: [] });

    expect(result.rollbackRustKillSignal).toBe("SIGKILL");
    expect(result.rollbackElapsedMs).toBeLessThanOrEqual(spec.rollbackBudgetMs);
    expect(result.rollbackUsageLines).toBeGreaterThanOrEqual(2);
    expect(result.rollbackObservedUsage.totalTokens).toBe(
      result.rollbackObservedUsage.requests * SYNTHETIC_TOTAL_TOKENS,
    );
  }, /* Spawns sequential live TS and Rust engine processes for full switch and rollback drills. */ 90_000);
});
