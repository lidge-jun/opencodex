import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subjectIdForSubject } from "../../src/lab/digest";
import type { RouteSubjectV1 } from "../../src/lab/events/types";
import {
  FABRIC_VERIFIER_ID,
  SYNTHETIC_AFTER_UTF8,
  SYNTHETIC_BEFORE_UTF8,
  SYNTHETIC_VALUE_PATH,
} from "../../src/lab/fabric/constants";
import {
  buildTaskSubjectV1,
  sandboxProfileDigest,
  taskFixtureDigest,
  taskFixtureObject,
  taskSubjectId,
  verifierManifestDigest,
  verifierManifestObject,
} from "../../src/lab/fabric/subject";
import { ensureLabDirs, ensureRestrictedDir } from "../../src/lab/paths";
import { taskSubjectApplicableToRequirements } from "../../src/lab/projection/verification";
import { queryLabCatalog } from "../../src/lab/query";
import { routingProfileIssues } from "../../src/routing/profile";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOMES: string[] = [];

function tempHome(): string {
  const dir = join(tmpdir(), `ocx-lab-fabric-${process.pid}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  HOMES.push(dir);
  return dir;
}

function linkDirectory(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

const RESTRICTED_LINK_ERROR = /symbolic link|reparse-point substitution/i;

afterEach(() => {
  for (const dir of HOMES.splice(0)) {
    try {
      removeTreeWithRetry(dir);
    } catch {
      /* ignore */
    }
  }
});

function routeSubject(overrides: Partial<RouteSubjectV1> = {}): RouteSubjectV1 {
  return {
    subjectSchemaVersion: 1,
    subjectKind: "route",
    providerId: "provider-a",
    providerInstanceFingerprint: "a".repeat(64),
    clientModelId: "model-a",
    upstreamModelId: "model-a",
    effectiveAdapter: "openai-responses",
    inboundProtocol: "openai-responses",
    upstreamProtocol: "openai-responses",
    surface: "responses-http",
    opencodexCompatibilityVersion: "b".repeat(64),
    behaviorFingerprint: "c".repeat(64),
    endpointFingerprint: "d".repeat(64),
    dependencies: [],
    ...overrides,
  };
}

describe("CL-07 task effectiveness producer", () => {
  test("canonical TaskSubjectV1 identity is stable", () => {
    const subject = buildTaskSubjectV1({ routeSubject: routeSubject() });
    expect(subject.subjectKind).toBe("task");
    expect(taskSubjectId(subject)).toBe(subjectIdForSubject(subject));
    expect(taskSubjectId(buildTaskSubjectV1({ routeSubject: routeSubject() }))).toBe(taskSubjectId(subject));
  });

  test("route change changes task subject", () => {
    const a = taskSubjectId(buildTaskSubjectV1({ routeSubject: routeSubject() }));
    const b = taskSubjectId(buildTaskSubjectV1({
      routeSubject: routeSubject({ providerId: "provider-b", endpointFingerprint: "e".repeat(64) }),
    }));
    expect(a).not.toBe(b);
  });

  test("fixture/verifier/sandbox/fabric version changes change task subject", () => {
    const base = taskSubjectId(buildTaskSubjectV1({ routeSubject: routeSubject() }));
    expect(taskSubjectId(buildTaskSubjectV1({
      routeSubject: routeSubject(),
      taskFixtureDigest: "1".repeat(64),
    }))).not.toBe(base);
    expect(taskSubjectId(buildTaskSubjectV1({
      routeSubject: routeSubject(),
      verifierManifestDigest: "2".repeat(64),
    }))).not.toBe(base);
    expect(taskSubjectId(buildTaskSubjectV1({
      routeSubject: routeSubject(),
      sandboxProfileDigest: "3".repeat(64),
    }))).not.toBe(base);
    expect(taskSubjectId(buildTaskSubjectV1({
      routeSubject: routeSubject(),
      fabricCompatibilityVersion: "other-fabric-v1",
    }))).not.toBe(base);
    expect(taskFixtureDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(verifierManifestDigest()).toMatch(/^[0-9a-f]{64}$/);
    expect(sandboxProfileDigest()).toMatch(/^[0-9a-f]{64}$/);
  });

  test("fixture and verifier manifests derive from frozen constants", () => {
    const verifier = verifierManifestObject() as {
      verifierId: string;
      requiredChange: { path: string; beforeUtf8: string; afterUtf8: string };
    };
    expect(verifier.verifierId).toBe(FABRIC_VERIFIER_ID);
    expect(verifier.requiredChange).toEqual({
      path: SYNTHETIC_VALUE_PATH,
      beforeUtf8: SYNTHETIC_BEFORE_UTF8,
      afterUtf8: SYNTHETIC_AFTER_UTF8,
    });
    const fixture = taskFixtureObject() as {
      files: Array<{ path: string; contentUtf8: string }>;
      requestedFinal: Array<{ path: string; contentUtf8: string }>;
    };
    expect(fixture.files[0]).toEqual({ path: SYNTHETIC_VALUE_PATH, contentUtf8: SYNTHETIC_BEFORE_UTF8 });
    expect(fixture.requestedFinal[0]).toEqual({ path: SYNTHETIC_VALUE_PATH, contentUtf8: SYNTHETIC_AFTER_UTF8 });
  });

  test("task applicability excludes mismatched platform and harness features", () => {
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: ["fabric-scratch-v1"],
      platforms: ["linux"],
      routePreconditions: ["exact-route-subject"],
    }, {
      harnessFeatures: ["fabric-scratch-v1"],
      platforms: ["win32"],
      routePreconditions: ["exact-route-subject"],
    })).toBe(false);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: ["fabric-scratch-v1", "missing-feature"],
      platforms: ["*"],
      routePreconditions: ["exact-route-subject"],
    }, {
      harnessFeatures: ["fabric-scratch-v1"],
      platforms: ["win32"],
      routePreconditions: ["exact-route-subject"],
    })).toBe(false);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: ["fabric-scratch-v1"],
      platforms: ["*"],
      routePreconditions: ["exact-route-subject"],
    }, {
      harnessFeatures: ["fabric-scratch-v1"],
      platforms: ["win32"],
      routePreconditions: ["exact-route-subject"],
    })).toBe(true);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: ["fabric-scratch-v1"],
      routePreconditions: ["exact-route-subject"],
    }, {
      harnessFeatures: ["fabric-scratch-v1"],
      platforms: ["win32"],
      routePreconditions: ["exact-route-subject"],
    })).toBe(true);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: [],
      platforms: ["linux"],
      routePreconditions: [],
    }, {
      harnessFeatures: [],
      platforms: ["win32", "*"],
      routePreconditions: [],
    })).toBe(true);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: [],
      platforms: ["linux", "darwin"],
      routePreconditions: [],
    }, {
      harnessFeatures: [],
      platforms: ["linux"],
      routePreconditions: [],
    })).toBe(true);
    expect(taskSubjectApplicableToRequirements({
      requiredHarnessFeatures: [],
      platforms: ["linux", "darwin"],
      routePreconditions: [],
    }, {
      harnessFeatures: [],
      platforms: ["win32"],
      routePreconditions: [],
    })).toBe(false);
  });

  test("symlinked lab root rejects directory escape via ensureLabDirs", () => {
    const home = tempHome();
    const outside = join(home, "outside-lab");
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    const labLink = join(home, "lab");
    if (!linkDirectory(outside, labLink)) return;
    expect(() => ensureLabDirs(home)).toThrow(RESTRICTED_LINK_ERROR);
    expect(existsSync(join(outside, "scratch"))).toBe(false);
    expect(existsSync(join(outside, "artifacts"))).toBe(false);
  });

  test("symlink under lab boundary is rejected by ensureRestrictedDir", () => {
    const home = tempHome();
    const labDir = join(home, "lab");
    const outside = join(home, "outside-scratch");
    mkdirSync(labDir, { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    const scratchLink = join(labDir, "scratch");
    if (!linkDirectory(outside, scratchLink)) return;
    expect(() => ensureRestrictedDir(join(labDir, "scratch", "nested"), labDir)).toThrow(RESTRICTED_LINK_ERROR);
  });

  test("catalog exposes task evidence", () => {
    const catalog = queryLabCatalog({ layer: "task_effectiveness" });
    expect(catalog.some((row) => row.suiteId === "fabric-core" && row.scenarioId === "fabric-core.task.synthetic-patch")).toBe(true);
  });

  test("CL-06 routing still rejects task_effectiveness required suites", () => {
    const issues = routingProfileIssues("p", {
      candidates: [{ provider: "a", model: "m" }],
      compatibility: {
        requiredSuites: [{
          suiteId: "fabric-core",
          evidenceLayer: "task_effectiveness" as "live_route_compatibility",
        }],
      },
    }, {
      providers: {
        a: { type: "openai", baseUrl: "http://127.0.0.1:9", models: { m: {} } },
      },
    } as never);
    expect(issues.some((row) => row.message.includes("protocol_conformance or live_route_compatibility"))).toBe(true);
  });
});
