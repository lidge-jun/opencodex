import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createKiroAdapter } from "../../src/adapters/kiro";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { keepSessionForTests, takeKeptSession } from "../../src/adapters/agy-acp/adapter";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { mintConnectionReplayScope } from "../../src/responses/state/connection-scope";
import { handleResponses } from "../../src/server/responses";
import { acpResumeOwner } from "../../src/server/responses/replay-owner";
import { parseRequest } from "../../src/responses/parser";
import { bindTurnTerminationScope, rememberDeliveredFinalAnswer } from "../../src/responses/turn-termination";
import { conversationIdFromResponsesRequest } from "../../src/server/request-log-conversation";
import type { OcxParsedRequest } from "../../src/types";
import { recoverEncryptedAgentTask, resetAgentTaskRecoveryState, restoreCachedEncryptedAgentTasks } from "../../src/server/responses/agent-task-recovery";
import { codexHeaders, encryptedInput, fakeChatGptJwt, FINAL_ANSWER_ENVELOPE, FERNET_TASK, SECOND_FERNET_TASK, originalFetch, recoverySse, routedConfig } from "../helpers/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
afterEach(() => { globalThis.fetch = originalFetch; resetAgentTaskRecoveryState(); });

// Direct handler dispatch never takes the writer lease that startServer would take, so it is refused.
let releaseSpendHome: (() => void) | undefined;
beforeEach(() => {
  releaseSpendHome = acquireOwnedSpendHome();
});
afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
});

test("a recovered parent turn can claim its ACP continuation with the original socket lifetime", async () => {
  const config = routedConfig({ enabled: true });
  const model = "gemini-3.8-flash";
  config.providers.acp = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: [model] };
  const thread = "fixture-parent";
  const connection = { id: "fixture-generation", thread, lifetime: new AbortController(), owner: { loopbackScope: mintConnectionReplayScope(thread)! } };
  const owner = acpResumeOwner(undefined, thread, connection, config)!;
  const workspace = { dir: "fixture", tmp: "fixture", remove: async () => {} };
  const headers = codexHeaders("acct-caller", { "thread-id": thread, "content-type": "application/json" });
  headers.delete("x-openai-subagent");
  const input = [
    { type: "function_call", call_id: "call_fixture", name: "fixture_tool", arguments: "{}" },
    { type: "function_call_output", call_id: "call_fixture", output: "fixture result" },
    {
      type: "agent_message", author: "/root/worker", recipient: "/root",
      content: [{ type: "input_text", text: FINAL_ANSWER_ENVELOPE.replace("Sender: /root", "Sender: /root/worker") },
        { type: "encrypted_content", encrypted_content: FERNET_TASK }],
    },
  ];
  let recoveries = 0;
  globalThis.fetch = (async () => { recoveries++; return new Response(recoverySse("Fixture final answer.")); }) as typeof fetch;
  const create = ADAPTER_REGISTRY["agy-acp"].create;
  let observedSignal: AbortSignal | undefined;
  let claimed: typeof workspace | undefined;
  const factory = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation((provider, context) => ({
    ...create(provider, context),
    async runTurn(parsed, _incoming, emit) {
      observedSignal = parsed._acpResumeOwner?.signal;
      claimed = takeKeptSession(parsed, model)?.workspace;
      emit({ type: "done" });
    },
  }));
  try {
    keepSessionForTests(owner, "call_fixture", "fixture-session", workspace, model);
    const req = new Request("http://localhost/v1/responses", { method: "POST", headers,
      body: JSON.stringify({ model: `acp/${model}`, input, stream: false }) });
    const response = await runWithRequestPeer({ local: true }, () => handleResponses(req, config, { model: "", provider: "" }, {
      inboundTransport: "websocket", admission: { kind: "loopback", source: "loopback" }, acpResumeConnection: connection,
    }));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain(FERNET_TASK);
    expect(recoveries).toBe(1);
    expect(observedSignal).toBe(connection.lifetime.signal);
    expect(claimed).toBe(workspace);
  } finally {
    connection.lifetime.abort();
    factory.mockRestore();
  }
});

test("an HTTP turn on the same thread neither claims nor consumes a socket's retained ACP session", async () => {
  const config = routedConfig({ enabled: true });
  const model = "gemini-3.8-flash";
  config.providers.acp = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: [model] };
  const thread = "fixture-parent";
  const connection = { id: "fixture-generation", thread, lifetime: new AbortController(), owner: { loopbackScope: mintConnectionReplayScope(thread)! } };
  const owner = acpResumeOwner(undefined, thread, connection, config)!;
  let removals = 0;
  const workspace = { dir: "fixture", tmp: "fixture", remove: async () => { removals++; } };
  const headers = codexHeaders("acct-caller", { "thread-id": thread, "content-type": "application/json" });
  headers.delete("x-openai-subagent");
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "fixture request" }] },
    { type: "function_call", call_id: "call_fixture", name: "fixture_tool", arguments: "{}" },
    { type: "function_call_output", call_id: "call_fixture", output: "fixture result" },
  ];
  const create = ADAPTER_REGISTRY["agy-acp"].create;
  let observed: OcxParsedRequest | undefined;
  let claimedOverHttp: unknown = "not called";
  const factory = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation((provider, context) => ({
    ...create(provider, context),
    async runTurn(parsed, _incoming, emit) {
      observed = parsed;
      claimedOverHttp = takeKeptSession(parsed, model);
      emit({ type: "done" });
    },
  }));
  try {
    keepSessionForTests(owner, "call_fixture", "fixture-session", workspace, model, [{ role: "user", content: "fixture request" }]);
    const req = new Request("http://localhost/v1/responses", { method: "POST", headers,
      body: JSON.stringify({ model: `acp/${model}`, input, stream: false }) });
    const response = await runWithRequestPeer({ local: true }, () => handleResponses(req, config, { model: "", provider: "" }, {
      admission: { kind: "loopback", source: "loopback" },
    }));
    expect(response.status).toBe(200);
    await response.text();
    expect(observed).toBeDefined();
    expect(observed!._acpResumeOwner).toBeUndefined();
    expect(claimedOverHttp).toBeUndefined();
    expect(removals).toBe(0);
    expect(connection.lifetime.signal.aborted).toBe(false);
    // The socket that owns the session can still continue it.
    expect(takeKeptSession({ ...observed!, _acpResumeOwner: owner }, model)?.workspace).toBe(workspace);
  } finally {
    connection.lifetime.abort();
    factory.mockRestore();
  }
});

test("replay reuses admitted recovery after a tool result without another network call", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(recoverySse("Read nonce.txt exactly.")); }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  const config = routedConfig({ enabled: true });
  expect(await recoverEncryptedAgentTask(req, encryptedInput(), {}, config, { parentThreadId: "parent" })).toBe(true);
  const replay = [...encryptedInput(), { type: "function_call_output", call_id: "tool", output: "result" }];
  expect(restoreCachedEncryptedAgentTasks(req, replay, config, { parentThreadId: "parent" })).toBe(1);
  expect(JSON.stringify(replay)).toContain("Read nonce.txt exactly.");
  expect(JSON.stringify(replay)).not.toContain(FERNET_TASK);
  expect(calls).toBe(1);
});

test("replay does not recover unseen envelopes, other parents, or other callers", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(recoverySse("Private assignment.")); }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  expect(restoreCachedEncryptedAgentTasks(req, encryptedInput(), config, { parentThreadId: "parent" })).toBe(0);
  expect(calls).toBe(0);
  expect(await recoverEncryptedAgentTask(req, encryptedInput(), {}, config, { parentThreadId: "parent" })).toBe(true);
  for (const [request, parent] of [[req, "another-parent"], [new Request("http://localhost/v1/responses", { headers: codexHeaders("another-account") }), "parent"], [new Request("http://localhost/v1/responses"), "parent"]] as const) {
    const input = encryptedInput();
    expect(restoreCachedEncryptedAgentTasks(request, input, config, { parentThreadId: parent })).toBe(0);
    expect(JSON.stringify(input)).toContain(FERNET_TASK);
  }
  expect(calls).toBe(1);
});

test("a rotated token for the same account cannot reuse the previous credential's recovery", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(recoverySse(calls === 1 ? "Original credential assignment." : "Rotated credential assignment."));
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const exp = Math.floor(Date.now() / 1000) + 3_600;
  const headers = codexHeaders("acct-caller");
  headers.set("authorization", `Bearer ${fakeChatGptJwt("acct-caller", { exp })}`);
  const rotatedHeaders = new Headers(headers);
  rotatedHeaders.set("authorization", `Bearer ${fakeChatGptJwt("acct-caller", { exp: exp + 1 })}`);
  const original = new Request("http://localhost/v1/responses", { headers });
  const rotated = new Request("http://localhost/v1/responses", { headers: rotatedHeaders });
  expect(await recoverEncryptedAgentTask(original, encryptedInput(), {}, config)).toBe(true);
  const missed = encryptedInput();
  expect(restoreCachedEncryptedAgentTasks(rotated, missed, config)).toBe(0);
  expect(missed).toEqual(encryptedInput());
  expect(calls).toBe(1);
  const replay = encryptedInput();
  expect(restoreCachedEncryptedAgentTasks(original, replay, config)).toBe(1);
  expect(JSON.stringify(replay)).toContain("Original credential assignment.");
  // The rotated credential is valid, but must perform its own admitted recovery.
  const fresh = encryptedInput();
  expect(await recoverEncryptedAgentTask(rotated, fresh, {}, config)).toBe(true);
  expect(JSON.stringify(fresh)).toContain("Rotated credential assignment.");
  expect(calls).toBe(2);
});

test("Responses handler restores a cached task in a continued child turn", async () => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  let recoveries = 0;
  const bodies: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("chatgpt.com")) {
      recoveries++;
      return new Response(recoverySse("Read nonce.txt exactly."));
    }
    bodies.push(String(init?.body));
    return providerResponse();
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  let now = Math.floor(Date.now() / 1_000) * 1_000 + 995;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const headers = codexHeaders();
    expect((await post(config, "xai/grok-4.5", encryptedInput(), headers)).status).toBe(200);
    now += 10;
    // A freshly generated fixture JWT would be a different caller across this boundary.
    expect(codexHeaders().get("authorization")).not.toBe(headers.get("authorization"));
    expect((await post(config, "xai/grok-4.5", [...encryptedInput(), { type: "message", role: "user", content: "Continue the original task." }], headers)).status).toBe(200);
    expect(recoveries).toBe(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain("Read nonce.txt exactly.");
    expect(bodies[1]).not.toContain(FERNET_TASK);
  } finally {
    clock.mockRestore();
  }
});

function encryptedMessage(): unknown[] {
  return JSON.parse(JSON.stringify(encryptedInput()).replace("Message Type: NEW_TASK", "Message Type: MESSAGE"));
}

test.each([true, false, undefined])("fresh recovery and cache-only reparse preserve cohort marker %s and replay metadata", async (cohort) => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  const parentThread = `affinity-parent-${crypto.randomUUID()}`;
  const headers = codexHeaders("acct-caller", {
    "x-codex-parent-thread-id": parentThread,
    "thread-id": "distinct-child-thread",
    session_id: "distinct-session",
  });
  const config = routedConfig({ enabled: true });
  let recoveries = 0;
  const recoveryBodies: string[] = [];
  const providerBodies: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    if (String(url).includes("chatgpt.com")) {
      recoveries++;
      recoveryBodies.push(body);
      return new Response(recoverySse("Read the affinity assignment."));
    }
    providerBodies.push(body);
    return providerResponse();
  }) as typeof fetch;

  const observations: Array<{
    cohort: boolean | undefined;
    thread: string | undefined;
    replay: OcxParsedRequest["_reasoningReplayScope"];
    raw: string;
  }> = [];
  const createChat = ADAPTER_REGISTRY["openai-chat"].create;
  const factory = spyOn(ADAPTER_REGISTRY["openai-chat"], "create").mockImplementation((provider, context) => {
    const adapter = createChat(provider, context);
    return {
      ...adapter,
      buildRequest(...[parsed, incoming]: Parameters<typeof adapter.buildRequest>) {
        observations.push({
          cohort: parsed._promptCacheKeyIsSharedCohort,
          thread: parsed._clientThreadId,
          replay: structuredClone(parsed._reasoningReplayScope),
          raw: JSON.stringify(parsed._rawBody),
        });
        return adapter.buildRequest(parsed, incoming);
      },
    };
  });
  try {
    const turns = [
      encryptedInput(),
      [...encryptedInput(), { type: "message", role: "user", content: "Continue the affinity assignment." }],
    ];
    for (const [index, input] of turns.entries()) {
      const response = await post(config, "xai/grok-4.5", input, headers, undefined, {
        promptCacheKeyIsSharedCohort: cohort,
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(recoveries).toBe(1);
      expect(observations).toHaveLength(index + 1);
      expect(providerBodies).toHaveLength(index + 1);
      const observed = observations[index]!;
      expect(observed.cohort).toBe(cohort);
      expect(observed.thread).toBe(parentThread);
      // A child's own thread-id owns its replay record (#8632); the parent header stays the
      // routing/cohort identity above and remains the fallback when thread-id is absent.
      expect(observed.replay).toMatchObject({ clientThreadId: "distinct-child-thread" });
      expect(observed.replay).toEqual(observations[0]!.replay);
      for (const body of [observed.raw, providerBodies[index]!]) {
        expect(body).toContain("Read the affinity assignment.");
        expect(body).not.toContain(FERNET_TASK);
        expect(body).not.toContain("promptCacheKeyIsSharedCohort");
      }
    }
    expect(providerBodies[1]).toContain("Continue the affinity assignment.");
    expect(recoveryBodies).toHaveLength(1);
    expect(recoveryBodies[0]).toContain(FERNET_TASK);
    expect(recoveryBodies[0]).not.toContain("promptCacheKeyIsSharedCohort");
  } finally {
    factory.mockRestore();
  }
});

// #8787 review (PRRT_kwDOS-0Gi863ySFf): the recovery re-parse must keep Codex's own "new" turn
// metadata, or a recovered first turn never starts a perMessageEffort history.
test.each([true, false])("recovery re-parse keeps the Codex new-history receipt (%s)", async (isNew) => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  let recoveries = 0;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("chatgpt.com")) {
      recoveries++;
      return new Response(recoverySse("Read the receipt assignment."));
    }
    return providerResponse();
  }) as typeof fetch;
  const seen: Array<boolean | undefined> = [];
  const createChat = ADAPTER_REGISTRY["openai-chat"].create;
  const factory = spyOn(ADAPTER_REGISTRY["openai-chat"], "create").mockImplementation((provider, context) => {
    const adapter = createChat(provider, context);
    return {
      ...adapter,
      buildRequest(...[parsed, incoming]: Parameters<typeof adapter.buildRequest>) {
        seen.push(parsed._codexNewHistory);
        return adapter.buildRequest(parsed, incoming);
      },
    };
  });
  try {
    const headers = codexHeaders("acct-caller", {
      "x-codex-turn-metadata": JSON.stringify({ history_initialization: isNew ? "new" : "cold_resume" }),
    });
    const response = await post(routedConfig({ enabled: true }), "xai/grok-4.5", encryptedInput(), headers);
    expect(response.status).toBe(200);
    await response.text();
    expect(recoveries).toBe(1);
    expect(seen).toEqual([isNew]);
  } finally {
    factory.mockRestore();
  }
});

test("MESSAGE recovery reaches the provider and survives tool-result replay", async () => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  let recoveries = 0;
  const bodies: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("chatgpt.com")) {
      expect(String(init?.body)).toContain("Message Type: MESSAGE");
      recoveries++;
      return new Response(recoverySse("Stop waiting and report your result."));
    }
    bodies.push(String(init?.body));
    return providerResponse();
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  let now = Math.floor(Date.now() / 1_000) * 1_000 + 995;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const headers = codexHeaders();
    expect((await post(config, "xai/grok-4.5", encryptedMessage(), headers)).status).toBe(200);
    now += 10;
    expect(codexHeaders().get("authorization")).not.toBe(headers.get("authorization"));
    expect((await post(config, "xai/grok-4.5", [...encryptedMessage(), {
      type: "message", role: "user", content: "Continue after the tool result.",
    }], headers)).status).toBe(200);
    expect(recoveries).toBe(1);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toContain("Stop waiting and report your result.");
      expect(body).not.toContain(FERNET_TASK);
    }
  } finally {
    clock.mockRestore();
  }
});

test("a changed valid token cannot read another credential snapshot's recovery", async () => {
  let recoveries = 0;
  globalThis.fetch = (async () => {
    recoveries++;
    return new Response(recoverySse("Original caller assignment."));
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const exp = Math.floor(Date.now() / 1_000) + 3_600;
  const headers = codexHeaders("acct-caller");
  headers.set("authorization", `Bearer ${fakeChatGptJwt("acct-caller", { exp })}`);
  const req = new Request("http://localhost/v1/responses", { headers });
  expect(await recoverEncryptedAgentTask(req, encryptedInput(), {}, config)).toBe(true);

  const changedHeaders = new Headers(headers);
  changedHeaders.set("authorization", `Bearer ${fakeChatGptJwt("acct-caller", { exp: exp + 1 })}`);
  expect(changedHeaders.get("authorization")).not.toBe(headers.get("authorization"));
  const changedCallerInput = encryptedInput();
  expect(restoreCachedEncryptedAgentTasks(new Request("http://localhost/v1/responses", {
    headers: changedHeaders,
  }), changedCallerInput, config)).toBe(0);
  expect(JSON.stringify(changedCallerInput)).toContain(FERNET_TASK);
  expect(JSON.stringify(changedCallerInput)).not.toContain("Original caller assignment.");

  const sameCallerInput = encryptedInput();
  expect(restoreCachedEncryptedAgentTasks(req, sameCallerInput, config)).toBe(1);
  expect(JSON.stringify(sameCallerInput)).toContain("Original caller assignment.");
  expect(JSON.stringify(sameCallerInput)).not.toContain(FERNET_TASK);
  expect(recoveries).toBe(1);
});

test("MESSAGE cache remains isolated by message type, account, parent and sender", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(recoverySse("Private message.")); }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  expect(await recoverEncryptedAgentTask(req, encryptedMessage(), {}, config, { parentThreadId: "parent" })).toBe(true);
  expect(restoreCachedEncryptedAgentTasks(req, encryptedInput(), config, { parentThreadId: "parent" })).toBe(0);
  for (const [request, parent] of [[req, "other-parent"], [new Request("http://localhost/v1/responses", { headers: codexHeaders("other-account") }), "parent"]] as const) {
    expect(restoreCachedEncryptedAgentTasks(request, encryptedMessage(), config, { parentThreadId: parent })).toBe(0);
  }
  const malformed = JSON.parse(JSON.stringify(encryptedMessage()));
  malformed[0].author = "/root/wrong-sender";
  expect(await recoverEncryptedAgentTask(req, malformed, {}, config)).toBe(false);
  const unknown = JSON.parse(JSON.stringify(encryptedMessage()).replace("Message Type: MESSAGE", "Message Type: UNKNOWN"));
  expect(await recoverEncryptedAgentTask(req, unknown, {}, config)).toBe(false);
  expect(calls).toBe(1);
});

test("FINAL_ANSWER cache stays isolated by structured recipient when the envelope names no task", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(recoverySse(calls === 1 ? "Worker assignment." : "Other worker assignment."));
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  const scope = { parentThreadId: "parent" };
  // Same ciphertext, sender, credentials, and Task-name-less header for both; only the
  // structured recipient differs, so the header alone cannot separate these envelopes.
  const finalAnswer = (recipient: string): unknown[] => [{
    type: "agent_message",
    author: "/root",
    recipient,
    content: [
      { type: "input_text", text: FINAL_ANSWER_ENVELOPE },
      { type: "encrypted_content", encrypted_content: FERNET_TASK },
    ],
  }];
  expect(await recoverEncryptedAgentTask(req, finalAnswer("/root/worker"), {}, config, scope)).toBe(true);
  expect(calls).toBe(1);
  const other = finalAnswer("/root/other-worker");
  expect(restoreCachedEncryptedAgentTasks(req, other, config, scope)).toBe(0);
  expect(JSON.stringify(other)).toContain(FERNET_TASK);
  expect(JSON.stringify(other)).not.toContain("Worker assignment.");
  expect(await recoverEncryptedAgentTask(req, other, {}, config, scope)).toBe(true);
  expect(calls).toBe(2);
  expect(JSON.stringify(other)).toContain("Other worker assignment.");
});


test("mixed history restores cached NEW_TASK and MESSAGE separately before recovering only the new tail", async () => {
  let calls = 0;
  const payloads = ["Initial assignment.", "First message.", "Second message."];
  globalThis.fetch = (async () => new Response(recoverySse(payloads[calls++]!))) as typeof fetch;
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  const config = routedConfig({ enabled: true });
  const scope = { parentThreadId: "parent" };
  const nextMessage = () => JSON.parse(JSON.stringify(encryptedMessage()).replace(FERNET_TASK, SECOND_FERNET_TASK));

  expect(await recoverEncryptedAgentTask(req, encryptedInput(), {}, config, scope)).toBe(true);
  expect(await recoverEncryptedAgentTask(req, encryptedMessage(), {}, config, scope)).toBe(true);
  const input = [...encryptedInput(), ...encryptedMessage(), ...nextMessage()];
  expect(restoreCachedEncryptedAgentTasks(req, input, config, scope)).toBe(2);
  expect(calls).toBe(2);
  expect(await recoverEncryptedAgentTask(req, input, {}, config, scope)).toBe(true);
  expect(calls).toBe(3);
  for (const payload of payloads) expect(JSON.stringify(input)).toContain(payload);
  expect(JSON.stringify(input)).not.toContain(SECOND_FERNET_TASK);

  const replay = [...encryptedInput(), ...encryptedMessage(), ...nextMessage(), {
    type: "function_call_output", call_id: "tool", output: "done",
  }];
  expect(restoreCachedEncryptedAgentTasks(req, replay, config, scope)).toBe(3);
  expect(calls).toBe(3);
});

test("Responses handler restores known history and recovers only the new MESSAGE tail", async () => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  const assignments = ["Initial assignment.", "First message.", "Second message."];
  const recoveryBodies: string[] = [];
  const providerBodies: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const requestBody = String(init?.body);
    if (String(url).includes("chatgpt.com")) {
      recoveryBodies.push(requestBody);
      return new Response(recoverySse(assignments[recoveryBodies.length - 1] ?? "Unexpected extra recovery."));
    }
    providerBodies.push(requestBody);
    return providerResponse();
  }) as typeof fetch;
  const config = routedConfig({ enabled: true });
  const headers = codexHeaders();
  const nextMessage = () => JSON.parse(JSON.stringify(encryptedMessage()).replace(FERNET_TASK, SECOND_FERNET_TASK));
  const turns = [
    encryptedInput(),
    [...encryptedInput(), ...encryptedMessage()],
    [...encryptedInput(), ...encryptedMessage(), ...nextMessage()],
  ];

  for (const [index, input] of turns.entries()) {
    const response = await post(config, "xai/grok-4.5", input, headers);
    expect(response.status).toBe(200);
    await response.text();
    expect(recoveryBodies).toHaveLength(index + 1);
    expect(providerBodies).toHaveLength(index + 1);
    const sent = providerBodies[index]!;
    let previousPosition = -1;
    for (const assignment of assignments.slice(0, index + 1)) {
      const position = sent.indexOf(assignment);
      expect(position).toBeGreaterThan(previousPosition);
      previousPosition = position;
    }
    expect(sent).not.toContain(FERNET_TASK);
    expect(sent).not.toContain(SECOND_FERNET_TASK);
  }
  // Recovery may receive only the fresh tail, never a batch of cached history.
  expect(JSON.parse(recoveryBodies[2]!).input).toEqual(nextMessage());

  const response = await post(config, "xai/grok-4.5", [
    ...encryptedInput(), ...encryptedMessage(), ...nextMessage(),
    { type: "message", role: "user", content: "Continue with all three instructions." },
  ], headers);
  expect(response.status).toBe(200);
  await response.text();
  expect(recoveryBodies).toHaveLength(3);
  expect(providerBodies).toHaveLength(4);
  for (const assignment of assignments) expect(providerBodies[3]).toContain(assignment);
  expect(providerBodies[3]).toContain("Continue with all three instructions.");
  expect(providerBodies[3]).not.toContain(FERNET_TASK);
  expect(providerBodies[3]).not.toContain(SECOND_FERNET_TASK);
});

test("cached-history reparse preserves recorded final-answer scope without suppressing a user follow-up", async () => {
  const { post, providerResponse } = await import("../helpers/agent-task-recovery");
  const sessionId = `recovery-final-replay-${crypto.randomUUID()}`;
  const headers = codexHeaders("acct-caller", { session_id: sessionId });
  const config = routedConfig({ enabled: true });
  const deliveredAnswer = "The assignment is complete.";
  const recorded = parseRequest({ model: "xai/grok-4.5", input: "Earlier turn" });
  bindTurnTerminationScope(recorded, conversationIdFromResponsesRequest({ sessionIdHeader: sessionId }));
  rememberDeliveredFinalAnswer(recorded, { output: [{
    type: "message", role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text: deliveredAnswer }],
  }] });

  let recoveries = 0;
  const providerBodies: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("chatgpt.com")) {
      recoveries++;
      return new Response(recoverySse("Read the assignment."));
    }
    providerBodies.push(String(init?.body));
    return providerResponse();
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses", { headers });
  expect(await recoverEncryptedAgentTask(req, encryptedInput(), {}, config)).toBe(true);

  // Keep the ordinary transport fixture, but exercise Kiro's real pre-send termination hook.
  // The remembered record above belongs to a different parsed object: only core can bind
  // the new object produced by recovery reparse to the same conversation.
  const kiro = createKiroAdapter({ adapter: "kiro", baseUrl: "https://kiro.test", authMode: "key", apiKey: "synthetic-key" });
  const createChat = ADAPTER_REGISTRY["openai-chat"].create;
  const inspectedBodies: string[] = [];
  const factory = spyOn(ADAPTER_REGISTRY["openai-chat"], "create").mockImplementation((provider, context) => ({
    ...createChat(provider, context),
    localTerminal(parsed: OcxParsedRequest) {
      inspectedBodies.push(JSON.stringify(parsed._rawBody));
      return kiro.localTerminal?.(parsed);
    },
  }));
  const finalMessage = { type: "message", role: "assistant", content: [{ type: "output_text", text: deliveredAnswer }] };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post(config, "xai/grok-4.5", [...encryptedInput(), finalMessage], headers);
      expect(response.status).toBe(200);
      expect((await response.json() as { output: unknown[] }).output).toEqual([]);
      expect(providerBodies).toHaveLength(0);
    }
    const followUp = await post(config, "xai/grok-4.5", [
      ...encryptedInput(), finalMessage,
      { type: "message", role: "user", content: "Now explain your result." },
    ], headers);
    expect(followUp.status).toBe(200);
    await followUp.text();
    expect(providerBodies).toHaveLength(1);
    expect(providerBodies[0]).toContain("Now explain your result.");
    expect(inspectedBodies).toHaveLength(3);
    for (const inspected of inspectedBodies) {
      expect(inspected).toContain("Read the assignment.");
      expect(inspected).not.toContain(FERNET_TASK);
    }
    expect(recoveries).toBe(1);
  } finally {
    factory.mockRestore();
  }
});

test("fresh recovery only handles the current tail, leaving uncached history unchanged", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(recoverySse("Current message.")); }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses", { headers: codexHeaders() });
  const config = routedConfig({ enabled: true });
  const historical = encryptedInput();
  const input = [...historical, ...encryptedMessage()];
  expect(await recoverEncryptedAgentTask(req, input, {}, config)).toBe(true);
  expect(input[0]).toEqual(encryptedInput()[0]);
  expect(JSON.stringify(input[1])).toContain("Current message.");
  expect(calls).toBe(1);
});
