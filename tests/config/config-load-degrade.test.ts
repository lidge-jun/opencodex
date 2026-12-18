import { resolveProtocolSettings } from "../../src/protocols/settings";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getConfigPath,
  getDefaultConfig,
  loadConfig,
  readConfigDiagnostics,
  saveConfig,
  validateConfigCandidate,
} from "../../src/config";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { mergeModelCapabilities, modelCapabilitiesConfigError } from "../../src/config/provider-validation";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-display-names-config-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function candidate(modelDisplayNames: unknown) {
  const defaults = getDefaultConfig();
  return {
    ...defaults,
    defaultProvider: "xai",
    providers: {
      xai: {
        adapter: "openai-responses",
        baseUrl: "https://api.x.ai/v1",
        note: "keep me",
        modelDisplayNames,
      },
    },
  };
}

test("invalid provider cache affinity degrades on load but is rejected on write", () => {
  const raw = { ...candidate(undefined), providers: { xai: { ...candidate(undefined).providers.xai, apiKey: "fixture-key", apiKeyPool: [{ id: "one", key: "fixture-key" }, { id: "two", key: "other-key" }], cacheAffinity: "bogus" } } };
  expect(validateConfigCandidate(raw).ok).toBe(false);
  writeFileSync(getConfigPath(), JSON.stringify(raw));
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.providers.xai.apiKey).toBe("fixture-key");
    expect(loaded.providers.xai.apiKeyPool?.map(entry => entry.key)).toEqual(["fixture-key", "other-key"]);
    expect(loaded.providers.xai.cacheAffinity).toBeUndefined();
    expect(warning.mock.calls.flat().join(" ")).toContain('providers."xai".cacheAffinity');
  } finally { warning.mockRestore(); }
});

test("config set rejects invalid cache affinity without changing the provider", () => {
  const raw = { ...candidate(undefined), providers: { xai: { ...candidate(undefined).providers.xai, apiKey: "fixture-key" } } };
  writeFileSync(getConfigPath(), JSON.stringify(raw));
  const before = readFileSync(getConfigPath(), "utf8");
  const result = Bun.spawnSync([process.execPath, "run", "src/cli/index.ts", "config", "set", "providers.xai.cacheAffinity", "bogus"], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("cacheAffinity");
  expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
});

test("a bad Daybreak pin warns on load and leaves other providers and the saved file intact", () => {
  const existing = candidate(undefined);
  const badPin = "unpublishable-fixture-value";
  const raw = { ...existing, providers: {
    ...existing.providers,
    openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", codexDaybreakModel: badPin },
    xai: { ...existing.providers.xai, codexDaybreakModel: "gpt-6-sol", apiKey: "private-fixture-key" },
  } };
  expect(validateConfigCandidate(raw).ok).toBe(false);
  const saved = JSON.stringify(raw);
  writeFileSync(getConfigPath(), saved);
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = loadConfig();
    expect(config.defaultProvider).toBe("xai");
    expect(config.providers.xai?.apiKey).toBe("private-fixture-key");
    expect(config.providers.openai?.codexDaybreakModel).toBeUndefined();
    expect(config.providers.xai?.codexDaybreakModel).toBeUndefined();
    const diag = readConfigDiagnostics();
    expect(diag.source).toBe("file");
    expect(diag.warnings?.join(" ")).toContain("Daybreak will use Automatic");
    expect(diag.warnings?.join(" ")).toContain("outside the canonical Codex login provider");
    expect(warning.mock.calls.flat().join(" ")).not.toContain(badPin);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(saved);
  } finally { warning.mockRestore(); }
});

function writeCandidate(modelDisplayNames: unknown, provider = "xai"): void {
  const config = candidate(modelDisplayNames);
  config.defaultProvider = provider;
  config.providers = {
    [provider]: {
      ...config.providers.xai,
      modelDisplayNames,
    },
  };
  writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
}

function writeAutoReviewConfig(autoReviewModel: unknown, autoReviewModelOverrides: unknown): void {
  const defaults = getDefaultConfig();
  writeFileSync(getConfigPath(), JSON.stringify({
    ...defaults,
    defaultProvider: "xai",
    providers: {
      xai: {
        adapter: "openai-responses",
        baseUrl: "https://api.x.ai/v1",
        note: "keep me",
        autoReviewModel,
        autoReviewModelOverrides,
      },
    },
  }), "utf8");
}

test("config validation accepts only safe provider model display names", () => {
  const valid = validateConfigCandidate(candidate({
    "grok-4.6": "Grok 4.6",
    "models/grok-vision": "Grok Vision",
  }));
  expect(valid.ok).toBe(true);

  const invalid = validateConfigCandidate(candidate({ "grok-4.6": "Grok/4.6" }));
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.error).toContain("modelDisplayNames");
});

test.each(["startIdleWindows", "creditsLast"] as const)("config validation accepts optional codexPool.%s", key => {
  const defaults = getDefaultConfig();
  const enabled = validateConfigCandidate({
    ...defaults,
    codexPool: { [key]: true },
  });
  expect(enabled).toMatchObject({
    ok: true,
    config: { codexPool: { [key]: true } },
  });

  const invalid = validateConfigCandidate({
    ...defaults,
    codexPool: { [key]: "true" },
  });
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.error).toContain(`codexPool.${key}`);
});

test("Ultra Fast account lists salvage intent and report changes without values", () => {
  const cases: Array<[unknown, string[] | undefined, boolean, boolean]> = [
    [undefined, undefined, false, true], [[], [], false, true], [["pool-b"], ["pool-b"], false, true],
    [null, [], true, false], ["   ", [], true, false], [["   "], [], true, false],
    [[1, {}], [], true, false], [42, [], true, false], [{}, [], true, false],
    [" pool-b ", ["pool-b"], true, false], [[" pool-b ", "pool-b", 1, ""], ["pool-b"], true, false],
    [["pool-b", "pool-b"], ["pool-b"], true, true],
  ];
  for (const [value, expected, warning, valid] of cases) {
    const raw = { ...candidate(undefined), ultraFastAccountIds: value };
    writeFileSync(getConfigPath(), JSON.stringify(raw));
    expect(loadConfig().ultraFastAccountIds).toEqual(expected);
    for (const routingProfiles of [undefined, { bad: { candidates: [] } }]) {
      writeFileSync(getConfigPath(), JSON.stringify({ ...raw, routingProfiles }));
      const diagnostics = readConfigDiagnostics({ passive: true });
      expect(diagnostics.source).toBe(routingProfiles ? "fallback" : "file");
      expect(diagnostics.config.ultraFastAccountIds).toEqual(expected);
      const warnings = diagnostics.warnings?.filter(w => w.startsWith("ultraFastAccountIds")) ?? [];
      expect(warnings.length > 0).toBe(warning);
      expect(warnings.join(" ")).not.toContain("pool-b");
    }
    expect(validateConfigCandidate(raw).ok).toBe(valid);
  }
});

test("config set refuses a malformed Ultra Fast account list before saving", () => {
  const bytes = JSON.stringify({ ...candidate(undefined), ultraFastAccountIds: ["pool-b"] });
  writeFileSync(getConfigPath(), bytes);
  const result = Bun.spawnSync([
    process.execPath, "run", "src/cli/index.ts", "config", "set", "ultraFastAccountIds", '["pool-b",""]',
  ], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("ultraFastAccountIds");
  expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
});

test("load keeps a provider and valid labels when one hand edited label is invalid", () => {
  writeCandidate({
    "grok-4.6": "  Grok 4.6  ",
    "future-model": "Future Model",
    unsafe: "Bad/Name",
  });

  const loaded = loadConfig();

  expect(loaded.providers.xai).toMatchObject({
    note: "keep me",
    modelDisplayNames: {
      "grok-4.6": "Grok 4.6",
      "future-model": "Future Model",
    },
  });
  expect(loaded.providers.xai.modelDisplayNames).not.toHaveProperty("unsafe");
});

test("load and save preserve a prototype shaped model id as data", () => {
  writeCandidate(JSON.parse('{"__proto__":"Prototype Model"}'));

  const loaded = loadConfig();

  expect(Object.hasOwn(loaded.providers.xai.modelDisplayNames ?? {}, "__proto__")).toBe(true);
  expect(loaded.providers.xai.modelDisplayNames?.["__proto__"]).toBe("Prototype Model");

  saveConfig(loaded);
  const reloaded = loadConfig();

  expect(Object.hasOwn(reloaded.providers.xai.modelDisplayNames ?? {}, "__proto__")).toBe(true);
  expect(reloaded.providers.xai.modelDisplayNames?.["__proto__"]).toBe("Prototype Model");
});

test("load drops only a malformed display name map", () => {
  writeCandidate("not-an-object");

  const loaded = loadConfig();

  expect(loaded.providers.xai).toMatchObject({ note: "keep me" });
  expect(loaded.providers.xai.modelDisplayNames).toBeUndefined();
});

test("load warnings never reveal display values or secret shaped provider names", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const displaySecret = ["sk", "secret", "display", "value"].join("-");
    const providerSecret = ["sk", "secret", "provider", "name"].join("-");
    writeCandidate({ model: `${displaySecret}/unsafe` }, providerSecret);

    const loaded = loadConfig();

    expect(loaded.providers[providerSecret]).toBeDefined();
    const output = warn.mock.calls.map(call => call.join(" ")).join("\n");
    expect(output).not.toContain(displaySecret);
    expect(output).not.toContain(providerSecret);
    expect(output).toContain("[REDACTED]");
  } finally {
    warn.mockRestore();
  }
});


test("load ignores malformed auto-review selectors without dropping the provider", () => {
  writeAutoReviewConfig("bad selector", { model: "bad selector" });

  const loaded = loadConfig();

  expect(loaded.providers.xai).toMatchObject({ note: "keep me" });
  expect(loaded.providers.xai.autoReviewModel).toBeUndefined();
  expect(loaded.providers.xai.autoReviewModelOverrides).toBeUndefined();
});

test("load preserves valid auto-review selectors and trims boundary whitespace", () => {
  writeAutoReviewConfig("  openai/gpt-test  ", { "glm-5.2": " gpt-test " });

  const loaded = loadConfig();

  expect(loaded.providers.xai.autoReviewModel).toBe("openai/gpt-test");
  expect(loaded.providers.xai.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test" });
});

test("load drops a malformed global auto-review override and keeps a valid one", () => {
  const defaults = getDefaultConfig();
  const write = (autoReviewOverride: unknown) => writeFileSync(getConfigPath(), JSON.stringify({
    ...defaults,
    defaultProvider: "xai",
    providers: { xai: { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", note: "keep me" } },
    autoReviewOverride,
  }), "utf8");

  write({ enabled: "yes", model: "bad selector" });
  const dropped = loadConfig();
  expect(dropped.autoReviewOverride).toBeUndefined();
  expect(dropped.providers.xai.note).toBe("keep me");

  write({ enabled: true, model: "9router/ocg-muse-spark-1.3-contributor" });
  expect(loadConfig().autoReviewOverride).toEqual({ enabled: true, model: "9router/ocg-muse-spark-1.3-contributor" });
});

test("Fast rows default on for fresh and omitted config; explicit false and malformed values disable", () => {
  expect(getDefaultConfig().fastRows).toBe(true);
  for (const [value, expected] of [[undefined, true], [true, true], [false, false], ["invalid", false]] as const) {
    const config = { ...candidate({}), fastRows: value };
    writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
    const loaded = loadConfig();
    expect(loaded.fastRows).toBe(expected);
    expect(loaded.providers.xai.note).toBe("keep me");
  }
});


test("model capability writes stay strict while load preserves independent restrictions", () => {
  const raw = { ...candidate(undefined), providers: { xai: {
    ...candidate(undefined).providers.xai,
    apiKey: "fixture-key", modelCapabilities: {
      ModelA: { inputModalities: ["text"] },
      modela: { contextTier: "long_context" },
      broken: { inputModalities: "image", contextTier: "typo", supportsReasoning: true, supportsThinkingToggle: "true", supportsReasoningEffort: false, defaultThinkingEnabled: false },
    },
  } } };
  expect(validateConfigCandidate(raw).ok).toBe(false);
  writeFileSync(getConfigPath(), JSON.stringify(raw), "utf8");
  const loaded = loadConfig();
  expect(loaded.providers.xai.modelCapabilities).toEqual({
    ModelA: { inputModalities: ["text"] }, modela: { contextTier: "long_context" },
    broken: { inputModalities: ["text"], supportsReasoning: true, supportsReasoningEffort: false, defaultThinkingEnabled: false },
  });
  expect(loaded.providers.xai.apiKey).toBe("fixture-key");
  expect(validateConfigCandidate(loaded).ok).toBe(true);
});

test("model capabilities round-trip all explicit axes without expanding inference", () => {
  const raw = { ...candidate(undefined), providers: { xai: {
    ...candidate(undefined).providers.xai,
    modelCapabilities: { ModelA: {
      inputModalities: ["text", "image"], contextTier: "long_context", video: { processing: "agentic" },
      supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: false, defaultThinkingEnabled: false,
      responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: true,
    } },
  } } };
  const validated = validateConfigCandidate(raw);
  expect(validated.ok).toBe(true);
  if (!validated.ok) return;
  saveConfig(validated.config);
  expect(loadConfig().providers.xai.modelCapabilities).toEqual(raw.providers.xai.modelCapabilities);
  expect(loadConfig().providers.xai.modelContextWindows).toBeUndefined();
});

test("reasoning capability patches preserve false and independently delete or validate axes", () => {
  const original = { ModelA: { supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: false, defaultThinkingEnabled: true } };
  const patch = { ModelA: { supportsThinkingToggle: false, defaultThinkingEnabled: null } };
  expect(modelCapabilitiesConfigError(patch, true)).toBeNull();
  expect(mergeModelCapabilities(original, patch)).toEqual({ ModelA: {
    supportsReasoning: true, supportsThinkingToggle: false, supportsReasoningEffort: false,
  } });
  expect(original.ModelA.defaultThinkingEnabled).toBe(true);
  for (const field of ["supportsReasoning", "supportsThinkingToggle", "supportsReasoningEffort", "defaultThinkingEnabled"]) {
    expect(modelCapabilitiesConfigError({ ModelA: { [field]: "false" } })).not.toBeNull();
    expect(modelCapabilitiesConfigError({ ModelA: { [field]: false } })).toBeNull();
    expect(modelCapabilitiesConfigError({ ModelA: { [field]: null } })).not.toBeNull();
  }
});

test.each([
  { enabled: "true" },
  { enabled: true, port: 70000 },
  "secret-shaped-malformed-listener-value",
])("malformed optional listeners warn without discarding unrelated settings: %j", listener => {
  const config = { ...candidate(undefined),
    apiKeys: [{ id: "preserved", name: "preserved", key: "fixture-key", createdAt: "2026-01-01" }],
    unauthenticatedLoopbackListener: listener,
    hub: { managementIngress: listener },
  };
  const bytes = JSON.stringify(config);
  writeFileSync(getConfigPath(), bytes);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.providers.xai.note).toBe("keep me");
    expect(loaded.apiKeys?.[0]?.id).toBe("preserved");
    expect(loaded.unauthenticatedLoopbackListener).toBeUndefined();
    expect(loaded.hub?.managementIngress).toBeUndefined();
    const messages = warn.mock.calls.flat().join("\n");
    expect(messages).toContain("unauthenticatedLoopbackListener ignored");
    expect(messages).toContain("hub.managementIngress ignored");
    expect(messages).not.toContain("secret-shaped-malformed-listener-value");
    const diagnostics = readConfigDiagnostics();
    expect(diagnostics.warnings?.join("\n")).toContain("unauthenticatedLoopbackListener ignored");
    expect(diagnostics.warnings?.join("\n")).toContain("hub.managementIngress ignored");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
  } finally { warn.mockRestore(); }
});

test.each([undefined, { enabled: false }])("absent or disabled listeners do not produce degradation warnings: %j", listener => {
  writeFileSync(getConfigPath(), JSON.stringify({ ...candidate(undefined),
    unauthenticatedLoopbackListener: listener, hub: { managementIngress: listener },
  }));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    loadConfig();
    const messages = warn.mock.calls.flat().join("\n");
    expect(messages).not.toContain("Listener ignored");
    expect(messages).not.toContain("managementIngress ignored");
  } finally { warn.mockRestore(); }
});

test("salvaged diagnostics retain listener warnings alongside the routing error", () => {
  const bytes = JSON.stringify({ ...candidate(undefined),
    routingProfiles: { bad: { candidates: [] } },
    unauthenticatedLoopbackListener: { enabled: "true" },
    hub: { managementIngress: { enabled: true, port: 70000 } },
  });
  writeFileSync(getConfigPath(), bytes);
  const diagnostics = readConfigDiagnostics();
  expect(diagnostics.source).toBe("fallback");
  expect(diagnostics.error).toContain("routingProfiles");
  expect(diagnostics.config.providers.xai.note).toBe("keep me");
  expect(diagnostics.warnings?.join("\n")).toContain("unauthenticatedLoopbackListener ignored");
  expect(diagnostics.warnings?.join("\n")).toContain("hub.managementIngress ignored");
  expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
});


test("valid ingress is not blamed when a malformed hub sibling disables the hub block", () => {
  const bytes = JSON.stringify({ ...candidate(undefined), hub: {
    dataPublicOrigin: "not-an-origin", managementIngress: { enabled: true, port: 12345 },
  } });
  writeFileSync(getConfigPath(), bytes);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.hub).toBeUndefined();
    expect(loaded.providers.xai.note).toBe("keep me");
    const messages = warn.mock.calls.flat().join("\n");
    expect(messages).toContain("hub.dataPublicOrigin");
    expect(messages).not.toContain("hub.managementIngress ignored");
    const diagnostics = readConfigDiagnostics();
    expect(diagnostics.warnings?.join("\n")).toContain("hub.dataPublicOrigin");
    expect(diagnostics.warnings?.join("\n")).not.toContain("hub.managementIngress ignored");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
  } finally { warn.mockRestore(); }});

const DESKTOP_PROFILE = {
  version: 1,
  assignments: {
    "opencode-go/deepseek-flash": { family: "opus", alias: "claude-opus-4-8-20260731" },
  },
  defaults: { opus: "opencode-go/deepseek-flash", fable: null, sonnet: null, haiku: null },
};

function writeClaudeDesktopConfig(desktopProfile: unknown): string {
  const bytes = JSON.stringify({
    ...candidate(undefined),
    claudeCode: { enabled: true, authMode: "proxy", desktopProfile },
  });
  writeFileSync(getConfigPath(), bytes);
  return bytes;
}

test("null desktopProfile applied markers do not replace the operator config (#4430)", () => {
  const bytes = writeClaudeDesktopConfig({
    ...DESKTOP_PROFILE,
    appliedFingerprint: null,
    appliedAt: null,
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.providers.xai.note).toBe("keep me");
    expect(loaded.claudeCode?.desktopProfile).toMatchObject(DESKTOP_PROFILE);
    expect(loaded.claudeCode?.desktopProfile).not.toHaveProperty("appliedFingerprint");
    expect(loaded.claudeCode?.desktopProfile).not.toHaveProperty("appliedAt");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
    expect(error.mock.calls.join("\n")).not.toContain("Using default config");
  } finally { error.mockRestore(); }
});

test("an invalid desktopProfile is dropped without resetting providers (#4430)", () => {
  const bytes = writeClaudeDesktopConfig({ ...DESKTOP_PROFILE, version: 2 });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.providers.xai.note).toBe("keep me");
    expect(loaded.claudeCode?.desktopProfile).toBeUndefined();
    expect(loaded.claudeCode?.enabled).toBe(true);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
    expect(error.mock.calls.join("\n")).toContain("claudeCode.desktopProfile");
    expect(error.mock.calls.join("\n")).toContain("preserved");
    expect(error.mock.calls.join("\n")).not.toContain("Using default config");
  } finally { error.mockRestore(); }
});

function writePoolConfig(credentialGroups: unknown): string {
  const bytes = JSON.stringify({
    ...candidate(undefined),
    pool: { kernel: true, cacheAffinity: false, credentialGroups },
  });
  writeFileSync(getConfigPath(), bytes);
  return bytes;
}

test("a malformed credentialGroups entry costs the list, not the rest of pool (#4546)", () => {
  const bytes = writePoolConfig([
    { id: "team", credentials: ["openai:key-a"] },
    { id: "", credentials: [] },
  ]);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const loaded = loadConfig();
    expect(loaded.pool?.credentialGroups).toBeUndefined();
    // The two siblings are live routing settings: an outer catch used to take them both
    // because one group failed the nested object.
    expect(loaded.pool?.kernel).toBe(true);
    expect(loaded.pool?.cacheAffinity).toBe(false);
    expect(loaded.providers.xai.note).toBe("keep me");
    expect(warn.mock.calls.flat().join("\n")).toContain("pool.credentialGroups");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
  } finally { warn.mockRestore(); }
});

test("a malformed credentialGroups warning never includes operator-supplied identifiers", () => {
  const pastedCredential = ["opaque", "provider", "credential", "value"].join("-");
  const privateGroupId = ["private", "billing", "group"].join("-");
  writePoolConfig([{ id: privateGroupId, credentials: [pastedCredential] }]);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(loadConfig().pool?.credentialGroups).toBeUndefined();
    const output = warn.mock.calls.flat().join("\n");
    expect(output).toContain("provider-qualified");
    expect(output).toContain("group index 0");
    expect(output).not.toContain(pastedCredential);
    expect(output).not.toContain(privateGroupId);
  } finally { warn.mockRestore(); }
});

test("every credentialGroups issue shape keeps operator strings out of the warning", () => {
  // The provider-qualified case above only covers one message template. Duplicate ids,
  // empty groups, and members listed twice all flow through the same warning join, so
  // each must be proven identifier-free too.
  const groupId = ["sensitive", "team", "name"].join("-");
  const memberId = "anthropic:secret-credential-handle";
  writePoolConfig([
    { id: groupId, credentials: [memberId, memberId] },
    { id: groupId, credentials: [] },
  ]);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(loadConfig().pool?.credentialGroups).toBeUndefined();
    const output = warn.mock.calls.flat().join("\n");
    expect(output).toContain("pool.credentialGroups");
    expect(output).not.toContain(groupId);
    expect(output).not.toContain("secret-credential-handle");
  } finally { warn.mockRestore(); }
});

test("an ambiguous credentialGroups declaration is rejected on write, never ordered away (#4546)", () => {
  const base = candidate(undefined);
  const withGroups = (credentialGroups: unknown) => ({ ...base, pool: { kernel: true, credentialGroups } });

  const twoGroups = validateConfigCandidate(withGroups([
    { id: "left", credentials: ["openai:key-a"] },
    { id: "right", credentials: ["openai:key-a"] },
  ]));
  expect(twoGroups.ok).toBe(false);
  expect(twoGroups.ok === false && twoGroups.error).toContain("pool.credentialGroups");

  const duplicateId = validateConfigCandidate(withGroups([
    { id: "team", credentials: ["openai:key-a"] },
    { id: "team", credentials: ["openai:key-b"] },
  ]));
  expect(duplicateId.ok).toBe(false);
  expect(duplicateId.ok === false && duplicateId.error).toContain("duplicate group id");

  const bareId = validateConfigCandidate(withGroups([{ id: "team", credentials: ["key-a"] }]));
  expect(bareId.ok).toBe(false);
  expect(bareId.ok === false && bareId.error).toContain("provider-qualified");

  const empty = validateConfigCandidate(withGroups([{ id: "team", credentials: [] }]));
  expect(empty.ok).toBe(false);

  const valid = validateConfigCandidate(withGroups([
    { id: "team", credentials: ["openai:key-a", "azure:key-a"], note: "one billed org" },
  ]));
  expect(valid.ok).toBe(true);
  expect(valid.ok === true && valid.config.pool?.credentialGroups).toHaveLength(1);
});


test("malformed native pool preferences preserve providers on file load but reject candidate writes", () => {
  for (const nativeMessages of ["false", null, 0]) {
    const config = {
      ...candidate(undefined),
      providers: { xai: { ...candidate(undefined).providers.xai, apiKey: "fixture-key-preserved" } },
      anthropicAccountPool: { enabled: true, nativeMessages, stickyLimit: 3 },
    };
    writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
    const loaded = loadConfig();
    expect(loaded.providers.xai).toMatchObject({ note: "keep me", baseUrl: "https://api.x.ai/v1", apiKey: "fixture-key-preserved" });
    expect(loaded.anthropicAccountPool).toMatchObject({ enabled: true, nativeMessages: false, stickyLimit: 3 });
    expect(readConfigDiagnostics().config.providers.xai).toMatchObject({ note: "keep me" });
    const rejected = validateConfigCandidate(config);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toContain("anthropicAccountPool.nativeMessages");
  }
});

test("malformed native pool blocks preserve unrelated providers on file load", () => {
  for (const anthropicAccountPool of [null, "false", 0]) {
    const config = { ...candidate(undefined), anthropicAccountPool };
    writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
    expect(loadConfig().providers.xai).toMatchObject({ note: "keep me", baseUrl: "https://api.x.ai/v1" });
    expect(readConfigDiagnostics().config.providers.xai).toMatchObject({ note: "keep me" });
    expect(validateConfigCandidate(config).ok).toBe(false);
  }
});


test("malformed protocol containers and siblings retain disabled native policy and providers on load", () => {
  for (const protocols of [null, "on", [], { rollout: null }, { rollout: [] },
    { unrepresentable: "bad", rollout: { managedMessagesNative: false, managedMessagesNativeOAuth: true } },
    { rollout: { managedMessagesNative: false, shadowPlan: "true" } },
    { rollout: { managedMessagesNative: "true", managedMessagesNativeOAuth: true } },
    { extra: true, rollout: { managedMessagesNative: false } },
  ]) {
    const raw = { ...candidate(undefined), protocols, anthropicAccountPool: { enabled: true, stickyLimit: 4 } };
    writeFileSync(getConfigPath(), JSON.stringify(raw), "utf8");
    for (const loaded of [loadConfig(), readConfigDiagnostics().config]) {
      expect(loaded.providers.xai).toMatchObject({ note: "keep me" });
      expect(loaded.anthropicAccountPool).toMatchObject({ enabled: true, stickyLimit: 4 });
      expect(resolveProtocolSettings(loaded, "anthropic").rollout).toMatchObject({ managedMessagesNative: false, managedMessagesNativeOAuth: false });
      expect(loaded.protocols?.rollout?.managedMessagesNative).toBe(false);
    }
    expect(validateConfigCandidate(raw).ok).toBe(false);
  }
});

test("a malformed Aside profile sync policy warns once without echoing it and keeps the all-off fallback", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const raw = { ...candidate(undefined), asideProfileSync: { profiles: { "0": "secret-shaped-aside-off" } } };
    const bytes = JSON.stringify(raw);
    writeFileSync(getConfigPath(), bytes, "utf8");
    const loaded = loadConfig();
    expect(loaded.asideProfileSync).toEqual({ allProfiles: false });
    expect(loaded.providers.xai).toMatchObject({ note: "keep me" });
    const messages = warn.mock.calls.flat().join("\n");
    expect(messages.match(/asideProfileSync is invalid/g)).toHaveLength(1);
    expect(messages).toContain("ocx integration client status --client aside");
    expect(messages).not.toContain("secret-shaped-aside-off");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
    for (const invalid of [null, [], "on", { allProfiles: "yes" }, { profiles: { "01": true } }, { legacyProfileId: -1 }]) {
      warn.mockClear();
      writeFileSync(getConfigPath(), JSON.stringify({ ...candidate(undefined), asideProfileSync: invalid }), "utf8");
      expect(loadConfig().asideProfileSync).toEqual({ allProfiles: false });
      expect(warn.mock.calls.flat().join("\n").match(/asideProfileSync is invalid/g)).toHaveLength(1);
    }
    for (const valid of [undefined, { allProfiles: true }, { profiles: { "0": false } }, { allProfiles: false, futureKey: "kept" }]) {
      warn.mockClear();
      writeFileSync(getConfigPath(), JSON.stringify({ ...candidate(undefined), asideProfileSync: valid }), "utf8");
      loadConfig();
      expect(warn.mock.calls.flat().join("\n")).not.toContain("asideProfileSync");
    }
  } finally { warn.mockRestore(); }
});
