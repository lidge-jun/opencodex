import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRegisteredAdapter } from "../../src/adapters/registry";
import {
  compatibilityManifestIssues,
  type CompatibilityManifestV1,
  type CompatibilitySubjectV1,
} from "../../src/compatibility/manifest";
import { resolveJsonPointer } from "../../src/lab/conformance/json-pointer";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { enrichProviderFromRegistry, providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry, providerModelWireDefault } from "../../src/providers/registry";
import { parseRequest } from "../../src/responses/parser";
import type { OcxProviderConfig } from "../../src/types";
import forwardFixtureJson from "../fixtures/compatibility/openai-codex-forward-gpt56-sol-v1.json";
import openGatewayFixtureJson from "../fixtures/compatibility/opengateway-key-glm53-responses-v1.json";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";

type FixtureAssertion = {
  id: string;
  operator: "equals" | "absent";
  path: string;
  expected?: unknown;
};

type FixtureCase = {
  id: string;
  incomingHeaders?: Record<string, string>;
  request: Record<string, unknown>;
  assertions: FixtureAssertion[];
};

type CompatibilityFixture = {
  schemaVersion: number;
  id: string;
  manifestId: string;
  cases: FixtureCase[];
};

type OutboundFixtureRequest = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

const forwardFixture = forwardFixtureJson as CompatibilityFixture;
const openGatewayFixture = openGatewayFixtureJson as CompatibilityFixture;
/** Synthetic credential the runner selects; fixtures may assert it but never carry a real one. */
const FIXTURE_RUNTIME_TOKEN = "fixture-runtime-token";
const OPENAI_WIRES: ReadonlySet<string> = new Set(["openai-chat", "openai-responses"]);
const repoRoot = resolveRepoRoot();
const RUNTIME_IMPORT_RE = /^\s*import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']|^\s*export\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;

const FIXTURE_SUBJECTS: ReadonlyArray<{
  subject: CompatibilitySubjectV1;
  fixture: CompatibilityFixture;
}> = [
  {
    subject: {
      providerId: "openai",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      adapterId: "openai-responses",
      authMode: "forward",
      inboundProtocol: "responses",
      upstreamProtocol: "openai-responses",
      modelIds: ["gpt-5.6-sol"],
    },
    fixture: forwardFixture,
  },
  {
    subject: {
      providerId: "opengateway",
      baseUrl: "https://apis.opengateway.ai/v1",
      adapterId: "openai-responses",
      authMode: "key",
      inboundProtocol: "responses",
      upstreamProtocol: "openai-responses",
      modelIds: ["z-ai/glm-5.3-flash-ultrafast"],
    },
    fixture: openGatewayFixture,
  },
];

function resolveRuntimeImport(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [`${base}.ts`, join(base, "index.ts"), `${base}.mts`, `${base}.mjs`]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function firstCompatibilityImportPath(entry: string): string[] | null {
  const start = resolve(repoRoot, entry);
  const previous = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const source = readFileSync(current, "utf8");
    RUNTIME_IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RUNTIME_IMPORT_RE.exec(source)) !== null) {
      const specifier = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (!specifier || match[4] !== undefined) continue;
      const next = resolveRuntimeImport(specifier, current);
      if (!next || previous.has(next)) continue;
      previous.set(next, current);
      if (next.replaceAll("\\", "/").includes("/src/compatibility/")) {
        const chain: string[] = [];
        let node: string | null = next;
        while (node) {
          chain.push(node.slice(repoRoot.length + 1).replaceAll("\\", "/"));
          node = previous.get(node) ?? null;
        }
        return chain.reverse();
      }
      queue.push(next);
    }
  }
  return null;
}

function subjectModelAdapter(subject: CompatibilitySubjectV1, modelId: string): string | undefined {
  const registry = getProviderRegistryEntry(subject.providerId);
  if (!registry) return undefined;
  const seed = providerConfigSeed(registry);
  if (seed.adapter === subject.adapterId) return seed.adapter;
  return providerModelWireDefault(
    subject.providerId,
    seed,
    modelId,
    OPENAI_WIRES,
    subject.inboundProtocol === "messages" ? "anthropic" : subject.inboundProtocol,
  );
}

function providerForSubject(subject: CompatibilitySubjectV1): OcxProviderConfig {
  const registry = getProviderRegistryEntry(subject.providerId);
  if (!registry) throw new Error(`${subject.providerId} registry entry missing`);
  if (subject.authMode === "forward") {
    return {
      ...providerConfigSeed(registry),
      _codexAccountRequired: true,
      _codexAccountOverride: {
        accessToken: FIXTURE_RUNTIME_TOKEN,
        chatgptAccountId: "fixture-account",
      },
    } as OcxProviderConfig;
  }
  if (subject.authMode === "key") {
    const adapter = subjectModelAdapter(subject, subject.modelIds[0]!);
    if (adapter !== subject.adapterId) throw new Error(`${subject.providerId} does not resolve to ${subject.adapterId}`);
    const provider = { ...providerConfigSeed(registry), apiKey: FIXTURE_RUNTIME_TOKEN };
    enrichProviderFromRegistry(subject.providerId, provider);
    return { ...provider, adapter };
  }
  throw new Error(`no fixture runner for auth mode ${subject.authMode}`);
}

async function outboundRequest(
  subject: CompatibilitySubjectV1,
  fixtureCase: FixtureCase,
): Promise<OutboundFixtureRequest> {
  const adapter = createRegisteredAdapter(providerForSubject(subject));
  const parsed = parseRequest(structuredClone(fixtureCase.request));
  const budget = createTranslatorBudget();
  try {
    const request = await adapter.buildRequest(parsed, {
      headers: new Headers(fixtureCase.incomingHeaders),
      translatorBudget: budget,
    });
    try {
      return {
        url: request.url,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
        ),
        body: JSON.parse(request.body) as Record<string, unknown>,
      };
    } finally {
      request.releaseBodyObservation?.();
    }
  } finally {
    budget.dispose();
  }
}

function expectAssertion(outbound: OutboundFixtureRequest, assertion: FixtureAssertion): void {
  const resolved = resolveJsonPointer(outbound, assertion.path);
  if (assertion.operator === "absent") {
    expect(resolved.ok, assertion.id).toBe(false);
    return;
  }
  expect(resolved.ok, assertion.id).toBe(true);
  if (resolved.ok) expect(resolved.value, assertion.id).toEqual(assertion.expected);
}

/**
 * Claim-to-assertion existence gate. The schema validator only requires assertion ids to be listed;
 * this verifies each cited assertion id exists in the manifest's own fixture and that fixture
 * assertion ids are unique.
 */
function manifestFixtureAssertionIssues(
  manifest: CompatibilityManifestV1,
  fixture: CompatibilityFixture,
): string[] {
  const issues: string[] = [];
  const assertionIds = new Set<string>();
  for (const fixtureCase of fixture.cases) {
    for (const assertion of fixtureCase.assertions) {
      if (assertionIds.has(assertion.id)) issues.push(`${fixture.id}: assertion ${assertion.id} is not unique`);
      assertionIds.add(assertion.id);
    }
  }
  for (const claim of manifest.claims) {
    for (const evidence of claim.evidence) {
      if (evidence.kind !== "fixture") continue;
      if (evidence.id !== fixture.id) {
        issues.push(`${claim.id}: evidence fixture ${evidence.id} is not ${fixture.id}`);
        continue;
      }
      for (const assertionId of evidence.assertionIds ?? []) {
        if (!assertionIds.has(assertionId)) {
          issues.push(`${claim.id}: assertion ${assertionId} does not exist in fixture ${fixture.id}`);
        }
      }
    }
  }
  return issues;
}

const SAMPLE_FORWARD_MANIFEST: CompatibilityManifestV1 = {
  schemaVersion: 1,
  id: "openai.codex-forward.gpt-5-6-sol.responses",
  version: "1.0.0",
  subject: FIXTURE_SUBJECTS[0]!.subject,
  claims: [
    {
      id: "custom-tools",
      feature: "request.custom_tools",
      disposition: "passthrough",
      summary: "Native custom tools pass through.",
      evidence: [{ kind: "fixture", id: forwardFixture.id, assertionIds: ["custom-tool-preserved"] }],
    },
    {
      id: "prompt-cache-key",
      feature: "request.prompt_cache_key",
      disposition: "passthrough",
      summary: "Prompt cache key passes through.",
      evidence: [{ kind: "fixture", id: forwardFixture.id, assertionIds: ["prompt-cache-key-preserved"] }],
    },
    {
      id: "previous-response-id",
      feature: "request.previous_response_id",
      disposition: "translated",
      summary: "Previous response id is translated.",
      limitation: "Translated locally.",
      evidence: [{ kind: "fixture", id: forwardFixture.id, assertionIds: ["previous-response-id-removed"] }],
    },
    {
      id: "metadata",
      feature: "request.metadata",
      disposition: "unsupported",
      summary: "Metadata is stripped.",
      limitation: "Dropped before upstream send.",
      evidence: [{ kind: "fixture", id: forwardFixture.id, assertionIds: ["metadata-removed"] }],
    },
    {
      id: "custom-tool-grammar",
      feature: "request.custom_tools.grammar",
      disposition: "passthrough",
      summary: "Custom tool grammar passes through.",
      evidence: [{ kind: "fixture", id: forwardFixture.id, assertionIds: ["custom-tool-grammar-preserved"] }],
    },
  ],
};

describe("versioned compatibility manifests", () => {
  test("rejects duplicate claims and unproved non-passthrough behavior", () => {
    expect(compatibilityManifestIssues(SAMPLE_FORWARD_MANIFEST)).toEqual([]);
    expect(manifestFixtureAssertionIssues(SAMPLE_FORWARD_MANIFEST, forwardFixture)).toEqual([]);

    const invalid = structuredClone(SAMPLE_FORWARD_MANIFEST) as unknown as {
      subject: Record<string, unknown>;
      claims: Array<Record<string, unknown>>;
    };
    invalid.subject.baseUrl = "https://chatgpt.com/backend-api/codex/";
    invalid.claims[1]!.id = invalid.claims[0]!.id;
    invalid.claims[1]!.feature = invalid.claims[0]!.feature;
    delete invalid.claims[2]!.limitation;
    invalid.claims[3]!.evidence = [{ kind: "fixture", id: forwardFixture.id }];
    invalid.claims[4]!.unknownField = true;
    const issues = compatibilityManifestIssues(invalid);
    expect(issues.some(issue => issue.includes("duplicates"))).toBe(true);
    expect(issues.some(issue => issue.includes("feature duplicates"))).toBe(true);
    expect(issues.some(issue => issue.includes("subject.baseUrl must be normalized"))).toBe(true);
    expect(issues.some(issue => issue.includes("limitation"))).toBe(true);
    expect(issues.some(issue => issue.includes("assertionIds"))).toBe(true);
    expect(issues.some(issue => issue.includes("unknownField"))).toBe(true);
  });

  test("ordinary request and startup graphs do not load the passive manifest catalog", () => {
    const protectedFiles = [
      "src/router.ts",
      "src/server/index.ts",
      "src/server/lifecycle.ts",
      "src/server/management-api.ts",
      "src/server/responses/core.ts",
    ];
    for (const file of protectedFiles) {
      const chain = firstCompatibilityImportPath(file);
      expect(chain === null ? "clean" : chain.join(" -> "), file).toBe("clean");
    }
  });
});

describe("compatibility fixtures", () => {
  test("executes every fixture assertion against the production adapter", async () => {
    for (const { subject, fixture } of FIXTURE_SUBJECTS) {
      const seenAssertionIds = new Set<string>();
      for (const fixtureCase of fixture.cases) {
        const outbound = await outboundRequest(subject, fixtureCase);
        for (const assertion of fixtureCase.assertions) {
          expect(seenAssertionIds.has(assertion.id), `${fixture.id}: duplicate ${assertion.id}`).toBe(false);
          seenAssertionIds.add(assertion.id);
          expectAssertion(outbound, assertion);
        }
      }
    }
  });
});

describe("custom-tool grammar evidence", () => {
  test("missing assertion evidence fails the catalog gate", () => {
    const grammarIndex = SAMPLE_FORWARD_MANIFEST.claims.findIndex(claim => claim.id === "custom-tool-grammar");
    expect(grammarIndex).toBeGreaterThanOrEqual(0);

    const dangling = structuredClone(SAMPLE_FORWARD_MANIFEST) as unknown as CompatibilityManifestV1 & {
      claims: Array<{ evidence: Array<{ kind: "fixture"; id: string; assertionIds: string[] }> }>;
    };
    dangling.claims[grammarIndex]!.evidence = [{
      kind: "fixture",
      id: forwardFixture.id,
      assertionIds: ["no-such-assertion"],
    }];
    expect(compatibilityManifestIssues(dangling)).toEqual([]);
    expect(manifestFixtureAssertionIssues(dangling, forwardFixture)).toContain(
      `custom-tool-grammar: assertion no-such-assertion does not exist in fixture ${forwardFixture.id}`,
    );

    const deleted = structuredClone(forwardFixture);
    for (const fixtureCase of deleted.cases) {
      fixtureCase.assertions = fixtureCase.assertions.filter(assertion => assertion.id !== "custom-tool-grammar-preserved");
    }
    expect(manifestFixtureAssertionIssues(SAMPLE_FORWARD_MANIFEST, deleted)).toContain(
      `custom-tool-grammar: assertion custom-tool-grammar-preserved does not exist in fixture ${forwardFixture.id}`,
    );

    const wrongFixture = structuredClone(SAMPLE_FORWARD_MANIFEST) as unknown as CompatibilityManifestV1 & {
      claims: Array<{ evidence: Array<{ kind: "fixture"; id: string; assertionIds: string[] }> }>;
    };
    wrongFixture.claims[grammarIndex]!.evidence = [{
      kind: "fixture",
      id: openGatewayFixture.id,
      assertionIds: ["custom-tool-grammar-preserved"],
    }];
    expect(manifestFixtureAssertionIssues(wrongFixture, forwardFixture)).toContain(
      `custom-tool-grammar: evidence fixture ${openGatewayFixture.id} is not ${forwardFixture.id}`,
    );
  });
});
