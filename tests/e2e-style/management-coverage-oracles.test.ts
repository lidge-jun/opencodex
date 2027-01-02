import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getConfigDir } from "../../src/config/paths";
import { accountPauseEvidenceSchema } from "../../src/config/schema/account-auto-pause";
import { configSchema } from "../../src/config/schema/config-schema";
import {
  apiKeyEntrySchema,
  codexAccountAutoSwitchThresholdsSchema,
  memoryModelsSchema,
} from "../../src/config/schema/leaf-validators";
import { configFieldShape } from "../../src/config/schema/unknown-field-shapes";
import type { FieldShape } from "../../src/config/unknown-fields";
import {
  DEFAULT_MANAGEMENT_CASE_DIRS,
  loadManagementGoldenCase,
  validateSideEffectsManifest,
  type ManagementRoutesContract,
  type ManagementSideEffectsManifest,
} from "../../native/ocx-e2e/verifier/management-golden";
import { repoPath } from "../helpers/repo-root";

const RETIRED_SCHEMA_FIELDS = new Set([
  "codexRoleCapability.huggingFace",
  "providers.*.responsesItemIdRepair.placeholderIds",
]);

function hydratePlaceholders(value: unknown, configDir: string): unknown {
  if (typeof value === "string") {
    if (value.startsWith("$OPENCODEX_HOME/")) {
      return join(configDir, ...value.slice("$OPENCODEX_HOME/".length).split("/"));
    }
    return value.replaceAll("$OPENCODEX_HOME", configDir);
  }
  if (Array.isArray(value)) return value.map(item => hydratePlaceholders(item, configDir));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, hydratePlaceholders(v, configDir)]),
    );
  }
  return value;
}

function walkZodFieldPaths(schema: unknown, prefix = "", stack = new Set<unknown>(), out = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object" || stack.has(schema)) return out;
  const def = (schema as { def?: Record<string, unknown> }).def;
  if (!def || typeof def.type !== "string") return out;
  stack.add(schema);
  const kind = def.type;
  if (["optional", "nullable", "default", "catch", "readonly", "prefault", "nonoptional"].includes(kind)) {
    walkZodFieldPaths(def.innerType, prefix, stack, out);
  } else if (kind === "lazy" && typeof def.getter === "function") {
    walkZodFieldPaths((def.getter as () => unknown)(), prefix, stack, out);
  } else if (kind === "pipe") {
    const inKind = (def.in as { def?: { type?: string } } | undefined)?.def?.type;
    const outKind = (def.out as { def?: { type?: string } } | undefined)?.def?.type;
    if (inKind === "transform" || inKind === "custom" || inKind === "unknown") {
      walkZodFieldPaths(def.out, prefix, stack, out);
    } else if (outKind === "transform") {
      walkZodFieldPaths(def.in, prefix, stack, out);
    } else {
      walkZodFieldPaths(def.in, prefix, stack, out);
      walkZodFieldPaths(def.out, prefix, stack, out);
    }
  } else if (kind === "object" && def.shape && typeof def.shape === "object") {
    for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      out.add(path);
      walkZodFieldPaths(child, path, stack, out);
    }
  } else if (kind === "record") {
    walkZodFieldPaths(def.valueType, prefix ? `${prefix}.*` : "*", stack, out);
  } else if (kind === "array") {
    walkZodFieldPaths(def.element, prefix ? `${prefix}[]` : "[]", stack, out);
  } else if (kind === "union" && Array.isArray(def.options)) {
    for (const option of def.options) walkZodFieldPaths(option, prefix, stack, out);
  }
  stack.delete(schema);
  return out;
}

function walkShapeFieldPaths(shape: FieldShape, prefix = "", out = new Set<string>()): Set<string> {
  if (shape.kind === "object") {
    for (const [key, child] of shape.fields) {
      const path = prefix ? `${prefix}.${key}` : key;
      out.add(path);
      walkShapeFieldPaths(child, path, out);
    }
  } else if (shape.kind === "record") {
    walkShapeFieldPaths(shape.value, prefix ? `${prefix}.*` : "*", out);
  } else if (shape.kind === "array") {
    walkShapeFieldPaths(shape.element, prefix ? `${prefix}[]` : "[]", out);
  }
  return out;
}

function normalizePlainValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizePlainValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalizePlainValue(v)]),
    );
  }
  return value;
}

function isAllowedCanonicalTransform(path: string, raw: unknown, parsed: unknown): boolean {
  return path === "providers.*.upstreamHttpVersion" && raw === null && parsed === undefined;
}

function collectPreservedPaths(
  raw: unknown,
  parsed: unknown,
  shape: FieldShape,
  prefix = "",
  covered = new Set<string>(),
  dropped: string[] = [],
): void {
  if (raw === undefined) return;
  if (shape.kind === "leaf") {
    if (RETIRED_SCHEMA_FIELDS.has(prefix)) return;
    if (isAllowedCanonicalTransform(prefix, raw, parsed)) return;
    if (isDeepStrictEqual(normalizePlainValue(raw), normalizePlainValue(parsed))) {
      covered.add(prefix);
    } else {
      dropped.push(`${prefix}: raw=${JSON.stringify(raw)} parsed=${JSON.stringify(parsed)}`);
    }
    return;
  }
  if (shape.kind === "object") {
    if (raw === null) {
      if (parsed === null) covered.add(prefix);
      else dropped.push(`${prefix}: raw=null parsed=${JSON.stringify(parsed)}`);
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      dropped.push(`${prefix}: object dropped to ${JSON.stringify(parsed)}`);
      return;
    }
    if (prefix) covered.add(prefix);
    const rawRec = raw as Record<string, unknown>;
    const parsedRec = parsed as Record<string, unknown>;
    for (const [key, child] of shape.fields) {
      if (Object.hasOwn(rawRec, key) && rawRec[key] !== undefined) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (RETIRED_SCHEMA_FIELDS.has(path)) continue;
        collectPreservedPaths(rawRec[key], parsedRec[key], child, path, covered, dropped);
      }
    }
    return;
  }
  if (shape.kind === "record") {
    if (raw === null) {
      if (parsed === null) covered.add(prefix);
      else dropped.push(`${prefix}: raw=null parsed=${JSON.stringify(parsed)}`);
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      dropped.push(`${prefix}: record dropped to ${JSON.stringify(parsed)}`);
      return;
    }
    if (prefix) covered.add(prefix);
    const rawRec = raw as Record<string, unknown>;
    const parsedRec = parsed as Record<string, unknown>;
    for (const [k, v] of Object.entries(rawRec)) {
      collectPreservedPaths(v, parsedRec[k], shape.value, prefix ? `${prefix}.*` : "*", covered, dropped);
    }
    return;
  }
  if (shape.kind === "array") {
    if (!Array.isArray(raw)) return;
    if (!Array.isArray(parsed) || parsed.length !== raw.length) {
      dropped.push(`${prefix}: array dropped or resized (raw=${raw.length}, parsed=${Array.isArray(parsed) ? parsed.length : typeof parsed})`);
      return;
    }
    if (prefix) covered.add(prefix);
    for (let i = 0; i < raw.length; i += 1) {
      collectPreservedPaths(raw[i], parsed[i], shape.element, `${prefix}[]`, covered, dropped);
    }
  }
}

function evaluateConfigCoverage(
  requiredFields: ReadonlySet<string>,
  configFixtures: readonly unknown[],
  pauseEvidenceFixture: unknown,
  shape: FieldShape,
): { uncovered: string[]; parseErrors: string[]; silentDrops: string[] } {
  const covered = new Set<string>();
  const parseErrors: string[] = [];
  const silentDrops: string[] = [];
  for (const [index, fixture] of configFixtures.entries()) {
    const parsed = configSchema.safeParse(fixture);
    if (!parsed.success) {
      parseErrors.push(`configFixture[${index}]: ${parsed.error.issues.map(i => `${i.path.join(".")}:${i.message}`).join("; ")}`);
      continue;
    }
    collectPreservedPaths(fixture, parsed.data, shape, "", covered, silentDrops);
  }
  const pauseParsed = accountPauseEvidenceSchema.safeParse(pauseEvidenceFixture);
  if (!pauseParsed.success) {
    parseErrors.push(`pauseEvidence: ${pauseParsed.error.issues.map(i => i.message).join("; ")}`);
  } else {
    const rawObj = pauseEvidenceFixture as Record<string, unknown>;
    const parsedObj = pauseParsed.data as Record<string, unknown>;
    for (const key of Object.keys(rawObj)) {
      if (rawObj[key] !== undefined && isDeepStrictEqual(rawObj[key], parsedObj[key])) {
        covered.add(`accountPauseEvidence.${key}`);
      } else if (rawObj[key] !== undefined) {
        silentDrops.push(`accountPauseEvidence.${key}: raw=${JSON.stringify(rawObj[key])} parsed=${JSON.stringify(parsedObj[key])}`);
      }
    }
  }
  const uncovered = [...requiredFields]
    .filter(path => !RETIRED_SCHEMA_FIELDS.has(path) && !covered.has(path))
    .sort();
  return { uncovered, parseErrors, silentDrops };
}

describe("config schema fixture coverage oracle", () => {
  test("config fixtures parse cleanly and cover every field in src/config/schema/", () => {
    const configDir = getConfigDir();
    const shape = configFieldShape();
    const required = new Set<string>([
      ...walkZodFieldPaths(configSchema),
      ...walkZodFieldPaths(apiKeyEntrySchema, "apiKeys[]"),
      ...walkZodFieldPaths(codexAccountAutoSwitchThresholdsSchema, "codexAccountAutoSwitchThresholds"),
      ...walkZodFieldPaths(memoryModelsSchema, "memoryModels"),
      ...walkZodFieldPaths(accountPauseEvidenceSchema, "accountPauseEvidence"),
      ...walkShapeFieldPaths(shape),
    ]);

    const loadFixture = (name: string) =>
      hydratePlaceholders(
        JSON.parse(readFileSync(repoPath("native/ocx-e2e/cases/management/config-fixtures", name), "utf8")),
        configDir,
      );

    const primary = loadFixture("full-primary.json");
    const variants = loadFixture("union-variants.json");
    const pauseEvidence = JSON.parse(
      readFileSync(repoPath("native/ocx-e2e/cases/management/config-fixtures/pause-evidence.json"), "utf8"),
    );

    const result = evaluateConfigCoverage(required, [primary, variants], pauseEvidence, shape);
    expect(result.parseErrors).toEqual([]);
    expect(result.silentDrops).toEqual([]);
    expect(result.uncovered).toEqual([]);

    const manifest = JSON.parse(
      readFileSync(repoPath("native/ocx-e2e/coverage/config-schema-coverage.json"), "utf8"),
    ) as {
      schemaVersion: number;
      totalFields: number;
      coveredFields: number;
      retiredFields: number;
      uncoveredFields: string[];
      fields: Array<{ path: string; retired: boolean; fixtures: string[] }>;
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.uncoveredFields).toEqual([]);
    expect(manifest.totalFields).toBe(required.size);
    expect(manifest.fields.map(f => f.path).sort()).toEqual([...required].sort());
    expect(manifest.coveredFields + manifest.retiredFields).toBe(manifest.totalFields);
  });

  test("coverage check fails when a schema field is uncovered or dropped from fixtures", () => {
    const configDir = getConfigDir();
    const shape = configFieldShape();
    const requiredWithNewField = new Set<string>([
      ...walkZodFieldPaths(configSchema),
      ...walkShapeFieldPaths(shape),
      "syntheticUncoveredSetting.nestedLeaf",
    ]);

    const loadFixture = (name: string) =>
      hydratePlaceholders(
        JSON.parse(readFileSync(repoPath("native/ocx-e2e/cases/management/config-fixtures", name), "utf8")),
        configDir,
      );
    const primary = loadFixture("full-primary.json") as Record<string, unknown>;
    const variants = loadFixture("union-variants.json");
    const pauseEvidence = JSON.parse(
      readFileSync(repoPath("native/ocx-e2e/cases/management/config-fixtures/pause-evidence.json"), "utf8"),
    );

    const addedSchemaField = evaluateConfigCoverage(requiredWithNewField, [primary, variants], pauseEvidence, shape);
    expect(addedSchemaField.uncovered).toContain("syntheticUncoveredSetting.nestedLeaf");

    const trimmedPrimary = structuredClone(primary);
    delete trimmedPrimary.workflowBudget;
    const removedFixtureField = evaluateConfigCoverage(
      new Set([...walkZodFieldPaths(configSchema), ...walkShapeFieldPaths(shape)]),
      [trimmedPrimary, variants],
      pauseEvidence,
      shape,
    );
    expect(removedFixtureField.uncovered).toContain("workflowBudget");
    expect(removedFixtureField.uncovered).toContain("workflowBudget.maxPhysicalSends");

    const catchNullDropped = structuredClone(primary);
    catchNullDropped.accountAutoPausePolicyRevisions = { "synthetic-openai": "not-a-uuid" };
    const catchNullResult = evaluateConfigCoverage(
      new Set([...walkZodFieldPaths(configSchema), ...walkShapeFieldPaths(shape)]),
      [catchNullDropped, variants],
      pauseEvidence,
      shape,
    );
    expect(catchNullResult.parseErrors).toEqual([]);
    expect(catchNullResult.silentDrops.some(d => d.startsWith("accountAutoPausePolicyRevisions:"))).toBe(true);

    const catchUndefinedDropped = structuredClone(primary);
    catchUndefinedDropped.subscriptionReserve = { enabled: true, soft: 99, hard: 0.8, targets: ["synthetic-openai/gpt-5.4"] };
    const catchUndefinedResult = evaluateConfigCoverage(
      new Set([...walkZodFieldPaths(configSchema), ...walkShapeFieldPaths(shape)]),
      [catchUndefinedDropped, variants],
      pauseEvidence,
      shape,
    );
    expect(catchUndefinedResult.parseErrors).toEqual([]);
    expect(catchUndefinedResult.silentDrops.some(d => d.startsWith("subscriptionReserve:"))).toBe(true);
    expect(catchUndefinedResult.uncovered).toContain("subscriptionReserve.soft");
  });
});

describe("management side-effects audit manifest", () => {
  const loadContract = (): ManagementRoutesContract =>
    JSON.parse(readFileSync(repoPath("contracts/management-routes.json"), "utf8")) as ManagementRoutesContract;
  const loadManifest = (): ManagementSideEffectsManifest =>
    JSON.parse(readFileSync(repoPath("native/ocx-e2e/coverage/management-side-effects.json"), "utf8")) as ManagementSideEffectsManifest;

  test("cross-checks 1:1 against contracts/management-routes.json and identifies mutating GETs and external catalog routes", () => {
    const contract = loadContract();
    const manifest = loadManifest();
    expect(validateSideEffectsManifest(manifest, contract)).toEqual([]);

    const all = [...manifest.routes, ...manifest.nonRegistryPaths];
    const byKey = new Map(all.map(entry => [`${entry.method} ${entry.path}`, entry]));

    for (const mutatingGet of [
      "GET /api/keys",
      "GET /api/codex-auth/accounts",
      "GET /api/native-main-profiles/doctor",
      "GET /api/models",
      "GET /api/usage",
    ]) {
      const entry = byKey.get(mutatingGet);
      expect(entry?.mutatesHomeOnRead, mutatingGet).toBe(true);
      expect(entry?.homeMutationEffect?.length ?? 0, mutatingGet).toBeGreaterThan(0);
    }

    for (const externalRoute of [
      "POST /api/sync",
      "PUT /api/claude-code",
      "PUT /api/client-integrations/aside/profiles",
      "GET /api/diagnostics/project-config",
      "GET /api/native-main-profiles/doctor",
    ]) {
      const entry = byKey.get(externalRoute);
      expect(entry?.touchesExternalCatalog, externalRoute).toBe(true);
      expect(entry?.externalCatalogTargets?.length ?? 0, externalRoute).toBeGreaterThan(0);
    }

    for (const caseDir of DEFAULT_MANAGEMENT_CASE_DIRS) {
      const { parityCase, spec } = loadManagementGoldenCase(caseDir);
      for (const step of parityCase.steps) {
        if (step.do !== "http" && step.do !== "admin") continue;
        if (!spec.steps[step.id]?.passive) continue;
        const routePath = step.request.path.split("?")[0]!;
        const entry = byKey.get(`${step.request.method} ${routePath}`);
        expect(entry, `${caseDir}:${step.id}`).toBeDefined();
        expect(entry!.mutatesHomeOnRead && !entry!.passiveReadGuarded, `${caseDir}:${step.id}`).toBe(false);
        expect(entry!.outboundBehavior, `${caseDir}:${step.id}`).toBe("none");
      }
    }
  });

  test("rejects contract drift, missing mutation effects, and invalid external catalog metadata", () => {
    const contract = loadContract();
    const manifest = loadManifest();

    const extendedContract: ManagementRoutesContract = {
      ...contract,
      routes: [
        ...contract.routes,
        { method: "GET", path: "/api/synthetic/unlisted", module: "server/management/system-routes", mutates: false },
      ],
    };
    const driftErrors = validateSideEffectsManifest(manifest, extendedContract);
    expect(driftErrors.some(e => e.includes("GET /api/synthetic/unlisted"))).toBe(true);

    const brokenManifest = structuredClone(manifest);
    const firstGet = brokenManifest.routes.find(r => r.method === "GET" && !r.mutatesHomeOnRead)!;
    firstGet.mutatesHomeOnRead = true;
    const firstExternal = brokenManifest.routes.find(r => r.touchesExternalCatalog)!;
    delete firstExternal.externalCatalogTargets;
    brokenManifest.summary.totalRoutes += 1;

    const brokenErrors = validateSideEffectsManifest(brokenManifest, contract);
    expect(brokenErrors.some(e => e.includes("without homeMutationEffect"))).toBe(true);
    expect(brokenErrors.some(e => e.includes("without externalCatalogTargets"))).toBe(true);
    expect(brokenErrors.some(e => e.includes("summary mismatch"))).toBe(true);
  });
});
