/** Fields a later build wrote survive an edit made by this one, and nothing else changes for the user. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armClaudeCodeBaseline, deleteConfigTopLevelKey, getConfigDir, getConfigPath, getDefaultConfig, loadConfig,
  mutatePersistedConfig, readConfigDiagnostics, saveConfig, saveConfigPreservingClaudeCode, validateConfigCandidate,
} from "../../src/config";
import { configFieldShape } from "../../src/config/schema/unknown-field-shapes";
import { ConfigUnknownFieldConflictError, ConfigUnreadableBlockError, type FieldShape } from "../../src/config/unknown-fields";
import { adoptPersistedDesktopCompatibility, adoptPersistedProviderIntoLiveConfig, reconcileLiveConfigFromDisk } from "../../src/config/live-reconcile";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { readClientConnectionState } from "../../src/client/state";
import { setActiveCodexAccount } from "../../src/codex/routing/active-account";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { clearKeyCooldowns } from "../../src/providers/api-key-cooldowns";
import { rotateKeyOn429 } from "../../src/providers/key-failover";
import { setActiveProviderApiKey } from "../../src/providers/api-keys";
import { reconcileUserCostOverlaysFromDisk } from "../../src/usage/user-cost-overlay-reconciler";
import { handleConfigCommand } from "../../src/cli/config-command";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Json = Record<string, any>;

// Joined at run time so the privacy scan sees no token in the source.
const SECRET = ["sk", "proj", "unknownfieldsecretvalue0123456789abcdef"].join("-");
const FUTURE = { nested: [1, "two", { three: null }], secret: SECRET, "odd key": true };
const AT = "2026-01-02T03:04:05.000Z";
const RATES = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 };

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-unknown-fields-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

/**
 * On Windows every save runs icacls several times. The two tests that save for every combination
 * of block and pattern compare documents, so they answer those calls without starting a process.
 * All other tests in this file save through the real icacls, which fails the save if it fails.
 */
function stubIcacls(): void {
  const ok = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => ok);
  setAsyncIcaclsRunnerForTests(async () => ok);
}

/** loadConfig hardens the directory in the background, and that work must not outlive the stub. */
async function restoreIcacls(): Promise<void> {
  try { await flushConfigDirHardeningForTests(); } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
  }
}

function write(document: Json): void {
  writeFileSync(getConfigPath(), JSON.stringify(document, null, 2) + "\n");
}

function disk(): Json {
  return JSON.parse(readFileSync(getConfigPath(), "utf8")) as Json;
}

/** A valid document that uses every closed object the config has. */
function everyBlock(): Json {
  return {
    ...getDefaultConfig(),
    subscriptionReserve: { enabled: false, soft: 0.5, hard: 0.7 },
    chatgptDesktop: { appServerShim: false },
    runtimeRole: "hub",
    hub: { managementPublicOrigin: "https://hub.example.test", managementIngress: { enabled: true, port: 23456 } },
    dashboardTrustedProxy: { origin: "https://dash.example.test", proxyAddresses: ["127.0.0.1"] },
    remoteGui: { allowedTailscaleUsers: ["user@example.test"] },
    privacy: { maskEmails: false },
    skills: { catalog_refresh: "per_turn" },
    metricsExport: { enabled: true },
    openaiBatch: { enabled: true },
    agyDelegation: { enabled: true, allowedWorkspaces: ["/work"], maxConcurrentTasks: 3 },
    telemetry: { decision: "declined", decidedAt: AT },
    serviceHealthRecovery: { enabled: true },
    protocols: { unrepresentable: "reject", rollout: { shadowPlan: true } },
    unauthenticatedLoopbackListener: { enabled: true, port: 23457 },
    providers: {
      ...getDefaultConfig().providers,
      custom: {
        adapter: "openai-responses", baseUrl: "https://custom.example.test/v1", apiKey: SECRET,
        accountAutoPause: { enabled: true, consecutiveFailures: 3 },
        apiKeyPool: [{ id: "k1", key: "pool-key", pauseDetails: { reason: "oauth_organization_disabled", pausedAt: 1 } }],
        modelCapabilities: { m: { inputModalities: ["text"], video: { processing: "static" } } },
        modelCapabilityProbes: { m: { probedAt: AT, inputModalities: true } },
        initialModelSelection: { version: 1, registrationId: "7f9d0c3e-3b1a-4c55-9b7e-0d3a5a1f2b3c", status: "ready" },
        requestPacing: { enabled: true, models: { m: { maxConcurrentRequests: 2 } }, keys: { minIntervalMs: 5 } },
        fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority" }, foreignCallerTiers: "verbatim" },
        modelDiscovery: { skipInvalidRows: true },
        retryOn429: { enabled: true, attempts: 2 },
        transientRetryOn5xx: { enabled: true, attempts: 2 },
        retryOnReset: { enabled: true, replacements: 1 },
        responsesItemIdRepair: { repairInvalidIds: true },
        webSearchBridge: { enabled: false },
        modelCosts: { m: { ...RATES, promptLengthPricing: { mode: "custom", thresholdTokens: 1000, comparison: "gt", rates: { ...RATES } } } },
        modelPriceReferences: { other: { provider: "openai", modelId: "gpt-5" } },
      },
      openrouter: {
        adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1",
        openRouterRouting: { only: ["a"] }, modelOpenRouterRouting: { m: { order: ["b"] } },
      },
      vercel: {
        adapter: "openai-chat", baseUrl: "https://ai-gateway.vercel.sh/v1",
        vercelGatewayRouting: { sort: "cost" }, modelVercelGatewayRouting: { m: { only: ["c"] } },
      },
    },
    compactionRouting: { model: "custom/m" },
    compactionRecovery: { enabled: false, model: "custom/m" },
    compactionProtection: { sourceModels: ["custom/m"], historyMaxTokens: 1000 },
    reasoningRetention: { enabled: true, maxTokens: 10 },
    nativeReasoningRetention: { modelSwitch: true },
    workflowBudget: { maxConcurrentChildren: 3 },
    routedCatalogDefaults: { defaultVerbosity: "low" },
    desktopCompatibility: { startOnProxyStart: false },
    memoryModels: { extract: { model: "custom/m" }, consolidation: { model: "custom/n" } },
    autoSpeed: { enabled: false },
    codexMainAccountHardLockThresholds: { short: 90, long: 95 },
    codexMainAccountHardLockFallback: { enabled: false, model: "custom/m" },
    fallback: { model: false, providers: { custom: { model: true } }, routes: { "custom/m": { provider: true } }, devices: { dev1: { localFallback: true } } },
    agentTaskRecovery: { enabled: false },
    routedReplyLabels: { enabled: true, locale: "en" },
    quotaResetNotify: { enabled: false },
    catalogAutoRefresh: { enabled: false },
    spend: { root: { maxTokens: 10 }, identity: { maxTokens: 20 }, pool: { maxTokens: 30 } },
    codexRoleTiers: { fast: ["custom/m"] },
    codexRoleCapability: { artificialAnalysis: { apiKey: "aa-key" } },
    codexAccounts: [{ id: "acct", email: "a@example.test", isMain: false, egress: { proxy: "direct" } }],
    codexAccountPauseState: { acct: { revision: "r1", details: { reason: "oauth_organization_disabled", pausedAt: 1 } } },
    codexPool: {
      poolOnly: true, excludedPlans: ["free"],
      lowQuotaProtection: { enabled: true, threshold: 5, actions: { pause: true, notify: false }, windows: { short: true, weekly: false } },
    },
    codexQuotaAutoRefresh: { acct: { weekly: true } },
    codexQuotaActivationHolds: { acct: { weekly: 5 } },
    codexModelVisibility: { mode: "exclude", routes: ["custom/m"] },
    resetCreditAutoRedeem: { enabled: false },
    pool: { kernel: false, credentialGroups: [{ id: "g1", credentials: ["custom:k1"] }] },
    apiKeys: [{
      id: "key-1", name: "ci", key: "ocx_datakey", createdAt: AT,
      pendingRotation: { id: "rot", key: "ocx_next", createdAt: AT, expiresAt: AT },
      budgets: [{ id: "b1", metric: "tokens", limit: 100, period: "day" }],
    }],
    combos: {
      duo: {
        strategy: "jev", targets: [{ provider: "custom", model: "a" }, { provider: "custom", model: "b" }],
        decisionModel: "custom/m", cooldownReprobe: { enabled: true }, decisionQuotaTiers: { limited: 60 }, sessionPin: { ttlMs: 60_000 },
      },
    },
    claudeCode: {
      desktopProfile: {
        version: 1, assignments: { "custom/m": { family: "opus", alias: "claude-opus-4-8-20260101" } },
        defaults: { opus: "custom/m", fable: null, sonnet: null, haiku: null },
      },
      desktopModelVisibility: { mode: "exclude", routes: ["custom/m"] },
      cliModelVisibility: { mode: "include", routes: ["custom/m"] },
    },
  };
}

/** Add the future field to every closed object, and report which ones by pattern. */
function plant(shape: FieldShape, value: any, pattern: string, planted: Set<string>): void {
  if (shape.kind === "array") value?.forEach((item: unknown) => plant(shape.element, item, `${pattern}[]`, planted));
  if (shape.kind === "leaf" || shape.kind === "array" || !value || typeof value !== "object") return;
  if (shape.kind === "record") {
    for (const item of Object.values(value)) plant(shape.value, item, `${pattern}.*`, planted);
    return;
  }
  for (const [key, child] of shape.fields) plant(child, value[key], `${pattern}.${key}`, planted);
  if (!shape.open) { value.futureField = structuredClone(FUTURE); planted.add(pattern); }
}

function closedPatterns(shape: FieldShape, pattern: string): string[] {
  if (shape.kind === "leaf") return [];
  if (shape.kind === "array") return closedPatterns(shape.element, `${pattern}[]`);
  if (shape.kind === "record") return closedPatterns(shape.value, `${pattern}.*`);
  return [...(shape.open ? [] : [pattern]), ...[...shape.fields].flatMap(([key, child]) => closedPatterns(child, `${pattern}.${key}`))];
}

/** Add the future field to the closed objects of one pattern only. */
function plantOne(shape: FieldShape, value: any, name: string, pattern: string): void {
  if (!value || typeof value !== "object" || shape.kind === "leaf") return;
  if (shape.kind === "array") return value.forEach((item: unknown) => plantOne(shape.element, item, `${name}[]`, pattern));
  if (shape.kind === "record") return Object.values(value).forEach(item => plantOne(shape.value, item, `${name}.*`, pattern));
  for (const [field, child] of shape.fields) plantOne(child, value[field], `${name}.${field}`, pattern);
  if (name === pattern) value.futureField = 1;
}

type BlockTarget = [key: string, shape: FieldShape, owner: (document: Json) => Json];

/** Every top-level block and every block of a provider row. */
function blockTargets(): BlockTarget[] {
  const elsewhere = ["providers", "client", "telemetry", "apiKeys", "claudeCode", "combos", "codexAccounts"];
  const provider = (configFieldShape().fields.get("providers") as any).value.fields as Map<string, FieldShape>;
  return [
    ...[...configFieldShape().fields].filter(([key]) => !elsewhere.includes(key)).map(([key, shape]): BlockTarget => [key, shape, document => document]),
    ...[...provider].map(([key, shape]): BlockTarget => [key, shape, document => document.providers.custom]),
  ];
}

/** The same value with every switch and number changed. */
function flip(value: any): any {
  if (Array.isArray(value)) return value.map(flip);
  if (value === null || typeof value !== "object") return typeof value === "boolean" ? !value : typeof value === "number" ? value + 1 : value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ["id", "version"].includes(key) ? item : flip(item)]));
}

/** Every path below the document that ends in the planted field. */
function futurePaths(value: unknown, path = ""): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "futureField" ? [`${path}:${JSON.stringify(child)}`] : futurePaths(child, `${path}/${key}`)).sort();
}

describe("round trip", () => {
  const writers: Record<string, (port: number) => void> = {
    saveConfig: port => { const config = loadConfig(); config.port = port; saveConfig(config); },
    mutatePersistedConfig: port => {
      expect(mutatePersistedConfig(config => { config.port = port; return { changed: true, value: null }; }).status).toBe("committed");
    },
    "live save": port => {
      const config = loadConfig();
      armClaudeCodeBaseline(config);
      config.connectTimeoutMs = port;
      saveConfigPreservingClaudeCode(config);
    },
  };

  test("the fixture is valid and reaches every closed object of the schema", () => {
    write(everyBlock());
    expect(readConfigDiagnostics()).toMatchObject({ source: "file", error: null });
    const planted = new Set<string>();
    plant(configFieldShape(), everyBlock(), "$", planted);
    // A connected client is a different role, so its block has its own test.
    const expected = closedPatterns(configFieldShape(), "$").filter(pattern => !pattern.startsWith("$.client"));
    expect(expected.filter(pattern => !planted.has(pattern))).toEqual([]);
  });

  for (const [name, save] of Object.entries(writers)) test(`${name}: every unknown field survives an unrelated edit`, () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const document = everyBlock();
      plant(configFieldShape(), document, "$", new Set());
      document.futureTopLevel = structuredClone(FUTURE);
      document.providers.custom.futureProviderField = structuredClone(FUTURE);
      document.customModels = [{ id: "cm", provider: "custom", modelId: "m", futureRowField: FUTURE }];
      write(document);
      const before = futurePaths(document);
      expect(before.length).toBeGreaterThan(60);
      save(23999);
      const after = disk();
      expect(before.filter(path => !futurePaths(after).includes(path)).map(path => path.split(":")[0])).toEqual([]);
      expect(after.futureTopLevel).toEqual(FUTURE);
      expect(after.providers.custom.futureProviderField).toEqual(FUTURE);
      expect(after.customModels[0].futureRowField).toEqual(FUTURE);
      // The known fields beside them are intact too, including blocks this build reads as off.
      for (const key of Object.keys(document)) {
        if (!["port", "connectTimeoutMs", "configRebaseProvenance"].includes(key)) expect([key, after[key]]).toEqual([key, document[key]]);
      }
      // Once the file has this build's key order, saving again writes the same bytes.
      save(23999);
      const bytes = readFileSync(getConfigPath(), "utf8");
      save(23999);
      expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
    } finally { warn.mockRestore(); }
  });

  test("a block reads as it did before, and one unknown field never costs more than its block", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const document = everyBlock();
      const known = structuredClone(document);
      plant(configFieldShape(), document, "$", new Set());
      write(document);
      const config = loadConfig() as unknown as Json;
      // Off or absent, as every later-build condition on an opt-in has to be.
      for (const key of ["privacy", "metricsExport", "openaiBatch", "agyDelegation", "serviceHealthRecovery", "dashboardTrustedProxy",
        "remoteGui", "chatgptDesktop", "quotaResetNotify", "workflowBudget"]) expect([key, config[key]]).toEqual([key, undefined]);
      // These would take a provider, a combo, a consent decision or the whole document with them.
      expect(config.telemetry).toEqual(known.telemetry);
      expect(config.combos).toEqual(known.combos);
      expect(config.claudeCode.desktopProfile).toEqual(known.claudeCode.desktopProfile);
      for (const field of ["accountAutoPause", "transientRetryOn5xx", "fastWire", "responsesItemIdRepair"]) {
        expect([field, config.providers.custom[field]]).toEqual([field, known.providers.custom[field]]);
      }
      expect(config.providers.openrouter.openRouterRouting).toEqual({ only: ["a"] });
      // The unknown key could restrict the route, so the account reads as having no usable one.
      expect(Object.keys(config.codexAccounts[0].egress)).toEqual(["unreadable"]);
      expect(readConfigDiagnostics()).toMatchObject({ source: "file", error: null });
      // A write that carries an unknown field itself is still refused as a typo.
      expect(validateConfigCandidate({ ...getDefaultConfig(), metricsExport: { enabled: true, typo: 1 } }).ok).toBe(false);
    } finally { warn.mockRestore(); }
  });

  test("a connected client keeps its link and its unknown fields", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = {
        serverUrl: "http://127.0.0.1:23458", managementUrl: "http://127.0.0.1:23458", managementTransport: "direct", transport: "link",
        link: { tunnelPort: 23458, linkId: "lnk_0123456789abcdef", futureField: FUTURE },
        selectedClients: [], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "k", tokenFingerprint: "a".repeat(64),
        protocolVersion: 1, connectedAt: AT, futureField: FUTURE,
        pendingOperation: { kind: "rotate", rotationId: "r", newKeyIssuedAt: AT, oldKeyBackupPath: join(getConfigDir(), "service-api-token.prev"), futureField: FUTURE },
      };
      write({ ...getDefaultConfig(), runtimeRole: "client", client });
      expect(readClientConnectionState().kind).toBe("connected");
      const config = loadConfig();
      config.port = 23999;
      saveConfig(config);
      expect(disk().client).toEqual(client);
      // Without the client block this same save must still be refused.
      const cleared = loadConfig();
      deleteConfigTopLevelKey(cleared, "client");
      deleteConfigTopLevelKey(cleared, "runtimeRole");
      saveConfig(cleared);
      expect(disk().client).toBeUndefined();
    } finally { warn.mockRestore(); }
  });

  test("an edit of the block itself keeps its unknown fields", () => {
    const document = everyBlock();
    document.providers.custom.transientRetryOn5xx.futureField = FUTURE;
    document.combos.duo.sessionPin.futureField = FUTURE;
    write(document);
    const config = loadConfig();
    config.providers.custom!.transientRetryOn5xx = { enabled: true, attempts: 1 };
    config.combos!.duo!.sessionPin = { ttlMs: 120_000 };
    saveConfig(config);
    expect(disk().providers.custom.transientRetryOn5xx).toEqual({ enabled: true, attempts: 1, futureField: FUTURE });
    expect(disk().combos.duo.sessionPin).toEqual({ ttlMs: 120_000, futureField: FUTURE });
    expect(loadConfig().combos!.duo!.sessionPin).toEqual({ ttlMs: 120_000 });
  });

  describe("an edit of a block this build reads as unset", () => {
    const refusal = (save: () => void): ConfigUnreadableBlockError => {
      const bytes = readFileSync(getConfigPath());
      let thrown: unknown;
      try { save(); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(ConfigUnreadableBlockError);
      expect((thrown as Error).message).not.toContain("sk-");
      expect(readFileSync(getConfigPath()).equals(bytes)).toBe(true);
      return thrown as ConfigUnreadableBlockError;
    };

    test("is refused, because the next load would drop it", () => {
      write({ ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 9, futureField: SECRET } });
      const config = loadConfig();
      config.workflowBudget = { maxConcurrentChildren: 4 };
      expect(refusal(() => saveConfig(config)).message).toContain("ocx config unset workflowBudget");
      refusal(() => mutatePersistedConfig(fresh => { fresh.workflowBudget = { maxConcurrentChildren: 4 }; return { changed: true, value: null }; }));
    });

    test("leaves a running server as it was, so its later saves work", () => {
      const document = everyBlock();
      document.workflowBudget.futureField = SECRET;
      document.providers.custom.requestPacing.futureField = SECRET;
      write(document);
      const live = loadConfig();
      armClaudeCodeBaseline(live);
      live.workflowBudget = { maxConcurrentChildren: 4 };
      refusal(() => saveConfigPreservingClaudeCode(live));
      expect(live.workflowBudget).toBeUndefined();
      live.providers.custom!.requestPacing = { enabled: false };
      expect(refusal(() => saveConfigPreservingClaudeCode(live)).message).toContain("providers.custom.requestPacing");
      expect(live.providers.custom!.requestPacing).toBeUndefined();
      live.connectTimeoutMs = 1234;
      saveConfigPreservingClaudeCode(live);
      expect(disk()).toMatchObject({ connectTimeoutMs: 1234, workflowBudget: document.workflowBudget });
      expect(disk().providers.custom.requestPacing).toEqual(document.providers.custom.requestPacing);
    });

    test("is refused exactly when it would not take effect, for every block", () => {
      const quiet = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
      const targets = blockTargets();
      const refused: string[] = [];
      const lost: unknown[] = [];
      const needless: string[] = [];
      let tried = 0;
      try {
        for (const [key, shape, owner] of targets) for (const pattern of closedPatterns(shape, key)) {
          const document = everyBlock();
          if (owner(document)[key] === undefined) continue;
          const edited = flip(owner(document)[key]);
          if (Bun.deepEquals(edited, owner(document)[key])) continue;
          const plain = everyBlock();
          owner(plain)[key] = structuredClone(edited);
          write(plain);
          // Leave out the flips that are not a valid setting to begin with.
          const effective = (owner(loadConfig() as unknown as Json) ?? {})[key];
          if (effective === undefined || !Bun.deepEquals(effective, edited)) continue;
          plantOne(shape, owner(document)[key], key, pattern);
          write(document);
          const config = loadConfig();
          owner(config as unknown as Json)[key] = structuredClone(edited);
          tried++;
          try { saveConfig(config); }
          catch (error) {
            expect(error).toBeInstanceOf(ConfigUnreadableBlockError);
            refused.push(pattern);
            expect(disk()).toEqual(document);
            // Written all the same, the edit would not be read back.
            const forced = structuredClone(edited);
            plantOne(shape, forced, key, pattern);
            owner(document)[key] = forced;
            write(document);
            if (Bun.deepEquals(owner(loadConfig() as unknown as Json)[key], edited)) needless.push(pattern);
            continue;
          }
          const read = owner(loadConfig() as unknown as Json)[key];
          if (!Bun.deepEquals(read, edited)) lost.push([pattern, read, edited]);
        }
      } finally { for (const spy of quiet) spy.mockRestore(); }
      expect({ lost, needless }).toEqual({ lost: [], needless: [] });
      expect(tried).toBeGreaterThan(40);
      expect(refused).toEqual(expect.arrayContaining(["privacy", "protocols", "workflowBudget", "requestPacing"]));
      expect(refused).not.toContain("codexModelVisibility");
    });

    for (const salvaged of [false, true]) test(`an outside edit of a block never stops a running server (${salvaged ? "with" : "without"} an unreadable combo)`, async () => {
      const quiet = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
      try {
        const later = { later: { strategy: "future-strategy", targets: [{ provider: "openai", model: "a" }] } };
        const document = { ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 9 }, ...(salvaged ? { combos: later } : {}) } as Json;
        write(document);
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        const workflowBudget = { maxConcurrentChildren: 8, futureField: 1 };
        write({ ...document, workflowBudget });
        for (const timeout of [1001, 1002, 1003]) {
          live.connectTimeoutMs = timeout;
          saveConfigPreservingClaudeCode(live);
          expect(disk()).toMatchObject({ connectTimeoutMs: timeout, workflowBudget, ...(salvaged ? { combos: later } : {}) });
        }
        setActiveCodexAccount(live, "b");
        expect(disk().activeCodexAccountId).toBe("b");
        // A real edit is still refused, once, and a request that selects an account goes on.
        live.workflowBudget = { maxConcurrentChildren: 4 };
        setActiveCodexAccount(live, "c");
        expect(live.activeCodexAccountId).toBe("c");
        setActiveCodexAccount(live, "d");
        expect(disk()).toMatchObject({ activeCodexAccountId: "d", workflowBudget });
        expect(await handleConfigCommand(["unset", "workflowBudget", "--json"])).toBe(0);
        expect(disk()).not.toHaveProperty("workflowBudget");
        if (salvaged) expect(disk().combos).toEqual(later);
      } finally { for (const spy of quiet) spy.mockRestore(); }
    });

    test("inside a list row is taken back out as well", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const row = { id: "key-1", name: "ci", key: "ocx_datakey", createdAt: AT, pendingRotation: { id: "rot", key: "ocx_next", createdAt: AT, expiresAt: AT, futureField: 1 } };
        write({ ...getDefaultConfig(), apiKeys: [row] });
        const live = loadConfig();
        expect(live.apiKeys![0]!.pendingRotation).toBeUndefined();
        armClaudeCodeBaseline(live);
        live.apiKeys![0]!.pendingRotation = { id: "mine", key: "ocx_mine", createdAt: AT, expiresAt: AT };
        expect(refusal(() => saveConfigPreservingClaudeCode(live)).message).toContain("apiKeys.0.pendingRotation");
        live.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(live);
        expect(disk()).toMatchObject({ connectTimeoutMs: 1234, apiKeys: [row] });
      } finally { quiet.mockRestore(); }
    });

    test("is told apart from a value that merely differs from the file", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        // The user turns on a setting the file already holds, in a form this build does not read.
        const document = everyBlock();
        document.autoSpeed = { enabled: true, futureField: 1 };
        document.providers.custom.requestPacing = { enabled: true, futureField: 1 };
        write(document);
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        live.autoSpeed = { enabled: true };
        refusal(() => saveConfigPreservingClaudeCode(live));
        live.providers.custom = { ...live.providers.custom!, requestPacing: { enabled: true } };
        refusal(() => saveConfigPreservingClaudeCode(live));
        const detached = loadConfig();
        detached.autoSpeed = { enabled: true };
        refusal(() => saveConfig(detached));

        // Someone else changes the block while a server runs.
        write({ ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 9 }, privacy: { maskEmails: true } });
        const running = loadConfig();
        armClaudeCodeBaseline(running);
        const outside = { workflowBudget: { maxConcurrentChildren: 8, futureField: 1 }, privacy: { maskEmails: true, futureField: 1 } };
        write({ ...disk(), ...outside });
        running.workflowBudget = { maxConcurrentChildren: 7 };
        refusal(() => saveConfigPreservingClaudeCode(running));
        expect(running.workflowBudget).toEqual({ maxConcurrentChildren: 9 });
        // The value the server already had is no change, and the file wins, as in every live save.
        running.workflowBudget = { maxConcurrentChildren: 9 };
        for (const timeout of [1001, 1002]) {
          running.connectTimeoutMs = timeout;
          saveConfigPreservingClaudeCode(running);
          expect(disk()).toMatchObject({ connectTimeoutMs: timeout, ...outside });
        }
      } finally { quiet.mockRestore(); }
    });

    test("is told apart from a value the server adopted from the file by itself", async () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const document = { ...everyBlock(), desktopCompatibility: { startOnProxyStart: true } } as Json;
        write(document);
        const live = loadConfig();
        const before = loadConfig();
        armClaudeCodeBaseline(live);
        // Another process changes the file, and each of these ways to adopt it runs once.
        document.workflowBudget = { maxConcurrentChildren: 4 };
        document.providers.custom.requestPacing = { enabled: true, minIntervalMs: 7 };
        document.providers.vercel.requestPacing = { enabled: true, minIntervalMs: 8 };
        document.desktopCompatibility = { startOnProxyStart: false };
        write(document);
        adoptPersistedProviderIntoLiveConfig(live, "custom", loadConfig().providers.custom!);
        adoptPersistedDesktopCompatibility(live, { startOnProxyStart: false });
        reconcileLiveConfigFromDisk(live, before);
        expect(live).toMatchObject({ workflowBudget: { maxConcurrentChildren: 4 }, desktopCompatibility: { startOnProxyStart: false } });
        for (const block of [document.workflowBudget, document.providers.custom.requestPacing, document.providers.vercel.requestPacing, document.desktopCompatibility]) block.futureField = 1;
        write(document);
        live.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(live);
        expect(disk()).toMatchObject({ connectTimeoutMs: 1234, workflowBudget: document.workflowBudget, desktopCompatibility: document.desktopCompatibility });
        expect(disk().providers.custom.requestPacing).toEqual(document.providers.custom.requestPacing);
        // Nothing older comes back once the block is gone.
        const cleared = disk();
        delete cleared.desktopCompatibility;
        write(cleared);
        live.connectTimeoutMs = 1235;
        saveConfigPreservingClaudeCode(live);
        expect(disk()).not.toHaveProperty("desktopCompatibility");
      } finally { quiet.mockRestore(); }
    });

    test("a running server follows the same rules for every block that becomes unreadable under it", async () => {
      const quiet = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
      const failures: string[] = [];
      let unreadable = 0;
      try {
        stubIcacls();
        for (const [key, shape, owner] of blockTargets()) for (const pattern of closedPatterns(shape, key)) {
          const document = everyBlock();
          if (owner(document)[key] === undefined) continue;
          write(document);
          const start = (): OcxConfig => { write(everyBlock()); const live = loadConfig(); armClaudeCodeBaseline(live); return live; };
          plantOne(shape, owner(document)[key], key, pattern);
          const check = (name: string, run: () => boolean): void => {
            let result: unknown;
            try { result = run(); } catch (error) { result = (error as Error).name; }
            if (result !== true) failures.push(`${pattern}: ${name}: ${String(result)}`);
          };
          check("an unrelated save, after the server cloned its own state", () => {
            const live = start() as unknown as Json;
            write(document);
            for (const name of Object.keys(live)) live[name] = structuredClone(live[name]);
            for (const timeout of [1001, 1002]) { live.connectTimeoutMs = timeout; saveConfigPreservingClaudeCode(live as unknown as OcxConfig); }
            return disk().connectTimeoutMs === 1002 && Bun.deepEquals(owner(disk())[key], owner(document)[key]);
          });
          check("a deletion", () => {
            const live = start();
            write(document);
            delete owner(live as unknown as Json)[key];
            saveConfigPreservingClaudeCode(live);
            live.connectTimeoutMs = 1003;
            saveConfigPreservingClaudeCode(live);
            return owner(disk())[key] === undefined;
          });
          check("an edit", () => {
            const live = start() as unknown as Json;
            const original = structuredClone(owner(live)[key]);
            const edited = flip(original);
            if (original === undefined || Bun.deepEquals(edited, original)) return true;
            write(document);
            owner(live)[key] = edited;
            try { saveConfigPreservingClaudeCode(live as unknown as OcxConfig); }
            catch (error) {
              if (!(error instanceof ConfigUnreadableBlockError)) throw error;
              unreadable++;
              if (!Bun.deepEquals(owner(live)[key], original)) return false;
              live.connectTimeoutMs = 1004;
              saveConfigPreservingClaudeCode(live as unknown as OcxConfig);
              return disk().connectTimeoutMs === 1004 && Bun.deepEquals(owner(disk())[key], owner(document)[key]);
            }
            return !Bun.deepEquals(owner(disk())[key], owner(document)[key]);
          });
        }
      } finally {
        await restoreIcacls();
        for (const spy of quiet) spy.mockRestore();
      }
      expect(failures).toEqual([]);
      expect(unreadable).toBeGreaterThan(30);
    });

    test("whatever the server adopts from the file in between, no unreadable block is erased or refused", async () => {
      const quiet = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
      const failures: string[] = [];
      const adoptions: Record<string, (live: OcxConfig) => unknown> = {
        "a key switch": live => expect(setActiveProviderApiKey(live, "custom", "k1")).toBe(true),
        "a key failover": live => rotateKeyOn429(live, "custom", null, Date.now(), live.providers.custom!.apiKey),
        "an adopted provider row": live => adoptPersistedProviderIntoLiveConfig(live, "custom", loadConfig().providers.custom!),
        "an OAuth reconcile": live => reconcileLiveConfigFromDisk(live, readConfigDiagnostics().config),
        "an OAuth reconcile beside a pending edit": live => {
          live.providers.custom!.note = "pending";
          reconcileLiveConfigFromDisk(live, readConfigDiagnostics().config);
        },
        "the pricing reconciler": live => reconcileUserCostOverlaysFromDisk(live),
      };
      try {
        stubIcacls();
        for (const [key, shape, owner] of blockTargets()) for (const pattern of closedPatterns(shape, key)) for (const [name, adopt] of Object.entries(adoptions)) {
          const readable = everyBlock();
          readable.providers.custom.apiKeyPool.push({ id: "k2", key: SECRET });
          if (owner(readable)[key] === undefined) continue;
          write(readable);
          const live = loadConfig();
          armClaudeCodeBaseline(live);
          const document = structuredClone(readable);
          plantOne(shape, owner(document)[key], key, pattern);
          write(document);
          clearKeyCooldowns();
          try {
            adopt(live);
            for (const timeout of [1001, 1002]) { live.connectTimeoutMs = timeout; saveConfigPreservingClaudeCode(live); }
            const after = owner(disk())[key];
            if (!Bun.deepEquals(after, owner(document)[key])) failures.push(`${pattern}, ${name}: ${JSON.stringify(after)}`);
          } catch (error) { failures.push(`${pattern}, ${name}: ${String(error)}`); }
        }
      } finally {
        await restoreIcacls();
        clearKeyCooldowns();
        for (const spy of quiet) spy.mockRestore();
      }
      expect(failures).toEqual([]);
    }, 60_000);

    test("a value the server adopted on the way is what a later save compares with", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const document = everyBlock();
        document.providers.custom.requestPacing = { enabled: true, minIntervalMs: 9 };
        write(document);
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        document.providers.custom.requestPacing = { enabled: true, minIntervalMs: 4 };
        write(document);
        expect(setActiveProviderApiKey(live, "custom", "k1")).toBe(true);
        expect(live.providers.custom!.requestPacing!.minIntervalMs).toBe(4);
        const outside = disk();
        outside.providers.custom.requestPacing.futureField = 1;
        write(outside);
        live.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(live);
        expect(disk()).toMatchObject({ connectTimeoutMs: 1234 });
        expect(disk().providers.custom.requestPacing).toEqual({ enabled: true, minIntervalMs: 4, futureField: 1 });
        // A block that left the file and came back with an unknown field was never deleted by this server.
        const gone = disk();
        const { workflowBudget } = gone;
        delete gone.workflowBudget;
        write(gone);
        reconcileLiveConfigFromDisk(live, readConfigDiagnostics().config);
        live.workflowBudget = undefined;
        reconcileLiveConfigFromDisk(live, readConfigDiagnostics().config);
        write({ ...gone, workflowBudget: { ...workflowBudget, futureField: 1 } });
        live.connectTimeoutMs = 1235;
        saveConfigPreservingClaudeCode(live);
        expect(disk().workflowBudget).toEqual({ ...workflowBudget, futureField: 1 });
      } finally { quiet.mockRestore(); }
    });

    test("covers a client key without an id, whose deletion is refused instead of reported", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const budget = { id: "b1", metric: "tokens", limit: 100, period: "day" };
        const row = { name: "ci", key: "ocx_datakey", createdAt: AT, budgets: [budget] };
        write({ ...getDefaultConfig(), apiKeys: [row] });
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        const kept = live.apiKeys!;
        write({ ...disk(), apiKeys: [{ ...row, budgets: [{ ...budget, futureField: 1 }] }] });
        const bytes = readFileSync(getConfigPath());
        live.apiKeys = [];
        expect(() => saveConfigPreservingClaudeCode(live)).toThrow(ConfigUnknownFieldConflictError);
        expect(readFileSync(getConfigPath()).equals(bytes)).toBe(true);
        live.apiKeys = kept;
        live.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(live);
        expect(disk().apiKeys[0].budgets[0].futureField).toBe(1);
      } finally { quiet.mockRestore(); }
    });

    test("covers a client key whose whole row became unreadable", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const budget = { id: "b1", metric: "tokens", limit: 100, period: "day" };
        const row = (extra: Json = {}): Json => ({ id: "key-1", name: "ci", key: "ocx_datakey", createdAt: AT, budgets: [{ ...budget, ...extra }] });
        const other = { id: "key-2", name: "b", key: "ocx_other", createdAt: AT };
        const start = (): OcxConfig => {
          write({ ...getDefaultConfig(), apiKeys: [row(), other] });
          const live = loadConfig();
          armClaudeCodeBaseline(live);
          write({ ...disk(), apiKeys: [row({ futureField: 1 }), other] });
          return live;
        };
        const renamed = start();
        renamed.apiKeys = renamed.apiKeys!.map(key => key.id === "key-1" ? { ...key, name: "renamed" } : key);
        expect(refusal(() => saveConfigPreservingClaudeCode(renamed)).path).toEqual(["apiKeys", "key-1"]);
        expect(renamed.apiKeys!.map(key => key.name)).toEqual(["ci", "b"]);
        const revoked = start();
        revoked.apiKeys = revoked.apiKeys!.filter(key => key.id !== "key-1");
        saveConfigPreservingClaudeCode(revoked);
        expect(disk().apiKeys).toEqual([other]);
        const untouched = start();
        untouched.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(untouched);
        expect(disk().apiKeys).toEqual([row({ futureField: 1 }), other]);
        const emptied = start();
        emptied.apiKeys = [];
        saveConfigPreservingClaudeCode(emptied);
        expect(disk().apiKeys).toEqual([]);
      } finally { quiet.mockRestore(); }
    });

    test("covers a combo a running server deletes after its strategy changed in the file", () => {
      const quiet = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
      try {
        const targets = [{ provider: "openai", model: "a" }];
        write({ ...getDefaultConfig(), combos: { gone: { targets }, kept: { targets } } });
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        const later = { strategy: "future-strategy", targets };
        write({ ...disk(), combos: { gone: later, kept: later } });
        delete live.combos!.gone;
        saveConfigPreservingClaudeCode(live);
        expect(Object.keys(disk().combos)).toEqual(["kept"]);
      } finally { for (const spy of quiet) spy.mockRestore(); }
    });

    test("never stops state the server writes by itself, which replaces the old one", () => {
      const quiet = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const document = { ...everyBlock(), codexQuotaActivationHolds: { acct: { weekly: 5, futureField: 1 } } } as Json;
        document.providers.custom.initialModelSelection.futureField = 1;
        document.codexAccountPauseState.acct.details.futureField = 1;
        write(document);
        const live = loadConfig();
        armClaudeCodeBaseline(live);
        live.connectTimeoutMs = 1234;
        saveConfigPreservingClaudeCode(live);
        expect(disk().codexAccountPauseState).toEqual(document.codexAccountPauseState);
        // A resume writes a new revision without details, and an automatic pause after it writes new ones.
        const paused = { revision: "r3", details: { reason: "oauth_organization_disabled", pausedAt: 9 } } as never;
        for (const state of [{ revision: "r2" }, paused]) {
          live.codexAccountPauseState = { ...live.codexAccountPauseState, acct: state };
          saveConfigPreservingClaudeCode(live);
          expect(disk().codexAccountPauseState).toEqual({ acct: state });
        }
        write(document);
        expect(mutatePersistedConfig(fresh => {
          fresh.codexAccountPauseState = { ...fresh.codexAccountPauseState, acct: paused };
          fresh.codexQuotaActivationHolds = { acct: { weekly: 6 } };
          fresh.providers.custom!.initialModelSelection = { version: 1, registrationId: "7f9d0c3e-3b1a-4c55-9b7e-0d3a5a1f2b3c", status: "all-off" };
          return { changed: true, value: null };
        }).status).toBe("committed");
        // The rows of other accounts stay, also when this build can read none of them.
        for (const [state, row] of [["codexQuotaActivationHolds", { weekly: 7 }], ["codexAccountPauseState", { revision: "r9" }]] as const) {
          const other = { ...(state === "codexQuotaActivationHolds" ? { monthly: 5 } : { revision: "r1", details: { reason: "later" } }), futureField: 1 };
          write({ ...document, [state]: { other } });
          mutatePersistedConfig(fresh => { (fresh as unknown as Json)[state] = { ...(fresh as unknown as Json)[state], mine: row }; return { changed: true, value: null }; });
          expect(disk()[state]).toEqual({ other, mine: row });
          expect((loadConfig() as unknown as Json)[state].mine).toEqual(row);
        }
        write(document);
        mutatePersistedConfig(fresh => {
          fresh.codexAccountPauseState = { ...fresh.codexAccountPauseState, acct: paused };
          fresh.codexQuotaActivationHolds = { acct: { weekly: 6 } };
          fresh.providers.custom!.initialModelSelection = { version: 1, registrationId: "7f9d0c3e-3b1a-4c55-9b7e-0d3a5a1f2b3c", status: "all-off" };
          return { changed: true, value: null };
        });
        expect(loadConfig()).toMatchObject({ codexAccountPauseState: { acct: paused }, codexQuotaActivationHolds: { acct: { weekly: 6 } } });
        expect(loadConfig().providers.custom!.initialModelSelection!.status).toBe("all-off");
      } finally { quiet.mockRestore(); }
    });
  });

  test("a block whose known field has a value from a later build is kept whole", () => {
    const agyDelegation = { enabled: true, executionMode: "future-mode", futureField: FUTURE };
    write({ ...getDefaultConfig(), agyDelegation });
    const config = loadConfig();
    expect(config.agyDelegation).toBeUndefined();
    config.port = 23999;
    saveConfig(config);
    expect(disk().agyDelegation).toEqual(agyDelegation);
  });

  test("a migration marker from a later build is neither lost nor lowered", () => {
    write({ ...getDefaultConfig(), googleAntigravityStaticCatalogVersion: 3 });
    const config = loadConfig();
    expect(config.googleAntigravityStaticCatalogVersion).toBeUndefined();
    config.googleAntigravityStaticCatalogVersion = 2;
    saveConfig(config);
    expect(disk().googleAntigravityStaticCatalogVersion).toBe(3);
  });

  test("an unknown field named __proto__ is data", () => {
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), privacy: { maskEmails: false } })
      .replace('"maskEmails":false', '"maskEmails":false,"__proto__":{"polluted":true}'));
    const config = loadConfig();
    config.port = 23999;
    saveConfig(config);
    expect(readFileSync(getConfigPath(), "utf8")).toContain('"__proto__"');
    expect(({} as Json).polluted).toBeUndefined();
  });
});

describe("deletions stay deleted", () => {
  test("a known key, a whole block, a provider and a list entry", () => {
    const document = everyBlock();
    plant(configFieldShape(), document, "$", new Set());
    delete document.agyDelegation.futureField;
    delete document.metricsExport.futureField;
    write(document);
    const config = loadConfig();
    delete config.agyDelegation!.allowedWorkspaces;
    delete config.metricsExport;
    deleteConfigTopLevelKey(config, "privacy");
    delete config.providers.custom!.transientRetryOn5xx;
    delete config.providers.vercel;
    delete config.combos!.duo;
    config.pool!.credentialGroups = [];
    saveConfig(config);
    const after = disk();
    expect(after.agyDelegation).toEqual({ enabled: true, maxConcurrentTasks: 3 });
    expect(after).not.toHaveProperty("metricsExport");
    expect(after).not.toHaveProperty("privacy");
    expect(after.providers.custom).not.toHaveProperty("transientRetryOn5xx");
    expect(after.providers).not.toHaveProperty("vercel");
    expect(after.combos).toEqual({});
    expect(after.pool.credentialGroups).toEqual([]);
  });

  test("only a deletion by this writer counts, not one an earlier writer recorded", () => {
    const workflowBudget = { maxConcurrentChildren: 3, futureField: 1 };
    // The user added the block back by hand after a deletion that is still on record.
    write({ ...getDefaultConfig(), configRebaseProvenance: { version: 1, deletedTopLevelKeys: ["workflowBudget"] }, workflowBudget });
    const config = loadConfig();
    config.port = 23999;
    saveConfig(config);
    expect(disk().workflowBudget).toEqual(workflowBudget);
  });

  test("a block added to the file while a server runs is not a deletion", () => {
    write(getDefaultConfig() as unknown as Json);
    const live = loadConfig();
    armClaudeCodeBaseline(live);
    const catalogAutoRefresh = { enabled: false, futureField: 1 };
    write({ ...disk(), catalogAutoRefresh, unauthenticatedLoopbackListener: { enabled: false, futureField: 1 } });
    live.connectTimeoutMs = 1234;
    saveConfigPreservingClaudeCode(live);
    expect(disk().catalogAutoRefresh).toEqual(catalogAutoRefresh);
    expect(disk().unauthenticatedLoopbackListener).toEqual({ enabled: false, futureField: 1 });
  });

  test("an explicit deletion of a block this build reads as off", () => {
    write({ ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 3, futureField: 1 }, openaiBatch: { enabled: true, futureField: 1 } });
    const config = loadConfig();
    expect(config.workflowBudget).toBeUndefined();
    deleteConfigTopLevelKey(config, "workflowBudget");
    // Read-only Batch access replaces the submission opt-in; a file with both turns Batch off.
    config.openaiBatchAccess = "read-only";
    saveConfig(config);
    expect(disk()).not.toHaveProperty("workflowBudget");
    expect(disk()).not.toHaveProperty("openaiBatch");
    expect(loadConfig().openaiBatchAccess).toBe("read-only");
  });

  test("an unknown field the user removed from the file by hand", () => {
    write({ ...getDefaultConfig(), privacy: { maskEmails: false, futureField: 1 }, futureTopLevel: 1 });
    const live = loadConfig();
    armClaudeCodeBaseline(live);
    write({ ...getDefaultConfig(), privacy: { maskEmails: false } });
    live.connectTimeoutMs = 1234;
    saveConfigPreservingClaudeCode(live);
    expect(disk().privacy).toEqual({ maskEmails: false });
    expect(disk()).not.toHaveProperty("futureTopLevel");
  });
});

describe("a document the load had to repair", () => {
  for (const [name, broken] of Object.entries({
    "an invalid routing profile": { routingProfiles: { bad: { candidates: [{ provider: "missing", model: "m" }], futureRow: 1 } } },
    "a combo strategy from a later build": { combos: { later: { strategy: "future-strategy", targets: [{ provider: "openai", model: "a" }], futureRow: 1 } } },
    "a desktop profile from a later build": { claudeCode: { desktopProfile: { version: 2, pages: [] } } },
  })) for (const live of [false, true]) test(`${name} is kept, and so are the blocks beside it (${live ? "live save" : "saveConfig"})`, () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const document = {
        ...getDefaultConfig(), ...broken, workflowBudget: { maxConcurrentChildren: 3, futureField: 1 },
        openaiBatch: { enabled: true, futureField: 1 }, agyDelegation: { enabled: true, executionMode: "future", futureField: 1 },
      } as Json;
      write(document);
      expect(readConfigDiagnostics()).toMatchObject({ source: "fallback", salvaged: [expect.any(String)] });
      const config = loadConfig();
      if (live) armClaudeCodeBaseline(config);
      config.connectTimeoutMs = 1234;
      if (live) saveConfigPreservingClaudeCode(config);
      else saveConfig(config);
      const after = disk();
      expect(after.connectTimeoutMs).toBe(1234);
      for (const key of [...Object.keys(broken), "workflowBudget", "openaiBatch", "agyDelegation"]) expect([key, after[key]]).toEqual([key, document[key]]);
    } finally { error.mockRestore(); }
  });
});

test("a new combo that takes the alias of an unreadable one costs only that one, and says so", () => {
  const logged: string[] = [];
  const spies = (["warn", "error"] as const).map(method =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => { logged.push(values.map(String).join(" ")); }));
  try {
    const combo = (alias?: string): Json => ({ strategy: "future-strategy", targets: [{ provider: "openai", model: "a" }], ...(alias ? { alias } : {}) });
    write({ ...getDefaultConfig(), combos: { A: combo(), B: combo("foo"), C: combo("bar") } });
    const config = loadConfig();
    config.combos = { mine: { alias: "foo", targets: [{ provider: "openai", model: "b" }] } } as never;
    logged.length = 0;
    saveConfig(config);
    expect(Object.keys(disk().combos).sort()).toEqual(["A", "C", "mine"]);
    expect(logged.join("\n")).toContain("no longer holds combos.B.");
  } finally { for (const spy of spies) spy.mockRestore(); }
});

describe("ocx config", () => {
  const run = async (...args: string[]): Promise<string> => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map(method =>
      spyOn(console, method).mockImplementation((...values: unknown[]) => { lines.push(values.join(" ")); }));
    try { expect([args[0], await handleConfigCommand(args), lines]).toEqual([args[0], 0, lines]); }
    finally { for (const spy of spies) spy.mockRestore(); }
    return lines.join("\n");
  };

  test("import names the blocks it kept, and unset removes one this build cannot read", async () => {
    write({ ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 3, futureField: SECRET }, privacy: { maskEmails: false } });
    const file = join(home, "import.json");
    writeFileSync(file, JSON.stringify({ ...getDefaultConfig(), port: 23999 }));
    const output = await run("import", file, "--yes");
    expect(output).toContain("kept workflowBudget");
    expect(output).not.toContain(SECRET);
    expect(disk()).toMatchObject({ port: 23999, workflowBudget: { maxConcurrentChildren: 3, futureField: SECRET } });
    expect(disk()).not.toHaveProperty("privacy");
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...values: unknown[]) => { errors.push(values.join(" ")); });
    try { expect(await handleConfigCommand(["set", "workflowBudget.maxConcurrentChildren", "4"])).toBe(1); } finally { spy.mockRestore(); }
    expect(errors.join("\n")).toContain("ocx config unset workflowBudget");
    await run("unset", "workflowBudget");
    expect(disk()).not.toHaveProperty("workflowBudget");
    await run("set", "workflowBudget", '{"maxConcurrentChildren":4}');
    expect(loadConfig().workflowBudget).toEqual({ maxConcurrentChildren: 4 });
  });
});

test("ocx config unset beside an unreadable combo removes only a block that reads as unset", async () => {
  const quiet = (["log", "warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
  try {
    const document = everyBlock();
    document.combos = { later: { strategy: "future-strategy", targets: [{ provider: "openai", model: "a" }] } };
    document.providers.custom.requestPacing.futureField = 1;
    document.workflowBudget.futureField = 1;
    write(document);
    const bytes = readFileSync(getConfigPath());
    expect(await handleConfigCommand(["unset", "providers"])).not.toBe(0);
    expect(readFileSync(getConfigPath()).equals(bytes)).toBe(true);
    expect(await handleConfigCommand(["unset", "workflowBudget"])).toBe(0);
    expect(disk()).not.toHaveProperty("workflowBudget");
    expect(disk().providers).toEqual(document.providers);
    expect(disk().combos).toEqual(document.combos);
    // The client link and the runtime role go together, which is what disconnect does.
    write({ ...getDefaultConfig(), runtimeRole: "client", client: { serverUrl: 5, futureField: 1 }, combos: document.combos });
    const client = readFileSync(getConfigPath());
    expect(await handleConfigCommand(["unset", "client"])).not.toBe(0);
    expect(readFileSync(getConfigPath()).equals(client)).toBe(true);
  } finally { for (const spy of quiet) spy.mockRestore(); }
});

test("ocx config unset refuses a nested block this build cannot read, and still removes a readable one", async () => {
  const errors: string[] = [];
  const quiet = [spyOn(console, "error").mockImplementation((...values: unknown[]) => { errors.push(values.join(" ")); }),
    ...(["log", "warn"] as const).map(method => spyOn(console, method).mockImplementation(() => {}))];
  try {
    const document = everyBlock();
    document.providers.custom.requestPacing.futureField = 1;
    document.providers.custom.transientRetryOn5xx.futureField = 1;
    write(document);
    const bytes = readFileSync(getConfigPath());
    for (const path of ["providers.custom.requestPacing", "providers.custom.requestPacing.enabled"]) {
      errors.length = 0;
      expect(await handleConfigCommand(["unset", path])).toBe(1);
      expect(errors.join("\n")).toContain("providers.custom.requestPacing holds fields");
      expect(errors.join("\n")).toContain("first remove it from config.json");
      expect(readFileSync(getConfigPath()).equals(bytes)).toBe(true);
    }
    expect(await handleConfigCommand(["unset", "providers.custom.transientRetryOn5xx"])).toBe(0);
    expect(disk().providers.custom).not.toHaveProperty("transientRetryOn5xx");
    expect(disk().providers.custom.requestPacing).toEqual(document.providers.custom.requestPacing);
    // A malformed value reads as unset as well, and is really removed.
    const malformed = everyBlock();
    malformed.providers.custom.requestPacing = "bad";
    write(malformed);
    expect(await handleConfigCommand(["unset", "providers.custom.requestPacing"])).toBe(0);
    expect(disk().providers.custom).not.toHaveProperty("requestPacing");
    write({ ...everyBlock(), metricsExport: { enabled: "maybe" } });
    expect(await handleConfigCommand(["unset", "metricsExport"])).toBe(0);
    expect(disk()).not.toHaveProperty("metricsExport");
    // State the server keeps itself is put back by the save, and the command says so.
    const kept = everyBlock();
    kept.providers.custom.initialModelSelection = { status: "all-off", futureField: 1 };
    write(kept);
    errors.length = 0;
    expect(await handleConfigCommand(["unset", "providers.custom.initialModelSelection"])).toBe(1);
    expect(errors.join("\n")).toContain("is still in config.json");
  } finally { for (const spy of quiet) spy.mockRestore(); }
});

describe("lists", () => {
  test("ordinary list edits are written as given", () => {
    const document = everyBlock();
    document.disabledModels = ["custom/a", "custom/b"];
    document.subagentModels = ["custom/a", "custom/b"];
    plant(configFieldShape(), document, "$", new Set());
    delete document.agyDelegation.futureField;
    write(document);
    const config = loadConfig();
    config.disabledModels = ["custom/c", "custom/a"];
    config.subagentModels = ["custom/b"];
    config.combos!.duo!.targets = [{ provider: "custom", model: "c" }, { provider: "custom", model: "a" }];
    config.agyDelegation!.allowedWorkspaces = ["/b", "/a"];
    config.providers.custom!.models = ["m2", "m1"];
    config.codexModelVisibility = { mode: "include", routes: ["custom/z"] };
    saveConfig(config);
    const after = disk();
    expect(after.disabledModels).toEqual(["custom/c", "custom/a"]);
    expect(after.subagentModels).toEqual(["custom/b"]);
    expect(after.combos.duo.sessionPin).toEqual({ ttlMs: 60_000, futureField: FUTURE });
    expect(after.combos.duo.targets).toEqual([{ provider: "custom", model: "c" }, { provider: "custom", model: "a" }]);
    expect(after.agyDelegation.allowedWorkspaces).toEqual(["/b", "/a"]);
    expect(after.providers.custom.models).toEqual(["m2", "m1"]);
    expect(after.codexModelVisibility).toEqual({ mode: "include", routes: ["custom/z"], futureField: FUTURE });
  });

  const group = (id: string, credential: string, extra: Json = {}): Json => ({ id, credentials: [credential], ...extra });

  test("entries are matched by id across a reorder, an insert and a removal", () => {
    write({ ...getDefaultConfig(), pool: { credentialGroups: [group("a", "p:1", { futureField: "A" }), group("b", "p:2", { futureField: "B" }), group("c", "p:3")] } });
    const config = loadConfig();
    config.pool!.credentialGroups = [group("c", "p:3"), group("new", "p:9"), group("a", "p:8")] as never;
    saveConfig(config);
    expect(disk().pool.credentialGroups).toEqual([group("c", "p:3"), group("new", "p:9"), group("a", "p:8", { futureField: "A" })]);
  });

  test("removing the last entry this build can read keeps the ones it cannot", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const key = (id: string, extra: Json = {}): Json => ({ id, name: id, key: `ocx_${id}`, createdAt: AT, ...extra });
      const limited = key("K", { budgets: [{ id: "b1", metric: "tokens", limit: 100, period: "day", futureField: 1 }] });
      for (const live of [false, true]) {
        write({ ...getDefaultConfig(), apiKeys: [key("A"), limited] });
        const config = loadConfig();
        expect(config.apiKeys!.map(row => row.id)).toEqual(["A"]);
        if (live) armClaudeCodeBaseline(config);
        config.apiKeys = [];
        if (live) saveConfigPreservingClaudeCode(config);
        else saveConfig(config);
        expect(disk().apiKeys).toEqual([limited]);
      }
      const config = loadConfig();
      deleteConfigTopLevelKey(config, "apiKeys");
      saveConfig(config);
      expect(disk()).not.toHaveProperty("apiKeys");
    } finally { warn.mockRestore(); }
  });

  test("a list this build cannot read at all is not half replaced", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      write({ ...getDefaultConfig(), pool: { credentialGroups: [group("a", "unqualified", { futureField: "A" }), group("b", "p:2", { futureField: "B" })] } });
      const config = loadConfig();
      expect(config.pool?.credentialGroups).toBeUndefined();
      config.pool = { credentialGroups: [group("a", "p:1")] } as never;
      const before = disk();
      expect(() => saveConfig(config)).toThrow(ConfigUnreadableBlockError);
      expect(disk()).toEqual(before);
    } finally { warn.mockRestore(); }
  });

  test("only an entry without a unique id refuses an edit, and the file is unchanged", () => {
    const row = (extra: Json = {}): Json => ({ name: "ci", key: "ocx_datakey", createdAt: AT, ...extra });
    write({ ...getDefaultConfig(), apiKeys: [row({ pendingRotation: { id: "r", key: "ocx_next", createdAt: AT, expiresAt: AT, futureField: SECRET } })] });
    // An unrelated edit leaves the list alone, so position is enough.
    const config = loadConfig();
    config.port = 23999;
    const bytes = readFileSync(getConfigPath());
    const added = loadConfig();
    added.apiKeys = [...added.apiKeys!, { id: "second", name: "", key: "ocx_other", createdAt: AT }];
    let refusal: unknown;
    try { saveConfig(added); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ConfigUnknownFieldConflictError);
    expect((refusal as Error).message).toContain("apiKeys");
    expect((refusal as Error).message).not.toContain("sk-");
    expect(readFileSync(getConfigPath()).equals(bytes)).toBe(true);
    saveConfig(config);
    expect(disk().apiKeys[0].pendingRotation.futureField).toBe(SECRET);
    // The same edit without unknown fields is never refused.
    write({ ...getDefaultConfig(), apiKeys: [row()] });
    saveConfig(added);
    expect(disk().apiKeys).toHaveLength(2);
  });
});

test("messages name key paths and never a value", () => {
  const logged: string[] = [];
  const spies = (["log", "info", "warn", "error"] as const).map(method =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => { logged.push(values.map(String).join(" ")); }));
  try {
    const keyed = ["sk", "proj", "secretusedasakeyname0123456789abcdef"].join("-");
    // Joined at run time, like the values above.
    const vendorKeys = ["AIza", "xai-", "gsk_"].map(prefix => prefix + "Zq3".repeat(12));
    write({
      ...getDefaultConfig(),
      privacy: { maskEmails: false, futureField: SECRET, ...Object.fromEntries(vendorKeys.map(name => [name, 1])), [keyed]: 1, "line\nbreak": 1 },
      metricsExport: { enabled: false, futureField: { token: SECRET } },
    } satisfies Json as Json);
    const config = loadConfig() as OcxConfig;
    config.port = 23999;
    saveConfig(config);
    loadConfig();
    const text = [...logged, ...(readConfigDiagnostics().warnings ?? [])].join("\n");
    expect(text).toContain("privacy.futureField");
    for (const name of vendorKeys) expect(text).not.toContain(name);
    expect(text).toContain("metricsExport.futureField");
    expect(text).toContain('privacy."line\\nbreak"');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(keyed);
    expect(logged.filter(line => line.includes("privacy.futureField"))).toHaveLength(1);
    expect(disk().privacy[keyed]).toBe(1);
  } finally { for (const spy of spies) spy.mockRestore(); }
});
