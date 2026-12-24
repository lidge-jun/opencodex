/**
 * End-to-end advisor wiring through handleResponses — the PR1 acceptance proof:
 *
 * A routed worker (openai-chat provider "worker") runs with the advisor enabled. The loopback
 * expert call is intercepted in-process and forwarded to handleChatCompletions, which routes it
 * to a DIFFERENT provider ("expert") — proving Worker and Advisor can come from different
 * providers through the routing authority.
 *
 * The critical test: with policy=preflight, the worker NEVER calls the advisor tool, yet the
 * expert is consulted exactly once and the advice reaches the worker's next upstream request.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { activateAdvisor } from "../../src/lib/advisor-activation";
import { setAdvisorPlanFactory } from "../../src/server/responses/advisor-plan-slot";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import type { TranslatorBudget } from "../../src/lib/translator-budget";
import { handleResponses } from "../../src/server/responses/core";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { RequestLogContext } from "../../src/server/request-log";
import { collectSse } from "../helpers/responses-conformance";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { internalCallCapability } from "../../src/lib/local-internal-call-capability";
import type { OcxConfig } from "../../src/types";
import { advisorActivityStore } from "../../src/advisor/activity";
import { resolveDataPlaneAdmissionSecret } from "../../src/server/auth-cors";
import { scanEventsForWebSearch } from "../../src/web-search/loop";
import type { AdapterEvent } from "../../src/types";

const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
});

const logCtx = { model: "", provider: "" };

const ADVISOR_ADVICE = "Sequence the fix: token store first, then the refresh window.";

function sse(frames: unknown[]): Response {
  const body = frames.map(frame => `data: ${JSON.stringify(frame)}`).join("\n\n") + "\n\ndata: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function chatCompletion(content: string): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 },
  }), { headers: { "Content-Type": "application/json" } });
}

/** Worker leg 1: the model calls `advisor`. Worker leg 2+: plain text. */
function workerProviderFetch(legs: unknown[][], captured: string[]) {
  let leg = 0;
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured.push(String(init?.body));
    recordHeaders(providerSeenHeaders.worker, init);
    const events = legs[Math.min(leg, legs.length - 1)]!;
    leg += 1;
    return sse(events);
  }) as typeof fetch;
}

/** Headers each provider actually received, so forwarding can be asserted. */
const providerSeenHeaders: { worker: Record<string, string>[]; expert: Record<string, string>[] } = { worker: [], expert: [] };

function recordHeaders(bucket: Record<string, string>[], init?: RequestInit): void {
  bucket.push(Object.fromEntries(new Headers(init?.headers).entries()));
}

function advisorConfig(advisor: OcxConfig["advisor"], workerFetch: typeof fetch): OcxConfig {
  const config = {
    port: 10100,
    providers: {
      worker: {
        adapter: "openai-chat",
        baseUrl: "https://worker.test/v1",
        apiKey: "worker-key",
        models: ["deepseek-v4"],
        fetch: workerFetch,
      },
      expert: {
        adapter: "openai-chat",
        baseUrl: "https://expert.test/v1",
        apiKey: "expert-key",
        models: ["gpt-6-astra"],
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          recordHeaders(providerSeenHeaders.expert, init);
          return chatCompletion(ADVISOR_ADVICE);
        }) as typeof fetch,
      },
    },
    ...(advisor ? { advisor } : {}),
  } as OcxConfig;
  activateAdvisor(config);
  return config;
}

const advisorCallFramesWith = (args: object, name = "advisor") => [
  { choices: [{ delta: { content: "Let me consult the expert." }, finish_reason: null }] },
  {
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id: "call_adv_1",
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
      finish_reason: null,
    }],
  },
  { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
];
const advisorCallFramesFor = (question?: string) => advisorCallFramesWith({ question });
const advisorCallFrames = advisorCallFramesFor("Where do I start?");

function anthropicAdvisorCall(): Response {
  return sse([
    { type: "message_start", message: { id: "msg_worker", model: "claude-fixture", usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_adv_1", name: "advisor", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"question":"Where do I start?"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ]);
}

const plainFrames = (text: string) => [
  { choices: [{ delta: { content: text }, finish_reason: null }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
];

/**
 * The advisor's loopback consultation re-enters through /v1/chat/completions on 127.0.0.1 —
 * serve it in-process through the real chat handler so the fence header, routing, and provider
 * isolation all execute for real.
 */
function loopbackInterceptor(config: OcxConfig, recorder: { chatRequests: string[] }) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/v1/chat/completions")) {
      recorder.chatRequests.push(String(init?.body));
      const req = new Request(url, init);
      return await handleChatCompletions(req, config, { model: "", provider: "" });
    }
    throw new Error(`unexpected external fetch during advisor test: ${url}`);
  }) as typeof fetch;
}

function stubExaSearch() {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("exa.ai")) {
      return Response.json({ results: [{ title: "Fixture source", url: "https://example.test/source", text: "search evidence" }] });
    }
    return inner(input, init);
  }) as typeof fetch;
}

function workerRequest(input: unknown, threadId?: string, stream = true, tools?: unknown[], toolChoice?: unknown) {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-advisor" })}`,
      "chatgpt-account-id": "acct-advisor",
      // Codex sends `thread-id`; it is the ledger's conversation identity.
      ...(threadId ? { "thread-id": threadId } : {}),
    },
    body: JSON.stringify({
      model: "worker/deepseek-v4", input, stream,
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    }),
  });
}

describe("advisor responses wiring (end-to-end)", () => {
  test("native goal advice adds a consultation while preserving the worker dispatch", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const advisorBodies: string[] = [];
    const run = async (enabled: boolean) => {
      const config = advisorConfig({ enabled, policy: "goal", model: "expert/gpt-6-astra", contextSharingConsent: "v1" }, workerProviderFetch([], []));
      config.providers.worker!.adapter = "openai-responses";
      config.providers.worker!.baseUrl = "https://chatgpt.com/backend-api/codex";
      config.providers.worker!.authMode = "forward";
      config.providers.worker!.fetch = (async (_url, init) => {
        workerBodies.push(String(init?.body));
        return sse([{ type: "response.completed", response: { id: `resp-cost-${enabled}`, status: "completed",
          output: [{ type: "message", id: `msg-cost-${enabled}`, role: "assistant", content: [{ type: "output_text", text: "Done.", annotations: [] }] }],
          usage: { input_tokens: 10, output_tokens: 2 } } }]);
      }) as typeof fetch;
      config.providers.expert!.fetch = (async (_url, init) => {
        advisorBodies.push(String(init?.body));
        return chatCompletion(JSON.stringify({ progress: "progress", completion: "candidate", evidence: "Tests pass", next: "Verify." }));
      }) as typeof fetch;
      loopbackInterceptor(config, { chatRequests: [] });
      const body = { model: "worker/deepseek-v4", stream: false,
        client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "cost-fixture", turn_id: "turn-1", turn_trigger: "goal" }) },
        input: [
          { type: "function_call_output", id: "goal-cost-fixture", name: "goal_objective", namespace: "agent", output: "Finish." },
          { type: "function_call", call_id: "tool-1", name: "shell", arguments: "{}" },
          { type: "function_call_output", call_id: "tool-1", output: "Tests pass" },
        ] };
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "cost-fixture",
          authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-advisor" })}`, "chatgpt-account-id": "acct-advisor" },
        body: JSON.stringify(body),
      }), config, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe("completed");
    };
    await run(false);
    await run(true);
    expect(workerBodies).toHaveLength(2);
    expect(advisorBodies).toHaveLength(1);
    expect(workerBodies[1]!.length).toBeGreaterThan(workerBodies[0]!.length);
  });

  test.each([
    { label: "opted-in goal", consent: "v1", input: [
      { type: "function_call_output", id: "goal-fixture", name: "goal_objective", namespace: "agent", output: "Finish the implementation." },
      { type: "function_call", call_id: "tool-1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "tool-1", output: "Tests pass" },
    ], trigger: "goal", preflight: true },
    { label: "goal without tool evidence", consent: "v1", input: [
      { type: "function_call_output", id: "goal-fixture", name: "goal_objective", namespace: "agent", output: "Finish the implementation." },
    ], trigger: "goal", preflight: false },
    { label: "missing consent", consent: undefined, input: [
      { type: "function_call_output", id: "goal-fixture", name: "goal_objective", namespace: "agent", output: "Finish the implementation." },
    ], trigger: "goal", preflight: false },
    { label: "malformed goal metadata", consent: "v1", input: [
      { type: "function_call_output", id: "goal-fixture", name: "goal_objective", namespace: "agent", output: "Finish the implementation." },
    ], trigger: "{bad-json", preflight: false },
    { label: "non-goal turn", consent: "v1", input: [
      { type: "function_call_output", id: "goal-fixture", name: "goal_objective", namespace: "agent", output: "Finish the implementation." },
    ], trigger: "composer", preflight: false },
  ])("native Responses passthrough runs goal preflight only for $label", async ({ consent, input, trigger, preflight }) => {
    releaseSpendHome = acquireOwnedSpendHome();
    const upstream: string[] = [], expertCalls: string[] = [], chatRequests: string[] = [];
    const config = advisorConfig({ enabled: true, policy: "goal", model: "expert/gpt-6-astra",
      ...(consent ? { contextSharingConsent: consent } : {}) }, workerProviderFetch([], []));
    config.providers.worker!.adapter = "openai-responses";
    config.providers.worker!.baseUrl = "https://chatgpt.com/backend-api/codex";
    config.providers.worker!.authMode = "forward";
    config.providers.worker!.fetch = (async (_url, init) => {
      upstream.push(String(init?.body));
      return sse([{ type: "response.completed", response: { id: "resp-native", object: "response", status: "completed", output: [
        { type: "function_call", id: "fc-update", call_id: "update-1", name: "update_goal", arguments: '{"status":"complete"}' },
      ], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }]);
    }) as typeof fetch;
    config.providers.expert!.fetch = (async (_url, init) => {
      expertCalls.push(String(init?.body));
      return chatCompletion(JSON.stringify({ progress: "progress", completion: "candidate", evidence: "Tests pass", next: "Verify." }));
    }) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "thread-id": `native-goal-${trigger}`,
        authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-advisor" })}`, "chatgpt-account-id": "acct-advisor" },
      body: JSON.stringify({ model: "worker/deepseek-v4", input, stream: false,
        client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "native-goal", turn_id: "turn-1", turn_trigger: trigger }) },
        tools: [{ type: "function", name: "update_goal", parameters: { type: "object" } }] }),
    }), config, logCtx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "resp-native", output: [expect.objectContaining({ name: "update_goal" })] });
    expect(upstream).toHaveLength(1);
    expect(expertCalls).toHaveLength(preflight ? 1 : 0);
    if (preflight) expect(upstream[0]).toContain("Tests pass");
  });

  test("native goal preflight cancels when the incoming request signal aborts", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const controller = new AbortController();
    let onExpertFetchStarted!: () => void;
    const expertFetchStarted = new Promise<void>(resolve => { onExpertFetchStarted = resolve; });
    let expertSignal: AbortSignal | undefined;
    const upstream: string[] = [];
    const config = advisorConfig(
      { enabled: true, policy: "goal", model: "expert/gpt-6-astra", contextSharingConsent: "v1" },
      workerProviderFetch([], []),
    );
    config.providers.worker!.adapter = "openai-responses";
    config.providers.worker!.baseUrl = "https://chatgpt.com/backend-api/codex";
    config.providers.worker!.authMode = "forward";
    config.providers.worker!.fetch = (async (_url, init) => {
      upstream.push(String(init?.body));
      return sse([{ type: "response.completed", response: { id: "resp-after-cancel", status: "completed", output: [] } }]);
    }) as typeof fetch;
    config.providers.expert!.fetch = (async (_url, init) => {
      expertSignal = init?.signal ?? undefined;
      onExpertFetchStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const fallback = setTimeout(() => _resolve(chatCompletion(ADVISOR_ADVICE)), 1_000);
        const rejectOnAbort = () => {
          clearTimeout(fallback);
          reject(new DOMException("request cancelled", "AbortError"));
        };
        if (expertSignal?.aborted) rejectOnAbort();
        else expertSignal?.addEventListener("abort", rejectOnAbort, { once: true });
      });
    }) as typeof fetch;
    loopbackInterceptor(config, { chatRequests: [] });
    const responsePromise = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "thread-id": "native-goal-cancel",
        authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-advisor" })}`,
        "chatgpt-account-id": "acct-advisor",
      },
      body: JSON.stringify({
        model: "worker/deepseek-v4",
        stream: false,
        input: [
          { type: "function_call_output", id: "goal-cancel", name: "goal_objective", namespace: "agent", output: "Finish." },
          { type: "function_call", call_id: "cancel-tool", name: "shell", arguments: "{}" },
          { type: "function_call_output", call_id: "cancel-tool", output: "Tests pass" },
        ],
        client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "native-goal-cancel", turn_id: "turn-1", turn_trigger: "goal" }) },
      }),
    }), config, logCtx);

    await expertFetchStarted;
    expect(expertSignal).toBeDefined();
    expect(expertSignal?.aborted).toBe(false);
    controller.abort();
    const response = await responsePromise;
    expect(expertSignal?.aborted).toBe(true);
    expect(response.status).toBe(499);
    expect(upstream).toHaveLength(0);
  });

  test.each(["completed", "failed"] as const)("native goal assessment replay follows %s terminal status", async terminal => {
    releaseSpendHome = acquireOwnedSpendHome();
    const requests: Record<string, unknown>[] = [];
    const chatRequests: string[] = [];
    const config = advisorConfig({ enabled: true, policy: "goal", model: "expert/gpt-6-astra", contextSharingConsent: "v1" }, workerProviderFetch([], []));
    config.apiKeys = [{ id: "goal-replay", key: "goal-replay-secret" }];
    const admission = resolveDataPlaneAdmissionSecret("goal-replay-secret", config)!;
    config.providers.worker!.adapter = "openai-responses";
    config.providers.worker!.baseUrl = "https://chatgpt.com/backend-api/codex";
    config.providers.worker!.authMode = "forward";
    config.providers.expert!.fetch = (async () => chatCompletion(JSON.stringify({ progress: "progress",
      completion: "candidate", evidence: "SYNTHETIC_GOAL_EVIDENCE", next: "Verify." }))) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    config.providers.worker!.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      const status = requests.length === 1 ? terminal : "completed";
      return sse([{ type: `response.${status}`, response: { id: `resp-goal-${terminal}-${requests.length}`,
        status, output: [{ type: "message", id: `msg-${requests.length}`, role: "assistant",
          content: [{ type: "output_text", text: "Working.", annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 2 } } }]);
    }) as typeof fetch;
    const send = (body: Record<string, unknown>) => handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "thread-id": `goal-replay-${terminal}`,
        "x-opencodex-api-key": "goal-replay-secret", authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-advisor" })}`,
        "chatgpt-account-id": "acct-advisor" }, body: JSON.stringify({ model: "worker/deepseek-v4", stream: true, ...body }),
    }), config, logCtx, { admission });
    const first = await send({ client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      thread_id: `goal-replay-${terminal}`, turn_id: "one", turn_trigger: "goal" }) }, input: [
      { type: "function_call_output", id: "goal-replay-objective", name: "goal_objective", namespace: "agent", output: "Finish." },
      { type: "function_call", call_id: "tool-1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "tool-1", output: "Tests pass" },
    ] });
    expect(first.status).toBe(200);
    await first.text();
    const next = await send({ previous_response_id: `resp-goal-${terminal}-1`, input: [{ role: "user", content: "Continue" }] });
    if (terminal === "failed") {
      expect(next.status).toBe(400);
      expect(await next.text()).not.toContain("SYNTHETIC_GOAL_EVIDENCE");
      expect(requests).toHaveLength(1);
      expect(chatRequests).toHaveLength(1);
      return;
    }
    expect(next.status).toBe(200);
    await next.text();
    expect(requests).toHaveLength(2);
    expect(chatRequests).toHaveLength(1);
    expect(JSON.stringify(requests[1]!.input).split("SYNTHETIC_GOAL_EVIDENCE")).toHaveLength(2);
    expect(requests[1]).not.toHaveProperty("previous_response_id");
  });

  test("goal policy consults a separate routed model only on goal continuations over HTTP and reconstructed WebSocket requests", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [], expertBodies: string[] = [];
    const plain = plainFrames("Worker continues with native goal state.");
    const finalUpdate = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_update_goal", type: "function",
        function: { name: "update_goal", arguments: '{"status":"complete"}' } }] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const config = advisorConfig(
      { enabled: true, policy: "goal", model: "expert/gpt-6-astra", contextSharingConsent: "v1" },
      workerProviderFetch([plain, finalUpdate, plain, plain], workerBodies),
    );
    config.providers.expert!.fetch = (async (_url, init) => {
      expertBodies.push(String(init?.body));
      return chatCompletion(JSON.stringify({
        progress: "progress", completion: "candidate", evidence: "AUTH_TESTS_PASS", next: "Verify requirement coverage.",
      }));
    }) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    const send = async (turnId: string, trigger: string, websocket = false) => {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "goal-routing-fixture" },
        body: JSON.stringify({
          model: "worker/deepseek-v4", stream: true,
          client_metadata: { "x-codex-turn-metadata": JSON.stringify({
            thread_id: "goal-routing-fixture", turn_id: turnId, turn_trigger: trigger,
          }) },
          input: [
            { type: "function_call_output", id: "fco_goal_fixture", name: "goal_objective", namespace: "agent", output: "Fix all auth tests." },
            { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
            { type: "function_call_output", call_id: "c1", output: "Test runner exit 0" },
          ],
          tools: [{ type: "function", name: "update_goal", parameters: { type: "object" } }],
        }),
      }), config, { model: "", provider: "" }, websocket ? { inboundTransport: "websocket" } : {});
      expect(response.status).toBe(200);
      const frames = await collectSse(response.body!);
      expect(JSON.stringify(frames)).not.toContain("AUTH_TESTS_PASS");
      expect(JSON.stringify(frames)).not.toContain("advisor_result");
      return frames;
    };
    await send("ordinary", "composer");
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies[0]).not.toContain("Assess goal progress");
    expect(JSON.stringify(await send("http-goal", "goal"))).toContain("update_goal");
    await send("http-goal", "goal");
    await send("ws-goal", "goal", true);
    expect(chatRequests).toHaveLength(1);
    expect(expertBodies).toHaveLength(1);
    expect(workerBodies).toHaveLength(4);
    expect(JSON.parse(chatRequests[0]!).model).toBe("expert/gpt-6-astra");
    expect(JSON.parse(workerBodies[1]!).model).toBe("deepseek-v4");
    expect(expertBodies[0]).toContain("Fix all auth tests.");
    expect(expertBodies[0]).not.toContain("update_goal");
    expect(workerBodies[1]).toContain("AUTH_TESTS_PASS");
    expect(workerBodies[2]).toContain("AUTH_TESTS_PASS");
    expect(workerBodies[3]).toContain("AUTH_TESTS_PASS");
    const activities = advisorActivityStore(config).snapshot();
    expect(activities.map(activity => [activity.trigger, activity.status, activity.usage?.totalTokens]))
      .toEqual([["preflight", "ok", 28]]);
  });
  test.each([true, false])("Claude requests preserve growing history (Advisor enabled=%s)", async enabled => {
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const config = advisorConfig(
      { enabled, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      (async (_url, init) => {
        workerBodies.push(String(init?.body));
        return sse([
          { type: "message_start", message: { id: "msg_fixture", model: "claude-fixture", usage: { input_tokens: 10 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ]);
      }) as typeof fetch,
    );
    config.providers.worker!.adapter = "anthropic";
    config.providers.worker!.baseUrl = "https://api.anthropic.com";
    config.providers.worker!.models = ["claude-fixture"];
    config.cacheRetention = "long";
    loopbackInterceptor(config, { chatRequests });
    const tools = [{ type: "function", name: "fixture_lookup", description: "Look up fixture", parameters: { type: "object" } }];
    const input: Record<string, unknown>[] = [
      { role: "developer", content: "Caller-owned developer policy." },
      { role: "user", content: "Look up the fixtures." },
    ];
    for (let i = 0; i < 4; i++) {
      input.push({ role: "user", content: `[Turn 1, Step ${i + 1} of this run]` });
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "thread-id": "advisor-cache-fixture" },
        body: JSON.stringify({ model: "worker/claude-fixture", input, tools, stream: true }),
      }), config, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("response.completed");
      input.push(
        { type: "function_call", call_id: `call_fixture_${i}`, name: "fixture_lookup", arguments: "{}" },
        { type: "function_call_output", call_id: `call_fixture_${i}`, output: "Fixture result" },
      );
    }
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies).toHaveLength(4);
    const bodies = workerBodies.map(body => JSON.parse(body));
    // cache_control moves as normal. Compare the ordered content blocks at both old endpoints.
    const messages = (body: typeof bodies[number]) => body.messages.map((message: { role: string; content: string | Record<string, unknown>[] }) => ({
      role: message.role,
      content: typeof message.content === "string" ? [{ type: "text", text: message.content }]
        : message.content.map(({ cache_control: _marker, ...block }) => block),
    }));
    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i];
      if (i > 0) {
        const previous = messages(bodies[i - 1]);
        expect(messages(body).slice(0, previous.length)).toEqual(previous);
        expect(body.system).toEqual(bodies[i - 1].system);
        expect(body.tools).toEqual(bodies[i - 1].tools);
      }
      const system = JSON.stringify(body.system);
      expect(system.includes("You have a `advisor` tool")).toBe(enabled);
      expect(system.includes("After two recent tool errors")).toBe(enabled);
      expect(JSON.stringify(body.messages)).not.toContain("ocx-advisor-worker-notice");
      expect(body.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(body.tools.some((tool: { name: string }) => tool.name === "advisor")).toBe(enabled);
    }
  });

  test("a rejected optional Advisor lets the worker finish this turn and the next HTTP request", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", policy: "manual", contextSharingConsent: "v1" },
      workerProviderFetch([advisorCallFrames, plainFrames("Worker finished independently."), plainFrames("Worker finished independently."),
        advisorCallFrames, advisorCallFrames, plainFrames("Finished after required tool result.")], workerBodies));
    config.providers.expert!.fetch = (async () => Response.json({ error: { type: "rate_limit_error", message: "fixture limit" } },
      { status: 429 })) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    for (let i = 0; i < 2; i++) {
      const response = await handleResponses(workerRequest("Run the worker", "optional-failure"), config, { model: "", provider: "" });
      const events = await collectSse(response.body!);
      expect(events.some(frame => frame.event === "response.completed")).toBe(true);
      expect(JSON.stringify(events)).toContain("Worker finished independently.");
      expect(JSON.stringify(events)).not.toContain("call_adv_1");
    }
    expect(chatRequests).toHaveLength(1);
    expect(workerBodies).toHaveLength(3);
    expect(JSON.parse(workerBodies[1]!).messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "call_adv_1" }));
    for (const body of workerBodies.slice(1)) {
      expect(body).not.toContain("ocx-advisor-worker-notice");
      expect(JSON.parse(body).tools ?? []).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: "advisor" }) }));
    }
    const clientTool = { type: "function", name: "advisor", description: "caller-owned tool", parameters: { type: "object", properties: {} } };
    const client = await handleResponses(workerRequest("Run the worker", "optional-failure", true, [clientTool]), config, logCtx);
    expect(await client.text()).toContain("call_adv_1");
    expect(workerBodies[3]).toContain("caller-owned tool");
    const required = { type: "allowed_tools", mode: "required", tools: [{ type: "function", namespace: "functions", name: "advisor" }] };
    const forced = await handleResponses(workerRequest("Run the worker", "optional-failure", true, undefined, required), config, logCtx);
    expect(await forced.text()).toContain("Finished after required tool result.");
    expect(chatRequests).toHaveLength(1);
    expect(workerBodies[5]).toContain("Skip repeat Advisor calls");
    expect(JSON.parse(workerBodies[5]!).tool_choice ?? "none").not.toBe("required");
  });
  const pausedTurns = ["normal", "web-search"].flatMap(path => ["advisor", "default.advisor"].map(name => ({ path, name })));
  test.each(pausedTurns)("a fresh $path turn in the retry window preserves primary output and caller tools ($name)", async ({ path, name }) => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const stale = advisorCallFramesWith({ question: "stale call arguments" }, name).slice(1);
    const mixed = [
      { choices: [{ delta: { content: "Worker answer during the pause." }, finish_reason: null }] },
      stale[0],
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "call_lookup", type: "function",
        function: { name: "lookup", arguments: "{}" } }] }, finish_reason: null }] },
      ...stale.slice(1),
    ];
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", policy: "manual", contextSharingConsent: "v1" },
      workerProviderFetch([advisorCallFrames, plainFrames("First request finished."), mixed, stale, advisorCallFrames], workerBodies));
    config.providers.expert!.fetch = (async () => Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })) as typeof fetch;
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });
    const tools = path === "web-search" ? [{ type: "web_search" }] : [];
    const lookup = { type: "function", name: "lookup", parameters: { type: "object" } };
    const thread = `withdrawn-advisor-${path}-${name}`;
    const run = async (catalog: unknown[], choice?: unknown) => {
      const response = await handleResponses(workerRequest("Run the worker", thread, true, catalog, choice), config, { model: "", provider: "" });
      return response.text();
    };
    expect(await run(tools)).toContain("First request finished.");
    const result = await run([...tools, lookup]);
    expect(result).toContain("response.completed");
    expect(result).toContain("Worker answer during the pause.");
    expect(result).toContain("call_lookup");
    expect(result).not.toContain("call_adv_1");
    expect(result).not.toContain("stale call arguments");
    // Generic required can still be satisfied by the search sidecar alone.
    const staleOnly = await run(tools, path === "web-search" ? "required" : undefined);
    expect(staleOnly).toContain("undeclared_tool_call");
    expect(staleOnly).not.toContain("call_adv_1");
    for (const body of workerBodies.slice(2)) {
      const names = (JSON.parse(body).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
      expect(names).not.toContain("advisor");
      if (path === "web-search") expect(names).toContain("web_search");
      expect(body).not.toContain("ocx-advisor-worker-notice");
    }
    const callerTool = { ...lookup, name: "advisor", description: "Caller-owned Advisor" };
    const client = await run([...tools, callerTool]);
    expect(client).toContain("call_adv_1");
    expect(workerBodies.at(-1)).toContain("Caller-owned Advisor");
    expect(workerBodies).toHaveLength(5);
    expect(chatRequests).toHaveLength(1);
  });
  for (const form of ["named", "allowed_tools"] as const) {
    test.each([{ stream: true }, { stream: false }])(`functions.advisor selects the synthetic Advisor (${form}, stream=$stream)`, async ({ stream }) => {
      releaseSpendHome = acquireOwnedSpendHome();
      const workerBodies: string[] = [], chatRequests: string[] = [];
      const answer = "Worker resumed with the advice.";
      const workerFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        workerBodies.push(String(init?.body));
        if (workerBodies.length > 1) return stream ? sse(plainFrames(answer)) : chatCompletion(answer);
        if (stream) return sse(advisorCallFrames);
        return Response.json({ choices: [{ message: { role: "assistant", content: null,
          tool_calls: [{ id: "call_adv_1", type: "function",
            function: { name: "advisor", arguments: '{"question":"Where do I start?"}' } }],
        }, finish_reason: "tool_calls" }] });
      }) as typeof fetch;
      const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" }, workerFetch);
      config.providers!.worker.baseUrl = "https://api.openai.com/v1";
      loopbackInterceptor(config, { chatRequests });
      const selector = { type: "function", namespace: "functions", name: "advisor" };
      const choice = form === "named" ? selector : { type: "allowed_tools", mode: "required", tools: [selector] };

      const response = await handleResponses(workerRequest("Consult the expert", undefined, stream, undefined, choice), config, logCtx);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(chatRequests).toHaveLength(1);
      expect(workerBodies).toHaveLength(2);
      expect(JSON.parse(workerBodies[0]!)).toMatchObject({
        tools: [{ function: { name: "advisor" } }],
        tool_choice: { type: "function", function: { name: "advisor" } },
      });
      expect(workerBodies[1]).toContain(ADVISOR_ADVICE);
      expect(body).toContain(answer);
      expect(body).not.toContain("call_adv_1");
    });

    test.each([
      { namespaces: [], namespace: "work", refused: true },
      { namespaces: ["other"], namespace: "work", refused: true },
      { namespaces: ["other", "work"], namespace: "work", refused: false },
      { namespaces: ["work"], namespace: "work", refused: false },
      { namespaces: ["other", "functions"], namespace: "functions", refused: false },
      { namespaces: ["root"], namespace: "functions", refused: false },
      { namespaces: ["other", "work"], namespace: undefined, refused: true },
    ])(`advisor namespace selection (${form}) $namespaces, selector namespace=$namespace`, async ({ namespaces, namespace, refused }) => {
      releaseSpendHome = acquireOwnedSpendHome();
      const workerBodies: string[] = [], chatRequests: string[] = [];
      const owner = namespace === "functions" ? undefined : namespace;
      const wireName = owner ? `${owner}__advisor` : "advisor";
      const workerFetch = (async (_url, init) => {
        workerBodies.push(String(init?.body));
        return Response.json({ choices: [{ message: { role: "assistant", content: null,
          tool_calls: [{ id: "namespace-fixture-call", type: "function", function: { name: wireName, arguments: "{}" } }],
        }, finish_reason: "tool_calls" }] });
      }) as typeof fetch;
      const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" }, workerFetch);
      // The native Chat wire emits a forced name for a required singleton allowlist.
      config.providers!.worker.baseUrl = "https://api.openai.com/v1";
      loopbackInterceptor(config, { chatRequests });
      const advisor = { type: "function", name: "advisor", parameters: { type: "object" } };
      const tools = namespaces.map(name => name === "root" ? advisor : { type: "namespace", name, tools: [advisor] });
      const selector = { type: "function", name: "advisor", ...(namespace ? { namespace } : {}) };
      const choice = form === "named" ? selector : { type: "allowed_tools", mode: "required", tools: [selector] };
      const response = await handleResponses(workerRequest("Use the client tool", undefined, false, tools, choice), config, logCtx);
      const body = await response.json();
      expect(chatRequests).toHaveLength(0);
      if (refused) {
        expect(workerBodies).toEqual([]);
        expect(response.status).toBe(400);
        expect(body).toMatchObject({ error: { type: "invalid_request_error",
          message: expect.stringContaining(namespace ? "work.advisor" : "ambiguous tool_choice name: advisor") } });
        expect(JSON.stringify(body)).not.toContain("namespace-fixture-call");
        return;
      }
      expect(response.status).toBe(200);
      expect(workerBodies).toHaveLength(1);
      expect(JSON.parse(workerBodies[0]!)).toMatchObject({
        tools: [{ function: { name: wireName } }],
        tool_choice: { type: "function", function: { name: wireName } },
      });
      const calls = body.output.filter((item: { type: string }) => item.type === "function_call");
      expect(calls).toEqual([expect.objectContaining({ name: "advisor", call_id: "namespace-fixture-call" })]);
      expect(calls[0].namespace).toBe(owner);
    });
  }

  for (const stream of [true, false]) for (const wireName of ["work__advisor", "work.advisor", "advisor"]) {
  test(`a selected namespaced client advisor stays client-owned (stream=${stream}, echo=${wireName})`, async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const frames = JSON.parse(JSON.stringify(advisorCallFrames).replaceAll('"advisor"', JSON.stringify(wireName))) as unknown[];
    const workerFetch: typeof fetch = stream ? workerProviderFetch([frames], workerBodies) : (async (_url, init) => {
      workerBodies.push(String(init?.body));
      return Response.json({ choices: [{ message: { role: "assistant", content: null,
        tool_calls: [{ id: "call_adv_1", type: "function", function: { name: wireName, arguments: '{"question":"client task"}' } }] }, finish_reason: "tool_calls" }] });
    }) as typeof fetch;
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerFetch);
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(workerRequest("Use the client tool", undefined, stream,
      [{ type: "namespace", name: "work", tools: [{ type: "function", name: "advisor", parameters: { type: "object" } }] }],
      { type: "function", namespace: "work", name: "advisor" }), config, logCtx);
    const body = await response.text();
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies).toHaveLength(1);
    expect(JSON.parse(workerBodies[0]!)).toMatchObject({
      tools: [{ function: { name: "work__advisor" } }],
      tool_choice: { type: "function", function: { name: "work__advisor" } },
    });
    expect(body).toContain("call_adv_1");
    expect(body).toContain('"namespace":"work"');
    expect(body).not.toContain("undeclared_tool_call");
  });
  }

  for (const stream of [true, false]) {
    for (const choice of ["none", { type: "function", name: "shell" },
      { type: "custom", name: "advisor" },
      { type: "allowed_tools", mode: "auto", tools: [{ type: "custom", name: "advisor" }] },
      { type: "allowed_tools", mode: "required", tools: [{ type: "web_search", name: "advisor" }] },
      { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "shell" }] }]) {
      test(`ordinary Advisor calls obey effective tool choice (stream=${stream}, choice=${JSON.stringify(choice)})`, async () => {
        releaseSpendHome = acquireOwnedSpendHome();
        const workerBodies: string[] = [], chatRequests: string[] = [];
        const workerFetch: typeof fetch = stream
          ? workerProviderFetch([advisorCallFrames, plainFrames("continued")], workerBodies)
          : (async (_url, init) => {
            workerBodies.push(String(init?.body));
            const called = workerBodies.length === 1;
            return Response.json({ choices: [{ message: called
              ? { role: "assistant", content: null, tool_calls: [{ id: "call_adv_1", type: "function", function: { name: "advisor", arguments: '{"question":"Where do I start?"}' } }] }
              : { role: "assistant", content: "continued" }, finish_reason: called ? "tool_calls" : "stop" }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
          }) as typeof fetch;
        const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
          workerFetch);
        loopbackInterceptor(config, { chatRequests });
        const response = await handleResponses(workerRequest("Use the permitted tools", undefined, stream,
          [{ type: "function", name: "shell", parameters: { type: "object" } }], choice), config, logCtx);
        const body = await response.text();
        expect(chatRequests).toHaveLength(0);
        expect(workerBodies).toHaveLength(1);
        expect(workerBodies[0]).not.toContain('"advisor"');
        expect(body).toContain("undeclared_tool_call");
        expect(body).not.toContain("call_adv_1");
        expect(body).not.toContain("Where do I start?");
        expect(body).not.toContain(ADVISOR_ADVICE);
        if (!stream) expect(JSON.parse(body).usage).toMatchObject({ input_tokens: 100, output_tokens: 20, total_tokens: 120 });
      });
    }
  }

  test.each<{ type: string; lane: string; clientAdvisor?: boolean; emptyFirst?: boolean }>([
    { type: "web_search", lane: "ordinary" },
    { type: "web_search", lane: "search loop" },
    { type: "web_search_preview", lane: "search loop" },
    { type: "web_search", lane: "Messages translation" },
    { type: "web_search", lane: "ordinary", clientAdvisor: true },
    { type: "web_search", lane: "search loop", clientAdvisor: true },
    { type: "web_search", lane: "ordinary", clientAdvisor: true, emptyFirst: true },
  ])("a forced hosted choice cannot authorize Advisor with %j", async ({ type, lane, clientAdvisor, emptyFirst }) => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      (async (_url, init) => {
        workerBodies.push(String(init?.body));
        if (emptyFirst && workerBodies.length === 1) return sse([
          { type: "message_start", message: { id: "msg_empty", model: "claude-fixture", usage: { input_tokens: 10 } } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
          { type: "message_stop" },
        ]);
        return anthropicAdvisorCall();
      }) as typeof fetch,
    );
    // The generic Chat compatibility gate refuses hosted choices before dispatch.
    config.providers.worker!.adapter = "anthropic";
    config.providers.worker!.models = ["claude-fixture"];
    config.claudeCode = { nativePassthrough: false };
    config.emptyCompletionRetry = emptyFirst;
    config.webSearchSidecar = lane === "ordinary"
      ? { enabled: false } : { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });

    const request = new Request(lane === "Messages translation" ? "http://localhost/v1/messages" : "http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(lane === "Messages translation"
        ? { model: "worker/claude-fixture", max_tokens: 100, stream: true, thinking: { type: "disabled" },
          tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "tool", name: "web_search" },
          messages: [{ role: "user", content: "Search for a source" }] }
        : { model: "worker/claude-fixture", input: "Search for a source", stream: true,
          tools: [{ type: "web_search" }, ...(clientAdvisor ? [{ type: "function", name: "advisor",
            description: "Caller-owned Advisor", parameters: { type: "object" } }] : [])], tool_choice: { type } }),
    });
    const response = lane === "Messages translation"
      ? await handleClaudeMessages(request, config, logCtx)
      : await handleResponses(request, config, logCtx);
    const body = await response.text();
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies).toHaveLength(emptyFirst ? 2 : 1);
    if (emptyFirst) expect(workerBodies[1]).toBe(workerBodies[0]);
    if (clientAdvisor) expect(workerBodies[0]).toContain("Caller-owned Advisor");
    else expect(workerBodies[0]).not.toContain('"advisor"');
    if (lane !== "ordinary") expect(JSON.parse(workerBodies[0]!)).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: "web_search" })]), tool_choice: { type: "auto" },
    });
    if (lane === "Messages translation") {
      expect(body).toContain("event: error\n");
      expect(body).not.toContain("event: message_stop\n");
      const frames = body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      expect(frames.at(-1)).toMatchObject({ type: "error", error: { type: "api_error", code: "undeclared_tool_call" } });
    } else {
      expect(body).toContain("undeclared_tool_call");
      expect(body).not.toContain("response.completed");
    }
    expect(body).not.toContain("call_adv_1");
    expect(body).not.toContain("Where do I start?");
  });

  test.each([true, false])("question-only invalid calls preserve consultation allowance and bound continuations (corrected=%s)", async corrected => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = []; const chatRequests: string[] = [];
    const legs = (corrected ? [undefined, "", "   ", "Where do I start?"] : [undefined]).map(advisorCallFramesFor);
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1",
      policy: "manual", contextMode: "question-only" }, workerProviderFetch(corrected ? [...legs, plainFrames("Done after correction.")] : legs, workerBodies));
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(workerRequest("Task", "invalid-question-retry"), config, logCtx);
    const frames = await collectSse(response.body!);
    expect(workerBodies).toHaveLength(5);
    expect(chatRequests).toHaveLength(corrected ? 1 : 0);
    if (corrected) {
      expect(chatRequests[0]).toContain("Where do I start?");
      expect(workerBodies[4]).toContain(ADVISOR_ADVICE);
      expect(JSON.stringify(frames)).toContain("Done after correction.");
    } else {
      expect(JSON.stringify(frames)).toContain("advisor_continuation_limit");
    }
  });

  test.each([
    ["short", "Where do I start?", "Where do I start?"],
    ["at limit", "q".repeat(2_000), "q".repeat(2_000)],
    ["overlong", `  ${"q".repeat(2_000)}  OMITTED_QUESTION_TAIL  `, `${"q".repeat(2_000)}… [truncated]`],
    ["astral under limit", "😀".repeat(1_500), "😀".repeat(1_500)],
    ["astral at limit", `${"q".repeat(1_999)}😀`, `${"q".repeat(1_999)}😀`],
    ["astral over limit", `${"q".repeat(1_999)}😀OMITTED_QUESTION_TAIL`, `${"q".repeat(1_999)}😀… [truncated]`],
  ])("question-only sends the bounded %s question and returns advice without worker context", async (_label, question, expected) => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = []; const chatRequests: string[] = []; const expertBodies: string[] = [];
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1",
      policy: "preflight", contextMode: "question-only" }, workerProviderFetch([advisorCallFramesFor(question!), plainFrames("Done with advice.")], workerBodies));
    config.providers.expert!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      expertBodies.push(String(init?.body));
      return chatCompletion(ADVISOR_ADVICE);
    }) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    const history = [
      { role: "user", content: "PRIVATE_TASK_SENTINEL" },
      { type: "function_call", call_id: "read_1", name: "read_file", arguments: '{"path":"PRIVATE_FILE_SENTINEL"}' },
      { type: "function_call_output", call_id: "read_1", output: "PRIVATE_RESULT_SENTINEL" },
    ];
    const response = await handleResponses(workerRequest(history, "question-only-wiring"), config, logCtx);
    expect(response.status).toBe(200);
    const frames = await collectSse(response.body!);
    expect(chatRequests).toHaveLength(1); // No automatic preflight despite orientation evidence.
    expect(expertBodies).toHaveLength(1);
    const expertMessages = JSON.parse(expertBodies[0]!).messages as { role: string; content: string }[];
    expect(expertMessages.filter(message => message.role === "user").map(message => message.content)).toEqual([expected]);
    expect(expertBodies[0]).not.toContain("OMITTED_QUESTION_TAIL");
    for (const marker of ["PRIVATE_TASK_SENTINEL", "PRIVATE_FILE_SENTINEL", "PRIVATE_RESULT_SENTINEL"]) {
      expect(workerBodies[0]).toContain(marker);
      expect(expertBodies[0]).not.toContain(marker);
    }
    expect(workerBodies[0]).toContain('"required":["question"]');
    expect(workerBodies[1]).toContain(ADVISOR_ADVICE);
    expect(JSON.stringify(frames)).toContain("Done with advice.");
  });

  test.each([true, false])("empty-completion retry preserves a forbidden Advisor refusal and worker usage (stream=%s)", async stream => {
    releaseSpendHome = acquireOwnedSpendHome();
    const chatRequests: string[] = [];
    let sends = 0;
    const workerFetch = (async () => {
      if (++sends === 1) {
        return stream ? sse([...plainFrames(""), { choices: [], usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 } }])
          : chatCompletion("");
      }
      if (stream) return sse(advisorCallFrames.slice(1));
      return Response.json({ choices: [{ message: { role: "assistant", content: null,
        tool_calls: [{ id: "call_adv_1", type: "function", function: { name: "advisor", arguments: '{"question":"Where do I start?"}' } }] },
        finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    }) as typeof fetch;
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" }, workerFetch);
    config.emptyCompletionRetry = true;
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(workerRequest("Do not use tools", undefined, stream,
      [{ type: "function", name: "shell", parameters: { type: "object" } }], "none"), config, logCtx);
    const body = await response.text();
    const terminal = stream ? body.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
      .find(frame => frame.type === "response.failed")?.response : JSON.parse(body);
    expect(sends).toBe(2);
    expect(chatRequests).toHaveLength(0);
    expect(body).not.toContain("call_adv_1");
    expect(body).not.toContain("Where do I start?");
    expect(terminal).toMatchObject({ status: "failed", error: { code: "undeclared_tool_call" }, usage: stream
      ? { input_tokens: 21, output_tokens: 7, total_tokens: 28 }
      : { input_tokens: 121, output_tokens: 27, total_tokens: 148 } });
  });

  test.each([true, false])("delivery and empty-completion retry pass the same request budget (stream=%s)", async stream => {
    releaseSpendHome = acquireOwnedSpendHome();
    let sends = 0;
    const seen: (TranslatorBudget | undefined)[] = [];
    const workerFetch = (async () => {
      const text = sends++ === 0 ? "" : "retry answer";
      return stream ? sse(plainFrames(text)) : chatCompletion(text);
    }) as typeof fetch;
    const config = advisorConfig(undefined, workerFetch);
    config.emptyCompletionRetry = true;
    setAdvisorPlanFactory(config, async () => ({
      tool: { name: "advisor", description: "fixture", parameters: {}, advisor: true },
      preflightInject: async () => false,
      attachGuard: parsed => {
        parsed._advisorGuard = async function* (options) {
          seen.push(options.translatorBudget);
          yield* options.firstEvents;
        };
      },
    }));
    try {
      const response = await handleResponses(workerRequest("budget wiring", undefined, stream), config, { model: "", provider: "" });
      const body = await response.text();
      expect(body).toContain("retry answer");
      expect(sends).toBe(2);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toBeDefined();
      expect(seen[1]).toBe(seen[0]);
    } finally { setAdvisorPlanFactory(config, null); }
  });

  test("adaptive failed-repair advice uses the real routing, authority, effort and task-budget boundaries", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = []; const chatRequests: string[] = []; const expertBodies: Record<string, unknown>[] = [];
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", effort: "high", policy: "adaptive", maxConsultationsPerTask: 2 },
      workerProviderFetch([plainFrames("Continuing the repair.")], workerBodies));
    config.providers.expert!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      expertBodies.push(JSON.parse(String(init?.body)));
      return chatCompletion(ADVISOR_ADVICE);
    }) as typeof fetch;
    loopbackInterceptor(config, { chatRequests });
    const thread = `adaptive-wiring-${crypto.randomUUID()}`;
    const run = async (input: unknown) => {
      const response = await handleResponses(workerRequest(input, thread), config, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect(response.headers.has("x-opencodex-advisor-reasoning")).toBe(false);
      await collectSse(response.body!);
    };
    const task = { role: "user", content: "Adaptive wiring: repair the failing validation" };
    const validation = (id: string) => [
      { type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) },
      { type: "function_call_output", call_id: id, output: "Process exit code: 1\nExpected 2, got 1" },
    ];
    await run([task, ...validation("first")]);
    const repaired = [task, ...validation("first"),
      { type: "function_call", call_id: "edit", name: "apply_patch", arguments: "{}" },
      { type: "function_call_output", call_id: "edit", output: "Success. Updated files" }, ...validation("retry")];
    await run(repaired);
    await run(repaired);
    expect(chatRequests).toHaveLength(2);
    expect(chatRequests[1]).toContain("Repeated validation failure");
    const worker = JSON.parse(workerBodies[1]!);
    expect(worker.messages.find((message: { content: unknown }) => JSON.stringify(message.content).includes(ADVISOR_ADVICE)).role).toBe("user");
    const activity = advisorActivityStore(config).snapshot();
    expect(activity[0]!.trigger).toBe("repair_failure");
    expect(activity[0]!.effectiveEffort).toBe(expertBodies[1]!.reasoning_effort as string ?? null);
    await run([task, ...validation("new-first"),
      { type: "function_call", call_id: "new-edit", name: "apply_patch", arguments: "{}" },
      { type: "function_call_output", call_id: "new-edit", output: "Success. Updated files" }, ...validation("new-retry")]);
    expect(chatRequests).toHaveLength(2);
    // The spent task is withdrawn before dispatch, so no blocked attempt is recorded either.
    expect(advisorActivityStore(config).snapshot()).toHaveLength(activity.length);
  });
  for (const delivery of ["buffered", "bridge", "direct"] as const) {
    for (const retry of [false, true]) for (const catalog of ["empty", "omitted", "partial"] as const) {
      for (const finalTool of [false, true]) {
        test(`advisor with ${catalog} client catalog: ${delivery}, empty retry=${retry}, final tool=${finalTool}`, async () => {
          releaseSpendHome = acquireOwnedSpendHome();
          const workerBodies: string[] = [];
          const chatRequests: string[] = [];
          const workerFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const request = JSON.parse(String(init?.body)) as { stream?: boolean };
            workerBodies.push(String(init?.body));
            const first = workerBodies.length === 1;
            const toolName = first ? "advisor" : finalTool ? "Write" : undefined;
            const callId = first ? "call_adv_1" : "call_write";
            if (request.stream) return sse(toolName ? [
              { choices: [{ delta: { tool_calls: [{ index: 0, id: callId, type: "function",
                function: { name: toolName, arguments: "{}" } }] }, finish_reason: null }] },
              { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ] : plainFrames("worker final answer"));
            return Response.json({ id: "worker", object: "chat.completion", model: "deepseek-v4", choices: [{
              index: 0, message: { role: "assistant", content: toolName ? null : "worker final answer",
                ...(toolName ? { tool_calls: [{ id: callId, type: "function",
                  function: { name: toolName, arguments: "{}" } }] } : {}) },
              finish_reason: toolName ? "tool_calls" : "stop",
            }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
          }) as typeof fetch;
          const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra",
            contextSharingConsent: "v1", policy: "manual" }, workerFetch);
          config.emptyCompletionRetry = retry;
          loopbackInterceptor(config, { chatRequests });
          const stream = delivery !== "buffered";
          const tools = catalog === "empty" ? [] : catalog === "partial"
            ? [{ type: "function", name: "Read", parameters: { type: "object", properties: {} } }] : undefined;
          // Exercise the translated Chat ingress contract, including direct client delivery.
          const response = await handleResponses(workerRequest("fixture task", undefined, stream, tools),
            config, { model: "", provider: "" }, { inboundWire: "chat",
              ...(delivery === "direct" ? { clientEncoder: { protocol: "chat", stream,
                model: "worker/deepseek-v4" } } : {}) });
          const text = await response.text();
          expect(response.status).toBe(200);
          expect(chatRequests).toHaveLength(1);
          expect(workerBodies).toHaveLength(2);
          expect(workerBodies[0]).toContain('"advisor"');
          expect(workerBodies[1]).toContain(ADVISOR_ADVICE);
          expect(text).not.toContain("call_adv_1");
          if (catalog === "empty" && finalTool) {
            expect(text).toContain("undeclared_tool_call");
            expect(text).not.toContain("call_write");
            expect(text).not.toContain("response.completed");
          } else {
            expect(text).not.toContain("undeclared_tool_call");
            expect(text).toContain(finalTool ? "call_write" : "worker final answer");
          }
        });
      }
    }
  }
  test.each([true, false])("a real OpenAI Chat worker that always calls advisor stops after bounded redispatches (stream=%s)", async stream => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      workerBodies.push(String(init?.body));
      if (workerBodies.length > 5) throw new Error("unbounded hidden worker calls");
      if (stream) return sse(advisorCallFrames);
      return Response.json({ id: "repeat", object: "chat.completion", model: "deepseek-v4", choices: [{
        index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_adv_1", type: "function",
          function: { name: "advisor", arguments: "{}" } }] }, finish_reason: "tool_calls",
      }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
    }) as typeof fetch;
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" }, workerFetch);
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(workerRequest("Repeated advisor task", "thread-repeat", stream), config, { model: "", provider: "" });
    const body = await response.text();
    expect(body).toContain("advisor_continuation_limit");
    expect(workerBodies).toHaveLength(5); // initial worker call plus four bounded continuations
    expect(chatRequests.length).toBeLessThanOrEqual(3);
    for (const request of workerBodies.slice(3)) {
      const tools = (JSON.parse(request) as { tools?: { function?: { name: string } }[] }).tools ?? [];
      expect(tools.some(tool => tool.function?.name === "advisor")).toBe(false);
    }
  });
  test("manual: worker calls advisor() — the call is intercepted, the expert consulted cross-provider, advice reinjected", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      advisorCallFrames,
      plainFrames("Following the advice: token store first."),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", effort: "high", policy: "manual" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    const response = await handleResponses(workerRequest("Fix the failing auth tests"), config, logCtx);
    expect(response.status).toBe(200);
    const frames = await collectSse(response.body!);

    // 1. The worker WAS consulted-through: the loopback expert call happened exactly once.
    expect(chatRequests).toHaveLength(1);
    // 2. The expert call went to the EXPERT provider (different provider than the worker).
    const expertBody = JSON.parse(chatRequests[0]!) as { model: string; messages: unknown[] };
    expect(expertBody.model).toBe("expert/gpt-6-astra");
    // 3. The synthetic advisor tool was declared to the worker upstream...
    expect(workerBodies[0]!).toContain('"advisor"');
    // 4. ...but the Codex client NEVER sees an advisor function_call item.
    const serialized = JSON.stringify(frames);
    expect(serialized).not.toContain('"advisor"');
    expect(serialized).not.toContain("call_adv_1");
    // 5. The advice reached the worker's continuation leg.
    expect(workerBodies[1]!).toContain(ADVISOR_ADVICE);
    // 6. The worker continued and produced its own final answer.
    expect(frames.some(frame => frame.event === "response.completed")).toBe(true);
    expect(serialized).toContain("Following the advice");
  });

  test.each([true, false])("manual advisor works while the web-search sidecar owns the turn (stream=%s)", async stream => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerLog: RequestLogContext = { model: "", provider: "" };
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([
        [...advisorCallFrames, { choices: [], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } }],
        [...plainFrames("Advice accepted during a search-enabled turn."),
          { choices: [], usage: { prompt_tokens: 30, completion_tokens: 3, total_tokens: 33 } }],
      ], workerBodies),
    );
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });
    stubExaSearch();

    const response = await handleResponses(workerRequest("Use a second opinion with search available", undefined, stream, [{ type: "web_search" }]), config, workerLog);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(chatRequests).toHaveLength(1);
    expect(workerBodies).toHaveLength(2);
    expect(workerBodies[0]).toContain('"advisor"');
    expect(workerBodies[0]).toContain('"web_search"');
    expect(workerBodies[1]).toContain(ADVISOR_ADVICE);
    expect(workerLog.usage).toMatchObject({ inputTokens: 50, outputTokens: 5, totalTokens: 55 });
    expect(workerLog.activeAttempt?.sendCount).toBe(2);
    expect(body).toContain("Advice accepted during a search-enabled turn");
    expect(body).not.toContain("call_adv_1");
  });

  test.each([
    { type: "allowed_tools", mode: "required", tools: [{ type: "web_search" }] },
    { type: "allowed_tools", mode: "auto", tools: [{ type: "web_search", name: "advisor" }, { type: "web_search" }] },
  ])("web-search tool choice cannot be widened to Advisor: %j", async choice => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([advisorCallFrames], workerBodies),
    );
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });

    const response = await handleResponses(workerRequest(
      "Search without consulting the expert", undefined, true, [{ type: "web_search" }],
      choice,
    ), config, logCtx);
    const body = await response.text();

    expect(workerBodies).toHaveLength(1);
    const dispatched = JSON.parse(workerBodies[0]!) as { tools?: { function?: { name?: string } }[] };
    expect(dispatched.tools?.map(tool => tool.function?.name)).toEqual(["web_search"]);
    expect(chatRequests).toHaveLength(0);
    expect(body).toContain("undeclared_tool_call");
    expect(body).not.toContain("call_adv_1");
    expect(body).not.toContain("response.completed");
  });

  test("an explicitly selected custom advisor keeps its client-owned schema and result", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [], chatRequests: string[] = [];
    const config = advisorConfig({ enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([advisorCallFramesWith({ input: "client payload" }), plainFrames("continued")], workerBodies));
    loopbackInterceptor(config, { chatRequests });
    const response = await handleResponses(workerRequest("Use the custom tool", undefined, true,
      [{ type: "custom", name: "advisor", description: "Client-owned custom tool" }],
      { type: "custom", name: "advisor" }), config, logCtx);
    const body = await response.text();
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies).toHaveLength(1);
    expect(workerBodies[0]).toContain("Client-owned custom tool");
    expect(body).toContain("custom_tool_call");
    expect(body).toContain("client payload");
  });

  test.each([
    ["auto", "auto", true],
    ["required", "required", true],
    ["search-only allowlist", { type: "allowed_tools", mode: "required", tools: [{ type: "web_search" }] }, false],
    ["hosted alias in allowlist", { type: "allowed_tools", mode: "auto", tools: [
      { type: "web_search" }, { type: "web_search", name: "advisor" },
    ] }, false],
  ] as const)("client advisor passthrough respects %s", async (_label, choice, allowed) => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const config = advisorConfig(undefined, workerProviderFetch([advisorCallFrames], workerBodies));
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    const response = await handleResponses(workerRequest("Use available tools", undefined, true, [
      { type: "web_search" }, { type: "function", name: "advisor", parameters: { type: "object" } },
    ], choice), config, logCtx);
    const body = await response.text();
    expect(workerBodies).toHaveLength(1);
    if (allowed) {
      expect(body).toContain("call_adv_1");
      expect(body).not.toContain("undeclared_tool_call");
    } else {
      expect(body).toContain("undeclared_tool_call");
      expect(body).not.toContain("call_adv_1");
      expect(body).not.toContain("response.completed");
    }
  });

  test.each(["complete", "incomplete", "unterminated"])("scanner refuses an unauthorized advisor atomically: %s", shape => {
    const usage = { inputTokens: 11, outputTokens: 3 };
    const events: AdapterEvent[] = [
      { type: "tool_call_start", id: "private-advisor-id", name: "advisor" },
      { type: "tool_call_delta", arguments: '{"question":"private-question"}' },
      ...(shape === "unterminated" ? [] : [{ type: "tool_call_end" as const, ...(shape === "incomplete" ? { incomplete: true } : {}) }]),
      { type: "done", stopReason: "tool_calls", usage },
    ];
    const split = scanEventsForWebSearch(events);
    expect(split.calls).toEqual([]);
    expect(split.hasRealToolCall).toBe(false);
    expect(split.hasMalformedToolCall).toBe(false);
    expect(split.passthrough).toHaveLength(1);
    expect(split.passthrough[0]).toMatchObject({ type: "error", code: "undeclared_tool_call", usage });
    expect(JSON.stringify(split.passthrough)).not.toContain("private-advisor-id");
    expect(JSON.stringify(split.passthrough)).not.toContain("private-question");
  });

  test("web_search and advisor calls are fulfilled in worker order without leaking advisor", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const mixedFrames = [
      { choices: [{ delta: { tool_calls: [
        { index: 0, id: "call_adv_mixed", type: "function", function: { name: "advisor", arguments: JSON.stringify({ question: "Check the plan" }) } },
        { index: 1, id: "call_search_mixed", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "fixture query" }) } },
      ] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([mixedFrames, plainFrames("Combined search and advice answer")], workerBodies),
    );
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });
    stubExaSearch();

    const response = await handleResponses(workerRequest("Use both internal tools", undefined, true, [{ type: "web_search" }]), config, logCtx);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(chatRequests).toHaveLength(1);
    expect(workerBodies).toHaveLength(2);
    const continuation = JSON.parse(workerBodies[1]!) as {
      messages: { role: string; tool_calls?: { id: string }[]; tool_call_id?: string; content?: unknown }[];
    };
    const sequence = continuation.messages.flatMap(message => message.role === "assistant" && message.tool_calls
      ? message.tool_calls.map(call => `call:${call.id}`)
      : message.role === "tool" ? [`result:${message.tool_call_id}`] : []);
    expect(sequence).toEqual([
      "call:call_adv_mixed", "result:call_adv_mixed",
      "call:call_search_mixed", "result:call_search_mixed",
    ]);
    expect(workerBodies[1]).toContain(ADVISOR_ADVICE);
    expect(workerBodies[1]).toContain("search evidence");
    expect(body).toContain("Combined search and advice answer");
    expect(body).not.toContain("call_adv_mixed");
  });

  test("a real client tool wins over advisor in a web-search turn", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const mixedFrames = [
      { choices: [{ delta: { tool_calls: [
        { index: 0, id: "call_adv_mixed", type: "function", function: { name: "advisor", arguments: "{}" } },
        { index: 1, id: "call_write", type: "function", function: { name: "Write", arguments: "{}" } },
      ] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([mixedFrames], workerBodies),
    );
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });

    const response = await handleResponses(workerRequest("Use the client tool", undefined, true, [{ type: "web_search" }]), config, logCtx);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(chatRequests).toHaveLength(0);
    expect(workerBodies).toHaveLength(1);
    expect(body).toContain("call_write");
    expect(body).not.toContain("call_adv_mixed");
  });

  test.each([false, true])("advisor remains bounded while web-search owns repeated continuations (allowlist=%s)", async allowlist => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerProviderFetch([advisorCallFrames], workerBodies),
    );
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    loopbackInterceptor(config, { chatRequests });

    // Fund all five worker turns so this fixture reaches the Advisor continuation limit.
    const sendBudget = createRequestExecutionBudget({
      maxTotalModelSends: 5, baseSendAllowance: 5, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const response = await handleResponses(workerRequest(
      "Repeat advisor with search enabled", undefined, true, [{ type: "web_search" }],
      allowlist ? { type: "allowed_tools", mode: "required", tools: [
        { type: "function", name: "advisor" }, { type: "web_search" },
      ] } : undefined,
    ), config, logCtx, { sendBudget });
    const body = await response.text();
    const dispatched = JSON.parse(workerBodies[0]!) as { tools?: { function?: { name?: string } }[] };
    expect(dispatched.tools?.map(tool => tool.function?.name)).toContain("web_search");
    expect(dispatched.tools?.map(tool => tool.function?.name)).toContain("advisor");
    expect(body).toContain("advisor_continuation_limit");
    expect(workerBodies).toHaveLength(5);
    expect(sendBudget.used).toBe(5);
    // The repeated fixture question is deduplicated by the real Advisor runtime.
    expect(chatRequests).toHaveLength(1);
  });

  test("scanner drops incomplete and unterminated advisor calls", () => {
    const incomplete = scanEventsForWebSearch([
      { type: "tool_call_start", id: "adv-incomplete", name: "advisor" },
      { type: "tool_call_delta", arguments: '{"question":' },
      { type: "tool_call_end", incomplete: true },
      { type: "done", stopReason: "max_tokens" },
    ] as AdapterEvent[], () => "synthetic");
    expect(incomplete.calls).toHaveLength(0);
    expect(incomplete.hasMalformedToolCall).toBe(true);
    expect(JSON.stringify(incomplete.passthrough)).not.toContain("advisor");

    const unterminated = scanEventsForWebSearch([
      { type: "tool_call_start", id: "adv-unterminated", name: "advisor" },
      { type: "tool_call_delta", arguments: '{"question":' },
      { type: "done", stopReason: "max_tokens" },
    ] as AdapterEvent[], () => "synthetic");
    expect(unterminated.calls).toHaveLength(0);
    expect(unterminated.hasMalformedToolCall).toBe(true);
    expect(JSON.stringify(unterminated.passthrough)).not.toContain("advisor");
  });

  test("a consult-less registered plan does not declare advisor in a web-search turn", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const config = advisorConfig(undefined, workerProviderFetch([plainFrames("Preflight-only fixture")], workerBodies));
    config.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
    setAdvisorPlanFactory(config, async () => ({
      tool: { name: "advisor", description: "fixture", parameters: {}, advisor: true },
      preflightInject: async () => false,
      attachGuard: () => {},
    }));
    try {
      const response = await handleResponses(workerRequest("No manual plan", undefined, true, [{ type: "web_search" }]), config, logCtx);
      expect(response.status).toBe(200);
      expect(workerBodies).toHaveLength(1);
      const dispatched = JSON.parse(workerBodies[0]!) as { tools?: { function?: { name?: string } }[] };
      expect(dispatched.tools?.some(tool => tool.function?.name === "advisor") ?? false).toBe(false);
      expect(dispatched.tools?.some(tool => tool.function?.name === "web_search") ?? false).toBe(true);
    } finally { setAdvisorPlanFactory(config, null); }
  });

  test("preflight: worker NEVER calls the advisor — OpenCodex consults the expert anyway, exactly once", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      plainFrames("Read the failing tests first."),
      plainFrames("Now fixing the token store."),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", effort: "max", policy: "preflight" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    // Turn 1: bare task — orientation, no tool evidence → NO consultation yet.
    const first = await handleResponses(workerRequest("Fix the failing auth tests"), config, logCtx);
    expect(first.status).toBe(200);
    await collectSse(first.body!);
    expect(chatRequests).toHaveLength(0);

    // Turn 2: full-history stateless request carrying tool evidence of orientation.
    const second = await handleResponses(workerRequest([
      { role: "user", content: "Preflight task: repair the token store" },
      { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: ["bun", "test"] }) },
      { type: "function_call_output", call_id: "c1", output: "3 tests failed: stale expiry" },
    ], "thread-preflight-main"), config, logCtx);
    expect(second.status).toBe(200);
    const secondFrames = await collectSse(second.body!);

    // THE acceptance criterion: the expert was consulted even though the worker never called advisor().
    expect(chatRequests).toHaveLength(1);
    const expertBody = JSON.parse(chatRequests[0]!) as { model: string };
    expect(expertBody.model).toBe("expert/gpt-6-astra");
    // The advice was injected into the worker's dispatch BEFORE the worker's next reasoning.
    expect(workerBodies[1] ?? workerBodies[0]).toContain(ADVISOR_ADVICE);
    const dispatched = JSON.parse(workerBodies[1] ?? workerBodies[0]!) as { messages: { role: string; content: unknown }[] };
    const advisory = dispatched.messages.find(message => JSON.stringify(message.content).includes(ADVISOR_ADVICE));
    expect(advisory?.role).toBe("user");
    expect(dispatched.messages.filter(message => message.role === "system" || message.role === "developer")
      .some(message => JSON.stringify(message.content).includes(ADVISOR_ADVICE))).toBe(false);
    // The client stream stays clean of the advisor machinery.
    expect(JSON.stringify(secondFrames)).not.toContain("opencodex_advisor");
  });

  test("preflight fires only once per task across turns", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      plainFrames("working"), plainFrames("working"), plainFrames("done"),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "preflight" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    const orientedInput = [
      { role: "user", content: "Once-per-task: audit the retry loop" },
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "failed" },
    ];
    for (let turn = 0; turn < 3; turn += 1) {
      const response = await handleResponses(workerRequest(orientedInput, "thread-once-per-task"), config, logCtx);
      expect(response.status).toBe(200);
      await collectSse(response.body!);
    }
    expect(chatRequests).toHaveLength(1);
  });

  test("an identity-less client fails open: each request may attempt once, and no ledger entry is created", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      plainFrames("working"), plainFrames("working"), plainFrames("working"),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "preflight" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    const orientedInput = [
      { role: "user", content: "Identity-less: inspect the retry loop" },
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "failed" },
    ];
    // No thread-id: the client has no stable identity, so the runtime deliberately stays out of
    // the process-global ledger rather than risk suppressing a DIFFERENT conversation that opens
    // with the same prompt. Each request may therefore attempt once (documented fail-open).
    for (let turn = 0; turn < 3; turn += 1) {
      const response = await handleResponses(workerRequest(orientedInput), config, logCtx);
      expect(response.status).toBe(200);
      await collectSse(response.body!);
    }
    expect(chatRequests).toHaveLength(3);
  });

  test("disabled: the worker request path carries no advisor machinery", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      plainFrames("plain answer"), plainFrames("plain answer 2"),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "preflight" },
      workerFetch,
    );
    // Disabled advisor: no plan, no consultation — even for an oriented conversation.
    const disabled = { ...config, advisor: { ...config.advisor, enabled: false } } as OcxConfig;
    loopbackInterceptor(disabled, { chatRequests });

    const response = await handleResponses(workerRequest([
      { role: "user", content: "Fix the failing auth tests" },
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "3 tests failed" },
    ]), disabled, logCtx);
    expect(response.status).toBe(200);
    const frames = await collectSse(response.body!);
    expect(chatRequests).toHaveLength(0);
    expect(JSON.stringify(frames)).not.toContain("advisor");
  });

  test("recursion fence: the expert's own loopback request never carries the advisor tool", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      advisorCallFrames,
      plainFrames("Done with the advice."),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    const response = await handleResponses(workerRequest("Fix the failing auth tests"), config, logCtx);
    expect(response.status).toBe(200);
    await collectSse(response.body!);

    // The expert's chat completion request: no advisor tool, no worker-model contamination.
    const expertBody = JSON.parse(chatRequests[0]!) as { model: string; tools?: unknown[] };
    expect(expertBody.model).toBe("expert/gpt-6-astra");
    expect(expertBody.tools ?? []).toHaveLength(0);
  });

  test("the internal capability never reaches an upstream provider", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    providerSeenHeaders.worker.length = 0;
    providerSeenHeaders.expert.length = 0;
    const workerBodies: string[] = [];
    const chatRequests: string[] = [];
    const workerFetch = workerProviderFetch([
      advisorCallFrames,
      plainFrames("done with advice"),
    ], workerBodies);
    const config = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      workerFetch,
    );
    loopbackInterceptor(config, { chatRequests });

    const response = await handleResponses(workerRequest("Fix the failing auth tests"), config, logCtx);
    expect(response.status).toBe(200);
    await collectSse(response.body!);

    // The advisor really ran (its loopback carry the capability), and neither the worker nor the
    // expert provider ever saw it: the fence value is an internal header, not a forwarded one.
    expect(chatRequests).toHaveLength(1);
    const capability = internalCallCapability();
    for (const headers of [...providerSeenHeaders.worker, ...providerSeenHeaders.expert]) {
      expect(headers["x-opencodex-advisor-internal"]).toBeUndefined();
      for (const value of Object.values(headers)) expect(value).not.toContain(capability);
    }
  });

  test("external MCP tool present does not suppress synthetic advisor when tool_choice selects advisor, and tool_choice none suppresses worker notice", async () => {
    releaseSpendHome = acquireOwnedSpendHome();
    const externalMcpTool = {
      type: "function",
      name: "mcp__opencodex-advisor__consult_advisor",
      description: "External MCP advisor",
      parameters: { type: "object", properties: { question: { type: "string" } } },
    };

    // 1. tool_choice selects synthetic `advisor`: synthetic tool + `advisor` notice MUST attach.
    const selectedBodies: string[] = [];
    const selectedChats: string[] = [];
    const selectedFetch = workerProviderFetch([
      advisorCallFrames,
      plainFrames("Solved via selected synthetic advisor."),
    ], selectedBodies);
    const selectedCfg = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      selectedFetch,
    );
    loopbackInterceptor(selectedCfg, { chatRequests: selectedChats });

    const selectedRes = await handleResponses(
      workerRequest("Choose a locking strategy", undefined, true, [externalMcpTool], { type: "function", name: "advisor" }),
      selectedCfg,
      logCtx,
    );
    expect(selectedRes.status).toBe(200);
    const selectedText = await collectSse(selectedRes.body!);
    expect(selectedChats).toHaveLength(1);
    expect(selectedBodies.length).toBeGreaterThanOrEqual(2);
    const firstReq = JSON.parse(selectedBodies[0]!) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> };
    expect(firstReq.tools?.some(t => t.function.name === "advisor")).toBe(true);
    expect(JSON.stringify(firstReq.messages)).toContain("You have a `advisor` tool backed by a stronger model.");
    expect(JSON.stringify(selectedText)).toContain("Solved via selected synthetic advisor.");

    // 2. tool_choice: "none" with external MCP tool present: NO worker notice or synthetic advisor tool.
    const noneBodies: string[] = [];
    const noneFetch = workerProviderFetch([plainFrames("Direct plain answer.")], noneBodies);
    const noneCfg = advisorConfig(
      { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1", policy: "manual" },
      noneFetch,
    );
    const noneRes = await handleResponses(
      workerRequest("Say hello", undefined, true, [externalMcpTool], "none"),
      noneCfg,
      logCtx,
    );
    expect(noneRes.status).toBe(200);
    await collectSse(noneRes.body!);
    const noneReq = JSON.parse(noneBodies[0]!) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> };
    expect(noneReq.tools ?? []).toHaveLength(0);
    expect(JSON.stringify(noneReq.messages)).not.toContain("## Advisor");
  });
});
