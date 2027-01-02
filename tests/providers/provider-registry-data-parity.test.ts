import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRegistryExportDocument,
  checkProviderRegistry,
  formatRegistryDocument,
  serializeRegistryEntry,
  sha256LfHex,
  verifyProviderRegistryParity,
  writeProviderRegistry,
} from "../../scripts/export-provider-registry";
import { isCanonicalOpenRouterTarget } from "../../src/providers/openrouter-routing-contract";
import {
  PROVIDER_REGISTRY,
  PROVIDER_REGISTRY_SHA256,
  getProviderRegistryEntry,
} from "../../src/providers/registry";
import { loadProviderRegistry } from "../../src/providers/registry/load";
import { repoPath, repoRoot } from "../helpers/repo-root";

function readRepoFixtures() {
  return {
    rawRegistryText: readFileSync(repoPath("data/providers/registry.v1.json"), "utf8"),
    rawSchemaText: readFileSync(repoPath("data/providers/registry.schema.json"), "utf8"),
    rawCapabilityMapText: readFileSync(repoPath("data/providers/capability-map.json"), "utf8"),
    packageJsonText: readFileSync(repoPath("package.json"), "utf8"),
  };
}

describe("provider registry data parity", () => {
  test("live PROVIDER_REGISTRY matches data/providers/registry.v1.json 1:1 in-process and via --check CLI", () => {
    const result = checkProviderRegistry(repoRoot());
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.providerCount).toBe(PROVIDER_REGISTRY.length);
    expect(result.sha256).toBe(PROVIDER_REGISTRY_SHA256);

    const cli = Bun.spawnSync(
      [process.execPath, repoPath("scripts/export-provider-registry.ts"), "--check"],
      { cwd: repoRoot() },
    );
    expect(cli.stderr.toString()).toBe("");
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout.toString()).toContain(PROVIDER_REGISTRY_SHA256);
  });

  test("preserves exact shared-baseUrl precedence groups and openrouter-canonical guard binding", () => {
    const idsForBase = (baseUrl: string, adapter?: string) =>
      PROVIDER_REGISTRY.filter(
        entry => entry.baseUrl === baseUrl && (adapter === undefined || entry.adapter === adapter),
      ).map(entry => entry.id);

    expect(idsForBase("https://api.orcarouter.ai/v1", "openai-chat")).toEqual(["orcarouter-oauth", "orcarouter"]);
    expect(idsForBase("https://api.anthropic.com", "anthropic")).toEqual(["anthropic", "anthropic2", "anthropic-apikey"]);
    expect(idsForBase("https://api.kimi.com/coding/v1")).toEqual(["kimi", "kimi-responses", "kimi-code"]);
    expect(idsForBase("https://api.meta.ai/v1", "openai-responses")).toEqual(["meta-model", "meta-muse"]);
    expect(idsForBase("https://api.cline.bot/api/v1", "openai-chat")).toEqual(["cline-pass", "cline"]);
    expect(idsForBase("http://localhost:8000/v1")).toEqual(["vllm", "omlx", "rapid-mlx"]);
    expect(idsForBase("https://api.fireworks.ai/inference/v1", "openai-chat")).toEqual(["fireworks", "firepass"]);

    const guarded = PROVIDER_REGISTRY.filter(entry => entry.modelServiceTierCapabilityBaseUrlGuard !== undefined);
    expect(guarded.map(entry => entry.id)).toEqual(["openrouter"]);
    expect(getProviderRegistryEntry("openrouter")?.modelServiceTierCapabilityBaseUrlGuard).toBe(
      isCanonicalOpenRouterTarget,
    );
  });

  test("drift checker rejects CRLF, hash mismatch, missing/duplicate/reordered rows, field drift, and missing packaging", () => {
    const base = readRepoFixtures();
    const doc = JSON.parse(base.rawRegistryText) as { schemaVersion: 1; providers: Record<string, unknown>[] };

    const crlf = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: base.rawRegistryText.replace(/\n/g, "\r\n"),
      liveEntries: PROVIDER_REGISTRY,
      expectedSha256: PROVIDER_REGISTRY_SHA256,
    });
    expect(crlf.ok).toBe(false);
    expect(crlf.errors.some(e => e.includes("LF line endings"))).toBe(true);

    const wrongHash = verifyProviderRegistryParity({
      ...base,
      liveEntries: PROVIDER_REGISTRY,
      expectedSha256: "0".repeat(64),
    });
    expect(wrongHash.ok).toBe(false);
    expect(wrongHash.errors.some(e => e.includes("SHA-256 mismatch"))).toBe(true);

    const missingRow = { schemaVersion: 1 as const, providers: doc.providers.slice(1) };
    const missingCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify(missingRow)}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.errors.some(e => e.includes(`missing provider id in data/providers/registry.v1.json: ${PROVIDER_REGISTRY[0]!.id}`))).toBe(true);

    const dupProviders = [...doc.providers, structuredClone(doc.providers[0]!)];
    const dupCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify({ schemaVersion: 1, providers: dupProviders })}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(dupCheck.ok).toBe(false);
    expect(dupCheck.errors.some(e => e.includes("duplicate provider id"))).toBe(true);

    const swapped = [...doc.providers];
    const clinePassIdx = swapped.findIndex(row => row.id === "cline-pass");
    const clineIdx = swapped.findIndex(row => row.id === "cline");
    [swapped[clinePassIdx], swapped[clineIdx]] = [swapped[clineIdx]!, swapped[clinePassIdx]!];
    const orderCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify({ schemaVersion: 1, providers: swapped })}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(orderCheck.ok).toBe(false);
    expect(orderCheck.errors.some(e => e.includes("order mismatch"))).toBe(true);

    const mutated = structuredClone(doc);
    mutated.providers[0]!.label = "Drifted Label";
    const fieldDrift = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify(mutated)}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(fieldDrift.ok).toBe(false);
    expect(fieldDrift.errors.some(e => e.includes(".label: value drifted"))).toBe(true);

    const badRequires = structuredClone(doc);
    badRequires.providers[0]!.requires = ["provider.id"];
    const reqCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify(badRequires)}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(reqCheck.ok).toBe(false);
    expect(reqCheck.errors.some(e => e.includes("requires[]"))).toBe(true);

    const pkgWithoutData = JSON.parse(base.packageJsonText) as { files: string[] };
    pkgWithoutData.files = pkgWithoutData.files.filter(entry => !entry.startsWith("data/providers"));
    const pkgCheck = verifyProviderRegistryParity({
      ...base,
      packageJsonText: JSON.stringify(pkgWithoutData),
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(pkgCheck.ok).toBe(false);
    expect(pkgCheck.errors.some(e => e.includes('package.json "files"'))).toBe(true);

    const bomCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `\uFEFF${base.rawRegistryText}`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(bomCheck.ok).toBe(false);
    expect(bomCheck.errors.some(e => e.includes("UTF-8 BOM"))).toBe(true);

    const noNewlineCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: base.rawRegistryText.slice(0, -1),
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(noNewlineCheck.ok).toBe(false);
    expect(noNewlineCheck.errors.some(e => e.includes("trailing newline"))).toBe(true);

    const emptyHashCheck = verifyProviderRegistryParity({
      ...base,
      liveEntries: PROVIDER_REGISTRY,
      expectedSha256: "",
    });
    expect(emptyHashCheck.ok).toBe(false);
    expect(emptyHashCheck.errors.some(e => e.includes("SHA-256 mismatch"))).toBe(true);

    const caseDupRow = structuredClone(doc.providers[0]!);
    caseDupRow.id = String(caseDupRow.id).toUpperCase();
    const caseDupCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify({ schemaVersion: 1, providers: [...doc.providers, caseDupRow] })}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(caseDupCheck.ok).toBe(false);
    expect(caseDupCheck.errors.some(e => e.includes("duplicate provider id"))).toBe(true);

    const emptyEvidence = structuredClone(doc);
    emptyEvidence.providers[0]!.evidence = [];
    const evidenceCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify(emptyEvidence)}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(evidenceCheck.ok).toBe(false);
    expect(evidenceCheck.errors.some(e => e.includes("evidence must be a non-empty string[]"))).toBe(true);

    const capMapWithoutLabel = JSON.parse(base.rawCapabilityMapText) as Record<string, string>;
    delete capMapWithoutLabel.label;
    const capMapCheck = verifyProviderRegistryParity({
      ...base,
      rawCapabilityMapText: JSON.stringify(capMapWithoutLabel),
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(capMapCheck.ok).toBe(false);
    expect(capMapCheck.errors.some(e => e.includes("unmapped registry field") || e.includes("Missing capability mapping"))).toBe(true);

    const withNullRow = [...doc.providers];
    withNullRow[0] = null as unknown as Record<string, unknown>;
    const nullRowCheck = verifyProviderRegistryParity({
      ...base,
      rawRegistryText: `${JSON.stringify({ schemaVersion: 1, providers: withNullRow })}\n`,
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(nullRowCheck.ok).toBe(false);
    expect(nullRowCheck.errors.some(e => e.includes("must be a JSON object"))).toBe(true);

    const nullSchemaCheck = verifyProviderRegistryParity({
      ...base,
      rawSchemaText: "null",
      liveEntries: PROVIDER_REGISTRY,
    });
    expect(nullSchemaCheck.ok).toBe(false);
    expect(nullSchemaCheck.errors.some(e => e.includes("registry.schema.json must be a JSON object"))).toBe(true);

    const capMap = JSON.parse(base.rawCapabilityMapText) as Record<string, string>;
    const protoRow = { ...PROVIDER_REGISTRY[0]!, toString: "probe" } as unknown as (typeof PROVIDER_REGISTRY)[number];
    expect(() => serializeRegistryEntry(protoRow, capMap, { evidence: ["probe"] })).toThrow(
      /Missing capability mapping/,
    );
  });

  test("deterministic export and --write round-trip cleanly within file-size budget", () => {
    const base = readRepoFixtures();
    const capabilityMap = JSON.parse(base.rawCapabilityMapText) as Record<string, string>;
    const sourceDoc = JSON.parse(base.rawRegistryText) as { providers: Record<string, unknown>[] };

    const first = formatRegistryDocument(buildRegistryExportDocument(PROVIDER_REGISTRY, sourceDoc, capabilityMap));
    const second = formatRegistryDocument(buildRegistryExportDocument(PROVIDER_REGISTRY, sourceDoc, capabilityMap));
    expect(first).toBe(second);
    expect(first.includes("\r")).toBe(false);
    expect(first.split("\n").length).toBeLessThan(2000);

    const dir = mkdtempSync(join(tmpdir(), "ocx-registry-export-"));
    try {
      const target = join(dir, "registry.v1.json");
      const firstWrite = writeProviderRegistry(repoRoot(), target);
      expect(firstWrite.wrote).toBe(true);
      expect(firstWrite.providerCount).toBe(PROVIDER_REGISTRY.length);
      expect(firstWrite.sha256).toBe(sha256LfHex(first));

      const secondWrite = writeProviderRegistry(repoRoot(), target);
      expect(secondWrite.wrote).toBe(false);
      expect(secondWrite.sha256).toBe(firstWrite.sha256);

      const writtenText = readFileSync(target, "utf8");
      const verified = verifyProviderRegistryParity({
        ...base,
        rawRegistryText: writtenText,
        liveEntries: PROVIDER_REGISTRY,
      });
      expect(verified.errors).toEqual([]);
      expect(verified.ok).toBe(true);

      const reloaded = loadProviderRegistry(JSON.parse(writtenText), capabilityMap);
      expect(reloaded.unavailable.size).toBe(0);
      expect(reloaded.entries).toEqual([...PROVIDER_REGISTRY]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
