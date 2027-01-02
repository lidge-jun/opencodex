import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { handleManagementAPI } from "../../src/server/management-api";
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
import { scanPathConstantRoutes } from "../helpers/management-route-scan";
import { ManagementRequest } from "../helpers/management-auth";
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

    const dir = mkdtempSync(join(tmpdir(), "ocx-path-const-scope-"));
    try {
      const probeFile = join(dir, "reauth-probe.ts");
      writeFileSync(probeFile, [
        'const ROUTE = "/api/codex-auth/main/reauth-device";',
        "export function handleProbe(req: Request, url: URL) {",
        "  if (url.pathname !== ROUTE) return null;",
        '  if (req.method === "POST") { const a = 1; const b = 2; return a + b; }',
        '  if (req.method === "PATCH") return 200;',
        '  if (req.method === "GET") return 200;',
        '  if (req.method === "DELETE") return 200;',
        "  return 405;",
        "}",
      ].join("\n"));
      const methods = scanPathConstantRoutes(probeFile).map(hit => `${hit.method} ${hit.path}`).sort();
      expect(methods).toEqual([
        "DELETE /api/codex-auth/main/reauth-device",
        "GET /api/codex-auth/main/reauth-device",
        "PATCH /api/codex-auth/main/reauth-device",
        "POST /api/codex-auth/main/reauth-device",
      ]);
      const laterBranchErrors = validateManagementRouteLedger(ledger, MANAGEMENT_ROUTES, { scannedPairs: new Set(methods) });
      expect(laterBranchErrors).toContain("scanned route missing from ledger: PATCH /api/codex-auth/main/reauth-device");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test("validates deprecation metadata in the ledger and emits RFC deprecation headers without breaking callers", async () => {
    const ledger = readRouteLedger();
    const deprecated = MANAGEMENT_ROUTES.filter(route => route.deprecated !== undefined);
    expect(deprecated.length).toBeGreaterThanOrEqual(4);
    for (const route of deprecated) {
      const ledgerEntry = ledger.routes.find(item => item.method === route.method && item.path === route.path);
      expect(ledgerEntry?.deprecated).toEqual(route.deprecated);
    }

    const badDeprecatedRoutes = MANAGEMENT_ROUTES.map((route, idx) =>
      idx === 0
        ? { ...route, deprecated: { since: "", replacement: "PUT /api/does-not-exist", reason: "" } }
        : route);
    const badLedger = {
      ...ledger,
      routes: ledger.routes.map((entry, idx) =>
        idx === 0
          ? { ...entry, deprecated: { since: "", replacement: "PUT /api/does-not-exist", reason: "" } }
          : entry),
    };
    const deprecationErrors = validateManagementRouteLedger(badLedger, badDeprecatedRoutes);
    expect(deprecationErrors.some(err => err.includes("deprecated.since must be non-empty"))).toBe(true);
    expect(deprecationErrors.some(err => err.includes("deprecated.reason must be non-empty"))).toBe(true);
    expect(deprecationErrors.some(err => err.includes("is not in MANAGEMENT_ROUTES"))).toBe(true);

    const config = { port: 10199, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai" } as unknown as Parameters<typeof handleManagementAPI>[2];
    const invoke = async (method: string, path: string, body?: unknown) => {
      const req = new ManagementRequest(`http://127.0.0.1:10199${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      });
      const res = await handleManagementAPI(req, new URL(req.url), config);
      expect(res, `${method} ${path}`).not.toBeNull();
      return res!;
    };

    const deprecatedCases: ReadonlyArray<readonly [string, string, string, number, unknown?]> = [
      ["PUT", "/api/config", "/api/providers", 405],
      ["PUT", "/api/disabled-models", "/api/model-visibility", 400, { models: "not-an-array" }],
      ["GET", "/api/client-integrations/aside", "/api/client-integrations/aside/profiles", 200],
      ["PUT", "/api/client-integrations/aside", "/api/client-integrations/aside/profiles", 400, {}],
      ["POST", "/api/codex-auth/reset-credits/consume", "/api/codex-auth/reset-credits/consume-confirmed", 403, {}],
      ["POST", "/api/codex-auth/reset-credits/consume-selected", "/api/codex-auth/reset-credits/consume-confirmed", 403, {}],
    ];
    for (const [method, path, successorPath, expectedStatus, body] of deprecatedCases) {
      const res = await invoke(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(expectedStatus);
      expect(res.headers.get("deprecation"), `${method} ${path}`).toBe("true");
      expect(res.headers.get("link"), `${method} ${path}`).toContain(`<${successorPath}>; rel="successor-version"`);
    }

    const activeCases: ReadonlyArray<readonly [string, string, unknown?]> = [
      ["GET", "/api/config"],
      ["GET", "/api/client-integrations/aside/profiles"],
      ["GET", "/api/client-integrations/aside/profiles/1"],
      ["PUT", "/api/model-visibility", {}],
      ["POST", "/api/codex-auth/reset-credits/consume-confirmed", {}],
    ];
    for (const [method, path, body] of activeCases) {
      const res = await invoke(method, path, body);
      expect(res.headers.get("deprecation"), `${method} ${path}`).toBeNull();
    }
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
      'import { setInterval as repeat, startAliasedLoop as runAliased } from "./probe-timers";',
      validSource,
      "async function addExtra(mod: Record<string, () => void>, p: Promise<void>) {",
      "  startUnownedScheduler();",
      "  const refAlias = startConstAliasedLoop; refAlias();",
      "  runAliased();",
      "  p.then(startCallbackLoop);",
      "  const aliasedTimer = repeat(() => {}, 1000);",
      "  setTimeout(() => {}, 500); setTimeout(() => {}, 600);",
      "  globalThis.setInterval(() => {}, 1000);",
      "  setImmediate(() => {});",
      "  await Bun.sleep(100);",
      "  mod['startComputedLoop']();",
      "  const stray = new globalThis.Worker('./job.ts');",
      "  const knownTimer = setInterval(() => {}, 2000);",
      "  return [aliasedTimer, stray, knownTimer];",
      "}",
    ].join("\n");
    const starters = scanBackgroundLifecycleStarters(sourceWithUnowned);
    expect(starters).toContain("startUnownedScheduler");
    expect(starters).toContain("startAliasedLoop");
    expect(starters).toContain("startConstAliasedLoop");
    expect(starters).toContain("startCallbackLoop");
    expect(starters).toContain("timer:aliasedTimer");
    expect(starters).toContain("startComputedLoop");
    expect(starters.filter(s => s.startsWith("timer:setTimeout@L"))).toHaveLength(2);
    const addedErrors = validateBackgroundJobsLedger(validLedger, sourceWithUnowned);
    expect(addedErrors.some(err => err.includes("startUnownedScheduler"))).toBe(true);
    expect(addedErrors.some(err => err.includes("startAliasedLoop"))).toBe(true);
    expect(addedErrors.some(err => err.includes("startConstAliasedLoop"))).toBe(true);
    expect(addedErrors.some(err => err.includes("startCallbackLoop"))).toBe(true);
    expect(addedErrors.some(err => err.includes("timer:aliasedTimer"))).toBe(true);
    expect(addedErrors.some(err => err.includes("multiple timer/worker call sites share symbol: timer:knownTimer (2 call sites)"))).toBe(true);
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
