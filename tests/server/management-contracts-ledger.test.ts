import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import {
  scanBackgroundLifecycleStarters,
  validateBackgroundJobsFiles,
  validateBackgroundJobsLedger,
  type BackgroundJobsLedger,
} from "../../scripts/lib/background-job-scan";
import { buildManagementRouteLedger } from "../../scripts/lib/management-route-classifications";
import {
  serializeManagementRouteLedger,
  validateManagementRouteLedger,
  type ManagementRouteLedger,
} from "../../scripts/lib/management-route-ledger";
import { repoPath, repoRoot } from "../helpers/repo-root";

function readRouteLedger(): ManagementRouteLedger {
  return JSON.parse(readFileSync(repoPath("contracts/management-routes.json"), "utf8")) as ManagementRouteLedger;
}

describe("management route ledger contract", () => {
  test("committed contracts/management-routes.json matches generator output and CLI --check passes", () => {
    const raw = readFileSync(repoPath("contracts/management-routes.json"), "utf8");
    const generated = serializeManagementRouteLedger(buildManagementRouteLedger(MANAGEMENT_ROUTES));
    expect(raw).toBe(generated);

    const check = Bun.spawnSync([process.execPath, repoPath("scripts/export-route-registry.ts"), "--check"], {
      cwd: repoRoot(),
    });
    expect(check.stderr.toString()).toBe("");
    expect(check.exitCode).toBe(0);

    for (const badArgs of [["--chcek"], ["--check", "--write"]]) {
      const bad = Bun.spawnSync([process.execPath, repoPath("scripts/export-route-registry.ts"), ...badArgs], {
        cwd: repoRoot(),
      });
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr.toString()).toContain("unknown or conflicting arguments");
    }
  });

  test("rejects an added TS route missing from contracts/management-routes.json", () => {
    const ledger = readRouteLedger();
    const extendedRegistry = [
      ...MANAGEMENT_ROUTES,
      { method: "POST" as const, path: "/api/probe/unlisted", module: "server/management/system-routes", mutates: true },
    ];
    const registryErrors = validateManagementRouteLedger(ledger, extendedRegistry);
    expect(registryErrors.some(err => err.includes("route count mismatch"))).toBe(true);
    expect(registryErrors.some(err => err.includes("POST /api/probe/unlisted"))).toBe(true);

    const scanErrors = validateManagementRouteLedger(ledger, MANAGEMENT_ROUTES, {
      scannedPairs: new Set(["GET /api/probe/unregistered-scan"]),
    });
    expect(scanErrors).toContain("scanned route missing from ledger: GET /api/probe/unregistered-scan");
  });

  test("enforces phase, auth, engine, partial pending[], and mandatory blockerId on blocked routes", () => {
    const base = readRouteLedger();
    const mutatedRoutes = base.routes.map(entry => ({ ...entry }));
    const blockedIndex = mutatedRoutes.findIndex(entry => entry.engine === "blocked");
    expect(blockedIndex).toBeGreaterThanOrEqual(0);
    delete (mutatedRoutes[blockedIndex] as { blockerId?: string }).blockerId;

    const firstRoute = mutatedRoutes[0]!;
    mutatedRoutes[0] = { ...firstRoute, phase: "" as never, auth: "unknown-auth" as never, blockerId: "stray-blocker" };
    mutatedRoutes[1] = { ...mutatedRoutes[1]!, engine: "partial" };
    mutatedRoutes[2] = { ...mutatedRoutes[2]!, pending: ["catalog"] };

    const mutatedNonRegistry = base.nonRegistryPaths.map((entry, idx) =>
      idx === 0 ? { ...entry, module: "server/does-not-exist" } : entry);

    const errors = validateManagementRouteLedger(
      { ...base, routes: mutatedRoutes, nonRegistryPaths: mutatedNonRegistry },
      MANAGEMENT_ROUTES,
      { repoRoot: repoRoot() },
    );
    expect(errors.some(err => err.includes('engine="blocked" requires kebab-case blockerId'))).toBe(true);
    expect(errors.some(err => err.includes("invalid or missing phase"))).toBe(true);
    expect(errors.some(err => err.includes("invalid or missing auth"))).toBe(true);
    expect(errors.some(err => err.includes('blockerId is only allowed when engine="blocked"'))).toBe(true);
    expect(errors.some(err => err.includes('engine="partial" requires non-empty pending[]'))).toBe(true);
    expect(errors.some(err => err.includes('pending is only allowed when engine="partial"'))).toBe(true);
    expect(errors.some(err => err.includes("src/server/does-not-exist.ts does not exist"))).toBe(true);
  });
});

describe("background jobs ledger contract", () => {
  test("every background job started in background-lifecycle.ts is owned in contracts/background-jobs.json", () => {
    const result = validateBackgroundJobsFiles(repoRoot());
    expect(result.errors).toEqual([]);
    expect(result.detectedStarters.length).toBeGreaterThanOrEqual(15);
    expect(result.ledger.jobs.length).toBeGreaterThanOrEqual(15);
  });

  test("rejects unowned background jobs, anonymous timers, workers, and stale entries", () => {
    const validSource = [
      "function startProcessLoops() {",
      "  startKnownLoop();",
      "  const knownTimer = setInterval(() => {}, 1000);",
      "  return knownTimer;",
      "}",
    ].join("\n");
    const validLedger: BackgroundJobsLedger = {
      schemaVersion: 1,
      sourceFile: "src/server/background-lifecycle.ts",
      jobs: [
        {
          name: "known-loop",
          phase: "13",
          ownerTask: "P13-09",
          trigger: "always-on",
          startSymbols: ["startKnownLoop"],
          sourceFile: "src/server/background-lifecycle.ts",
        },
        {
          name: "known-timer",
          phase: "13",
          ownerTask: "P13-09",
          trigger: "conditional",
          startSymbols: ["timer:knownTimer"],
          sourceFile: "src/server/background-lifecycle.ts",
        },
      ],
    };
    expect(validateBackgroundJobsLedger(validLedger, validSource)).toEqual([]);

    const sourceWithUnowned = [
      validSource,
      "async function addExtra(mod: Record<string, () => void>) {",
      "  startUnownedScheduler();",
      "  setTimeout(() => {}, 500);",
      "  globalThis.setInterval(() => {}, 1000);",
      "  setImmediate(() => {});",
      "  await Bun.sleep(100);",
      "  mod['startComputedLoop']();",
      "  const stray = new globalThis.Worker('./job.ts');",
      "  return stray;",
      "}",
    ].join("\n");
    const starters = scanBackgroundLifecycleStarters(sourceWithUnowned);
    expect(starters).toContain("startUnownedScheduler");
    expect(starters).toContain("startComputedLoop");
    const addedErrors = validateBackgroundJobsLedger(validLedger, sourceWithUnowned);
    expect(addedErrors.some(err => err.includes("startUnownedScheduler"))).toBe(true);
    expect(addedErrors.some(err => err.includes("timer:setTimeout@L"))).toBe(true);
    expect(addedErrors.some(err => err.includes("timer:setInterval@L"))).toBe(true);
    expect(addedErrors.some(err => err.includes("timer:setImmediate@L"))).toBe(true);
    expect(addedErrors.some(err => err.includes("timer:Bun.sleep@L"))).toBe(true);
    expect(addedErrors.some(err => err.includes("startComputedLoop"))).toBe(true);
    expect(addedErrors.some(err => err.includes("worker:stray"))).toBe(true);

    const staleLedger: BackgroundJobsLedger = {
      ...validLedger,
      jobs: [
        ...validLedger.jobs,
        {
          name: "removed-job",
          phase: "16",
          ownerTask: "P16-24",
          trigger: "opt-in",
          startSymbols: ["startRemovedJob"],
          sourceFile: "src/server/background-lifecycle.ts",
        },
      ],
    };
    expect(validateBackgroundJobsLedger(staleLedger, validSource).some(err => err.includes("stale startSymbol"))).toBe(true);

    const badOwnerLedger = {
      ...validLedger,
      jobs: [
        { ...validLedger.jobs[0]!, ownerTask: "", phase: "blocked" },
        { ...validLedger.jobs[1]!, phase: "13", ownerTask: "P16-99" },
      ],
    };
    const ownerErrors = validateBackgroundJobsLedger(badOwnerLedger, validSource);
    expect(ownerErrors.some(err => err.includes("ownerTask must match"))).toBe(true);
    expect(ownerErrors.some(err => err.includes('phase="blocked" requires kebab-case blockerId'))).toBe(true);
    expect(ownerErrors.some(err => err.includes('ownerTask "P16-99" does not match phase "13"'))).toBe(true);
  });
});
