import { expect, test } from "bun:test";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../src/adapters/openai-responses";
import type { OcxProviderConfig } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createResponsesPassthroughAdapter = (
  ...args: Parameters<typeof createResponsesPassthroughAdapterProduction>
) => withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

/** A custom Responses relay like Codex Web GPT (chatgpt-web) reached with forward or key auth. */
const CHATGPT_WEB_RELAY_KEY: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "http://127.0.0.1:17841/v1",
  authMode: "key",
  apiKey: "secret-key",
  preserveResponsesInputItemIds: true,
  preserveResponsesMessageMetadata: true,
};

const ORDINARY_NONCANONICAL_KEY: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://gateway.example/v1",
  authMode: "key",
  apiKey: "secret-key",
};

function sentBody(provider: OcxProviderConfig, rawBody: Record<string, unknown>) {
  const request = createResponsesPassthroughAdapter(provider).buildRequest({
    modelId: String(rawBody.model),
    context: { messages: [] },
    stream: true,
    options: {},
    _rawBody: rawBody,
  }, { headers: new Headers({ authorization: "Bearer token" }) });
  return JSON.parse(request.body) as Record<string, unknown>;
}

function sampleCodexClientBody() {
  return {
    model: "chatgpt-web/gpt-5.6-sol-instant",
    store: false,
    input: [
      {
        id: "msg_user_123",
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Reply with exactly: WEB READY" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: "turn_abc_456",
          conversation_id: "conv_xyz",
        },
      },
    ],
  };
}

test("ordinary noncanonical Responses destinations strip input IDs when store: false and strip private metadata", () => {
  const sent = sentBody(ORDINARY_NONCANONICAL_KEY, sampleCodexClientBody());
  expect(sent.input).toBeArray();
  const firstItem = (sent.input as Record<string, unknown>[])[0]!;
  expect(firstItem).not.toHaveProperty("id");
  expect(firstItem).not.toHaveProperty("internal_chat_message_metadata_passthrough");
  expect(firstItem.role).toBe("user");
});

test("ordinary noncanonical Responses destinations keep a replayed web_search_call id when store: false (#9300)", () => {
  // A Claude search as a Responses gateway (CLIProxyAPI) returns it. The gateway rebuilds the
  // server_tool_use and web_search_tool_result pair from this id and drops a cell without one.
  const cell = {
    id: "ws_srvtoolu_01B1ZVKQAa49ANVWr6Ew94zM",
    type: "web_search_call",
    status: "completed",
    action: { type: "search", query: "RFC 2606 reserved example domain names", queries: ["RFC 2606 reserved example domain names"] },
    results: [{
      type: "web_search_result",
      title: "RFC 2606 - Reserved Top Level DNS Names",
      url: "https://datatracker.ietf.org/doc/rfc2606/",
      encrypted_content: "opaque-provider-ciphertext",
      page_age: "1070 days ago",
    }],
  };
  const { results: _results, ...cellAsCodexStoresIt } = { ...cell, id: "ws_srvtoolu_01Hnten9k4YHeTmniygHFgMe" };
  const sent = sentBody(ORDINARY_NONCANONICAL_KEY, {
    model: "claude-opus-5-5",
    store: false,
    tools: [{ type: "web_search" }],
    input: [
      { id: "msg_user_1", type: "message", role: "user", content: [{ type: "input_text", text: "Search once." }] },
      cell,
      { id: "msg_assistant_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "DONE" }] },
      { id: "fc_not_a_search_id", type: "web_search_call", status: "completed", action: { type: "search", query: "q", queries: ["q"] } },
      cellAsCodexStoresIt,
    ],
  });
  const items = sent.input as Record<string, unknown>[];
  expect(items[1]).toEqual(cell);
  expect(items[0]).not.toHaveProperty("id");
  expect(items[2]).not.toHaveProperty("id");
  expect(items[3]).not.toHaveProperty("id");
  expect(items[4]).toEqual(cellAsCodexStoresIt);
});

test("opted-in provider preserves input IDs when store: false for launcher session replay (#6220)", () => {
  const sent = sentBody(CHATGPT_WEB_RELAY_KEY, sampleCodexClientBody());
  expect(sent.input).toBeArray();
  const firstItem = (sent.input as Record<string, unknown>[])[0]!;
  expect(firstItem.id).toBe("msg_user_123");
  expect(firstItem.internal_chat_message_metadata_passthrough).toEqual({
    turn_id: "turn_abc_456",
    conversation_id: "conv_xyz",
  });
  expect(firstItem.role).toBe("user");
});

test("opted-in provider preserveResponsesInputItemIds alone keeps input IDs while stripping metadata", () => {
  const provider: OcxProviderConfig = {
    adapter: "openai-responses",
    baseUrl: "http://127.0.0.1:17841/v1",
    authMode: "key",
    apiKey: "secret-key",
    preserveResponsesInputItemIds: true,
  };
  const sent = sentBody(provider, sampleCodexClientBody());
  const firstItem = (sent.input as Record<string, unknown>[])[0]!;
  expect(firstItem.id).toBe("msg_user_123");
  expect(firstItem).not.toHaveProperty("internal_chat_message_metadata_passthrough");
});

test("opted-in provider preserveResponsesMessageMetadata alone keeps metadata while stripping input IDs", () => {
  const provider: OcxProviderConfig = {
    adapter: "openai-responses",
    baseUrl: "http://127.0.0.1:17841/v1",
    authMode: "key",
    apiKey: "dummy-key",
    preserveResponsesMessageMetadata: true,
  };
  const sent = sentBody(provider, sampleCodexClientBody());
  const firstItem = (sent.input as Record<string, unknown>[])[0]!;
  expect(firstItem).not.toHaveProperty("id");
  expect(firstItem.internal_chat_message_metadata_passthrough).toEqual({
    turn_id: "turn_abc_456",
    conversation_id: "conv_xyz",
  });
});

test("opted-in preserveResponsesInputItemIds on xAI destination still repairs custom_tool_call IDs", () => {
  const provider: OcxProviderConfig = {
    adapter: "openai-responses",
    baseUrl: "https://api.x.ai/v1",
    authMode: "key",
    apiKey: "dummy-key",
    preserveResponsesInputItemIds: true,
  };
  const bodyWithCustomToolCall = {
    model: "grok-beta",
    store: false,
    input: [
      {
        type: "custom_tool_call",
        call_id: "call_123",
        name: "test_tool",
        input: "{}",
      },
      {
        type: "message",
        role: "user",
        id: "msg_user_kept",
        content: "hello",
      },
    ],
  };
  for (const store of [false, true]) {
    for (const id of [undefined, "invalid-id"]) {
      const sent = sentBody(provider, { ...bodyWithCustomToolCall, store, input: [
        { ...bodyWithCustomToolCall.input[0], ...(id ? { id } : {}) }, bodyWithCustomToolCall.input[1],
      ] });
      const items = sent.input as Record<string, unknown>[];
      expect(items[0]!.type).toBe("custom_tool_call");
      expect(String(items[0]!.id)).toStartWith("ctc_");
      expect(items[1]!.id).toBe("msg_user_kept");
    }
  }
});
