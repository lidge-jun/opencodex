/** A switch that is turned on, or a file that grows, while something is already waiting. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { provisionRemoteHost } from "../../src/claude/remote-provision";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { handleSafetyCommand } from "../../src/cli/safety";
import { noteSubagentModelFailure, resetSubagentModelFallbackStateForTests } from "../../src/codex/subagent-model-fallback";
import { acquireConfigWriteLock, releaseConfigWriteLock } from "../../src/codex/config-write-lock";
import { syncCodexOnStartIfEnabled } from "../../src/codex/desired-state";
import { readPromptLayers, writeCustomLayers, type CustomLayer } from "../../src/codex/prompt-layers";
import { syncModelsToCodex } from "../../src/codex/sync";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { setFeaturesDisabled } from "../../src/features/feature-safety-store";
import { MAX_FILE_BYTES, readFeatureSafetyFile } from "../../src/features/kill-switches";
import { handleManagementAPI } from "../../src/server/management-api";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxConfig } from "../../src/types";
import { agentMessage, codexHeaders, encryptedInput, post, providerResponse, recoverySse, routedConfig } from "../helpers/agent-task-recovery";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
const KEYS = ["CODEX_HOME", "OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR"] as const;
const realFetch = globalThis.fetch;
let saved: (string | undefined)[] = [];
let root = "";
const off = () => disableInFile("client-writers");
const config = () => ({
  port: 10_100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["a"] } },
}) as unknown as OcxConfig;

beforeEach(() => {
  saved = KEYS.map(key => process.env[key]);
  root = openFeatureSafetyHome();
  process.env.CODEX_HOME = join(root, "codex");
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(root, "desktop");
  mkdirSync(process.env.CODEX_HOME);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  KEYS.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  closeFeatureSafetyHome();
});

describe("a disabled provider and a subagent turn", () => {
  let lease: SpendLedgerOwnerLease;
  let grokBin: string | undefined;
  beforeEach(() => {
    lease = acquireSpendLedgerOwner();
    resetSubagentModelFallbackStateForTests();
    // Never the Grok that is installed on this machine.
    grokBin = process.env.OPENCODEX_GROK_ACP_BIN;
    process.env.OPENCODEX_GROK_ACP_BIN = "/nonexistent/grok";
  });
  afterEach(() => {
    if (grokBin === undefined) delete process.env.OPENCODEX_GROK_ACP_BIN; else process.env.OPENCODEX_GROK_ACP_BIN = grokBin;
    resetSubagentModelFallbackStateForTests();
    lease.release();
  });

  function fixture() {
    const sent: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      sent.push(url);
      return url.includes("chatgpt.com")
        ? new Response(recoverySse("Do the task."), { headers: { "content-type": "text/event-stream" } })
        : providerResponse();
    }) as typeof fetch;
    const routed = routedConfig();
    routed.providers.local = { adapter: "grok-acp", baseUrl: "https://local.invalid", authMode: "key", keyOptional: true, models: ["grok-4.7"] } as OcxConfig["providers"][string];
    return { sent, routed };
  }
  const ask = (model: string, turn?: unknown) => new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...(turn ? { "x-codex-turn-metadata": JSON.stringify(turn) } : {}) },
    body: JSON.stringify({ model, stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }, ...(turn ? [{ type: "compaction_trigger" }] : [])] }),
  });
  const readable = () => agentMessage([{ type: "input_text", text: "do the work" }]);
  const expectRefused = async (response: Response) => {
    expect(await response.json()).toMatchObject({ error: { code: "feature_disabled" } });
    expect(response.status).toBe(403);
  };

  test.each([["readable", readable], ["encrypted", () => encryptedInput()]] as const)("a %s task for it is refused, not moved to the fallback chain", async (_name, input) => {
    const { sent, routed } = fixture();
    routed.subagentModelFallback = ["xai/grok-4.6", "gpt-5.6-sol"];
    noteSubagentModelFailure("local/grok-4.7", "429", routed);
    disableInFile("grok-acp");
    await expectRefused(await post(routed, "local/grok-4.7", input(), codexHeaders()));
    expect(sent).toEqual([]);
  });

  test("the log row of an early refusal names the provider, the model and the reason", async () => {
    const { routed } = fixture();
    disableInFile("grok-acp");
    const row = { model: "", provider: "" } as RequestLogContext;
    await expectRefused(await handleResponses(ask("local/grok-4.7"), routed, row, {}));
    expect(row).toMatchObject({ provider: "local", model: "grok-4.7", errorCode: "feature_disabled" });
  });

  // These settings name the destination themselves. The switch must neither add a hop nor take one away.
  test.each([
    ["shadow call", { shadowCallIntercept: { enabled: true, model: "xai/grok-4.6", sourceModels: ["grok-4.7"] } }, undefined],
    ["compaction", { compactionRouting: { model: "xai/grok-4.6" } }, { request_kind: "compaction", compaction: { trigger: "manual" } }],
  ] as const)("a configured %s destination is the same with the switch on and off", async (_name, setting, turn) => {
    const routes: string[][] = [];
    for (const disabled of [[], ["grok-acp"]]) {
      const { sent, routed } = fixture();
      Object.assign(routed, setting, { defaultProvider: "local" });
      disableInFile(...disabled);
      const response = await handleResponses(ask("grok-4.7", turn), routed, { model: "", provider: "" } as RequestLogContext, {});
      expect(response.status).toBe(200);
      routes.push(sent);
    }
    expect(routes[0]).toHaveLength(1);
    expect(routes[0]![0]).toContain("api.x.ai");
    expect(routes[1]).toEqual(routes[0]!);
  });

  test("control: with the switch on again, the same encrypted task does reach another provider", async () => {
    const { sent, routed } = fixture();
    routed.subagentModelFallback = ["xai/grok-4.6", "gpt-5.6-sol"];
    noteSubagentModelFailure("local/grok-4.7", "429", routed);
    await post(routed, "local/grok-4.7", encryptedInput(), codexHeaders());
    expect(sent.length).toBeGreaterThan(0);
  });

  test("an encrypted task outside a spawn is refused before its recovery sends anything", async () => {
    const { sent, routed } = fixture();
    disableInFile("grok-acp");
    const headers = codexHeaders();
    headers.delete("x-openai-subagent");
    await expectRefused(await post(routed, "local/grok-4.7", encryptedInput(), headers));
    expect(sent).toEqual([]);
  });
});

describe("client-writers turned on while a write is prepared", () => {
  test("Claude Desktop: not even the config folder appears", () => {
    saveConfig(config());
    const model = { provider: "mock", get id() { off(); return "a"; }, contextWindow: 128_000 };
    expect(writeDesktop3pConfig(10_100, [], [model], undefined, "static", undefined, undefined, { lockPath: join(root, "lifecycle.sqlite") }))
      .toMatchObject({ written: false, reason: "client_writers_disabled" });
    expect(existsSync(join(root, "desktop"))).toBe(false);
  });

  test("a remote host is not contacted", async () => {
    let calls = 0;
    const result = await provisionRemoteHost({
      host: "gpu-box", remotePort: 10_200, get configDir() { off(); return root; },
      runner: async () => { calls += 1; return { stdout: "", stderr: "", exitCode: 0, timedOut: false }; },
    } as Parameters<typeof provisionRemoteHost>[0]);
    expect(result).toMatchObject({ ok: false, reason: "client_writers_disabled" });
    expect(calls).toBe(0);
  });

  const put = (path: string, body: unknown, live: OcxConfig, deps: Parameters<typeof handleManagementAPI>[3] = {}) => {
    const url = new URL("http://127.0.0.1:10100" + path);
    return handleManagementAPI(new Request(url, {
      method: "PUT", headers: { host: url.host, origin: url.origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }), url, live, deps);
  };
  /** Send a request that has to wait for the Codex config lock, and turn the switch on during the wait. */
  async function whileWaiting(request: () => ReturnType<typeof put>): Promise<Response> {
    const held = await acquireConfigWriteLock(join(root, "codex", "config.toml"));
    if (!held.ok) throw new Error("setup");
    const pending = request();
    await Bun.sleep(150);
    off();
    releaseConfigWriteLock(held.handle);
    return (await pending)!;
  }

  test("a combined Codex settings request changes neither file", async () => {
    saveConfig({ ...config(), multiAgentMode: "v1" } as OcxConfig);
    const toml = join(root, "codex", "config.toml");
    writeFileSync(toml, "[agents]\nenabled = false\nmax_depth = 1\n");
    const before = [readFileSync(getConfigPath(), "utf8"), readFileSync(toml, "utf8")];
    const response = await whileWaiting(() => put("/api/v2", { multiAgentMode: "default", agentsEnabled: null, agentsMaxDepth: 2 }, loadConfig()));
    expect(await response.json()).toMatchObject({ code: "client_writers_disabled", retryable: false });
    expect(response.status).toBe(409);
    expect([readFileSync(getConfigPath(), "utf8"), readFileSync(toml, "utf8")]).toEqual(before);
  });

  test("the Codex question setting answers like the early refusal", async () => {
    saveConfig(config());
    writeFileSync(join(root, "codex", "config.toml"), "model = \"x\"\n");
    let toggles = 0;
    const response = await whileWaiting(() => put("/api/codex-auth/features/default-mode-request-user-input", { enabled: true }, loadConfig(),
      { toggleDefaultModeRequestUserInput: () => { toggles += 1; } }));
    expect(await response.json()).toMatchObject({ code: "client_writers_disabled", retryable: false });
    expect(response.status).toBe(409);
    expect(toggles).toBe(0);
  });

  const sync = (catalogWritten: boolean) => syncModelsToCodex(10_100, config(), null, {
    admitCodexWrite: async () => ({ kind: "admitted" }),
    refreshCodexModelCatalog: async () => ({ added: 2, path: "/tmp/catalog.json", catalogExists: true, catalogWritten, cacheSynced: catalogWritten, comboOmissions: [], refreshOutcome: "committed" }),
    injectCodexConfig: async (_port: number, _config: OcxConfig, options: { validateOnly?: boolean }) => options.validateOnly
      ? { success: true, message: "" }
      : { success: true, status: "skipped", skippedReason: "client-writers", message: "nothing was changed" },
    currentExternalCodexModelProvider: () => null,
  } as unknown as Parameters<typeof syncModelsToCodex>[3]);

  test("Codex sync: a catalog that was already written is reported", async () => {
    const result = await sync(true);
    expect(result).toMatchObject({ status: "catalog-only", skippedReason: "client-writers", ok: true, added: 2, catalogWritten: true, cacheSynced: true, refreshOutcome: "committed" });
    expect(result.message).toContain("catalog was refreshed");
    expect(await sync(false)).toMatchObject({ status: "skipped", skippedReason: "client-writers", catalogWritten: false });
    // The config was not written, so a start does not own the Codex routing.
    expect(await syncCodexOnStartIfEnabled(10_100, config(), async () => result)).toMatchObject({ catalogWritten: true, published: false });
  });
});

test("custom prompt layers: taking one out works while client-writers is off, any other change does not", () => {
  const paths = { configPath: join(root, "codex", "config.toml"), storePath: join(root, "codex", "layers.json") };
  const layer = (id: string, body: string): CustomLayer => ({ id, title: id, body, enabled: true });
  const [a, b, c] = [layer("aaaaaa", "One."), layer("bbbbbb", "Two."), layer("cccccc", "Three.")];
  const write = (layers: CustomLayer[]) => writeCustomLayers(layers, readPromptLayers(paths).revision, paths);
  expect(write([a, b, c]).ok).toBe(true);
  off();
  for (const refused of [[a, b, c, layer("dddddd", "Four.")], [a, { ...b, body: "Changed." }], [{ ...a, enabled: false }, b, c], [b, a], [a, a]]) {
    expect(write(refused)).toMatchObject({ ok: false, error: "client_writers_disabled" });
  }
  expect(readPromptLayers(paths).custom).toEqual([a, b, c]);
  expect(write([a, c]).ok).toBe(true);
  expect(readFileSync(paths.configPath, "utf8")).not.toContain("Two.");
  expect(write([]).ok).toBe(true);
  expect(readFileSync(paths.configPath, "utf8")).not.toContain("developer_instructions");
});

describe("feature-safety.json near its size limit", () => {
  const path = () => join(root, "feature-safety.json");
  const fill = (bytes: number) => {
    const names = Array.from({ length: 4_400 }, (_, i) => "future-" + String(i).padStart(4, "0"));
    const text = () => JSON.stringify({ version: 1, disabled: names });
    names[0] += "x".repeat(bytes - text().length);
    writeFileSync(path(), text());
    return names;
  };

  test("an edit stays readable and keeps the unknown names", () => {
    const names = fill(62_000);
    expect(setFeaturesDisabled(["grok-acp"], true)).toMatchObject({ changed: true });
    const state = readFeatureSafetyFile();
    expect(state.status).toBe("ok");
    expect([...state.disabled]).toEqual(["grok-acp"]);
    expect(state.unknown).toEqual(names);
  });

  test("an edit that cannot fit is refused and leaves the file alone", () => {
    fill(MAX_FILE_BYTES);
    const before = readFileSync(path(), "utf8");
    expect(() => setFeaturesDisabled(["grok-acp"], true)).toThrow("too large");
    expect(readFileSync(path(), "utf8")).toBe(before);
    expect(readdirSync(root).filter(name => name.startsWith("feature-safety"))).toEqual(["feature-safety.json"]);
  });
});

test("ocx safety does not wait for a proxy that never answers", async () => {
  let requests = 0;
  const hung = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60,
    fetch() { requests++; return new Promise<Response>(() => {}); },
  });
  const { log } = console;
  const lines: string[] = [];
  console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const started = Date.now();
  try {
    expect(await handleSafetyCommand(["disable", "grok-acp", "--json"], { baseUrl: "http://127.0.0.1:" + hung.port })).toBe(0);
  } finally { console.log = log; await hung.stop(true); }
  expect(requests).toBeGreaterThanOrEqual(1);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: true, changed: true, source: "local" });
  expect([...readFeatureSafetyFile().disabled]).toEqual(["grok-acp"]);
});

test("ocx safety does not wait for a proxy lookup that never ends", async () => {
  const { log } = console;
  const lines: string[] = [];
  console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
  const started = Date.now();
  try { expect(await handleSafetyCommand(["status", "--json"], { findLiveProxy: () => new Promise(() => {}) } as RuntimeApiDeps)).toBe(0); } finally { console.log = log; }
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(JSON.parse(lines.join("\n")).source).toBe("local");
});
