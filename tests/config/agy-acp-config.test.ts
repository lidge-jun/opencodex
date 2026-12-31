import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, getDefaultConfig, loadConfig, readConfigDiagnostics, validateConfigCandidate } from "../../src/config";
import { sanitizeAgyAcpForLoad } from "../../src/config/load-degrade";
import { configSchema } from "../../src/config/schema/config-schema";
import { warnAndBackupInvalidConfig } from "../../src/config/salvage";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { AGY_ACP_PROVIDER_ID, agyAcpConfigIssues, localAcpComboIssues, selectorCandidateProviders } from "../../src/config/schema/agy-acp-references";
import { localAcpProvidersUnattendedTargetIssues, vibeAcpConfigIssues } from "../../src/config/schema/vibe-acp-references";
import { deriveKeyLoginMap } from "../../src/providers/derive";
import { validateApiKey } from "../../src/oauth/key-providers";
import { AGY_ACP_DEFAULT_MODEL, AGY_ACP_SEED_MODELS } from "../../src/providers/registry/agy-acp-models";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { AGY_ACP_MIN_VERSION } from "../../src/adapters/agy-acp/binary";
import { previewRouteModel } from "../../src/router";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

/** The row with the operator opt-out saved; the selector rules below apply only to it. */
const acp = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"], restrictToLocalInteractive: true };
const google = { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "${keychain:ocx-test-google}", models: ["gemini-3.8-flash", "gemini-4-argon"] };

function config(extra: Record<string, unknown> = {}, providers: Record<string, unknown> = {}): OcxConfig {
  return {
    ...getDefaultConfig(),
    defaultProvider: "google",
    providers: { google: { ...google }, "antigravity-acp": { ...acp }, ...providers },
    ...extra,
  } as unknown as OcxConfig;
}

const messages = (result: ReturnType<typeof validateConfigCandidate>) => (result.ok ? "" : result.error);

describe("antigravity-acp configuration", () => {
  test("configured provider names take precedence over colliding ACP aliases", () => {
    const candidate = config({
      memoryModels: { extract: { model: "remote-model" } },
      combos: { judge: { strategy: "jev", decisionModel: "remote/remote-model", targets: [{ provider: "remote", model: "remote-model" }] } },
    }, {
      remote: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["remote-model"] },
      "antigravity-acp": { ...acp, alias: "remote" },
    });
    expect([...selectorCandidateProviders(candidate, "remote/remote-model")]).toEqual(["remote"]);
    expect(agyAcpConfigIssues(candidate)).toEqual([]);
    expect(validateConfigCandidate(candidate).ok).toBe(true);
    expect(previewRouteModel(candidate, "remote/remote-model").providerName).toBe("remote");
    expect(previewRouteModel(candidate, "remote-model").providerName).toBe("remote");
    expect(agyAcpConfigIssues({ ...candidate, combos: { judge: { strategy: "jev", decisionModel: "remote-model" } } })).toEqual([]);
    expect(localAcpComboIssues(candidate, new Set(["antigravity-acp"]), "ACP")).toEqual([]);
  });
  test("schema diagnostics redact credential-shaped model alias keys", () => {
    const aliasKey = "sk-proj-" + "x".repeat(44);
    const error = messages(validateConfigCandidate(config({}, {
      "antigravity-acp": { ...acp, modelAliases: { [aliasKey]: "example-alias" } },
    })));
    expect(error).toContain("schema_invalid: providers.antigravity-acp.modelAliases.[REDACTED]");
    expect(error).not.toContain(aliasKey);
  });

  test("load and diagnostics repair only invalid ACP provider fields while candidate writes reject them", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-provider-repair-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const codexHome = installIsolatedCodexHome("ocx-agy-acp-provider-repair-codex-");
    process.env.OPENCODEX_HOME = home;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const aliasKey = "sk-proj-" + "q".repeat(44);
      const key = "fixture.opaque-key";
      const raw = config({}, { "local-agy": {
        ...acp, apiKey: key, defaultModel: "gpt-example", models: ["gpt-example", ...acp.models, "deepseek-example"],
        modelAliases: { [aliasKey]: "ignored", "gemini-3.8-flash": "local-flash" },
      } });
      expect(messages(validateConfigCandidate(raw))).toContain("providers.local-agy.apiKey");
      const path = getConfigPath();
      const bytes = JSON.stringify(raw);
      writeFileSync(path, bytes);
      const diagnostics = readConfigDiagnostics();
      for (const loaded of [loadConfig(), diagnostics.config]) {
        expect(loaded.defaultProvider).toBe("google");
        expect(loaded.providers.google?.apiKey).toBe(google.apiKey);
        expect(loaded.providers["local-agy"]).toMatchObject({
          ...acp, modelAliases: { "gemini-3.8-flash": "local-flash" },
        });
        expect(Object.keys(loaded.providers["local-agy"]?.modelAliases ?? {})).toEqual(["gemini-3.8-flash"]);
        expect(loaded.providers["local-agy"]?.apiKey).toBeUndefined();
        expect(loaded.providers["local-agy"]?.defaultModel).toBeUndefined();
      }
      expect(diagnostics.source).toBe("file");
      expect(diagnostics.error).toBeNull();
      const warnings = diagnostics.warnings.join("\n");
      expect(warnings).toContain("providers.local-agy.apiKey");
      expect(warnings).toContain("providers.local-agy.modelAliases.[REDACTED]");
      expect((warnings + JSON.stringify(warn.mock.calls)).includes(aliasKey)).toBe(false);
      expect((warnings + JSON.stringify(warn.mock.calls)).includes(key)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(bytes);
    } finally {
      warn.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      codexHome.restore();
      await removeTreeAfterBackgroundWork(home);
    }
  });

  test.each([1, 2])("schema issue messages redact a credential-shaped model key in diagnostics and backup logs (run %d)", async () => {
    const modelKey = "sk-proj-" + "y".repeat(44);
    const raw = config({}, { google: { ...google, modelMaxInputTokens: { [modelKey]: 0 } } });
    const result = configSchema.safeParse(raw);
    if (result.success) throw new Error("invalid fixture passed");
    const error = messages(validateConfigCandidate(raw));
    expect(error.includes(modelKey)).toBe(false);
    expect(error).toContain("modelMaxInputTokens.[REDACTED]");
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-missing-config-"));
    const print = spyOn(console, "error").mockImplementation(() => {});
    try {
      warnAndBackupInvalidConfig(join(home, "config.json"), result.error);
      const logged = print.mock.calls.flat().join("\n");
      expect(logged.includes(modelKey)).toBe(false);
      expect(logged).toContain("modelMaxInputTokens.[REDACTED]");
    } finally {
      print.mockRestore();
      await removeTreeAfterBackgroundWork(home);
    }
  });

  test("disk loads ignore only ACP unattended targets while writes reject them", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-config-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const codexHome = installIsolatedCodexHome("ocx-agy-acp-config-codex-");
    process.env.OPENCODEX_HOME = home;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const credentialKey = "ocx_admin_" + "a".repeat(43);
      const raw = config({
        memoryModels: {
          extract: { model: "antigravity-acp/gemini-3.8-flash" },
          consolidation: { model: "google/gemini-3.8-flash", reasoningEffort: "medium" },
        },
        shadowCallIntercept: { enabled: true, model: "antigravity-acp/gemini-3.8-flash" },
        subagentModelFallback: ["gemini-3.8-flash", "google/gemini-3.8-flash"],
        subagentModelFallbackByModel: {
          "model-one": ["gemini-3.8-flash", "google/gemini-3.8-flash"],
          "model-two": ["google/gemini-4-argon"],
          "model-three": ["gemini-3.8-flash", "antigravity-acp/gemini-3.8-flash"],
          [credentialKey]: ["antigravity-acp/gemini-3.8-flash"],
          ["unsafe\npath\u001b"]: ["antigravity-acp/gemini-3.8-flash"],
        },
      });
      const candidateError = messages(validateConfigCandidate(raw));
      expect(candidateError.includes(credentialKey)).toBe(false);
      expect(candidateError).toContain("memoryModels.extract.model");
      expect(candidateError).toContain("shadowCallIntercept.model");
      const path = getConfigPath();
      const bytes = JSON.stringify(raw);
      writeFileSync(path, bytes);
      const diagnostics = readConfigDiagnostics();
      for (const loaded of [loadConfig(), diagnostics.config]) {
        expect(loaded.defaultProvider).toBe("google");
        expect(loaded.providers.google?.apiKey).toBe(google.apiKey);
        expect(loaded.providers["antigravity-acp"]?.adapter).toBe("agy-acp");
        expect(loaded.memoryModels).toEqual({ consolidation: raw.memoryModels!.consolidation });
        expect(loaded.shadowCallIntercept?.enabled).toBe(false);
        expect(loaded.subagentModelFallback).toEqual(["google/gemini-3.8-flash"]);
        expect(loaded.subagentModelFallbackByModel).toEqual({
          "model-one": ["google/gemini-3.8-flash"],
          "model-two": ["google/gemini-4-argon"],
        });
      }
      expect(diagnostics.source).toBe("file");
      expect(diagnostics.error).toBeNull();
      expect(diagnostics.warnings).toEqual(expect.arrayContaining([
        expect.stringContaining("memoryModels.extract.model"),
        expect.stringContaining("shadowCallIntercept.model"),
      ]));
      expect(diagnostics.warnings.join("\n").includes(credentialKey)).toBe(false);
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged.includes(credentialKey)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(bytes);
    } finally {
      warn.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      codexHome.restore();
      await removeTreeAfterBackgroundWork(home);
    }
  });

  test("unattended selectors can match an ACP alias generated by a provider template", () => {
    const providers = { "antigravity-acp": { ...acp, alias: "agy", aliasTemplate: "{providerAlias}-{modelBasename}" } };
    const model = "AGY-GEMINI-3.8-FLASH";
    expect(messages(validateConfigCandidate(config({ memoryModels: { extract: { model } } }, providers)))).toContain("cannot run Codex memory");
    expect(validateConfigCandidate(config({ subagentModelFallback: [model], agyDelegation: { enabled: true } }, providers)).ok).toBe(true);
    expect(messages(validateConfigCandidate(config({ combos: { judge: {
      strategy: "jev", decisionModel: model, targets: [{ provider: "google", model: "gemini-3.8-flash" }],
    } } }, providers)))).toContain("cannot decide for a combo");
  });

  test("an ACP default preserves the native OpenAI fallback on load and write", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-openai-fallback-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const codexHome = installIsolatedCodexHome("ocx-agy-acp-openai-codex-");
    process.env.OPENCODEX_HOME = home;
    try {
      const raw = config({ defaultProvider: "antigravity-acp", subagentModelFallback: ["gpt-6-sol"], agyDelegation: { enabled: true } }, {
        openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", disabled: false },
      });
      expect(validateConfigCandidate(raw).ok).toBe(true);
      raw.subagentModelFallback!.push("antigravity-acp/gemini-3.8-flash");
      expect(validateConfigCandidate(raw).ok).toBe(true);
      writeFileSync(getConfigPath(), JSON.stringify(raw));
      expect(readConfigDiagnostics().config.subagentModelFallback).toEqual(["gpt-6-sol", "antigravity-acp/gemini-3.8-flash"]);
      expect(loadConfig().subagentModelFallback).toEqual(["gpt-6-sol", "antigravity-acp/gemini-3.8-flash"]);
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      codexHome.restore();
      await removeTreeAfterBackgroundWork(home);
    }
  });

  test("built-in aliases are refused and repaired only when they select an ACP row for unattended memory", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-builtin-alias-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const codexHome = installIsolatedCodexHome("ocx-agy-acp-alias-codex-");
    process.env.OPENCODEX_HOME = home;
    try {
      const raw = config({ memoryModels: { extract: { model: "g3f" } } }, {
        "custom-agy": { ...acp, defaultAliases: true },
      });
      expect(previewRouteModel(raw, "g3f").providerName).toBe("custom-agy");
      expect(messages(validateConfigCandidate(raw))).toContain("memoryModels.extract.model");
      writeFileSync(getConfigPath(), JSON.stringify(raw));
      expect(readConfigDiagnostics().config.memoryModels?.extract).toBeUndefined();
      raw.providers["custom-agy"]!.defaultAliases = false;
      raw.providers.google!.defaultAliases = true;
      expect(previewRouteModel(raw, "g3f").providerName).toBe("google");
      expect(validateConfigCandidate(raw).ok).toBe(true);
      writeFileSync(getConfigPath(), JSON.stringify(raw));
      expect(readConfigDiagnostics().config.memoryModels?.extract?.model).toBe("g3f");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      codexHome.restore();
      await removeTreeAfterBackgroundWork(home);
    }
  });
  test("a keyless Gemini row is valid, and the same Gemini model on google stays usable everywhere", () => {
    expect(validateConfigCandidate(config()).ok).toBe(true);
    expect(validateConfigCandidate(config({
      subagentModelFallback: ["google/gemini-4-argon"],
      combos: { pair: { targets: [{ provider: "google", model: "gemini-3.8-flash" }, { provider: "google", model: "gemini-4-argon" }] } },
    })).ok).toBe(true);
  });

  test("no API key, key pool, account failover or credential auth mode", () => {
    for (const field of [{ apiKey: "AIza-test" }, { apiKeyPool: [{ id: "a", key: "k" }] }, { oauthAccountFailover: { enabled: true } }, { authMode: "oauth" }]) {
      const result = validateConfigCandidate(config({}, { "antigravity-acp": { ...acp, ...field } }));
      expect(result.ok).toBe(false);
      expect(messages(result)).toContain("uses the CLI's own sign-in");
    }
    expect(validateConfigCandidate(config({}, { "antigravity-acp": { ...acp, apiKey: "" } })).ok).toBe(true);
  });

  test("Gemini and Claude models and aliases only, on the canonical row and on a custom agy-acp row", () => {
    expect(validateConfigCandidate(config({}, { "antigravity-acp": { ...acp, models: ["claude-opus-5-5"] } })).ok).toBe(true);
    expect(messages(validateConfigCandidate(config({}, { "my-agy": { ...acp, models: ["gpt-6-sol"] } })))).toContain("Gemini and Claude models only");
    expect(messages(validateConfigCandidate(config({}, { "antigravity-acp": { ...acp, modelAliases: { "gpt-x": "gx" } } })))).toContain("Gemini and Claude models only");
    expect(messages(validateConfigCandidate(config({}, { "antigravity-acp": { ...acp, adapter: "google", apiKey: "AIza-test" } })))).toContain("uses the CLI's own sign-in");
  });

  test("allowed as a combo target (delegated via official agy acp --sandbox, never raw proxy)", () => {
    const result = validateConfigCandidate(config({ combos: { mixed: { targets: [
      { provider: "google", model: "gemini-3.8-flash" },
      { provider: "antigravity-acp", model: "gemini-3.8-flash", disabled: true },
    ] } } }));
    expect(result.ok).toBe(true);
  });

  test("never a combo's decision model: a JEV decision call is combo machinery, not a person", () => {
    const judge = (decisionModel: string) => config({ combos: { judge: { strategy: "jev", decisionModel, targets: [{ provider: "google", model: "gemini-3.8-flash" }] } } });
    for (const decisionModel of ["antigravity-acp/gemini-3.8-flash", "gemini-4-argon"]) {
      expect(messages(validateConfigCandidate(judge(decisionModel)))).toContain("cannot decide for a combo");
    }
    expect(validateConfigCandidate(judge("google/gemini-3.8-flash")).ok).toBe(true);
  });

  test("no account binding fields either", () => {
    for (const field of [{ anthropicAccountPool: { enabled: true } }, { codexAccountMode: "pool" }]) {
      expect(agyAcpConfigIssues(config({}, { "antigravity-acp": { ...acp, ...field } }) as never).map(issue => issue.message).join("\n")).toContain("uses the CLI's own sign-in");
    }
  });

  test("never a memory-pipeline model or the shadow-call target: both run unattended", () => {
    const memory = (phase: string) => config({ memoryModels: { [phase]: { model: "antigravity-acp/gemini-3.8-flash" } } });
    for (const phase of ["extract", "consolidation"]) {
      expect(messages(validateConfigCandidate(memory(phase)))).toContain("cannot run Codex memory");
    }
    expect(messages(validateConfigCandidate(config({ shadowCallIntercept: { enabled: true, model: "antigravity-acp/gemini-3.8-flash" } })))).toContain("cannot be the shadow-call target");
    expect(validateConfigCandidate(config({ memoryModels: { extract: { model: "google/gemini-3.8-flash" } }, shadowCallIntercept: { enabled: true, model: "google/gemini-3.8-flash" } })).ok).toBe(true);
  });

  test("allows ACP in subagent fallback through a prefix, alias, or combo while keeping default-provider resolution intact", () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ subagentModelFallback: ["antigravity-acp/gemini-3.8-flash"] }, {}],
      [{ subagentModelFallback: ["agy/gemini-3.8-flash"] }, { "antigravity-acp": { ...acp, alias: "agy" } }],
      [{ subagentModelFallbackByModel: { "gpt-6-sol": ["flash-acp"] } }, { "antigravity-acp": { ...acp, modelAliases: { "gemini-3.8-flash": "flash-acp" } } }],
      [{ subagentModelFallback: ["combo/via-acp"], combos: { "via-acp": { targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] } } }, {}],
    ];
    for (const [extra, providers] of cases) {
      expect(messages(validateConfigCandidate(config(extra, providers)))).toContain("cannot be a subagent fallback");
      expect(validateConfigCandidate(config({ ...extra, agyDelegation: { enabled: true } }, providers)).ok).toBe(true);
    }
    // Unattended memory stays refused for a bare id both providers list.
    expect(agyAcpConfigIssues(config({ memoryModels: { extract: { model: "gemini-3.8-flash" } } }) as never)).toHaveLength(1);
    expect(agyAcpConfigIssues(config({ subagentModelFallback: ["gemini-3.8-flash"] }) as never)).toHaveLength(1);
    // An unplaceable id falls to the default provider.
    expect([...selectorCandidateProviders(config({ defaultProvider: "antigravity-acp" }) as never, "mystery-model")]).toEqual(["antigravity-acp"]);
  });

  test("requires opt-in for ACP managed subagent defaults while refusing auto compaction and allowing manual compaction", () => {
    const model = "antigravity-acp/gemini-3.8-flash";
    expect(messages(validateConfigCandidate(config({ injectionModel: model, syncCodexSubagentDefaults: true })))).toContain("managed subagent default");
    expect(validateConfigCandidate(config({ injectionModel: model, syncCodexSubagentDefaults: true, agyDelegation: { enabled: true } })).ok).toBe(true);
    expect(validateConfigCandidate(config({ injectionModel: model, syncCodexSubagentDefaults: false })).ok).toBe(true);
    expect(validateConfigCandidate(config({ injectionModel: "google/gemini-4-argon", syncCodexSubagentDefaults: true })).ok).toBe(true);
    expect(messages(validateConfigCandidate(config({ compactionRouting: { model, triggers: ["manual", "auto"] } })))).toContain("compactionRouting.model");
    expect(validateConfigCandidate(config({ compactionRouting: { model, triggers: ["manual"] } })).ok).toBe(true);
    expect(validateConfigCandidate(config({ compactionRouting: { model: "google/gemini-4-argon", triggers: ["auto"] } })).ok).toBe(true);
  });

  test("load preserves ACP subagent defaults and repairs auto compaction triggers", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-unattended-targets-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const codexHome = installIsolatedCodexHome("ocx-agy-acp-unattended-codex-");
    process.env.OPENCODEX_HOME = home;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const model = "antigravity-acp/gemini-3.8-flash";
      const raw = config({
        injectionModel: model, injectionEffort: "high", syncCodexSubagentDefaults: true,
        agyDelegation: { enabled: true },
        compactionRouting: { model, triggers: ["auto", "manual"], reasoningEffort: "medium" },
      });
      const original = JSON.stringify(raw);
      writeFileSync(getConfigPath(), original);
      const loaded = loadConfig();
      expect(loaded.syncCodexSubagentDefaults).toBe(true);
      expect(loaded.injectionModel).toBe(model);
      expect(loaded.injectionEffort).toBe("high");
      expect(loaded.compactionRouting).toEqual({ model, triggers: ["manual"], reasoningEffort: "medium" });
      expect(JSON.stringify(warn.mock.calls)).toContain("compactionRouting.model");
      expect(readFileSync(getConfigPath(), "utf8")).toBe(original);
      raw.compactionRouting!.triggers = ["auto"];
      writeFileSync(getConfigPath(), JSON.stringify(raw));
      expect(readConfigDiagnostics().config.compactionRouting).toBeUndefined();
      raw.agyDelegation = { enabled: false };
      raw.compactionRouting!.triggers = ["auto", "manual"];
      const withoutDelegation = JSON.stringify(raw);
      writeFileSync(getConfigPath(), withoutDelegation);
      const repaired = loadConfig();
      expect(repaired.syncCodexSubagentDefaults).toBe(false);
      expect(repaired.injectionModel).toBe(model);
      expect(repaired.injectionEffort).toBe("high");
      expect(repaired.compactionRouting).toEqual({ model, triggers: ["manual"], reasoningEffort: "medium" });
      expect(JSON.stringify(warn.mock.calls)).toContain("injectionModel");
      expect(readFileSync(getConfigPath(), "utf8")).toBe(withoutDelegation);
    } finally {
      warn.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      codexHome.restore();
      await removeTreeAfterBackgroundWork(home);
    }
  });

  test("checks a physical combo provider when combo dispatch is inactive", () => {
    const selector = "combo/gemini-3.8-flash";
    const raw = config({ memoryModels: { extract: { model: selector } } }, { combo: { ...acp } });
    expect(previewRouteModel(raw, selector).providerName).toBe("combo");
    expect(messages(validateConfigCandidate(raw))).toContain("memoryModels.extract.model");
  });

  test("a catalog-only native ID does not hide the ACP default route", () => {
    const model = "gemini-9-extra";
    const raw = config({
      defaultProvider: "antigravity-acp",
      customModels: [{ provider: "google", modelId: model }],
      memoryModels: { extract: { model } },
    });
    expect(previewRouteModel(raw, model).providerName).toBe("antigravity-acp");
    expect(messages(validateConfigCandidate(raw))).toContain("memoryModels.extract.model");
    raw.providers.google!.models = [...google.models, model];
    expect(previewRouteModel(raw, model).providerName).toBe("google");
    expect(validateConfigCandidate(raw).ok).toBe(true);
  });

  test("structural validation shares static metadata with the registry without loading runtime state", () => {
    const source = readFileSync(repoPath("src/config/schema/agy-acp-references.ts"), "utf8");
    expect(source.match(/^\s*import\b[^\n]*/gm)?.map(line => line.trim())).toEqual([
      'import { AGY_ACP_DEFAULT_MODEL, AGY_ACP_SEED_MODELS } from "../../providers/registry/agy-acp-models";',
      'import { aliasTemplateError, expandAliasTemplate } from "../../providers/alias-template";',
      'import { codexAccountNamespaceForModel } from "../../codex/account-namespace-match";',
      'import { isBareOpenAiFamilyModel } from "../../codex/control-plane-models";',
      'import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";',
      'import { effectiveModelAliases } from "../../providers/default-aliases";',
      'import { COMBO_NAMESPACE, preservesPhysicalComboProvider } from "../../combos/identifiers";',
    ]);
    const metadata = readFileSync(repoPath("src/providers/registry/agy-acp-models.ts"), "utf8");
    expect(metadata).not.toMatch(/^\s*import\s/m);
    const row = PROVIDER_REGISTRY.find(entry => entry.id === AGY_ACP_PROVIDER_ID);
    expect(row?.models).toEqual([...AGY_ACP_SEED_MODELS]);
    expect(row?.defaultModel).toBe(AGY_ACP_DEFAULT_MODEL);
    expect(AGY_ACP_SEED_MODELS).toContain("gemini-helium");
    expect(row?.models).toContain("gemini-helium");
    expect(row?.modelContextWindows?.["gemini-helium"]).toBe(1_048_576);
  });

  test("seeded ACP IDs are known for explicit routes and conservatively refused as unattended candidates", () => {
    const bare = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", restrictToLocalInteractive: true };
    const providers = { "antigravity-acp": bare, google: { ...google, models: ["gemini-3.8-flash"] } };
    const candidate = config({}, providers);
    expect(previewRouteModel(candidate, "gemini-4-argon").providerName).toBe("google");
    expect(previewRouteModel(candidate, "antigravity-acp/gemini-4-argon").providerName).toBe("antigravity-acp");
    for (const model of ["gemini-4-argon", "antigravity-acp/gemini-4-argon"]) {
      expect(messages(validateConfigCandidate(config({ memoryModels: { extract: { model } } }, providers)))).toContain("cannot run Codex memory");
    }
  });

  test("custom ACP model IDs and case-folded aliases participate in unattended validation", () => {
    const bare = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp" };
    expect(messages(validateConfigCandidate(config({ memoryModels: { extract: { model: "gemini-9-custom" } } }, { "my-agy": { ...bare, defaultModel: "gemini-9-custom" } })))).toContain("cannot run Codex memory");
    expect(messages(validateConfigCandidate(config({ subagentModelFallback: ["gemini-9-custom"] }, { "my-agy": { ...bare, defaultModel: "gemini-9-custom" } })))).toContain("cannot be a subagent fallback");
    expect(messages(validateConfigCandidate(config({
      memoryModels: { extract: { model: "gemini-9-extra" } },
      customModels: [{ provider: "antigravity-acp", modelId: "gemini-9-extra" }],
    })))).toContain("cannot run Codex memory");
    expect(messages(validateConfigCandidate(config({ subagentModelFallback: ["gemini-9-extra"], customModels: [{ provider: "antigravity-acp", modelId: "gemini-9-extra" }] })))).toContain("cannot be a subagent fallback");
    expect(messages(validateConfigCandidate(config({ customModels: [{ provider: "antigravity-acp", modelId: "gpt-x" }] })))).toContain("Gemini and Claude models only");
    // Provider and model aliases are matched case-insensitively by the router.
    expect(messages(validateConfigCandidate(config({ memoryModels: { extract: { model: "AGY/gemini-3.8-flash" } } }, { "antigravity-acp": { ...acp, alias: "agy" } })))).toContain("cannot run Codex memory");
    expect(messages(validateConfigCandidate(config({ memoryModels: { extract: { model: "Flash-ACP" } } }, { "antigravity-acp": { ...acp, modelAliases: { "gemini-3.8-flash": "flash-acp" } } })))).toContain("cannot run Codex memory");
    // A model only google lists, with the seeded canonical row present, stays allowed.
    expect(validateConfigCandidate(config({ memoryModels: { extract: { model: "gemini-9-google-only" } } }, { google: { ...google, models: ["gemini-9-google-only"] } })).ok).toBe(true);
    expect(messages(validateConfigCandidate(config({ subagentModelFallback: ["AGY/gemini-3.8-flash"] }, { "antigravity-acp": { ...acp, alias: "agy" } })))).toContain("cannot be a subagent fallback");
    expect(messages(validateConfigCandidate(config({ subagentModelFallback: ["Flash-ACP"] }, { "antigravity-acp": { ...acp, modelAliases: { "gemini-3.8-flash": "flash-acp" } } })))).toContain("cannot be a subagent fallback");
    expect(validateConfigCandidate(config({ subagentModelFallback: ["gemini-9-google-only"] }, { google: { ...google, models: ["gemini-9-google-only"] } })).ok).toBe(true);
  });

  test("the provider catalog advertises the runtime ACP CLI minimum", () => {
    const row = PROVIDER_REGISTRY.find(entry => entry.id === AGY_ACP_PROVIDER_ID);
    expect(row?.note).toContain(AGY_ACP_MIN_VERSION.join(".") + " or newer");
  });
});

describe("antigravity-acp managed routing with unrestricted raw ACP", () => {
  const selector = "antigravity-acp/gemini-3.8-flash";
  const { restrictToLocalInteractive: _optOut, ...open } = acp;
  const everywhere = {
    combos: {
      mix: { targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }, { provider: "google", model: "gemini-4-argon" }] },
      judge: { strategy: "jev", decisionModel: selector, targets: [{ provider: "google", model: "gemini-4-argon" }] },
    },
    subagentModelFallback: [selector],
    subagentModelFallbackByModel: { "gpt-6-sol": [selector] },
    memoryModels: { extract: { model: selector }, consolidation: { model: selector } },
    compactionRouting: { model: selector, triggers: ["auto", "manual"] },
    injectionModel: selector, syncCodexSubagentDefaults: true,
    shadowCallIntercept: { enabled: true, model: selector },
  };

  test.each([["absent", open], ["false", { ...open, restrictToLocalInteractive: false }]] as const)(
    "only supported managed selectors survive a load (%s)", async (_name, row) => {
      const raw = config({ ...everywhere, agyDelegation: { enabled: true } }, { "antigravity-acp": row });
      expect(messages(validateConfigCandidate(raw))).toContain("decisionModel");
      const home = mkdtempSync(join(tmpdir(), "ocx-agy-acp-open-"));
      const previousHome = process.env.OPENCODEX_HOME;
      const codexHome = installIsolatedCodexHome("ocx-agy-acp-open-codex-");
      process.env.OPENCODEX_HOME = home;
      try {
        writeFileSync(getConfigPath(), JSON.stringify(raw));
        const loaded = loadConfig();
        expect(Object.keys(loaded.combos ?? {}).sort()).toEqual(["mix"]);
        expect(loaded.subagentModelFallback).toEqual([selector]);
        expect(loaded.memoryModels).toEqual({});
        expect(loaded.compactionRouting?.triggers).toEqual(["manual"]);
        expect(loaded.shadowCallIntercept?.enabled).toBe(false);
      } finally {
        if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previousHome;
        codexHome.restore();
        await removeTreeAfterBackgroundWork(home);
      }
    });

  test("provider field rules hold without the opt-out, and the opt-out must be a boolean", () => {
    expect(messages(validateConfigCandidate(config({}, { "antigravity-acp": { ...open, apiKey: "AIza-test" } })))).toContain("uses the CLI's own sign-in");
    expect(messages(validateConfigCandidate(config({}, { "antigravity-acp": { ...open, models: ["gpt-6-sol"] } })))).toContain("Gemini and Claude models only");
    expect(validateConfigCandidate(config({}, { "antigravity-acp": { ...open, restrictToLocalInteractive: "yes" } })).ok).toBe(false);
  });

  test("a raw ACP row setting cannot authorize managed subagent routing", () => {
    const providers = { "open-agy": { ...open, models: ["gemini-4-neon"] } };
    const fallback = { subagentModelFallback: ["open-agy/gemini-4-neon"] };
    expect(messages(validateConfigCandidate(config(fallback, providers)))).toContain("cannot be a subagent fallback");
    expect(messages(validateConfigCandidate(config({ ...fallback, agyDelegation: { enabled: true } }, providers)))).toBe("");
  });
});

describe("mistral-vibe-acp configuration (#9569)", () => {
  const vibe = { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", models: ["vibe"] };
  const mistralApi = { adapter: "openai-chat", baseUrl: "https://api.mistral.ai/v1", apiKey: "${keychain:ocx-test-mistral}", models: ["mistral-small"] };
  const vibeConfig = (extra: Record<string, unknown> = {}, providers: Record<string, unknown> = {}) => ({
    ...getDefaultConfig(),
    defaultProvider: "mistral",
    providers: { mistral: { ...mistralApi }, "mistral-vibe-acp": { ...vibe }, ...providers },
    ...extra,
  }) as unknown as OcxConfig;

  test("a keyless row beside the Mistral API row is valid; any credential or account setting is refused", () => {
    expect(validateConfigCandidate(vibeConfig()).ok).toBe(true);
    expect(validateConfigCandidate(vibeConfig({}, { "mistral-vibe-acp": { ...vibe, apiKey: "" } })).ok).toBe(true);
    for (const field of [{ apiKey: "mistral-test-key" }, { apiKeyPool: [{ id: "a", key: "k" }] }, { oauthAccountFailover: { enabled: true } }, { authMode: "oauth" }, { anthropicAccountPool: { enabled: true } }, { codexAccountMode: "pool" }]) {
      expect(vibeAcpConfigIssues(vibeConfig({}, { "mistral-vibe-acp": { ...vibe, ...field } }) as never).map(issue => issue.message).join("\n")).toContain("uses Vibe's own sign-in");
    }
    expect(messages(validateConfigCandidate(vibeConfig({}, { "mistral-vibe-acp": { ...vibe, apiKey: "mistral-test-key" } })))).toContain("providers.mistral-vibe-acp.apiKey");
    expect(messages(validateConfigCandidate(vibeConfig({}, { "my-vibe": { ...vibe, apiKey: "mistral-test-key" } })))).toContain("uses Vibe's own sign-in");
  });

  test("Vibe delegation accepts combo and unattended targets by default and retains them on load", () => {
    const model = "mistral-vibe-acp/vibe";
    const raw = vibeConfig({
      combos: { pair: { targets: [{ provider: "mistral-vibe-acp", model: "vibe" }, { provider: "mistral", model: "mistral-small" }] } },
      subagentModelFallback: [model],
    });
    expect(validateConfigCandidate(raw).ok).toBe(true);
    expect(localAcpProvidersUnattendedTargetIssues(raw as never)).toEqual([]);
    sanitizeAgyAcpForLoad(raw);
    expect(raw).toMatchObject({ subagentModelFallback: [model] });
  });

  const restrictedVibe = (extra: Record<string, unknown>) =>
    vibeConfig(extra, { "mistral-vibe-acp": { ...vibe, restrictToLocalInteractive: true } });

  describe("with the Vibe provider opt-out", () => {
    test("never a combo target or a combo decision model, so a combo cannot move a Vibe turn to the API", () => {
      const pair = validateConfigCandidate(restrictedVibe({ combos: { pair: { targets: [
        { provider: "mistral-vibe-acp", model: "vibe" }, { provider: "mistral", model: "mistral-small" },
      ] } } }));
      expect(messages(pair)).toContain("The Mistral Vibe (ACP) provider cannot be a combo target");
      const judge = validateConfigCandidate(restrictedVibe({ combos: { judge: { strategy: "jev", decisionModel: "mistral-vibe-acp/vibe", targets: [{ provider: "mistral", model: "mistral-small" }] } } }));
      expect(messages(judge)).toContain("The Mistral Vibe (ACP) provider cannot decide for a combo");
      expect(validateConfigCandidate(restrictedVibe({ combos: { api: { targets: [{ provider: "mistral", model: "mistral-small" }] } } })).ok).toBe(true);
    });

    test("never an unattended target: subagent fallback, subagent default, auto compaction, memory or shadow calls", () => {
      const model = "mistral-vibe-acp/vibe";
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ subagentModelFallback: [model] }, "cannot be a subagent fallback"],
        [{ injectionModel: model, syncCodexSubagentDefaults: true }, "cannot be the managed subagent default"],
        [{ compactionRouting: { model, triggers: ["auto"] } }, "cannot run automatic compaction"],
        [{ memoryModels: { extract: { model } } }, "cannot run Codex memory turns"],
        [{ shadowCallIntercept: { enabled: true, model } }, "cannot be the shadow-call target"],
      ];
      for (const [extra, text] of cases) expect(messages(validateConfigCandidate(restrictedVibe(extra)))).toContain("The Mistral Vibe (ACP) provider " + text);
      expect(validateConfigCandidate(restrictedVibe({ compactionRouting: { model, triggers: ["manual"] } })).ok).toBe(true);
      expect(localAcpProvidersUnattendedTargetIssues(restrictedVibe({ subagentModelFallback: [model] }) as never)).toHaveLength(1);
    });

    test("disk loads drop a saved key and an unattended Vibe target with a warning instead of using them", async () => {
      const home = mkdtempSync(join(tmpdir(), "ocx-vibe-acp-repair-"));
      const previousHome = process.env.OPENCODEX_HOME;
      const codexHome = installIsolatedCodexHome("ocx-vibe-acp-repair-codex-");
      process.env.OPENCODEX_HOME = home;
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const raw = vibeConfig({ subagentModelFallback: ["mistral/mistral-small", "mistral-vibe-acp/vibe"] }, { "mistral-vibe-acp": { ...vibe, restrictToLocalInteractive: true, apiKey: "mistral-test-key" } });
        writeFileSync(getConfigPath(), JSON.stringify(raw));
        const loaded = loadConfig();
        expect(loaded.providers["mistral-vibe-acp"]?.apiKey).toBeUndefined();
        expect(loaded.providers.mistral?.apiKey).toBe(mistralApi.apiKey);
        expect(loaded.subagentModelFallback).toEqual(["mistral/mistral-small"]);
        expect(JSON.stringify(warn.mock.calls)).toContain("providers.mistral-vibe-acp.apiKey");
        expect(JSON.stringify(warn.mock.calls)).not.toContain("mistral-test-key");
      } finally {
        warn.mockRestore();
        if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previousHome;
        codexHome.restore();
        await removeTreeAfterBackgroundWork(home);
      }
    });
  });

  test("no key login: the row is outside the key-login map and a key is never validated against any URL", async () => {
    expect(Object.keys(deriveKeyLoginMap())).not.toContain("mistral-vibe-acp");
    expect(Object.keys(deriveKeyLoginMap())).toContain("mistral");
    const entry = PROVIDER_REGISTRY.find(row => row.id === "mistral-vibe-acp")!;
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      expect(await validateApiKey("mistral-vibe-acp", { ...entry, dashboardUrl: entry.dashboardUrl! } as never, "mistral-test-key")).toBe(false);
      expect(await validateApiKey("renamed", { ...entry, adapter: "vibe-acp" } as never, "mistral-test-key")).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

test("policy selectors use candidates instead of the default provider", () => {
  const routingProfiles = { route: { alias: "route-alias", candidates: [{ provider: "antigravity-acp" }] } };
  for (const selector of ["policy/route", "route-alias"]) {
    expect([...selectorCandidateProviders({ routingProfiles, defaultProvider: "google" }, selector)]).toEqual(["antigravity-acp"]);
  }
});

test("local ACP combo target restrictions resolve provider aliases", () => {
  const config = {
    providers: { agy: { adapter: "agy-acp", alias: "ACP" } },
    routingProfiles: { routed: { alias: "route-alias", candidates: [{ provider: "ACP" }] } },
    combos: { restricted: { decisionModel: "route-alias", targets: [{ provider: "ACP", model: "gemini-3.8-flash" }] } },
  };
  expect(agyAcpConfigIssues(config).some(issue => issue.path.join(".") === "combos.restricted.decisionModel")).toBe(true);
  expect(localAcpComboIssues(config, new Set(["agy"]), "ACP").some(issue =>
    issue.path.join(".") === "combos.restricted.targets.0.provider")).toBe(true);
});
