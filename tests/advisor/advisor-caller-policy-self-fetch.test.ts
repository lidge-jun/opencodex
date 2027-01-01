import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateAdvisor } from "../../src/lib/advisor-activation";
import { createServeOptions, type ServeOptionsContext } from "../../src/server/index/serve-options";
import { requestPolicyView } from "../../src/server/auth-cors";
import { tryAdmitTurn } from "../../src/server/lifecycle";
import { advisorBaseUrl } from "../../src/advisor/consult";
import { postLocalChatCompletion } from "../../src/lib/local-chat-completion";
import { registerAdvisorAdmissionPolicy, SIDECAR_ADMISSION_POLICY_HEADER, SIDECAR_INTERNAL_CAPABILITY_HEADER } from "../../src/server/advisor-admission-scope";
import { captureAdmissionPolicy } from "../../src/server/capture-admission-policy";
import { ADVISOR_INTERNAL_CAPABILITY_HEADER, internalCallCapability } from "../../src/lib/local-internal-call-capability";
import { readUsageEntries } from "../../src/usage/log";
import { proposeDelegationModel } from "../../src/server/management/codex-role-auto-assign";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { apiKeyBudgetStatuses, resetApiKeyBudgetRuntime, waitForApiKeyBudgetImportForTests } from "../../src/server/api-key-budgets/runtime";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { collectSse } from "../helpers/responses-conformance";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxApiKeyEntry, OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
const savedEnv = { token: process.env.OPENCODEX_API_AUTH_TOKEN, file: process.env.OCX_API_TOKEN_FILE };
let releaseSpendHome: (() => void) | undefined;
let scratch: string | undefined;
beforeEach(() => {
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  process.env.OCX_API_TOKEN_FILE = "missing-service-api-token-7894-r3";
  clearComboSelectionState();
  clearComboTargetCooldowns();
  releaseSpendHome = acquireOwnedSpendHome();
});
afterEach(() => {
  try { releaseSpendHome?.(); } finally {
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
    clearComboSelectionState();
    clearComboTargetCooldowns();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
    if (savedEnv.token === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN; else process.env.OPENCODEX_API_AUTH_TOKEN = savedEnv.token;
    if (savedEnv.file === undefined) delete process.env.OCX_API_TOKEN_FILE; else process.env.OCX_API_TOKEN_FILE = savedEnv.file;
  }
});

const HOST_KEY = "ocx_data_" + "h".repeat(40);
const CALLER_KEY = "ocx_data_" + "c".repeat(40);
const HUB_CLIENT_KEY = "ocx_data_" + "f".repeat(40);
const ADVICE = "Sequence the fix: token store first.";
const advisorCall = [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_adv_r3", type: "function",
    function: { name: "advisor", arguments: JSON.stringify({ question: "Where do I start?" }) } }] }, finish_reason: null }] },
  { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
];
const plain = [
  { choices: [{ delta: { content: "Continuing." }, finish_reason: null }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
];
const sse = (frames: unknown[]) => new Response(
  frames.map(frame => "data: " + JSON.stringify(frame)).join("\n\n") + "\n\ndata: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const completion = (content: string) => Response.json({
  choices: [{ message: { content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});
const key = (id: string, secret: string, extra: Partial<OcxApiKeyEntry> = {}): OcxApiKeyEntry =>
  ({ id, name: id, key: secret, createdAt: "2026-01-01T00:00:00.000Z", ...extra });

interface Harness { config: OcxConfig; workerBodies: string[]; expertCalls: number }

function harness(config: Omit<OcxConfig, "providers" | "advisor"> & { advisorModel: string }): Harness {
  const h = { workerBodies: [] as string[], expertCalls: 0 } as Harness;
  let leg = 0;
  const { advisorModel, ...rest } = config;
  h.config = {
    port: 10100,
    ...rest,
    providers: {
      worker: { adapter: "openai-chat", baseUrl: "https://worker.test/v1", apiKey: "w", models: ["deepseek-v4"], liveModels: false,
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          h.workerBodies.push(String(init?.body));
          return sse(leg++ === 0 ? advisorCall : plain);
        }) as typeof fetch },
      expert: { adapter: "openai-chat", baseUrl: "https://expert.test/v1", apiKey: "e", models: ["gpt-6-astra", "m"], liveModels: false,
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          h.expertCalls += 1;
          return JSON.parse(String(init?.body)).stream
            ? sse([{ choices: [{ delta: { content: ADVICE }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }])
            : completion(ADVICE);
        }) as typeof fetch },
    },
    advisor: { enabled: true, model: advisorModel, contextSharingConsent: "v1", effort: "high", policy: "manual" },
  } as OcxConfig;
  activateAdvisor(h.config);
  return h;
}

const publicServer = { timeout() {} };
const loopbackServer = { timeout() {} };
type ServerArg = Parameters<ReturnType<typeof createServeOptions>["fetch"]>[1];

function listener(config: OcxConfig) {
  const runAdmittedHttpTurn: ServeOptionsContext["runAdmittedHttpTurn"] = (req, _policy, work) => {
    const lease = tryAdmitTurn(undefined, req.signal)!;
    return work(lease).finally(() => { if (!lease.isTransferred()) lease.release(); });
  };
  return createServeOptions({
    config, deps: {}, runAdmittedHttpTurn,
    ingressForServer: (server: unknown) => server === loopbackServer ? "unauthenticated-loopback" : "public",
    loopbackPolicy: () => requestPolicyView(config, "127.0.0.1"),
    loopbackRouteAllowed: () => true,
    packageTreeIntegrity: { status: () => ({ ok: true }) },
  } as unknown as ServeOptionsContext);
}

interface SelfFetch { status: number; presented: string | null }

/** Every self-fetch re-enters the real listener the destination resolver chose. */
function routeSelfFetch(config: OcxConfig, serve: ReturnType<typeof listener>, viaLoopbackListener: boolean): SelfFetch[] {
  const seen: SelfFetch[] = [];
  const expected = advisorBaseUrl(config) + "/v1/chat/completions";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== expected) throw new Error("unexpected fetch: " + String(input));
    const res = await serve.fetch(new Request(expected, init),
      (viaLoopbackListener ? loopbackServer : publicServer) as unknown as ServerArg);
    seen.push({ status: res.status, presented: new Headers(init?.headers).get("x-opencodex-api-key") });
    return res;
  }) as typeof fetch;
  return seen;
}

async function workerTurn(serve: ReturnType<typeof listener>, callerKey?: string, ingress = publicServer) {
  const response = await serve.fetch(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "thread-r3-" + crypto.randomUUID(),
      ...(callerKey ? { "x-opencodex-api-key": callerKey } : {}) },
    body: JSON.stringify({ model: "worker/deepseek-v4", input: "Fix the failing auth tests", stream: true }),
  }), ingress as unknown as ServerArg);
  expect(response.status).toBe(200);
  const frames = await collectSse(response.body!);
  expect(frames.some(frame => frame.event === "response.completed")).toBe(true);
}

describe("a validated self-fetch key's paid-combo consent on a public bind's loopback listener", () => {
  function meteredHarness(consent: { host: boolean; caller: boolean; comboOptIn: boolean }) {
    return harness({
      hostname: "0.0.0.0",
      unauthenticatedLoopbackListener: { enabled: true, port: 10200 },
      apiKeys: [
        key("host", HOST_KEY, { allowMeteredComboTargets: consent.host }),
        key("caller", CALLER_KEY, { allowMeteredComboTargets: consent.caller }),
      ],
      combos: { inner: { ...(consent.comboOptIn ? { allowMeteredTargets: true } : {}),
        targets: [{ provider: "expert", model: "m", metered: true }] } },
      advisorModel: "combo/inner",
    });
  }

  test("consenting caller, host key and combo reach the metered target", async () => {
    const h = meteredHarness({ host: true, caller: true, comboOptIn: true });
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, true);
    await workerTurn(serve, CALLER_KEY);
    expect(seen).toEqual([{ status: 200, presented: HOST_KEY }]);
    expect(h.expertCalls).toBe(1);
    expect(h.workerBodies[1]!).toContain(ADVICE);
  });

  for (const [label, consent] of [
    ["the host key", { host: false, caller: true, comboOptIn: true }],
    ["the caller", { host: true, caller: false, comboOptIn: true }],
    ["the combo", { host: true, caller: true, comboOptIn: false }],
  ] as const) {
    test("a refusal by " + label + " still keeps the consult off the metered target", async () => {
      const h = meteredHarness(consent);
      const serve = listener(h.config);
      const seen = routeSelfFetch(h.config, serve, true);
      await workerTurn(serve, CALLER_KEY);
      expect(seen.length).toBe(1);
      expect(seen[0]!.status).not.toBe(200);
      expect(h.expertCalls).toBe(0);
      expect(h.workerBodies[1]!).toContain("opencodex_advisor_unavailable");
    });
  }

  test("an unkeyed caller on the loopback listener is still refused the metered target", async () => {
    const h = meteredHarness({ host: true, caller: true, comboOptIn: true });
    const response = await listener(h.config).fetch(new Request("http://127.0.0.1:10200/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencodex-api-key": HOST_KEY },
      body: JSON.stringify({ model: "combo/inner", messages: [{ role: "user", content: "hi" }], stream: false }),
    }), loopbackServer as unknown as ServerArg);
    expect(response.status).not.toBe(200);
    expect(h.expertCalls).toBe(0);
  });
});

describe("the credential a loopback-bind self-fetch presents", () => {
  function installHubClientToken() {
    scratch = mkdtempSync(join(tmpdir(), "ocx-7894-r3-"));
    const file = join(scratch, "service-api-token");
    writeFileSync(file, HUB_CLIENT_KEY + "\n");
    process.env.OCX_API_TOKEN_FILE = file;
  }

  test("an installed hub client token this proxy does not admit is not presented to Advisor", async () => {
    installHubClientToken();
    const h = harness({ hostname: "127.0.0.1", advisorModel: "expert/gpt-6-astra" });
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, false);
    await workerTurn(serve);
    expect(seen).toEqual([{ status: 200, presented: null }]);
    expect(h.expertCalls).toBe(1);
    expect(h.workerBodies[1]!).toContain(ADVICE);
  });

  test("a recognized restricted key behind that token still binds the consult", async () => {
    installHubClientToken();
    const h = harness({ hostname: "127.0.0.1", advisorModel: "expert/gpt-6-astra",
      apiKeys: [key("host", HOST_KEY, { allowedProviders: ["worker"], allowedModels: ["worker/deepseek-v4"] })] });
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, false);
    await workerTurn(serve);
    expect(seen).toEqual([{ status: 403, presented: HOST_KEY }]);
    expect(h.expertCalls).toBe(0);
    expect(h.workerBodies[1]!).toContain("opencodex_advisor_unavailable");
  });

  test("a routed sidecar self-fetch does not present the unadmitted hub client token", async () => {
    installHubClientToken();
    const h = harness({ hostname: "127.0.0.1", advisorModel: "expert/gpt-6-astra" });
    const seen = routeSelfFetch(h.config, listener(h.config), false);
    const registration = registerAdvisorAdmissionPolicy(captureAdmissionPolicy(h.config));
    try {
      const outcome = await postLocalChatCompletion({
        config: h.config, label: "routed describe", logTag: "vision", timeoutMs: 10_000, maxResponseBytes: 64_000,
        headers: { [SIDECAR_ADMISSION_POLICY_HEADER]: registration.token, [SIDECAR_INTERNAL_CAPABILITY_HEADER]: internalCallCapability() },
        body: { model: "expert/gpt-6-astra", messages: [{ role: "user", content: "describe" }] },
      });
      expect(outcome).toEqual({ text: ADVICE });
      expect(seen).toEqual([{ status: 200, presented: null }]);
    } finally { registration.release(); }
  });
});

describe("the credential a self-fetch presents to a bind that requires admission", () => {
  const FLEET_KEY = "ocx_data_" + "e".repeat(40);
  test.each([
    ["disabled", { disabled: true }],
    ["expired", { expiresAt: "2026-01-02T00:00:00.000Z" }],
  ] as const)("a first key that is %s is never offered; the first active key carries the consult", async (_label, inactive) => {
    const h = harness({ hostname: "0.0.0.0", advisorModel: "expert/gpt-6-astra",
      apiKeys: [key("host", HOST_KEY, inactive), key("fleet", FLEET_KEY), key("caller", CALLER_KEY)] });
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, false);
    await workerTurn(serve, CALLER_KEY);
    expect(seen).toEqual([{ status: 200, presented: FLEET_KEY }]);
    expect(h.expertCalls).toBe(1);
    expect(h.workerBodies[1]!).toContain(ADVICE);
  });
});

describe("whose budget a self-fetch's consumption counts against", () => {
  const previousHome = process.env.OPENCODEX_HOME;
  let budgetHome = "";
  beforeEach(() => {
    budgetHome = mkdtempSync(join(tmpdir(), "ocx-self-fetch-budgets-"));
    // The spend lease follows the home: take it again inside this one.
    releaseSpendHome?.();
    process.env.OPENCODEX_HOME = budgetHome;
    releaseSpendHome = acquireOwnedSpendHome();
    resetApiKeyBudgetRuntime();
    clearRequestLogsForTests();
  });
  afterEach(async () => {
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    await waitForApiKeyBudgetImportForTests();
    resetApiKeyBudgetRuntime();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(budgetHome);
  });

  test("a consult the caller's key caused counts against that key, never the self-fetch key", async () => {
    const expertBudget = () => [{ id: "expert", metric: "requests" as const, limit: 10, period: "month" as const, provider: "expert" }];
    const host = key("host", HOST_KEY, { budgets: expertBudget() });
    const caller = key("caller", CALLER_KEY, { budgets: expertBudget() });
    const h = harness({ hostname: "0.0.0.0", advisorModel: "expert/gpt-6-astra", apiKeys: [host, caller] });
    apiKeyBudgetStatuses(host);
    await waitForApiKeyBudgetImportForTests();
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, false);
    await workerTurn(serve, CALLER_KEY);
    // The consult was admitted with the self-fetch key, but the caller's turn caused it.
    expect(seen).toEqual([{ status: 200, presented: HOST_KEY }]);
    expect(apiKeyBudgetStatuses(caller)[0]?.used).toBe(1);
    expect(apiKeyBudgetStatuses(host)[0]?.used).toBe(0);

    const direct = await serve.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencodex-api-key": CALLER_KEY, [ADVISOR_INTERNAL_CAPABILITY_HEADER]: "1" },
      body: JSON.stringify({ model: h.config.advisor!.model, messages: [{ role: "user", content: "hi" }], requestKind: "advisor" }),
    }), publicServer as unknown as ServerArg);
    await direct.text();
    expect(direct.status).toBe(200);
    for (const rows of [getRequestLogEntries(), readUsageEntries()]) {
      const expert = rows.filter(row => row.provider === "expert");
      expect(expert.map(row => [row.model, row.apiKeyId, row.requestKind])).toEqual([
        ["gpt-6-astra", "caller", "advisor"],
        ["gpt-6-astra", "caller", undefined],
      ]);
      expect(rows.filter(row => row.provider === "worker").map(row => row.requestKind)).toEqual([undefined]);
      const logged = JSON.stringify(rows);
      expect([HOST_KEY, CALLER_KEY, internalCallCapability()].some(secret => logged.includes(secret))).toBe(false);
    }
  });

  test("a consult a loopback caller caused is logged as loopback and charges nothing to the self-fetch key", async () => {
    const host = key("host", HOST_KEY, { budgets: [{ id: "expert", metric: "requests", limit: 10, period: "month", provider: "expert" }] });
    const h = harness({ hostname: "0.0.0.0", advisorModel: "expert/gpt-6-astra", apiKeys: [host] });
    apiKeyBudgetStatuses(host);
    await waitForApiKeyBudgetImportForTests();
    const serve = listener(h.config);
    const seen = routeSelfFetch(h.config, serve, false);
    await workerTurn(serve, undefined, loopbackServer);
    // The bind requires admission, so the consult presented the self-fetch key to the public listener.
    expect(seen).toEqual([{ status: 200, presented: HOST_KEY }]);
    const consult = getRequestLogEntries().filter(entry => entry.provider === "expert");
    expect(consult.map(entry => [entry.admissionKind, entry.apiKeyId])).toEqual([["loopback", undefined]]);
    expect(apiKeyBudgetStatuses(host)[0]?.used).toBe(0);
  });

  test("role sizing the operator asks for is logged as loopback and charges nothing to the self-fetch key", async () => {
    const host = key("host", HOST_KEY, { budgets: [{ id: "expert", metric: "requests", limit: 10, period: "month", provider: "expert" }] });
    const h = harness({ hostname: "0.0.0.0", advisorModel: "expert/gpt-6-astra", apiKeys: [host] });
    apiKeyBudgetStatuses(host);
    await waitForApiKeyBudgetImportForTests();
    const seen = routeSelfFetch(h.config, listener(h.config), false);
    await proposeDelegationModel({ config: h.config, work: "Fix the failing auth tests", offered: [], models: [], sizingModel: "expert/gpt-6-astra" });
    expect(seen).toEqual([{ status: 200, presented: HOST_KEY }]);
    const sizing = getRequestLogEntries().filter(entry => entry.provider === "expert");
    expect(sizing.map(entry => [entry.admissionKind, entry.apiKeyId])).toEqual([["loopback", undefined]]);
    expect(sizing[0]).not.toHaveProperty("requestKind");
    expect(apiKeyBudgetStatuses(host)[0]?.used).toBe(0);
  });

  test("role sizing on a keyed public bind reaches a metered target only through a combo that opted in", async () => {
    const host = key("host", HOST_KEY, { allowMeteredComboTargets: true,
      budgets: [{ id: "expert", metric: "requests", limit: 10, period: "month", provider: "expert" }] });
    const meteredTarget = [{ provider: "expert", model: "m", metered: true }];
    const h = harness({ hostname: "0.0.0.0", advisorModel: "expert/gpt-6-astra", apiKeys: [host],
      combos: { opted: { allowMeteredTargets: true, targets: meteredTarget }, closed: { targets: meteredTarget } } });
    apiKeyBudgetStatuses(host);
    await waitForApiKeyBudgetImportForTests();
    const seen = routeSelfFetch(h.config, listener(h.config), false);
    const size = (sizingModel: string) =>
      proposeDelegationModel({ config: h.config, work: "Fix the failing auth tests", offered: [], models: [], sizingModel });
    await size("combo/opted");
    expect(seen).toEqual([{ status: 200, presented: HOST_KEY }]);
    expect(h.expertCalls).toBe(1);
    await size("combo/closed");
    expect(seen.length).toBe(2);
    expect(seen[1]!.status).not.toBe(200);
    expect(h.expertCalls).toBe(1);
    expect(apiKeyBudgetStatuses(host)[0]?.used).toBe(0);
  });
});
