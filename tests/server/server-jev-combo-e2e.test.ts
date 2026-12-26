import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readResponseSpill } from "../../src/responses/spill-store";
import { buildJevState } from "../../src/combos/jev";
import { readableAgentTaskText, sanitizeEncryptedContentInPlace, stripAgentMessageCiphertextInPlace } from "../../src/server/responses/encrypted-payload";
import { restoreLoweredAgentMessages } from "../../src/responses/item-provenance";
import {
  clearResponseStateMemoryForTests, copyPreviousResponseReplayProvenance, evictOldestResponseContinuationForBudget,
  expandPreviousResponseInput, flushResponseState, previousResponseRestoredPrefixLength, rememberResponseState,
} from "../../src/responses/state";
import { setPlatformForTests } from "../../src/lib/windows-secret-acl";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearComboSelectionState,
  clearComboTargetCooldowns,
  coolComboTarget,
} from "../../src/combos";
import { catalogModelSlug, clearGatherRoutedModelsInflight, gatherRoutedModels } from "../../src/codex/catalog";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { executeComboResponses } from "../../src/server/responses/core-combo";
import type { ResponsesDispatchers } from "../../src/server/responses/core-options";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { FERNET_TASK, ROUTING_ENVELOPE, agentMessage } from "../helpers/agent-task-recovery";
import { ManagementRequest } from "../helpers/management-auth";
import { activateJevQuotaEvidence, deactivateJevQuotaEvidence } from "../helpers/jev-quota-activation";
import { publishDecisionKeyQuota } from "../../src/providers/quota-decision-snapshot";
import { createTempHome } from "../helpers/temp-home";
import { resolveProviderApiKey } from "../../src/providers/api-key-resolve";

const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const targetRows = [
  { provider: "astra", model: "gpt-6-astra" },
  { provider: "sol", model: "gpt-5.6-sol" },
  { provider: "luna", model: "gpt-5.6-luna" },
] as const;

const previousTypesafeKey = process.env.TYPESAFE_API_KEY;
const previousJevKey = process.env.JEV_API_KEY;

beforeEach(() => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearGatherRoutedModelsInflight();
});

afterEach(() => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearGatherRoutedModelsInflight();
  if (previousTypesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = previousTypesafeKey;
  if (previousJevKey === undefined) delete process.env.JEV_API_KEY;
  else process.env.JEV_API_KEY = previousJevKey;
});

function modelProvider(model: string, efforts: string[]): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: `https://${model}.example.test/v1`,
    authMode: "key",
    apiKey: `key-${model}`,
    liveModels: false,
    models: [model],
    modelContextWindows: { [model]: 258_400 },
    modelMaxInputTokens: { [model]: 219_640 },
    modelInputModalities: { [model]: ["text", "image"] },
    modelReasoningEfforts: { [model]: efforts },
  };
}

function makeConfig(options: {
  jevFetch?: typeof fetch;
  jevKey?: string | null;
  providerOverrides?: Partial<Record<"astra" | "sol" | "luna", Partial<OcxProviderConfig>>>;
} = {}): OcxConfig {
  const jev: OcxProviderConfig = {
    adapter: "jev-decision",
    baseUrl: JEV_URL,
    authMode: "key",
    liveModels: false,
    ...(options.jevKey === null ? {} : { apiKey: options.jevKey ?? "typesafe-test-key" }),
    ...(options.jevFetch ? { fetch: options.jevFetch } : {}),
  };
  const astra = { ...modelProvider("gpt-6-astra", ["low", "medium", "high", "xhigh", "max"]), ...options.providerOverrides?.astra };
  const sol = { ...modelProvider("gpt-5.6-sol", ["low", "medium", "high", "xhigh", "max"]), ...options.providerOverrides?.sol };
  const luna = { ...modelProvider("gpt-5.6-luna", ["low", "medium", "high"]), ...options.providerOverrides?.luna };
  return {
    port: 0,
    defaultProvider: "astra",
    providers: { jev, astra, sol, luna },
    combos: {
      auto: {
        alias: "jev-auto",
        displayName: "JEV Auto",
        strategy: "jev",
        reasoningEffortMode: "adaptive",
        targets: targetRows.map(target => ({ ...target })),
      },
    },
  };
}

type ChildHandler = (
  body: Record<string, unknown>,
  logCtx: RequestLogContext,
  options?: Parameters<ResponsesDispatchers["handleResponses"]>[3],
) => Response | Promise<Response>;

function dispatchers(handler: ChildHandler): ResponsesDispatchers {
  return {
    async handleResponses(request, _config, logCtx, options) {
      return handler(await request.json() as Record<string, unknown>, logCtx, options);
    },
    async handleComboResponses() {
      throw new Error("nested combo dispatch is not expected");
    },
  };
}

async function execute(
  config: OcxConfig,
  handler: ChildHandler,
  raw: Record<string, unknown> = {},
  signal?: AbortSignal,
  parentLogCtx: RequestLogContext = { model: "", provider: "" },
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const body = {
    model: "jev-auto",
    input: "Implement the next step.",
    stream: false,
    ...raw,
  };
  const request = new Request("http://127.0.0.1/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const budget = createTranslatorBudget();
  try {
    return await executeComboResponses(
      request,
      body,
      "auto",
      config,
      parentLogCtx,
      { translatorBudget: budget, ...(signal ? { abortSignal: signal } : {}), ...extra },
      dispatchers(handler),
    );
  } finally {
    budget.dispose();
  }
}

function choiceFetch(
  choice: string,
  seen: Array<Record<string, unknown>> = [],
): typeof fetch {
  return (async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seen.push(payload);
    return Response.json({ answers: { route: { choice, confidence: 0.8 } } });
  }) as typeof fetch;
}

function success(model: string): Response {
  return Response.json({ id: `resp-${model}`, object: "response", status: "completed", model, output: [] });
}

describe("JEV delegated task replay", () => {
  let home: ReturnType<typeof createTempHome>;
  beforeEach(() => {
    home = createTempHome("ocx-jev-replay-");
    clearResponseStateMemoryForTests();
    setPlatformForTests("linux");
  });
  afterEach(() => {
    setPlatformForTests(null);
    clearResponseStateMemoryForTests();
    home.remove();
  });

  test.each(["memory", "snapshot", "spill"])("preserves private agent origins across %s replay", async storage => {
    const message = (kind: string, text: string) => ({ type: "agent_message", content: [
      { type: "input_text", text: "Message Type: " + kind + "\nSender: /root\nPayload:\n" },
      { type: "encrypted_content", encrypted_content: text },
    ] });
    const input = [message("NEW_TASK", "Run checks."), message("MESSAGE", "Explain this message format.")];
    expect(sanitizeEncryptedContentInPlace(input)).toBe(2);
    // A real user can send exactly the same bytes as the lowered reply.
    const user = structuredClone(input[1]);
    const output = [{ type: "function_call", call_id: "call_checks", name: "checks", arguments: "{}" }];
    const original = JSON.stringify([...input, ...output]);
    rememberResponseState({ input }, { id: "resp_agents", output });
    if (storage === "spill") expect(evictOldestResponseContinuationForBudget()).toBeGreaterThan(0);
    if (storage !== "memory") {
      await flushResponseState();
      if (storage === "spill") {
        const snapshot = JSON.parse(readFileSync(join(home.root, "responses-state.json"), "utf8"));
        const stub = snapshot.states[0][1];
        expect(stub.loweredAgentIndices).toEqual([0, 1]);
        const spill = readResponseSpill("resp_agents", stub.spill);
        expect(spill.ok).toBeTrue();
        if (spill.ok) expect(spill.payload).not.toHaveProperty("loweredAgentIndices");
      }
      clearResponseStateMemoryForTests();
    }
    const replay = expandPreviousResponseInput({ previous_response_id: "resp_agents", input: [] }) as { input: unknown[] };
    expect(JSON.stringify(replay.input)).toBe(original);
    const allowed = { readAgentText: readableAgentTaskText };
    const denied = { readAgentText: (text: string, fromSlot: boolean) => fromSlot ? "" : readableAgentTaskText(text) };
    expect(buildJevState(replay, [], allowed).task).toBe("Run checks.");
    expect(buildJevState(replay, [], denied).task).toBe("");
    expect(buildJevState(replay).task).toBe("");
    const restoredChild = structuredClone(replay);
    copyPreviousResponseReplayProvenance(replay, restoredChild);
    expect(buildJevState(restoredChild, [], denied).task).toBe("");

    const carried = expandPreviousResponseInput({
      previous_response_id: "resp_agents",
      input: [...JSON.parse(original), { type: "function_call_output", call_id: "call_checks", output: "ok" }],
    }) as { input: unknown[] };
    expect(previousResponseRestoredPrefixLength(carried)).toBe(0);
    expect(carried.input).toHaveLength(replay.input.length + 1);
    expect(buildJevState(carried, [], allowed).task).toBe("Run checks.");
    expect(buildJevState(carried, [], denied).task).toBe("");

    const child = structuredClone(carried);
    copyPreviousResponseReplayProvenance(carried, child);
    expect(buildJevState(child, [], denied).task).toBe("");
    child.input.push(user);
    const before = buildJevState(child, [], denied).task;
    expect(before).toContain("Explain this message format.");
    const fresh = expandPreviousResponseInput({ previous_response_id: "resp_agents", input: [...JSON.parse(original), user] });
    expect(buildJevState(fresh, [], denied).task).toBe(before);
    rememberResponseState(child, { id: "resp_user", output: [] });
    await flushResponseState();
    clearResponseStateMemoryForTests();
    const next = expandPreviousResponseInput({ previous_response_id: "resp_user", input: [message("FINAL_ANSWER", "Done.")] });
    expect(buildJevState(next, [], denied).task).toBe(before);
  });

  test.each(["snapshot", "spill"])("replays unknown %s history without sampling it after resave", async storage => {
    const input = [
      { type: "message", role: "user", content: [
        { type: "input_text", text: "Message Type: NEW_TASK\n" },
        { type: "input_text", text: "legacy slot" },
      ] },
      { role: "user", content: [{ type: "input_image", image_url: "legacy image" }] },
      { role: "assistant", content: "legacy assistant" },
      { type: "function_call", call_id: "call_1", name: "legacy tool", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "legacy output" },
    ];
    const legacy = { createdAt: Date.now(), items: input, providerOutputStart: input.length };
    writeFileSync(join(home.root, "responses-state.json"), JSON.stringify({ version: 2, states: [["resp_old", legacy]] }));
    const restored = expandPreviousResponseInput({ previous_response_id: "resp_old", input: [] }) as { input: unknown[] };
    expect(restored.input).toEqual(input);
    expect(buildJevState(restored)).toEqual(buildJevState({ input: [] }));
    rememberResponseState(restored, { id: "resp_legacy", output: [] });
    if (storage === "spill") {
      // Demote the old entry first, then the new continuation.
      expect(evictOldestResponseContinuationForBudget()).toBeGreaterThan(0);
      expect(evictOldestResponseContinuationForBudget()).toBeGreaterThan(0);
    }
    await flushResponseState();
    clearResponseStateMemoryForTests();
    const replay = expandPreviousResponseInput({ previous_response_id: "resp_legacy", input: [] }) as { input: unknown[] };
    expect(replay.input).toEqual(input);
    expect(buildJevState(replay)).toEqual(buildJevState({ input: [] }));
    const child = structuredClone(replay);
    copyPreviousResponseReplayProvenance(replay, child);
    child.input.push({ type: "function_call_output", call_id: "call_1", output: "fresh result" });
    expect(buildJevState(child).step).toEqual({ type: "tool_step", last_tool_output_tail: "fresh result" });
    const decisions: Array<Record<string, unknown>> = [];
    const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:high", decisions) });
    const requests: unknown[] = [];
    const dispatch: ChildHandler = body => {
      requests.push(body.input);
      return success(String(body.model));
    };
    const previous_response_id = "resp_legacy";
    expect((await execute(config, dispatch, { previous_response_id, input: [] })).status).toBe(200);
    expect(decisions).toHaveLength(0);
    const fresh = { role: "user", content: "Fresh task." };
    expect((await execute(config, dispatch, { previous_response_id, input: [fresh] })).status).toBe(200);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.state).toMatchObject({ task: "Fresh task." });
    expect(JSON.stringify(decisions)).not.toContain("legacy");
    expect(requests).toEqual([input, [...input, fresh]]);
  });

  test("rejects invalid lowered indices", () => {
    const items = [{ type: "message", role: "user", content: [
      { type: "input_text", text: "Message Type: NEW_TASK\nSender: /root\nPayload:\n" },
      { type: "input_text", text: "Run checks." },
    ] }];
    for (const indices of [null, [1], [-1], [0.5], ["0"]]) expect(restoreLoweredAgentMessages(items, indices)).toBeFalse();
    expect(restoreLoweredAgentMessages(items, [])).toBeTrue();
  });

  test.each([FERNET_TASK, "control metadata\n" + FERNET_TASK])("excludes stripped slots on replay", async payload => {
    const input = agentMessage([
      { type: "input_text", text: ROUTING_ENVELOPE },
      { type: "encrypted_content", encrypted_content: payload },
    ]);
    sanitizeEncryptedContentInPlace(input, { preserveUnknownOpaqueSlots: true });
    expect(stripAgentMessageCiphertextInPlace(input)).toBe(1);
    rememberResponseState({ input }, { id: "resp_stripped", output: [] });
    await flushResponseState();
    clearResponseStateMemoryForTests();
    const replay = expandPreviousResponseInput({ previous_response_id: "resp_stripped", input: [] });
    expect(replay).toMatchObject({ input });
    expect(buildJevState(replay, [], { readAgentText: readableAgentTaskText }).task).toBe("");
  });
});

describe("JEV Combo runtime", () => {
  test.each(["TypeSafe", "OpenAI Decisions"])("sends the v2-plaintext assignment to %s", async backend => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:high", jevRequests) });
    config.multiAgentMode = "v2-plaintext";
    if (backend === "OpenAI Decisions") {
      config.providers.decider = {
        ...config.providers.jev!, baseUrl: "https://api.openai.com/v1/decisions", defaultModel: "gpt-6-luna",
      };
      config.combos!.auto!.decisionProvider = "decider";
    }
    const assignment = "Fix the flaky retry test in the scheduler.";
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n\nRun the tests." }] },
      ...agentMessage([
        { type: "input_text", text: ROUTING_ENVELOPE },
        { type: "encrypted_content", encrypted_content: assignment },
      ]),
      { type: "configuration_update", reasoning: { effort: "high" } },
    ];
    const original = structuredClone(input);
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return success(String(body.model));
    }, { input });

    expect(response.status).toBe(200);
    expect(childBodies).toEqual([expect.objectContaining({ model: "sol/gpt-5.6-sol", input: original })]);
    expect(jevRequests).toHaveLength(1);
    expect(JSON.stringify(jevRequests)).not.toContain("AGENTS.md");
    if (backend === "OpenAI Decisions") expect(jevRequests[0]?.input).toContain(`Task: ${assignment}`);
    else expect(jevRequests[0]?.state).toMatchObject({ task: assignment });
  });

  test("keeps opaque, mixed and non-opted-in assignment slots out of the decision request", async () => {
    for (const [mode, payload] of [
      ["v2", "Private task."],
      ["v2-plaintext", "Z".repeat(80)],
      ["v2-plaintext", "control metadata\n" + FERNET_TASK],
    ] as const) {
      const requests: Record<string, unknown>[] = [];
      const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:high", requests) });
      config.multiAgentMode = "v2-plaintext";
      config.multiAgentModeByModel = { "jev-auto": mode };
      const input = [
        { role: "user", content: "Parent instructions." },
        ...agentMessage([
          { type: "input_text", text: ROUTING_ENVELOPE },
          { type: "encrypted_content", encrypted_content: payload },
        ]),
      ];
      const log: RequestLogContext = { model: "", provider: "" };
      await execute(config, body => success(String(body.model)), { input }, undefined, log);
      expect(log.jevDecision).toMatchObject({ gate: "no_state" });
      expect(requests).toHaveLength(0);
    }
  });

  test("records the selected target and JEV usage on the parent request", async () => {
    const config = makeConfig({
      jevFetch: (async () => Response.json({
        answers: { route: { choice: "sol/gpt-5.6-sol:high", confidence: 0.8 } },
        usage: { input_tokens: 11, output_tokens: 2 },
      })) as typeof fetch,
    });
    const parentLogCtx: RequestLogContext = { model: "", provider: "" };

    const response = await execute(
      config,
      body => success(String(body.model)),
      {},
      undefined,
      parentLogCtx,
    );

    expect(response.status).toBe(200);
    expect(parentLogCtx.jevDecision).toEqual({
      version: 1,
      comboId: "auto",
      selected: { provider: "sol", model: "gpt-5.6-sol", effort: "high" },
      gate: "apply",
      latencyMs: expect.any(Number),
      backend: "typesafe",
      confidence: 0.8,
      usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
    });
  });

  test.each(["xhigh", "low", "high"])("records caller high and JEV's forced %s on the request and attempt", async forced => {
    const config = makeConfig({ jevFetch: choiceFetch(`sol/gpt-5.6-sol:${forced}`) });
    const parentLog: RequestLogContext = { model: "", provider: "" };
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, (body, childLog) => {
      childBodies.push(body);
      childLog.requestedEffort = (body.reasoning as { effort: string }).effort;
      return success(String(body.model));
    }, { reasoning: { effort: "high", summary: "auto" } }, undefined, parentLog);

    expect(response.status).toBe(200);
    expect(childBodies).toEqual([expect.objectContaining({ reasoning: { effort: forced, summary: "auto" } })]);
    const expected = forced === "high" ? "high" : `high->${forced}`;
    expect(parentLog.requestedEffort).toBe(expected);
    expect(parentLog.attempts).toHaveLength(1);
    expect(parentLog.attempts![0]!.requestedEffort).toBe(expected);
  });

  test("preserves a later child effort transition after JEV's forced effort", async () => {
    const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:xhigh") });
    const parentLog: RequestLogContext = { model: "", provider: "" };

    const response = await execute(config, (body, childLog) => {
      expect(body.reasoning).toMatchObject({ effort: "xhigh" });
      childLog.requestedEffort = "xhigh->medium->low";
      return success(String(body.model));
    }, { reasoning: { effort: "high" } }, undefined, parentLog);

    expect(response.status).toBe(200);
    expect(parentLog.requestedEffort).toBe("high->xhigh->medium->low");
    expect(parentLog.attempts![0]!.requestedEffort).toBe("high->xhigh->medium->low");
  });

  test("keeps JEV's forced effort on the failed attempt without leaking it into fallback", async () => {
    const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:low") });
    const parentLog: RequestLogContext = { model: "", provider: "" };
    const efforts: string[] = [];

    const response = await execute(config, (body, childLog) => {
      const effort = (body.reasoning as { effort: string }).effort;
      efforts.push(effort);
      childLog.requestedEffort = effort;
      return String(body.model).startsWith("sol/")
        ? Response.json({ error: { message: "temporary outage" } }, { status: 503 })
        : success(String(body.model));
    }, { reasoning: { effort: "high" } }, undefined, parentLog);

    expect(response.status).toBe(200);
    expect(efforts).toEqual(["low", "high"]);
    expect(parentLog.requestedEffort).toBe("high");
    expect(parentLog.attempts?.map(attempt => attempt.requestedEffort)).toEqual(["high->low", "high"]);
  });

  test("retains today's label when the JEV target has no effort control", async () => {
    const config = makeConfig({
      jevFetch: choiceFetch("sol/gpt-5.6-sol:none"),
      providerOverrides: { sol: { modelReasoningEfforts: { "gpt-5.6-sol": [] } } },
    });
    const parentLog: RequestLogContext = { model: "", provider: "" };

    const response = await execute(config, (body, childLog) => {
      expect(body.reasoning).toEqual({ summary: "auto" });
      childLog.requestedEffort = undefined;
      return success(String(body.model));
    }, { reasoning: { effort: "high", summary: "auto" } }, undefined, parentLog);

    expect(response.status).toBe(200);
    expect(parentLog.requestedEffort).toBe("high");
    expect(parentLog.attempts![0]!.requestedEffort).toBe("high");
  });

  test("routes the initial call to JEV's allowlisted target and keeps direct/catalog rows", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      jevFetch: choiceFetch("sol/gpt-5.6-sol:high", jevRequests),
    });
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return success(String(body.model));
    }, {
      reasoning: { effort: "low", summary: "auto" },
      reasoning_effort: "max",
      thinking_budget: 8_000,
      thinking: { type: "enabled", budget_tokens: 8_000 },
      service_tier: "priority",
    });

    expect(response.status).toBe(200);
    expect(childBodies).toEqual([expect.objectContaining({
      model: "sol/gpt-5.6-sol",
      reasoning: { effort: "high", summary: "auto" },
    })]);
    expect(childBodies[0]).not.toHaveProperty("service_tier");
    expect(childBodies[0]).not.toHaveProperty("reasoning_effort");
    expect(childBodies[0]).not.toHaveProperty("thinking_budget");
    expect(childBodies[0]).not.toHaveProperty("thinking");
    expect(jevRequests).toHaveLength(1);
    expect(jevRequests[0]).toMatchObject({ model: "jev-latest" });

    const catalogConfig = makeConfig();
    delete (catalogConfig.providers.jev as OcxProviderConfig & { fetch?: typeof fetch }).fetch;
    const models = await gatherRoutedModels(catalogConfig);
    expect(models.filter(model => model.provider === "combo").map(catalogModelSlug)).toEqual(["jev-auto"]);
    for (const target of targetRows) {
      expect(models.some(model => model.provider === target.provider && model.id === target.model)).toBeTrue();
    }
    expect(models.some(model => model.provider === "jev")).toBeFalse();
  });

  test("replaces caller sentinel efforts with JEV's selected effort", async () => {
    for (const sentinel of ["none", "minimal"]) {
      const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:high") });
      const childBodies: Record<string, unknown>[] = [];

      const response = await execute(config, body => {
        childBodies.push(body);
        return success(String(body.model));
      }, {
        reasoning: { effort: sentinel, summary: "auto" },
        reasoning_effort: sentinel,
        thinking_budget: 8_000,
        thinking: { type: "enabled", budget_tokens: 8_000 },
      });

      expect(response.status).toBe(200);
      expect(childBodies).toEqual([expect.objectContaining({
        model: "sol/gpt-5.6-sol",
        reasoning: { effort: "high", summary: "auto" },
      })]);
      expect(childBodies[0]).not.toHaveProperty("reasoning_effort");
      expect(childBodies[0]).not.toHaveProperty("thinking_budget");
      expect(childBodies[0]).not.toHaveProperty("thinking");
    }
  });

  test("fails open to the first eligible target at medium without requiring a Combo default", async () => {
    delete process.env.TYPESAFE_API_KEY;
    delete process.env.JEV_API_KEY;
    let jevCalls = 0;
    const noKey = makeConfig({
      jevKey: null,
      jevFetch: (async () => {
        jevCalls += 1;
        return Response.json({});
      }) as typeof fetch,
    });
    const missingKeyBodies: Record<string, unknown>[] = [];
    const missingKey = await execute(noKey, body => {
      missingKeyBodies.push(body);
      return success(String(body.model));
    }, { reasoning: { effort: "max" }, service_tier: "priority" });

    expect(missingKey.status).toBe(200);
    expect(jevCalls).toBe(0);
    expect(missingKeyBodies[0]).toMatchObject({
      model: "astra/gpt-6-astra",
      reasoning: { effort: "medium" },
    });
    expect(missingKeyBodies[0]).not.toHaveProperty("service_tier");

    const invalidBodies: Record<string, unknown>[] = [];
    const invalid = makeConfig({ jevFetch: choiceFetch("attacker/model:max") });
    const invalidResponse = await execute(invalid, body => {
      invalidBodies.push(body);
      return success(String(body.model));
    });
    expect(invalidResponse.status).toBe(200);
    expect(invalidBodies[0]).toMatchObject({
      model: "astra/gpt-6-astra",
      reasoning: { effort: "medium" },
    });
  });

  test("uses ordinary Combo fallback once after a selected target fails", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({ jevFetch: choiceFetch("sol/gpt-5.6-sol:high", jevRequests) });
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return String(body.model).startsWith("sol/")
        ? Response.json({ error: { message: "temporary outage" } }, { status: 503 })
        : success(String(body.model));
    }, {
      reasoning: { effort: "low", summary: "auto" },
      service_tier: "priority",
    });

    expect(response.status).toBe(200);
    expect(jevRequests).toHaveLength(1);
    expect(childBodies).toHaveLength(2);
    expect(childBodies[0]).toMatchObject({
      model: "sol/gpt-5.6-sol",
      reasoning: { effort: "high", summary: "auto" },
    });
    expect(childBodies[0]).not.toHaveProperty("service_tier");
    expect(childBodies[1]).toMatchObject({
      model: "astra/gpt-6-astra",
      reasoning: { effort: "low", summary: "auto" },
      service_tier: "priority",
    });
  });

  test("defers reset-derived cooldown when an earlier same-provider target remains", async () => {
    const config = makeConfig({ jevFetch: choiceFetch("astra/gpt-5.6-sol:high") });
    config.providers.astra = {
      ...config.providers.astra!,
      models: ["gpt-6-astra", "gpt-5.6-sol"],
      modelContextWindows: {
        "gpt-6-astra": 258_400,
        "gpt-5.6-sol": 258_400,
      },
      modelMaxInputTokens: {
        "gpt-6-astra": 219_640,
        "gpt-5.6-sol": 219_640,
      },
      modelInputModalities: {
        "gpt-6-astra": ["text", "image"],
        "gpt-5.6-sol": ["text", "image"],
      },
      modelReasoningEfforts: {
        "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
        "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max"],
      },
    };
    config.combos!.auto!.targets = [
      { provider: "astra", model: "gpt-6-astra" },
      { provider: "astra", model: "gpt-5.6-sol" },
      { provider: "luna", model: "gpt-5.6-luna" },
    ];
    const cooldownDeferrals: Array<boolean | undefined> = [];

    const response = await execute(config, (body, _logCtx, options) => {
      cooldownDeferrals.push(options?.deferCodexResetDerivedCooldown);
      return success(String(body.model));
    });

    expect(response.status).toBe(200);
    expect(cooldownDeferrals).toEqual([true]);
  });

  test("offers only currently eligible targets to JEV", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      jevFetch: choiceFetch("sol/gpt-5.6-sol:low", jevRequests),
      providerOverrides: { luna: { disabled: true } },
    });
    coolComboTarget("auto", targetRows[0], { cooldownMs: 60_000 });

    const response = await execute(config, body => success(String(body.model)));

    expect(response.status).toBe(200);
    const questions = jevRequests[0]?.questions as {
      route?: { criteria?: Record<string, unknown> };
    };
    expect(Object.keys(questions.route?.criteria ?? {})).toEqual([
      "sol/gpt-5.6-sol:low",
      "sol/gpt-5.6-sol:medium",
      "sol/gpt-5.6-sol:high",
      "sol/gpt-5.6-sol:xhigh",
      "sol/gpt-5.6-sol:max",
    ]);
  });

  test("withholds lastResort targets from JEV under before-last-resort only while a normal target is offered", async () => {
    const criteriaFor = async (disableNormal: boolean): Promise<string[]> => {
      const jevRequests: Array<Record<string, unknown>> = [];
      const config = makeConfig({
        jevFetch: choiceFetch("luna/gpt-5.6-luna:low", jevRequests),
        ...(disableNormal ? { providerOverrides: { astra: { disabled: true }, sol: { disabled: true } } } : {}),
      });
      config.combos!.auto!.cooldownWaitPolicy = "before-last-resort";
      config.combos!.auto!.targets = targetRows.map(target =>
        target.provider === "luna" ? { ...target, lastResort: true } : { ...target });
      expect((await execute(config, body => success(String(body.model)))).status).toBe(200);
      const questions = jevRequests[0]?.questions as { route?: { criteria?: Record<string, unknown> } };
      return Object.keys(questions.route?.criteria ?? {});
    };

    const withNormal = await criteriaFor(false);
    expect(withNormal.some(key => key.startsWith("astra/"))).toBe(true);
    expect(withNormal.some(key => key.startsWith("luna/"))).toBe(false);
    // With no normal target reachable, the emergency target is still offered.
    expect(await criteriaFor(true)).toEqual([
      "luna/gpt-5.6-luna:low",
      "luna/gpt-5.6-luna:medium",
      "luna/gpt-5.6-luna:high",
    ]);
  });

  test("offers only each target's configured reasoning efforts and skips stale empty intersections", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      jevFetch: choiceFetch("sol/gpt-5.6-sol:medium", jevRequests),
    });
    config.combos!.auto!.targets = [
      { ...targetRows[0], reasoningEfforts: ["low", "high", "ultra"] },
      { ...targetRows[1], reasoningEfforts: ["medium"] },
      { ...targetRows[2], reasoningEfforts: ["ultra"] },
    ];
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return success(String(body.model));
    });

    expect(response.status).toBe(200);
    const criteria = (jevRequests[0]?.questions as {
      route: { criteria: Record<string, unknown> };
    }).route.criteria;
    expect(Object.keys(criteria)).toEqual([
      "astra/gpt-6-astra:low",
      "astra/gpt-6-astra:high",
      "sol/gpt-5.6-sol:medium",
    ]);
    expect(childBodies[0]).toMatchObject({
      model: "sol/gpt-5.6-sol",
      reasoning: { effort: "medium" },
    });
  });

  test("re-enumerates JEV choices after waiting for a cooldown to expire", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      jevFetch: choiceFetch("astra/gpt-6-astra:medium", jevRequests),
    });
    config.combos!.auto!.waitForCooldownMs = 1_000;
    const cooledAt = Date.now();
    for (const target of targetRows) {
      coolComboTarget("auto", target, { now: cooledAt, cooldownMs: 80 });
    }
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return success(String(body.model));
    });

    expect(response.status).toBe(200);
    expect(jevRequests).toHaveLength(1);
    expect(childBodies[0]?.model).toBe("astra/gpt-6-astra");
    const criteria = (jevRequests[0]?.questions as {
      route: { criteria: Record<string, { target: string }> };
    }).route.criteria;
    expect([...new Set(Object.values(criteria).map(option => option.target))]).toEqual([
      "astra/gpt-6-astra",
      "sol/gpt-5.6-sol",
      "luna/gpt-5.6-luna",
    ]);
  });

  test("represents an empty effort ladder as none and strips every caller effort control", async () => {
    const jevRequests: Array<Record<string, unknown>> = [];
    const config = makeConfig({
      jevFetch: choiceFetch("sol/gpt-5.6-sol:none", jevRequests),
      providerOverrides: { sol: { modelReasoningEfforts: { "gpt-5.6-sol": [] } } },
    });
    const childBodies: Record<string, unknown>[] = [];

    const response = await execute(config, body => {
      childBodies.push(body);
      return success(String(body.model));
    }, {
      reasoning: { effort: "high", summary: "auto" },
      reasoning_effort: "xhigh",
      thinking_budget: 8_000,
      thinking: { type: "enabled", budget_tokens: 8_000 },
    });

    expect(response.status).toBe(200);
    expect(Object.keys((jevRequests[0]?.questions as { route: { criteria: Record<string, unknown> } }).route.criteria))
      .toContain("sol/gpt-5.6-sol:none");
    expect(childBodies[0]).toMatchObject({
      model: "sol/gpt-5.6-sol",
      reasoning: { summary: "auto" },
    });
    expect(childBodies[0]).not.toHaveProperty("reasoning_effort");
    expect(childBodies[0]).not.toHaveProperty("thinking_budget");
    expect(childBodies[0]).not.toHaveProperty("thinking");
  });

  test("routes through a self-hosted decision service on loopback without any TypeSafe credential", async () => {
    process.env.TYPESAFE_API_KEY = "env-typesafe-secret";
    process.env.JEV_API_KEY = "env-jev-secret";
    const seen: Array<{ path: string; authorization: string | null; body: Record<string, unknown> }> = [];
    const decisionServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json() as Record<string, unknown>;
        seen.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), body });
        const criteria = (body.questions as { route: { criteria: Record<string, unknown> } }).route.criteria;
        const choice = Object.keys(criteria).includes("luna/gpt-5.6-luna:low") ? "luna/gpt-5.6-luna:low" : Object.keys(criteria)[0]!;
        const probabilities = Object.fromEntries(Object.keys(criteria).map(key => [key, key === choice ? 1 : 0]));
        return Response.json({
          model: body.model,
          answers: { route: { type: "choice", choice, probabilities, confidence: 0.9 } },
          usage: { input_tokens: 444, output_tokens: 1 },
        });
      },
    });
    try {
      const config = makeConfig();
      config.providers["ollama-tev1"] = {
        adapter: "jev-decision",
        baseUrl: `http://127.0.0.1:${decisionServer.port}/v1/systemone`,
        allowPrivateNetwork: true,
        defaultModel: "tev1:4b",
        liveModels: false,
      };
      config.combos!.auto!.decisionProvider = "ollama-tev1";
      const childBodies: Record<string, unknown>[] = [];
      const parentLogCtx: RequestLogContext = { model: "", provider: "" };

      const response = await execute(config, body => {
        childBodies.push(body);
        return success(String(body.model));
      }, {}, undefined, parentLogCtx);

      expect(response.status).toBe(200);
      expect(childBodies).toEqual([expect.objectContaining({
        model: "luna/gpt-5.6-luna",
        reasoning: expect.objectContaining({ effort: "low" }),
      })]);
      expect(parentLogCtx.jevDecision).toMatchObject({
        selected: { provider: "luna", model: "gpt-5.6-luna", effort: "low" },
        gate: "apply",
        chosenProbability: 1,
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.path).toBe("/v1/systemone");
      expect(seen[0]!.authorization).toBeNull();
      expect(seen[0]!.body.model).toBe("tev1:4b");
      const criteria = (seen[0]!.body.questions as { route: { criteria: Record<string, unknown> } }).route.criteria;
      expect(Object.values(criteria).every(value => typeof value === "string")).toBeTrue();
      expect(JSON.stringify(seen)).not.toContain("secret");

      // The management connection test uses the same row and reports it without TypeSafe wording.
      const probeRequest = new ManagementRequest("http://localhost/api/providers/test?name=ollama-tev1", { method: "POST" });
      const probe = await handleManagementAPI(probeRequest, new URL(probeRequest.url), config, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(await probe!.json()).toEqual({
        ok: true,
        latencyMs: expect.any(Number),
        message: "Connected. JEV decision service answered a decision probe.",
      });
      expect(seen).toHaveLength(2);

      // Without its own private-network opt-in the loopback row is refused before any send.
      config.providers["ollama-tev1"]!.allowPrivateNetwork = false;
      const refusedLogCtx: RequestLogContext = { model: "", provider: "" };
      const refused = await execute(config, body => success(String(body.model)), {}, undefined, refusedLogCtx);
      expect(refused.status).toBe(200);
      expect(refusedLogCtx.jevDecision).toMatchObject({ selected: { provider: "astra" }, gate: "network" });
      expect(seen).toHaveLength(2);

      // A decision service is never published as a routable catalog model.
      config.providers["ollama-tev1"]!.allowPrivateNetwork = true;
      const models = await gatherRoutedModels(config);
      expect(models.some(model => model.provider === "ollama-tev1")).toBeFalse();
      expect(seen).toHaveLength(2);
    } finally {
      decisionServer.stop(true);
    }
  });

  test("returns 499 without dispatching a model when the caller aborts during JEV", async () => {
    const controller = new AbortController();
    const reason = new DOMException("caller stopped", "AbortError");
    const jevFetch = (async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      queueMicrotask(() => controller.abort(reason));
    })) as typeof fetch;
    const config = makeConfig({ jevFetch });
    let modelDispatches = 0;

    const response = await execute(config, body => {
      modelDispatches += 1;
      return success(String(body.model));
    }, {}, controller.signal);

    expect(response.status).toBe(499);
    expect(modelDispatches).toBe(0);
  });

  test("a member denied while the JEV decision runs answers 403, not availability", async () => {
    // The decision call is a paid send and the operator can reload the denylist while it waits.
    // The decided target is then refused at revalidation; because nothing was ever dispatched,
    // the answer must be the policy refusal (403 `model_denied`) and never `combo_unavailable`,
    // which reads as a transient outage and invites a retry at the refused selector.
    const config = makeConfig({
      jevFetch: (async () => {
        // Every member the decision could pick is refused while the decision call is in flight.
        config.deniedModels = ["sol/gpt-5.6-sol", "astra/gpt-6-astra", "luna/gpt-5.6-luna"];
        return Response.json({ answers: { route: { choice: "sol/gpt-5.6-sol:high", confidence: 0.8 } } });
      }) as typeof fetch,
    });
    let modelDispatches = 0;

    const response = await execute(config, body => {
      modelDispatches += 1;
      return success(String(body.model));
    }, {}, undefined, { model: "", provider: "" }, { admissionScope: { providers: [], models: [] } });

    expect(modelDispatches).toBe(0);
    expect(response.status).toBe(403);
    const body = await response.json() as { error: { type: string; model: string } };
    expect(body.error.type).toBe("model_denied");
  });

  test("a JEV reselection onto another model obeys the fallback policy", async () => {
    // The decided target is denied while the decision call is in flight, so JEV falls back to an
    // eligible sibling. That replacement is a hop the configured policy refuses for this route,
    // and the pre-loop guard ran before the decision, against the original pick. Without a check
    // on the reselected destination the sibling is dispatched under a refused fallback.
    const config = makeConfig({
      jevFetch: (async () => {
        config.deniedModels = ["sol/gpt-5.6-sol"];
        return Response.json({ answers: { route: { choice: "sol/gpt-5.6-sol:high", confidence: 0.8 } } });
      }) as typeof fetch,
    });
    config.fallback = { routes: { "combo/auto": { model: false, provider: false } } };
    let modelDispatches = 0;

    const response = await execute(config, body => {
      modelDispatches += 1;
      return success(String(body.model));
    }, {}, undefined, { model: "", provider: "" }, { admissionScope: { providers: [], models: [] } });

    expect(modelDispatches).toBe(0);
    expect(response.status).toBe(503);
    const body = await response.json() as { error: { type: string } };
    expect(body.error.type).toBe("fallback_refused");
  });
});

test("JEV quota uses ordinary native alias resolution but preserves the configured target allowlist", async () => {
  const home = createTempHome("ocx-jev-native-quota-");
  try {
    activateJevQuotaEvidence();
    const seen: Array<Record<string, unknown>> = [];
    const config = makeConfig({ jevFetch: choiceFetch("astra/gemini-misleading:low", seen) });
    const provider = config.providers.astra!;
    provider.models = ["claude-gemini-preview", "gemini-3.8-flash"];
    provider.modelAliases = { "claude-gemini-preview": "gemini-misleading", "gemini-3.8-flash": "neutral" };
    provider.modelReasoningEfforts = { "claude-gemini-preview": ["low"], "gemini-3.8-flash": ["low"] };
    config.combos!.auto!.targets = [
      { provider: "astra", model: "gemini-misleading" }, { provider: "astra", model: "neutral" },
    ];
    config.combos!.auto!.decisionQuotaSignals = true;
    const observedAt = Date.now();
    // A real key producer observes its credential before capturing the policy fingerprint.
    resolveProviderApiKey(provider.apiKey);
    publishDecisionKeyQuota("astra", provider, [
      { window: "weekly", percent: 100, observedAt, family: "cla" },
      { window: "weekly", percent: 20, observedAt, family: "gem" },
    ]);
    const response = await execute(config, body => success(String(body.model)));
    expect(response.status).toBe(200);
    const questions = seen[0]!.questions as { route: { criteria: Record<string, { quota: { tier: string; used_percent: number } }> } };
    expect(Object.keys(questions.route.criteria)).toEqual(["astra/gemini-misleading:low", "astra/neutral:low"]);
    expect(questions.route.criteria["astra/gemini-misleading:low"]!.quota).toMatchObject({ tier: "nearly_exhausted", used_percent: 100 });
    expect(questions.route.criteria["astra/neutral:low"]!.quota).toMatchObject({ tier: "healthy", used_percent: 20 });
  } finally { deactivateJevQuotaEvidence(); home.remove(); }
});
