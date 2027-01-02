import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { configSchema } from "../../src/config/schema/config-schema";
import { providerConfigSchema } from "../../src/config/schema/leaf-validators";
import { configFieldShape } from "../../src/config/schema/unknown-field-shapes";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { repoPath } from "../helpers/repo-root";

type ConfigFieldLedgerEntry = {
  field: string;
  scope: "root" | "provider";
  schemaFile: string;
  status: "supported" | "fallback" | "blocked";
  degradeRule: string;
  blockingReason?: string;
};

type ConfigFieldsLedger = {
  schemaVersion: number;
  sourceDir: string;
  counts: {
    total: number;
    root: number;
    provider: number;
    supported: number;
    fallback: number;
    blocked: number;
  };
  fields: ConfigFieldLedgerEntry[];
};

const VALID_STATUSES = new Set(["supported", "fallback", "blocked"]);
const VALID_DEGRADE_RULES = new Set(["default", "unset", "false", "salvage", "preserve", "strict", "custom"]);

function readLedger(): ConfigFieldsLedger {
  return JSON.parse(readFileSync(repoPath("contracts/config-fields.json"), "utf8")) as ConfigFieldsLedger;
}

const SUPER_REFINE_ROOT_FIELDS = [
  "customModels",
  "routingProfiles",
  "shadowCallIntercept",
  "subagentModelFallback",
] as const;

const SUPER_REFINE_PROVIDER_FIELDS = [
  "apiKey",
  "authMode",
  "creditPriceUsd",
  "defaultMaxOutputTokens",
  "defaultModel",
  "disabled",
  "forwardClientHeaders",
  "headers",
  "minMaxOutputTokens",
  "modelAdapters",
  "modelAutoCompactTokenLimits",
  "modelMaxInputTokens",
  "modelMaxOutputTokens",
  "modelPreferHostedTools",
  "modelReasoningSummaryDelivery",
  "modelSupportsReasoningSummaries",
  "modelSupportsVerbosity",
  "models",
  "oauthAccountFailover",
  "priceMultiplier",
  "virtualModels",
] as const;

function collectRuntimeSchemaFields(): { root: Set<string>; provider: Set<string> } {
  const rootShape = ((configSchema as unknown as { def?: { shape?: Record<string, unknown> }; shape?: Record<string, unknown> }).def?.shape
    ?? (configSchema as unknown as { shape: Record<string, unknown> }).shape);
  const providerShape = ((providerConfigSchema as unknown as { def?: { shape?: Record<string, unknown> }; shape?: Record<string, unknown> }).def?.shape
    ?? (providerConfigSchema as unknown as { shape: Record<string, unknown> }).shape);
  const fieldShape = configFieldShape();
  const providerNode = fieldShape.fields.get("providers");
  const providerShapeKeys = providerNode && providerNode.kind === "record" && providerNode.value.kind === "object"
    ? [...providerNode.value.fields.keys()]
    : [];
  const defaultConfig = getDefaultConfig();
  const defaultProviderKeys = Object.values(defaultConfig.providers ?? {}).flatMap(provider =>
    Object.keys(provider as unknown as Record<string, unknown>),
  );

  const root = new Set<string>([
    ...Object.keys(rootShape),
    ...fieldShape.fields.keys(),
    ...SUPER_REFINE_ROOT_FIELDS,
    ...Object.keys(defaultConfig),
  ]);
  const provider = new Set<string>([
    ...Object.keys(providerShape),
    ...providerShapeKeys,
    ...defaultProviderKeys,
    ...SUPER_REFINE_PROVIDER_FIELDS,
  ]);
  return { root, provider };
}

function validateLedger(
  ledger: ConfigFieldsLedger,
  expected: { root: ReadonlySet<string>; provider: ReadonlySet<string> },
): string[] {
  const errors: string[] = [];
  if (ledger.schemaVersion !== 1) errors.push(`unexpected schemaVersion: ${ledger.schemaVersion}`);
  if (ledger.sourceDir !== "src/config/schema") errors.push(`unexpected sourceDir: ${ledger.sourceDir}`);

  const seenRoot = new Set<string>();
  const seenProvider = new Set<string>();
  let supported = 0;
  let fallback = 0;
  let blocked = 0;

  for (const entry of ledger.fields) {
    if (!VALID_STATUSES.has(entry.status)) errors.push(`invalid status for ${entry.field}: ${entry.status}`);
    if (!VALID_DEGRADE_RULES.has(entry.degradeRule)) errors.push(`invalid degradeRule for ${entry.field}: ${entry.degradeRule}`);
    if (!entry.schemaFile.startsWith("src/config/schema/") || !existsSync(repoPath(...entry.schemaFile.split("/")))) {
      errors.push(`schemaFile does not exist for ${entry.field}: ${entry.schemaFile}`);
    }
    if (entry.status === "blocked") {
      blocked += 1;
      if (!entry.blockingReason || entry.blockingReason.trim().length === 0) {
        errors.push(`blocked field ${entry.field} requires non-empty blockingReason`);
      }
    } else {
      if (entry.status === "supported") supported += 1;
      if (entry.status === "fallback") fallback += 1;
      if (entry.blockingReason !== undefined) {
        errors.push(`non-blocked field ${entry.field} must not set blockingReason`);
      }
    }

    if (entry.scope === "root") {
      if (seenRoot.has(entry.field)) errors.push(`duplicate root field: ${entry.field}`);
      seenRoot.add(entry.field);
    } else if (entry.scope === "provider") {
      if (!entry.field.startsWith("providers.*.")) {
        errors.push(`provider field must use providers.*.<key>: ${entry.field}`);
      } else {
        const key = entry.field.slice("providers.*.".length);
        if (seenProvider.has(key)) errors.push(`duplicate provider field: ${entry.field}`);
        seenProvider.add(key);
      }
    } else {
      errors.push(`invalid scope for ${entry.field}: ${String(entry.scope)}`);
    }
  }

  for (const rootKey of expected.root) {
    if (!seenRoot.has(rootKey)) errors.push(`unclassified root schema field: ${rootKey}`);
  }
  for (const providerKey of expected.provider) {
    if (!seenProvider.has(providerKey)) errors.push(`unclassified provider schema field: providers.*.${providerKey}`);
  }

  if (ledger.counts.total !== ledger.fields.length) errors.push("counts.total mismatch");
  if (ledger.counts.root !== seenRoot.size) errors.push("counts.root mismatch");
  if (ledger.counts.provider !== seenProvider.size) errors.push("counts.provider mismatch");
  if (ledger.counts.supported !== supported) errors.push("counts.supported mismatch");
  if (ledger.counts.fallback !== fallback) errors.push("counts.fallback mismatch");
  if (ledger.counts.blocked !== blocked) errors.push("counts.blocked mismatch");

  return errors;
}

describe("contracts/config-fields.json classification ledger", () => {
  test("classifies every field in src/config/schema/ with valid status, degradeRule, schemaFile, and blockingReason", () => {
    const ledger = readLedger();
    const expected = collectRuntimeSchemaFields();
    expect(validateLedger(ledger, expected)).toEqual([]);
    expect(ledger.counts.root).toBeGreaterThanOrEqual(134);
    expect(ledger.counts.provider).toBeGreaterThanOrEqual(112);
  });

  test("fails when a schema field is unclassified or a blocked field omits blockingReason", () => {
    const ledger = readLedger();
    const expected = collectRuntimeSchemaFields();
    const extendedRoot = new Set([...expected.root, "unclassifiedSyntheticField"]);
    const extendedProvider = new Set([...expected.provider, "unclassifiedProviderKnob"]);

    const missingErrors = validateLedger(ledger, { root: extendedRoot, provider: extendedProvider });
    expect(missingErrors).toContain("unclassified root schema field: unclassifiedSyntheticField");
    expect(missingErrors).toContain("unclassified provider schema field: providers.*.unclassifiedProviderKnob");

    const brokenBlocked: ConfigFieldsLedger = {
      ...ledger,
      fields: ledger.fields.map(entry =>
        entry.status === "blocked" ? { ...entry, blockingReason: "" } : entry,
      ),
    };
    const blockedErrors = validateLedger(brokenBlocked, expected);
    expect(blockedErrors.some(err => err.includes("requires non-empty blockingReason"))).toBe(true);
  });
});
