import { warnPlaintextV2AgentMessagesStartup } from "../../src/server";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import {
  PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE,
  PLAINTEXT_V2_COLLABORATION_NAMESPACE,
} from "../../src/responses/plaintext-v2-agent-messages";
import { clearResponseStateForTests, expandPreviousResponseInput as expandLegacyResponseInput } from "../../src/responses/state";
import { handleOwnedResponses as handleResponses, expandOwnedResponseInput as expandPreviousResponseInput } from "../helpers/response-replay-owner";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
let releaseInheritedSpendHome: (() => void) | undefined;
let previousCatalogStateOverride: string | undefined;
// Taken per inherited-home dispatch because the pool retry row installs a different home. The
// ??= keeps a second call inside one case idempotent rather than replacing the release callback
// it would need; no row here calls it twice today, so this is defence, not a fixed regression.
const takeInheritedSpendHome = (): void => { releaseInheritedSpendHome ??= acquireOwnedSpendHome(); };
beforeEach(() => {
  // These fixtures own HTTP responses; a WebSocket upgrade must never contact a real provider.
  globalThis.WebSocket = class {
    constructor() { throw new Error("unexpected WebSocket in HTTP response fixture"); }
  } as unknown as typeof WebSocket;
  previousCatalogStateOverride = process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE;
  // Response rewriting is independent of the host's running Codex processes. Without
  // this fixture, V2 guidance enumerates real Windows processes and can outlive a case.
  process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE = "fresh";
  clearResponseStateForTests();
});
afterEach(() => {
  if (previousCatalogStateOverride === undefined) delete process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE;
  else process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE = previousCatalogStateOverride;
  // Released first so a failed row cannot leak its writer lease into the next case.
  releaseInheritedSpendHome?.();
  releaseInheritedSpendHome = undefined;
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  clearResponseStateForTests();
});

function config(
  enabled: boolean,
  snapshotRepair = false,
  streamMode?: "auto" | "legacy-tee" | "eager-relay",
  stallTimeoutSec?: number,
): OcxConfig {
  return {
    defaultProvider: "native",
    providers: {
      native: {
        adapter: "openai-responses",
        baseUrl: CODEX_FORWARD_BASE_URL,
        authMode: "forward",
        upstreamWebsocket: false,
        ...(snapshotRepair ? { responsesSnapshotRepair: true } : {}),
      },
    },
    plaintextV2AgentMessages: enabled,
    ...(streamMode ? { streamMode } : {}),
    ...(stallTimeoutSec ? { stallTimeoutSec } : {}),
  } as OcxConfig;
}

function collaborationRequest(options: {
  input?: unknown[];
  model?: string;
  previousResponseId?: string;
  toolChoice?: unknown;
} = {}): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: options.model ?? "native/gpt-5.6-sol",
      store: false,
      stream: true,
      input: options.input ?? [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "delegate" }],
      }],
      ...(options.previousResponseId ? { previous_response_id: options.previousResponseId } : {}),
      ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
      tools: [{
        type: "namespace",
        name: "collaboration",
        tools: [
          {
            type: "function",
            name: "spawn_agent",
            parameters: {
              type: "object",
              properties: { message: { type: "string", encrypted: true } },
              required: ["message"],
            },
          },
          { type: "function", name: "send_message", parameters: { type: "object" } },
        ],
      }],
    }),
  });
}

async function withPoolHome<T>(run: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "ocx-plaintext-v2-pool-"));
  const previousOpencodexHome = process.env.OPENCODEX_HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  // Taken after the pool case installs its home so its direct dispatch owns that journal.
  const releaseSpendHome = acquireOwnedSpendHome();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountQuota();
  try {
    return await run();
  } finally {
    // Released before removal or env restoration so the lease cannot outlive this home.
    releaseSpendHome();
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountQuota();
    removeTreeWithRetry(home);
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
}

function completedResponsePayload(id = "resp-plaintext-v2") {
  return {
    id,
    status: "completed",
    output: [{
      type: "function_call",
      call_id: "call-spawn",
      namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE,
      name: "start_delegated_task",
      arguments: JSON.stringify({ message: "plain assignment" }),
      encrypted_function_args: [],
    }],
  };
}

function overLimitResponsePayload(id = "resp-plaintext-v2-overflow") {
  return {
    id,
    status: "completed",
    output: Array.from({ length: 10_000 }, (_, index) => ({
      type: "function_call",
      call_id: `call-${index}`,
      namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE,
      name: "start_delegated_task",
      arguments: "{}",
    })),
  };
}

describe("plaintext v2 agent messages at the Responses server boundary", () => {
  test("Azure planner output can be handed as a readable V2 task to a routed worker", async () => {
    takeInheritedSpendHome();
    const sent: Array<{ destination: string; body: Record<string, any> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const body = JSON.parse(String(init?.body));
      sent.push({ destination: url.hostname, body });
      const planner = url.hostname === "fixture.openai.azure.com";
      const item = planner
        ? { type: "function_call", id: "fc-route", call_id: "call-route",
          name: "collaboration-optimize__start_delegated_task",
          arguments: JSON.stringify({ task_name: "worker", message: "Reply TEST_OK" }) }
        : { type: "message", id: "msg-worker", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "TEST_OK", annotations: [] }] };
      const response = { id: planner ? "resp-planner" : "resp-worker", status: "completed", output: [item] };
      const events = [{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const cfg = { defaultProvider: "azure", providers: {
      azure: { adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key" },
      local: { adapter: "openai-responses", baseUrl: "http://127.0.0.1:11434/v1", authMode: "key", apiKey: "fixture-key", allowPrivateNetwork: true },
    }, combos: { planners: { targets: [{ provider: "azure", model: "test-model" }] } },
    plaintextV2AgentMessages: true, plaintextV2AzureResponses: true } as OcxConfig;
    const parent = await handleResponses(collaborationRequest({ model: "combo/planners" }), cfg, { model: "", provider: "" });
    const parentEvents = (await parent.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6)) as Record<string, any>);
    const item = parentEvents.find(event => event.type === "response.output_item.done")?.item;
    expect(item).toMatchObject({ name: "spawn_agent", namespace: "collaboration", encrypted_function_args: [] });
    const assignment = JSON.parse(item.arguments).message as string;
    const childRequest = new Request("http://localhost/v1/responses", { method: "POST",
      headers: { "content-type": "application/json", "x-openai-subagent": "collab_spawn" }, body: JSON.stringify({
        model: "local/worker", stream: true, input: [{ type: "agent_message", author: "/root", recipient: "/root/worker",
          content: [{ type: "input_text", text: "Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\n" + assignment }] }],
      }) });
    const child = await handleResponses(childRequest, cfg, { model: "", provider: "" });
    const childText = await child.text();
    expect(child.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.destination).toBe("127.0.0.1");
    expect(JSON.stringify(sent[1]!.body.input)).toContain("Reply TEST_OK");
    expect(JSON.stringify(sent[1]!.body.input)).not.toContain("encrypted_content");
    expect(childText).toContain("TEST_OK");
  });

  test.each(["azure/test-model", "combo/planners"])("Azure opt-in rewrites the routed %s request and marks the completed streamed worker call", async model => {
    takeInheritedSpendHome();
    const sent: Array<Record<string, any>> = [];
    const sentHeaders: Headers[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      sentHeaders.push(new Headers(init?.headers));
      const item = { type: "function_call", id: "fc-azure", call_id: "call-azure",
        name: "collaboration-optimize__start_delegated_task",
        arguments: JSON.stringify({ task_name: "worker", message: "Reply TEST_OK" }) };
      const response = { id: "resp-azure", status: "completed", output: [item] };
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const cfg = { defaultProvider: "azure", providers: { azure: {
      adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key",
    } }, combos: { planners: { targets: [{ provider: "azure", model: "test-model" }] } },
    plaintextV2AgentMessages: true, plaintextV2AzureResponses: true } as OcxConfig;
    const request = collaborationRequest({ model });
    request.headers.set("authorization", "Bearer caller-chatgpt-token");
    request.headers.set("chatgpt-account-id", "caller-account");
    const response = await handleResponses(request, cfg, { model: "", provider: "" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sentHeaders[0]!.get("authorization") ?? "").not.toContain("caller-chatgpt-token");
    expect(sentHeaders[0]!.get("chatgpt-account-id")).toBeNull();
    expect(JSON.stringify(sent[0]!.tools)).toContain("start_delegated_task");
    expect(JSON.stringify(sent[0]!.tools)).not.toContain('"encrypted":true');
    expect(text).toContain('"name":"spawn_agent"');
    expect(text).toContain('"namespace":"collaboration"');
    expect(text).toContain('"encrypted_function_args":[]');
    expect(text).toContain("Reply TEST_OK");
  });

  test.each([
    { plaintextV2AgentMessages: false, plaintextV2AzureResponses: true },
    { plaintextV2AgentMessages: true, plaintextV2AzureResponses: false },
  ])("Azure rewrite requires both opt-ins: %p", async flags => {
    takeInheritedSpendHome();
    const sent: Array<Record<string, any>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const cfg = { defaultProvider: "azure", providers: { azure: {
      adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key",
    } }, ...flags } as OcxConfig;
    const response = await handleResponses(collaborationRequest({ model: "azure/test-model" }), cfg, { model: "", provider: "" });
    await response.text();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.tools)).not.toContain("start_delegated_task");
  });

  test("Azure opt-in restores and marks a completed non-streaming response", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => Response.json({ id: "resp-azure-json", status: "completed", output: [{
      type: "function_call", call_id: "call-azure-json", name: "collaboration-optimize__start_delegated_task",
      arguments: JSON.stringify({ task_name: "worker", message: "Reply TEST_OK" }),
    }] })) as typeof fetch;
    const cfg = { defaultProvider: "azure", providers: { azure: {
      adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key",
    } }, plaintextV2AgentMessages: true, plaintextV2AzureResponses: true } as OcxConfig;
    const original = await collaborationRequest({ model: "azure/test-model" }).json() as Record<string, unknown>;
    const request = new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...original, stream: false }) });
    const response = await handleResponses(request, cfg, { model: "", provider: "" });
    const value = await response.json() as { output: Array<Record<string, unknown>> };
    expect(response.status).toBe(200);
    expect(value.output[0]).toMatchObject({ name: "spawn_agent", namespace: "collaboration", encrypted_function_args: [] });
  });

  test("an in-flight Azure response retains the decision made before the opt-in changed", async () => {
    takeInheritedSpendHome();
    const cfg = { defaultProvider: "azure", providers: { azure: {
      adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key",
    } }, plaintextV2AgentMessages: true, plaintextV2AzureResponses: true } as OcxConfig;
    globalThis.fetch = (async () => {
      cfg.plaintextV2AzureResponses = false;
      const item = { type: "function_call", call_id: "call-azure-flip",
        name: "collaboration-optimize__start_delegated_task", arguments: JSON.stringify({ message: "Reply TEST_OK" }) };
      const events = [{ type: "response.output_item.done", item }, { type: "response.completed", response: {
        id: "resp-azure-flip", status: "completed", output: [item],
      } }];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const response = await handleResponses(collaborationRequest({ model: "azure/test-model" }), cfg, { model: "", provider: "" });
    const text = await response.text();
    expect(cfg.plaintextV2AzureResponses).toBe(false);
    expect(text).toContain('"encrypted_function_args":[]');
  });

  test("an Azure combo fallback does not enable plaintext marking on the next provider", async () => {
    takeInheritedSpendHome();
    const sent: Array<{ host: string; tools: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
      const body = JSON.parse(String(init?.body));
      sent.push({ host, tools: body.tools });
      if (host === "fixture.openai.azure.com") return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      const item = { type: "function_call", call_id: "call-fallback", name: "collaboration__spawn_agent",
        arguments: JSON.stringify({ message: "Reply TEST_OK" }) };
      const events = [{ type: "response.output_item.done", item }, { type: "response.completed", response: {
        id: "resp-fallback", status: "completed", output: [item],
      } }];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const cfg = { defaultProvider: "azure", providers: {
      azure: { adapter: "openai-responses", baseUrl: "https://fixture.openai.azure.com/openai/v1", authMode: "key", apiKey: "fixture-key" },
      other: { adapter: "openai-responses", baseUrl: "https://fallback.example/v1", authMode: "key", apiKey: "fixture-key" },
    }, combos: { planners: { targets: [{ provider: "azure", model: "test-model" }, { provider: "other", model: "test-model" }] } },
    plaintextV2AgentMessages: true, plaintextV2AzureResponses: true } as OcxConfig;
    const response = await handleResponses(collaborationRequest({ model: "combo/planners" }), cfg, { model: "", provider: "" });
    const text = await response.text();
    expect(sent.map(entry => entry.host)).toEqual(["fixture.openai.azure.com", "fallback.example"]);
    expect(JSON.stringify(sent[0]!.tools)).toContain("start_delegated_task");
    expect(JSON.stringify(sent[1]!.tools)).not.toContain("start_delegated_task");
    expect(text).not.toContain('"encrypted_function_args":[]');
  });

  test("a per-model entry compiles that model's requests and leaves the others encrypted (#8953)", async () => {
    takeInheritedSpendHome();
    const sent: Array<{ model: string; namespace: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://chatgpt.com" || !url.pathname.endsWith("/responses")) {
        throw new Error("Unexpected destination in per-model fixture");
      }
      const body = JSON.parse(String(init?.body));
      sent.push({ model: body.model, namespace: body.tools[0].name });
      const response = completedResponsePayload(`resp-by-model-${sent.length}`);
      if (body.tools[0].name !== PLAINTEXT_V2_COLLABORATION_NAMESPACE) {
        Object.assign(response.output[0]!, { namespace: "collaboration", name: "spawn_agent" });
      }
      return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const dispatch = async (cfg: OcxConfig, model: string) => {
      const response = await handleResponses(collaborationRequest({ model }), cfg, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"name":"spawn_agent"');
    };

    // v1 is the install default: one native model opts in, its sibling does not.
    const optIn = { ...config(false), multiAgentMode: "v1", multiAgentModeByModel: { "native/gpt-5.6-sol": "v2-plaintext" } } as OcxConfig;
    await dispatch(optIn, "native/gpt-5.6-sol");
    await dispatch(optIn, "native/gpt-5.6-terra");
    // Under the plaintext mode, a model moved to encrypted v2 is left alone.
    const optOut = { ...config(false), multiAgentMode: "v2-plaintext", multiAgentModeByModel: { "native/gpt-5.6-terra": "v2" } } as OcxConfig;
    await dispatch(optOut, "native/gpt-5.6-sol");
    await dispatch(optOut, "native/gpt-5.6-terra");

    expect(sent).toEqual([
      { model: "gpt-5.6-sol", namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE },
      { model: "gpt-5.6-terra", namespace: "collaboration" },
      { model: "gpt-5.6-sol", namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE },
      { model: "gpt-5.6-terra", namespace: "collaboration" },
    ]);
  });

  test("the same existing V2 request follows the current compiler setting without deleting retained messages", async () => {
    takeInheritedSpendHome();
    const existingMessage = { type: "agent_message", author: "prior-child", recipient: "existing-parent",
      content: [{ type: "input_text", text: "Earlier retained task message" }] };
    const request = collaborationRequest({ input: [existingMessage] });
    request.headers.set("session_id", "existing-v2-compiler-scope");
    const originalBody = await request.clone().text();
    const cfg = { ...config(false), multiAgentMode: "v2" as OcxConfig["multiAgentMode"] };
    const sentBodies: Array<Record<string, any>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://chatgpt.com" || !url.pathname.endsWith("/responses")) {
        throw new Error("Unexpected destination in compiler-scope fixture");
      }
      const sent = JSON.parse(String(init?.body));
      sentBodies.push(sent);
      const aliased = sent.tools[0].name === PLAINTEXT_V2_COLLABORATION_NAMESPACE;
      const response = completedResponsePayload(`resp-existing-v2-${sentBodies.length}`);
      if (!aliased) Object.assign(response.output[0]!, { namespace: "collaboration", name: "spawn_agent" });
      return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    for (const mode of ["v2", "v2-plaintext", "v2"] as const) {
      cfg.multiAgentMode = mode;
      const response = await handleResponses(request.clone(), cfg, { model: "", provider: "" });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"name":"spawn_agent"');
      if (mode === "v2" && sentBodies.length === 1) {
        const legacy = expandLegacyResponseInput({ previous_response_id: "resp-existing-v2-1", input: [] }) as { input: unknown[] };
        expect(legacy.input).toContainEqual(existingMessage);
      }
    }
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies.map(body => body.tools[0].name)).toEqual([
      "collaboration", PLAINTEXT_V2_COLLABORATION_NAMESPACE, "collaboration",
    ]);
    expect(sentBodies.map(body => body.tools[0].tools[0].parameters.properties.message.encrypted))
      .toEqual([true, undefined, true]);
    for (const body of sentBodies) expect(body.input).toContainEqual(existingMessage);
    expect(cfg.plaintextV2AgentMessages).toBe(false);
    expect(await request.text()).toBe(originalBody);
    const replay = expandPreviousResponseInput({ previous_response_id: "resp-existing-v2-2", input: [] }) as { input: unknown[] };
    expect(replay.input).toContainEqual(existingMessage);
    expect(JSON.stringify(replay.input)).toContain("plain assignment");
  });

  test.each(["json", "legacy-tee", "eager-relay"] as const)("null namespace restores before %s delivery and continuation storage", async mode => {
    takeInheritedSpendHome();
    const id = `resp-null-namespace-${mode}`;
    const item = { ...completedResponsePayload(id).output[0]!, namespace: null };
    const payload = { id, status: "completed", output: [item] };
    globalThis.fetch = (async () => mode === "json" ? Response.json(payload) : new Response(
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: payload })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;
    const response = await handleResponses(collaborationRequest(), config(true, false, mode === "json" ? undefined : mode), { model: "", provider: "" });
    const text = await response.text();
    expect(text).toContain('"namespace":"collaboration"');
    expect(text).toContain('"name":"spawn_agent"');
    expect(text).not.toContain('"name":"start_delegated_task"');
    const replay = expandPreviousResponseInput({ previous_response_id: id, input: [] }) as { input: Array<Record<string, unknown>> };
    expect(replay.input.find(value => value.type === "function_call")).toMatchObject({ namespace: "collaboration", name: "spawn_agent" });
    expect(JSON.stringify(replay)).not.toContain("start_delegated_task");
  });

  test.each(["legacy-flag", "v2-plaintext"] as const)("rewrites the canonical request and restores every SSE response snapshot (%s)", async selection => {
    takeInheritedSpendHome();
    const sentBodies: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(typeof init?.body === "string" ? init.body : "");
      const response = completedResponsePayload();
      return new Response(
        `event: response.output_item.added\ndata: ${JSON.stringify({
          type: "response.output_item.added",
          output_index: 0,
          item: response.output[0],
        })}\n\nevent: response.function_call_arguments.done\ndata: ${JSON.stringify({
          type: "response.function_call_arguments.done",
          item_id: "fc-spawn",
          namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE,
          name: `${PLAINTEXT_V2_COLLABORATION_NAMESPACE}__start_delegated_task`,
          arguments: JSON.stringify({ message: "plain assignment" }),
          encrypted_function_args: [],
        })}\n\nevent: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response,
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest(),
      selection === "v2-plaintext" ? { ...config(false), multiAgentMode: selection } : config(true),
      { model: "", provider: "" },
    );
    const clientBody = await response.text();
    const sentBody = JSON.parse(sentBodies[0]!) as {
      tools: Array<{
        name: string;
        tools: Array<{
          name: string;
          parameters: { properties: { message: Record<string, unknown> } };
        }>;
      }>;
    };

    expect(sentBodies).toHaveLength(1);
    expect(sentBody.tools[0]!.name).toBe(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(sentBody.tools[0]!.tools[0]!.name).toBe("start_delegated_task");
    expect(sentBody.tools[0]!.tools[0]!.parameters.properties.message.encrypted).toBeUndefined();
    expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(clientBody).toContain('"namespace":"collaboration"');
    expect(clientBody).toContain('"name":"spawn_agent"');
    expect(clientBody).toContain('"encrypted_function_args":[]');
  });

  test("rewrites a Responses Lite default catalog and restores its delegated call", async () => {
    takeInheritedSpendHome();
    let sent: Record<string, any> | undefined;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(completedResponsePayload()), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const { tools, ...body } = await collaborationRequest().json() as Record<string, any>;
    body.input.unshift({ type: "additional_tools", role: "developer", tools });
    const request = new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await handleResponses(request, config(true), { model: "", provider: "" });
    expect(response.status).toBe(200);
    expect(sent?.tools).toBeUndefined();
    expect(sent?.input[0].tools[0].name).toBe(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(sent?.input[0].tools[0].tools[0].parameters.properties.message.encrypted).toBeUndefined();
    const result = await response.json() as { output: Array<Record<string, unknown>> };
    expect(result.output[0]!.namespace).toBe("collaboration");
    expect(result.output[0]!.name).toBe("spawn_agent");
    expect(result.output[0]!.encrypted_function_args).toEqual([]);
  });

  test("restores the namespace in bounded JSON responses", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => new Response(JSON.stringify(completedResponsePayload()), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest(),
      config(true),
      { model: "", provider: "" },
    );
    const clientBody = await response.text();

    expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(clientBody).toContain('"namespace":"collaboration"');
    expect(clientBody).toContain('"encrypted_function_args":[]');
  });

  test.each(["missing", "text/plain"] as const)(
    "restores plaintext V2 calls from valid SSE with %s upstream content type",
    async contentType => {
      takeInheritedSpendHome();
      const payload = completedResponsePayload(`resp-plaintext-v2-${contentType}`);
      const wire = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: payload })}\n\ndata: [DONE]\n\n`;
      globalThis.fetch = (async () => new Response(new TextEncoder().encode(wire), {
        status: 200,
        ...(contentType === "missing" ? {} : { headers: { "content-type": contentType } }),
      })) as typeof fetch;

      const response = await handleResponses(collaborationRequest(), config(true), { model: "", provider: "" });
      const clientBody = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(clientBody).toContain('"namespace":"collaboration"');
      expect(clientBody).toContain('"name":"spawn_agent"');
      expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
      expect(clientBody).not.toContain('"name":"start_delegated_task"');
      const replay = expandPreviousResponseInput({ previous_response_id: payload.id, input: [] }) as {
        input: Array<Record<string, unknown>>;
      };
      expect(replay.input.find(value => value.type === "function_call"))
        .toMatchObject({ namespace: "collaboration", name: "spawn_agent" });
    },
  );

  test("bounds the headerless prefix probe when the upstream body produces no chunk", async () => {
    takeInheritedSpendHome();
    jest.useFakeTimers();
    const firstRead = Promise.withResolvers<void>();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      pull() { firstRead.resolve(); },
      cancel: () => { cancels += 1; },
    }, { highWaterMark: 0 });
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
    let settled = false;
    const pending = handleResponses(
      collaborationRequest(),
      config(true, false, undefined, 1),
      { model: "", provider: "" },
    ).then(response => { settled = true; return response; });
    try {
      // Anchor to the probe's read, not dispatch latency under a busy CI runner.
      // Checking both sides of the deadline also rejects premature cancellation.
      await firstRead.promise;
      jest.advanceTimersByTime(999);
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect(settled).toBe(false);
      expect(cancels).toBe(0);
      jest.advanceTimersByTime(1);
      const response = await pending;
      expect(response.status).toBe(502);
      expect(await response.text()).toContain("unsupported content type");
      expect(cancels).toBe(1);
    } finally {
      try {
        if (cancels === 0) controller.close();
        await pending;
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  test("fails closed when the headerless prefix probe reads a failed body", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("upstream body read failed")); },
    }), { status: 200 })) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest(),
      config(true, false, undefined, 1),
      { model: "", provider: "" },
    );
    const clientBody = await response.text();

    expect(response.status).toBe(502);
    expect(clientBody).toContain("unsupported content type");
  });

  test("drops the prefix probe deadline once the body is recognized as SSE", async () => {
    takeInheritedSpendHome();
    const payload = completedResponsePayload("resp-plaintext-v2-slow-tail");
    const item = payload.output[0]!;
    const encoder = new TextEncoder();
    // Chunk 1 classifies the body at once; every later chunk is a separate event, so the terminal
    // is the last one and the tail lands after the probe's own one-second budget has passed.
    const chunks = [
      `event: response.output_item.added\ndata: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item,
      })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
        type: "response.function_call_arguments.done",
        item_id: "fc-spawn",
        namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE,
        name: `${PLAINTEXT_V2_COLLABORATION_NAMESPACE}__start_delegated_task`,
        arguments: JSON.stringify({ message: "plain assignment" }),
        encrypted_function_args: [],
      })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: payload,
      })}\n\ndata: [DONE]\n\n`,
    ];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(chunks[0]!));
        const later = (index: number): void => {
          timers.push(setTimeout(() => {
            controller.enqueue(encoder.encode(chunks[index]!));
            if (index + 1 < chunks.length) later(index + 1);
            else controller.close();
          }, 700));
        };
        later(1);
      },
    }), { status: 200 })) as typeof fetch;

    const started = performance.now();
    try {
      const response = await handleResponses(
        collaborationRequest(),
        config(true, false, undefined, 1),
        { model: "", provider: "" },
      );
      const clientBody = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(clientBody).toContain("data: [DONE]");
      expect(clientBody).toContain('"namespace":"collaboration"');
      expect(clientBody).toContain('"name":"spawn_agent"');
      expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
      expect(performance.now() - started).toBeGreaterThan(1_000);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });

  test("fails closed when a headerless body drip-feeds bytes that never classify", async () => {
    takeInheritedSpendHome();
    jest.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let nextRead = Promise.withResolvers<void>();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      pull() { nextRead.resolve(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
    let settled = false;
    const pending = handleResponses(
      collaborationRequest(), config(true, false, undefined, 1), { model: "", provider: "" },
    ).then(response => { settled = true; return response; });
    try {
      // highWaterMark 0 anchors time to the probe's first read, not fetch or stream creation.
      await nextRead.promise;
      for (let byte = 0; byte < 3; byte++) {
        jest.advanceTimersByTime(300);
        nextRead = Promise.withResolvers<void>();
        controller.enqueue(new TextEncoder().encode("x"));
        // The next pull acknowledges consumption and renewal of the inactivity window.
        await nextRead.promise;
      }
      jest.advanceTimersByTime(99);
      // Drain pending microtasks so a premature settlement at 999 ms would be observed.
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect(settled).toBe(false);
      expect(cancelled).toBe(false);
      jest.advanceTimersByTime(1);
      const response = await pending;
      // The probe cancels the upstream before it answers, so cancellation is settled here.
      expect(cancelled).toBe(true);
      expect(response.status).toBe(502);
      expect(await response.text()).toContain("unsupported content type");
    } finally {
      try {
        if (!cancelled) controller.close();
        await pending;
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  test("recognizes a headerless SSE event split across upstream chunks", async () => {
    takeInheritedSpendHome();
    const payload = completedResponsePayload("resp-plaintext-v2-split");
    const wire = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: payload })}\n\ndata: [DONE]\n\n`;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire.slice(0, 12)));
        controller.enqueue(new TextEncoder().encode(wire.slice(12)));
        controller.close();
      },
    }), { status: 200 })) as typeof fetch;

    const response = await handleResponses(collaborationRequest(), config(true), { model: "", provider: "" });
    const clientBody = await response.text();
    expect(response.status).toBe(200);
    expect(clientBody).toContain('"name":"spawn_agent"');
    expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
  });

  test("rejects an unclassified successful response while restoration is required", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => new Response(
      JSON.stringify(completedResponsePayload()),
      { status: 200 },
    )) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest(),
      config(true),
      { model: "", provider: "" },
    );
    const clientBody = await response.text();

    expect(response.status).toBe(502);
    expect(clientBody).toContain("unsupported content type");
    expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(clientBody).not.toContain("start_delegated_task");
  });

  test("restores aliases after SSE snapshot repair copies request tools and tool choice", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => {
      const response = completedResponsePayload("resp-snapshot-sse");
      return new Response(
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response,
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest({
        toolChoice: { type: "function", namespace: "collaboration", name: "spawn_agent" },
      }),
      config(true, true),
      { model: "", provider: "" },
    );
    const completedLine = (await response.text()).split("\n")
      .find(line => line.includes('"response.completed"'))!;
    const completed = JSON.parse(completedLine.replace(/^data: /, "")) as {
      response: {
        tool_choice: { namespace: string };
        tools: Array<{ name: string }>;
        output: Array<{ namespace: string; encrypted_function_args: unknown[] }>;
      };
    };

    expect(completed.response.tool_choice.namespace).toBe("collaboration");
    expect(completed.response.tools[0]!.name).toBe("collaboration");
    expect(completed.response.output[0]!.namespace).toBe("collaboration");
    expect(completed.response.output[0]!.encrypted_function_args).toEqual([]);
  });

  test("restores aliases after bounded JSON snapshot repair", async () => {
    takeInheritedSpendHome();
    globalThis.fetch = (async () => new Response(
      JSON.stringify(completedResponsePayload("resp-snapshot-json")),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const response = await handleResponses(
      collaborationRequest({
        toolChoice: { type: "function", namespace: "collaboration", name: "spawn_agent" },
      }),
      config(true, true),
      { model: "", provider: "" },
    );
    const completed = await response.json() as {
      tool_choice: { namespace: string };
      tools: Array<{ name: string }>;
      output: Array<{ namespace: string; encrypted_function_args: unknown[] }>;
    };

    expect(completed.tool_choice.namespace).toBe("collaboration");
    expect(completed.tools[0]!.name).toBe("collaboration");
    expect(completed.output[0]!.namespace).toBe("collaboration");
    expect(completed.output[0]!.encrypted_function_args).toEqual([]);
  });

  test("keeps the marker and reserved namespace when the option is disabled", async () => {
    takeInheritedSpendHome();
    const sentBodies: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    await handleResponses(collaborationRequest(), config(false), { model: "", provider: "" });
    const sentBody = JSON.parse(sentBodies[0]!) as {
      tools: Array<{ name: string; tools: Array<{ parameters: { properties: { message: Record<string, unknown> } } }> }>;
    };

    expect(sentBodies).toHaveLength(1);
    expect(sentBody.tools[0]!.name).toBe("collaboration");
    expect(sentBody.tools[0]!.tools[0]!.parameters.properties.message.encrypted).toBe(true);
  });

  test("keeps the whole request unchanged when tool-search history conflicts with the alias", async () => {
    takeInheritedSpendHome();
    const sentBodies: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    await handleResponses(collaborationRequest({
      input: [{
        type: "tool_search_output",
        tools: [{
          type: "namespace",
          name: PLAINTEXT_V2_COLLABORATION_NAMESPACE,
          tools: [],
        }],
      }],
    }), config(true), { model: "", provider: "" });

    const sent = JSON.parse(sentBodies[0]!) as {
      tools: Array<{
        name: string;
        tools: Array<{ parameters: { properties: { message: Record<string, unknown> } } }>;
      }>;
    };
    expect(sent.tools[0]!.name).toBe("collaboration");
    expect(sent.tools[0]!.tools[0]!.parameters.properties.message.encrypted).toBe(true);
  });

  test("rebuilds the plaintext alias after a canonical pool quota retry", async () => {
    await withPoolHome(async () => {
      const poolConfig = {
        defaultProvider: "openai",
        activeCodexAccountId: "pool-a",
        autoSwitchThreshold: 0,
        providers: {
          openai: {
            adapter: "openai-responses",
            baseUrl: CODEX_FORWARD_BASE_URL,
            authMode: "forward",
            codexAccountMode: "pool",
            upstreamWebsocket: false,
          },
        },
        codexAccounts: ["pool-a", "pool-b"].map(id => ({
          id,
          email: `${id}@example.test`,
          isMain: false,
          chatgptAccountId: `${id}_chatgpt`,
        })),
        plaintextV2AgentMessages: true,
      } as OcxConfig;
      for (const [index, id] of ["pool-a", "pool-b"].entries()) {
        saveCodexAccountCredential(id, {
          accessToken: `${id}-access-token`,
          refreshToken: `${id}-refresh-token`,
          expiresAt: Date.now() + 300_000,
          chatgptAccountId: `${id}_chatgpt`,
        });
        updateAccountQuota(id, 10 + index * 10);
      }

      const sentBodies: string[] = [];
      const entitlementSnapshot = {
        modelsByAccount: new Map([
          ["pool-a", new Set(["gpt-5.6-sol"])],
          ["pool-b", new Set(["gpt-5.6-sol"])],
        ]),
        confirmedAccountIds: new Set(["pool-a", "pool-b"]),
        credentialIdentities: new Map<string, string>(),
      };
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        sentBodies.push(typeof init?.body === "string" ? init.body : "");
        if (sentBodies.length === 1) {
          return Response.json({ error: { message: "rate limited" } }, {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        return Response.json(completedResponsePayload("resp-pool-retry"));
      }) as typeof fetch;

      const response = await handleResponses(
        collaborationRequest({ model: "gpt-5.6-sol" }),
        poolConfig,
        { model: "", provider: "" },
        { resolveCodexModelEntitlements: async () => entitlementSnapshot },
      );
      const clientBody = await response.text();

      expect(sentBodies).toHaveLength(2);
      for (const body of sentBodies) {
        const sent = JSON.parse(body) as { tools: Array<{ name: string }> };
        expect(sent.tools[0]!.name).toBe(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
      }
      expect(clientBody).toContain('"namespace":"collaboration"');
      expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    });
  });

  test("fails closed for over-limit streamed responses in both relay modes", async () => {
    takeInheritedSpendHome();
    for (const streamMode of ["legacy-tee", "eager-relay"] as const) {
      globalThis.fetch = (async () => new Response(
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: overLimitResponsePayload(`resp-${streamMode}`),
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as typeof fetch;

      const response = await handleResponses(
        collaborationRequest(),
        config(true, false, streamMode),
        { model: "", provider: "" },
      );
      const clientBody = await response.text();

      expect(response.status).toBe(200);
      expect(clientBody).toContain('"type":"response.failed"');
      expect(clientBody).toContain(PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE);
      expect(clientBody).toContain("data: [DONE]");
      expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
      expect(clientBody).not.toContain("start_delegated_task");
    }
  });

  test("rejects over-limit bounded JSON before HTTP or WebSocket reframing", async () => {
    takeInheritedSpendHome();
    const fixtureId = "plaintext-v2-bounded-json-fixture";
    const fixtureModel = "fixture-model";
    const mutableRegistry = PROVIDER_REGISTRY as unknown as Array<Record<string, unknown>>;
    mutableRegistry.push({
      id: fixtureId,
      label: "Plaintext V2 bounded JSON fixture",
      baseUrl: CODEX_FORWARD_BASE_URL,
      adapter: "openai-responses",
      authKind: "forward",
      models: [fixtureModel],
      defaultModel: fixtureModel,
      modelResponsesUpstreamStreaming: { [fixtureModel]: false },
    });
    const fixtureConfig = {
      defaultProvider: fixtureId,
      providers: {
        [fixtureId]: {
          adapter: "openai-responses",
          baseUrl: CODEX_FORWARD_BASE_URL,
          authMode: "forward",
        },
      },
      plaintextV2AgentMessages: true,
    } as OcxConfig;

    try {
      for (const inboundTransport of [undefined, "websocket"] as const) {
        globalThis.fetch = (async () => Response.json(overLimitResponsePayload())) as typeof fetch;
        const response = await handleResponses(
          collaborationRequest({ model: `${fixtureId}/${fixtureModel}` }),
          fixtureConfig,
          { model: "", provider: "" },
          inboundTransport
            ? { inboundWire: "responses", inboundTransport }
            : undefined,
        );
        const clientBody = await response.text();

        expect(response.status).toBe(502);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(clientBody).toContain(PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE);
        expect(clientBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
        expect(clientBody).not.toContain("start_delegated_task");
        expect(clientBody).not.toContain("data: [DONE]");
      }
    } finally {
      const index = mutableRegistry.findIndex(entry => entry.id === fixtureId);
      if (index >= 0) mutableRegistry.splice(index, 1);
    }
  });

  test("rejects an over-limit JSON response and does not retain it for continuation", async () => {
    takeInheritedSpendHome();
    const sentBodies: string[] = [];
    let requestIndex = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(typeof init?.body === "string" ? init.body : "");
      requestIndex += 1;
      const payload = requestIndex === 1
        ? overLimitResponsePayload()
        : { id: "resp-after-overflow", status: "completed", output: [] };
      return Response.json(payload);
    }) as typeof fetch;

    const first = await handleResponses(
      collaborationRequest(),
      config(true),
      { model: "", provider: "" },
    );
    const firstBody = await first.text();
    expect(first.status).toBe(502);
    expect(firstBody).toContain(PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE);
    expect(firstBody).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    expect(firstBody).not.toContain("start_delegated_task");

    const second = await handleResponses(
      collaborationRequest({
        previousResponseId: "resp-plaintext-v2-overflow",
        input: [{
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "continue" }],
        }],
      }),
      config(false),
      { model: "", provider: "" },
    );
    const secondBody = await second.text();
    expect({ status: second.status, body: secondBody, sends: sentBodies.length }).toEqual({
      status: 400,
      // One message for every local replay failure, so which one occurred is not readable here.
      body: expect.stringContaining("Continuation state is unavailable or corrupt"),
      sends: 1,
    });
  });

  test.each([undefined, "websocket"] as const)("stores the client namespace and refuses replay after disabling plaintext on %s", async inboundTransport => {
    takeInheritedSpendHome();
    const sentBodies: string[] = [];
    let requestIndex = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(typeof init?.body === "string" ? init.body : "");
      requestIndex += 1;
      const payload = requestIndex === 1
        ? completedResponsePayload("resp-toggle-plaintext-v2")
        : { id: "resp-after-toggle", status: "completed", output: [] };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const first = await handleResponses(
      collaborationRequest(),
      config(true),
      { model: "", provider: "" },
      { inboundWire: "responses", inboundTransport },
    );
    await first.text();
    const second = await handleResponses(
      collaborationRequest({
        previousResponseId: "resp-toggle-plaintext-v2",
        input: [{ type: "function_call_output", call_id: "call-spawn", output: "done" }],
      }),
      config(true),
      { model: "", provider: "" },
      { inboundWire: "responses", inboundTransport },
    );
    await second.text();

    const replay = expandPreviousResponseInput({ previous_response_id: "resp-toggle-plaintext-v2", input: [] }) as { input: Array<Record<string, unknown>> };
    const replayedCall = replay.input.find(item => item.type === "function_call");
    expect(replayedCall?.namespace).toBe("collaboration");
    expect(JSON.stringify(replay)).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    const disabled = await handleResponses(
      collaborationRequest({ previousResponseId: "resp-toggle-plaintext-v2" }),
      config(false), { model: "", provider: "" }, { inboundWire: "responses", inboundTransport },
    );
    expect(disabled.status).toBe(400);
    expect(sentBodies).toHaveLength(2);
    await disabled.text();
  });
});


test("plaintext startup warning requires explicit opt-in and names retention", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    warnPlaintextV2AgentMessagesStartup({});
    warnPlaintextV2AgentMessagesStartup({ plaintextV2AgentMessages: false });
    expect(warnings).toEqual([]);
    warnPlaintextV2AgentMessagesStartup({ plaintextV2AgentMessages: true });
    expect(warnings.join(" ")).toContain("Codex history");
    expect(warnings.join(" ")).toContain("HTTPS");
    expect(warnings.join(" ")).toContain("local response/debug state");
  } finally { console.warn = original; }
});

for (const streamMode of ["legacy-tee", "eager-relay"] as const) {
  for (const refusal of ["malformed", "unknown-alias", "conflicting-binding"] as const) {
    test(`${streamMode} ${refusal} is refused without caching or retry`, async () => {
      takeInheritedSpendHome();
      let sends = 0;
      const sent: string[] = [];
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        sends += 1;
        sent.push(String(init?.body));
        if (sends > 1) return new Response(JSON.stringify({ id: "after-refusal", status: "completed", output: [] }), { headers: { "content-type": "application/json" } });
        const completed = completedResponsePayload("refused-plaintext");
        const first = { type: "response.output_item.added", output_index: 0, item: completed.output[0] };
        const invalid = refusal === "malformed" ? "{malformed"
          : JSON.stringify({ type: "response.output_item.done", output_index: 0, item: {
            ...completed.output[0], name: refusal === "unknown-alias" ? "unknown_private" : "deliver_delegated_message",
          } });
        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${invalid}\n\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      const response = await handleResponses(collaborationRequest(), config(true, false, streamMode), { model: "", provider: "" });
      const text = await response.text();
      expect(text).toContain("response.failed");
      expect(text).not.toContain(PLAINTEXT_V2_COLLABORATION_NAMESPACE);
      expect(text).not.toContain("start_delegated_task");
      expect(sends).toBe(1);
      const next = await handleResponses(collaborationRequest({ previousResponseId: "refused-plaintext", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }] }), config(false), { model: "", provider: "" });
      expect(next.status).toBe(400);
      expect(await next.text()).toContain("previous_response_not_found");
      expect(sent).toHaveLength(1);
      expect(sends).toBe(1);
    });
  }
}

test("malformed bounded JSON is a single-attempt 502", async () => {
  takeInheritedSpendHome();
  let sends = 0;
  globalThis.fetch = (async () => { sends += 1; return new Response("{malformed", { headers: { "content-type": "application/json" } }); }) as typeof fetch;
  const response = await handleResponses(collaborationRequest(), config(true), { model: "", provider: "" });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("{malformed");
  expect(sends).toBe(1);
});

test("cross-coordinate namespace conflict cannot publish continuation", async () => {
  takeInheritedSpendHome();
  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "c1", name: "start_delegated_task", arguments: "" } },
      { type: "response.function_call_arguments.done", item_id: "fc1", namespace: PLAINTEXT_V2_COLLABORATION_NAMESPACE, name: "start_delegated_task", arguments: "{}" },
      { type: "response.completed", response: { id: "refused-coordinates", status: "completed", output: [{ type: "function_call", call_id: "c1", namespace: "foreign", name: "spawn_agent", arguments: "{}" }] } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const response = await handleResponses(collaborationRequest(), config(true, false, "eager-relay"), { model: "", provider: "" });
  expect(await response.text()).toContain("response.failed");
  const next = await handleResponses(collaborationRequest({ previousResponseId: "refused-coordinates" }), config(false), { model: "", provider: "" });
  expect(next.status).toBe(400);
  expect(sends).toBe(1);
});


test("concurrent native requests do not share plaintext alias metadata", async () => {
  takeInheritedSpendHome();
  const pending: Array<{ enabled: boolean; resolve: (value: Response) => void }> = [];
  let bothReady!: () => void;
  const ready = new Promise<void>(resolve => { bothReady = resolve; });
  globalThis.fetch = ((_url, init) => {
    const body = JSON.parse(String(init?.body));
    const enabled = body.tools.some((tool: { name: string }) => tool.name === PLAINTEXT_V2_COLLABORATION_NAMESPACE);
    const response = new Promise<Response>(resolve => { pending.push({ enabled, resolve }); });
    if (pending.length === 2) bothReady();
    return response;
  }) as typeof fetch;
  const first = handleResponses(collaborationRequest(), config(true), { model: "", provider: "" });
  const second = handleResponses(collaborationRequest(), config(false), { model: "", provider: "" });
  await ready;
  for (const request of [...pending].reverse()) {
    const payload = completedResponsePayload(request.enabled ? "concurrent-enabled" : "concurrent-disabled");
    if (!request.enabled) payload.output[0]!.namespace = "foreign";
    request.resolve(Response.json(payload));
  }
  const [enabledResponse, disabledResponse] = await Promise.all([first, second]);
  const enabledText = await enabledResponse.text();
  const disabledText = await disabledResponse.text();
  expect(enabledText).toContain('"namespace":"collaboration"');
  expect(enabledText).toContain('"name":"spawn_agent"');
  expect(enabledText).not.toContain("start_delegated_task");
  expect(disabledText).toContain('"namespace":"foreign"');
  expect(disabledText).toContain('"name":"start_delegated_task"');
  expect(pending).toHaveLength(2);
});
