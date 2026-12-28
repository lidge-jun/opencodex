/**
 * Which Messages routes take the managed native lane (PF-08), and that the planner reports the
 * same rule: `nativeMessagesDeclineReason` (src/server/messages-native-eligibility.ts) and the
 * Messages candidates of `buildProtocolPlanSnapshot` (src/protocols/plan-snapshot.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProtocolPlanSnapshot, previewProtocolPlan } from "../../src/protocols/plan-snapshot";
import type { RouteResult } from "../../src/router";
import {
  isNativeMessagesRouteEligible,
  nativeMessagesDeclineReason,
} from "../../src/server/messages-native-eligibility";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-messages-native-eligibility-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

const ON = { protocols: { rollout: { managedMessagesNative: true } } } as Partial<OcxConfig>;

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "anth",
    providers: {
      anth: { adapter: "anthropic", baseUrl: "https://anth.example/v1", authMode: "key", apiKey: "ka", models: ["claude-x"] },
      anthoauth: { adapter: "anthropic", baseUrl: "https://anth.example/v1", authMode: "oauth", apiKey: "ko", models: ["claude-o"] },
      chat: { adapter: "openai-chat", baseUrl: "https://chat.example/v1", apiKey: "kc", models: ["m1"] },
    },
    combos: {
      pair: { strategy: "failover", targets: [{ provider: "anth", model: "claude-x" }, { provider: "chat", model: "m1" }] },
    },
    ...overrides,
  } as OcxConfig;
}

type RouteOverrides = Omit<Partial<RouteResult>, "provider"> & { adapter?: string; authMode?: string; provider?: Record<string, unknown> };

function route(overrides: RouteOverrides = {}): RouteResult {
  const { adapter = "anthropic", authMode, provider, ...rest } = overrides;
  return {
    providerName: "anth",
    modelId: "claude-x",
    routeKind: "direct",
    routeReason: "test",
    provider: { adapter, baseUrl: "https://anth.example/v1", apiKey: "ka", ...(authMode ? { authMode } : {}), ...provider },
    ...rest,
  } as unknown as RouteResult;
}

const TEXT_BODY = { messages: [{ role: "user", content: "fixture" }] };
const IMAGE_BODY = {
  messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }],
};

describe("native Messages decline reasons", () => {
  test("Advisor self-route is limited to its resolved provider and model", () => {
    const cfg = config({ ...ON, defaultProvider: "expert", advisor: { enabled: true, model: "shared" }, providers: {
      expert: { adapter: "anthropic", baseUrl: "https://expert.invalid", apiKey: "x", models: ["shared"] },
      anth: { adapter: "anthropic", baseUrl: "https://worker.invalid", apiKey: "x", models: ["shared"] },
    } });
    expect(nativeMessagesDeclineReason(route({ modelId: "shared" }), TEXT_BODY, cfg)).toBe("bridge-only-policy");
    expect(nativeMessagesDeclineReason(route({ providerName: "expert", modelId: "shared" }), TEXT_BODY, cfg)).toBeUndefined();
  });
  test.each([
    { label: "different fallback", fallbackModel: "custom/bar", reason: "bridge-only-policy" },
    { label: "no fallback", fallbackModel: undefined, reason: undefined },
    { label: "fallback is also the worker", fallbackModel: "custom/foo", reason: undefined },
  ])("a same-model Advisor selects the Messages lane using its $label", ({ fallbackModel, reason }) => {
    const cfg = config({ ...ON, defaultProvider: "custom",
      providers: { custom: { adapter: "anthropic", baseUrl: "https://worker.invalid/v1", authMode: "key", apiKey: "fixture", models: ["foo", "bar"] } },
      advisor: { enabled: true, model: "custom/foo", fallbackModel, policy: "manual", contextSharingConsent: "v1" },
    });
    const worker = route({ providerName: "custom", modelId: "foo", provider: cfg.providers.custom! });
    expect(nativeMessagesDeclineReason(worker, TEXT_BODY, cfg)).toBe(reason);
    expect(isNativeMessagesRouteEligible(worker, TEXT_BODY, cfg)).toBe(reason === undefined);
    const snapshot = buildProtocolPlanSnapshot(cfg, { model: "custom/foo", inbound: "messages", features: [] });
    expect(snapshot.candidates[0]).toMatchObject({ nativeEligible: reason === undefined, declineReasons: reason ? [reason] : [] });
    expect(previewProtocolPlan(cfg, { model: "custom/foo", inbound: "messages", features: [] }).mode)
      .toBe(reason ? "legacy-bridge" : "native");
  });
  test("the switch is checked first and defaults off", () => {
    expect(nativeMessagesDeclineReason(route(), TEXT_BODY, config())).toBe("rollout-disabled");
    expect(isNativeMessagesRouteEligible(route(), TEXT_BODY, config())).toBe(false);
  });

  test("an eligible managed-key Anthropic route has no reason", () => {
    expect(nativeMessagesDeclineReason(route(), TEXT_BODY, config(ON))).toBeUndefined();
    expect(nativeMessagesDeclineReason(route({ authMode: "key" }), TEXT_BODY, config(ON))).toBeUndefined();
    expect(isNativeMessagesRouteEligible(route(), TEXT_BODY, config(ON))).toBe(true);
  });

  test("each rule names its reason", () => {
    const on = config(ON);
    expect(nativeMessagesDeclineReason(route({ adapter: "openai-chat" }), TEXT_BODY, on)).toBe("cross-wire-ir");
    expect(nativeMessagesDeclineReason(route({ authMode: "oauth" }), TEXT_BODY, on)).toBe("auth-mode-not-native");
    expect(nativeMessagesDeclineReason(route({ authMode: "forward" }), TEXT_BODY, on)).toBe("auth-mode-not-native");
    expect(nativeMessagesDeclineReason(route({ routeKind: "policy" } as RouteOverrides), TEXT_BODY, on)).toBe("combo-or-policy-route");
    expect(nativeMessagesDeclineReason(route({ routeKind: "combo" } as RouteOverrides), TEXT_BODY, on)).toBe("combo-or-policy-route");
    expect(nativeMessagesDeclineReason(route(), TEXT_BODY, on, { effortRow: true })).toBe("effort-row");
    expect(nativeMessagesDeclineReason(route(), TEXT_BODY, on, { fastRow: true })).toBe("fast-row");
  });

  test("an image for a model declared text-only needs vision preprocessing", () => {
    const blind = route({ provider: { modelCapabilities: { "claude-x": { inputModalities: ["text"] } } } });
    expect(nativeMessagesDeclineReason(blind, IMAGE_BODY, config(ON))).toBe("vision-preprocessing");
    expect(nativeMessagesDeclineReason(blind, TEXT_BODY, config(ON))).toBeUndefined();
    expect(nativeMessagesDeclineReason(route(), IMAGE_BODY, config(ON))).toBeUndefined();
  });
});

describe("planner mirrors the native Messages rule", () => {
  test("switch off: the preview is unchanged (bridge, no decline reason)", () => {
    const snapshot = buildProtocolPlanSnapshot(config(), { model: "anth/claude-x", inbound: "messages", features: [] });
    expect(snapshot.candidates).toEqual([
      { provider: "anth", model: "claude-x", adapter: "anthropic", nativeEligible: false, declineReasons: [] },
    ]);
    expect(previewProtocolPlan(config(), { model: "anth/claude-x", inbound: "messages", features: [] }).mode).toBe("legacy-bridge");
  });

  test("switch on: a managed-key Anthropic candidate is native", () => {
    const snapshot = buildProtocolPlanSnapshot(config(ON), { model: "anth/claude-x", inbound: "messages", features: ["request.top_k"] });
    expect(snapshot.candidates).toEqual([
      { provider: "anth", model: "claude-x", adapter: "anthropic", nativeEligible: true, declineReasons: [] },
    ]);
    const plan = previewProtocolPlan(config(ON), { model: "anth/claude-x", inbound: "messages", features: ["request.top_k"] });
    expect(plan.mode).toBe("native");
    expect(plan.candidates[0]).toMatchObject({ requestPath: ["messages", "messages"], eligible: true });
    expect(plan.guaranteedFeatures).toEqual(["request.top_k"]);
  });

  test("switch on: OAuth and combo candidates report the rule that declined them", () => {
    const oauth = buildProtocolPlanSnapshot(config(ON), { model: "anthoauth/claude-o", inbound: "messages", features: [] });
    expect(oauth.candidates[0]).toMatchObject({ nativeEligible: false, declineReasons: ["auth-mode-not-native"] });
    const combo = buildProtocolPlanSnapshot(config(ON), { model: "combo/pair", inbound: "messages", features: [] });
    expect(combo.candidates[0]).toMatchObject({ provider: "anth", nativeEligible: false, declineReasons: ["combo-or-policy-route"] });
  });
});

test("Anthropic pool defaults do not change native eligibility for another provider", () => {
  const config = { providers: {}, anthropicAccountPool: { enabled: true } } as unknown as OcxConfig;
  const other = { providerName: "compatible", modelId: "claude-fixture", provider: { adapter: "anthropic", authMode: "key", baseUrl: "https://compatible.example" } } as RouteResult;
  expect(nativeMessagesDeclineReason(other, { messages: [] }, config)).toBe("rollout-disabled");
});

test("Anthropic legacy preference preserves another provider's explicit native preview and count", async () => {
  const conf = config(ON);
  conf.anthropicAccountPool = { enabled: true, nativeMessages: false };
  const plan = previewProtocolPlan(conf, { model: "anth/claude-x", inbound: "messages", features: [] });
  expect(plan.mode).toBe("native");
  const { nativeMessagesCountBody } = await import("../../src/server/messages-native");
  const source = { model: "anth/claude-x", messages: [{ role: "user", content: "fixture" }] };
  expect(nativeMessagesCountBody(conf, undefined, source, {})).toMatchObject({ model: "claude-x", messages: source.messages });
});


test("pool default, explicit opt-out, preview and actual count ingress agree without credentials or network", async () => {
  const { nativeMessagesCountBody } = await import("../../src/server/messages-native");
  const { handleClaudeCountTokens, estimateClaudeRequestTokens } = await import("../../src/server/claude-messages");
  const conf = config({
    defaultProvider: "anthropic",
    providers: { anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: ["claude-fixture"] } },
    anthropicAccountPool: { enabled: true },
    claudeCode: { nativePassthrough: false },
  });
  const body = { model: "anthropic/claude-fixture", messages: [{ role: "user", content: "Count this fixture" }] };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("count must not fetch"); }) as typeof globalThis.fetch;
  try {
    const source = structuredClone(body);
    const native = nativeMessagesCountBody(conf, conf.claudeCode, body, {});
    expect(native).toMatchObject({ model: "claude-fixture", messages: body.messages });
    // First-party native OAuth adds the Claude identity even without any stored credential.
    expect(native!.system).toEqual([{ type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." }]);
    const count = async () => {
      const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), conf);
      expect(response.status).toBe(200);
      return (await response.json()).input_tokens as number;
    };
    const nativeTokens = await count();
    expect(nativeTokens).toBeGreaterThan(estimateClaudeRequestTokens(body, body.model));
    expect(previewProtocolPlan(conf, { model: body.model, inbound: "messages", features: [] }).mode).toBe("native");
    for (const rollout of [{ managedMessagesNative: false }, { managedMessagesNativeOAuth: false }]) {
      conf.protocols = { rollout };
      expect(nativeMessagesCountBody(conf, conf.claudeCode, body, {})).toBeUndefined();
      expect(await count()).toBe(estimateClaudeRequestTokens(body, body.model));
      expect(previewProtocolPlan(conf, { model: body.model, inbound: "messages", features: [] }).mode).toBe("legacy-bridge");
    }
    conf.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
    conf.anthropicAccountPool!.nativeMessages = false;
    expect(nativeMessagesCountBody(conf, conf.claudeCode, body, {})).toBeUndefined();
    expect(await count()).toBe(estimateClaudeRequestTokens(body, body.model));
    expect(body).toEqual(source);
  } finally { globalThis.fetch = originalFetch; }
  expect(calls).toBe(0);
});

test("native count keeps a message output_config only with a beta that admits it", async () => {
  const { nativeMessagesCountBody } = await import("../../src/server/messages-native");
  const { captureAnthropicClientIdentity } = await import("../../src/adapters/anthropic/client-identity");
  const beta = "per-turn-control-2026-07-01";
  const user = { role: "user", content: "fixture" };
  const messages = [user, { role: "system", content: [], output_config: { effort: "high" } }];
  const observed = captureAnthropicClientIdentity(new Headers({
    "User-Agent": "claude-cli/2.1.296 (external, cli)", "X-App": "cli",
    "X-Claude-Code-Session-Id": "11111111-1111-4111-8111-111111111111",
    "X-Stainless-Lang": "js", "X-Stainless-Runtime": "node",
  }));
  const count = (headers?: Record<string, string>, identity?: typeof observed) => {
    const conf = config(ON);
    // No apiKey: counting needs no credential.
    conf.providers.anth = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", models: ["claude-x"], ...(headers ? { headers } : {}) };
    return nativeMessagesCountBody(conf, undefined, { model: "anth/claude-x", messages }, {}, identity, beta)?.messages;
  };
  expect(count()).toEqual([user]);
  expect(count(undefined, observed)).toEqual(messages);
  expect(count({ "Anthropic-Beta": beta })).toEqual(messages);
});
