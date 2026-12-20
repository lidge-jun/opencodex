import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { resetThoughtSignatureReplayForTests } from "../../src/responses/thought-signature-replay";
import { handleResponses, shouldAttemptOpaqueBlobRecovery } from "../../src/server/responses/core";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalFetch = globalThis.fetch;
const originalOpenCodexHome = process.env.OPENCODEX_HOME;

const BLOB = "gAAAA-relay-foreign-reasoning-ciphertext";
const DECRYPT_REASON =
  "The encrypted content gAAA...Hw2I could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
const ITEM_ID_REASON =
  "The encrypted content for item cmp_9847 could not be verified. Reason: Encrypted content item_id did not match the target item id.";

let testDir = "";
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-relay-opaque-recovery-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  if (originalOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpenCodexHome;
  removeTreeWithRetry(testDir);
});

function reasoningInput(): Array<Record<string, unknown>> {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: "first turn" }] },
    {
      type: "reasoning",
      id: "rs_relay_9847",
      summary: [{ type: "summary_text", text: "prior plan" }],
      encrypted_content: BLOB,
      status: "completed",
    },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
  ];
}

function relayConfig(): OcxConfig {
  return {
    defaultProvider: "relay",
    providers: {
      relay: {
        adapter: "openai-responses",
        baseUrl: "https://relay.example.test/v1",
        authMode: "key",
        apiKey: "relay-test-key",
      },
    },
  } as OcxConfig;
}

function makeResponsesRequest(threadId: string, stream = false): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-codex-parent-thread-id": threadId,
    },
    body: JSON.stringify({
      model: "relay/gpt-6.3-astra",
      stream,
      store: false,
      input: reasoningInput(),
    }),
  });
}

describe("#9847 relay-suffixed encrypted-content verification rejections", () => {
  const outboundBody = JSON.stringify({ model: "gpt-6.3-astra", input: reasoningInput() });
  const check = (errorBody: string) => shouldAttemptOpaqueBlobRecovery({
    status: 400,
    adapterName: "openai-responses",
    outboundBody,
    errorBody,
    alreadyAttempted: false,
  });

  test("accepts anchored verification reasons followed by one bounded trailing relay tag", () => {
    // Exact payload shape observed in #9847 (nested invalid_request_error with code: null).
    expect(check(JSON.stringify({
      error: {
        message: `${DECRYPT_REASON} [hub-]`,
        type: "invalid_request_error",
        param: "",
        code: null,
      },
    }))).toBe(true);

    // Flat SSE error envelope carrying the same relay-suffixed verification rejection.
    expect(check(JSON.stringify({
      type: "error",
      code: null,
      message: `${DECRYPT_REASON} [hub-]`,
    }))).toBe(true);

    // Second official verification reason, direct adjacent tag without space, and exact 32-char bound.
    expect(check(JSON.stringify({
      error: {
        message: `${ITEM_ID_REASON} [hub-]`,
        type: "invalid_request_error",
        code: null,
      },
    }))).toBe(true);
    expect(check(JSON.stringify({
      error: {
        message: `${DECRYPT_REASON}[relay-1]`,
        type: "invalid_request_error",
        code: null,
      },
    }))).toBe(true);
    expect(check(JSON.stringify({
      error: {
        message: `${DECRYPT_REASON} [${"a".repeat(32)}]`,
        type: "invalid_request_error",
        code: null,
      },
    }))).toBe(true);
  });

  test("keeps unknown reasons, malformed or oversized tags, multi-tag suffixes, and LiteLLM wrappers closed", () => {
    const rejectedMessages = [
      "The encrypted content gAAA...Hw2I could not be verified. Reason: Signature expired. [hub-]",
      "Invalid parameter value for input. [hub-]",
      `${DECRYPT_REASON} []`,
      `${DECRYPT_REASON} [   ]`,
      `${DECRYPT_REASON} [${"a".repeat(33)}]`,
      `${DECRYPT_REASON} [hub-] [extra]`,
      `${DECRYPT_REASON} [[hub-]]`,
      `${DECRYPT_REASON} [hub-] trailing prose`,
      `${DECRYPT_REASON} [hub-\n]`,
      `${DECRYPT_REASON} [\u200b]`,
      `${DECRYPT_REASON} [hub\u202e-]`,
      `${DECRYPT_REASON} [\ud800]`,
      `${DECRYPT_REASON} [rel\u00e9]`,
      `${DECRYPT_REASON}\n[hub-]`,
      `${DECRYPT_REASON} [hub-]\n`,
      `litellm.BadRequestError: OpenAIException - ${JSON.stringify({
        error: { type: "invalid_request_error", code: null, message: `${DECRYPT_REASON} [hub-]` },
      })}`,
    ];

    for (const message of rejectedMessages) {
      expect(check(JSON.stringify({
        error: { type: "invalid_request_error", code: null, message },
      }))).toBe(false);
    }

    // Non-null unrelated error codes still do not qualify under the code-less verification arm.
    expect(check(JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "unrelated_error_code",
        message: `${DECRYPT_REASON} [hub-]`,
      },
    }))).toBe(false);
  });

  test("recovers once on HTTP 400 relay-suffixed rejection and strips pre-flight on the next turn", async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const hasCiphertext = JSON.stringify(body).includes(BLOB);
      if (hasCiphertext) {
        return new Response(JSON.stringify({
          error: {
            message: `${DECRYPT_REASON} [hub-]`,
            type: "invalid_request_error",
            param: "",
            code: null,
          },
        }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return Response.json({
        id: `resp-recovered-${sent.length}`,
        object: "response",
        status: "completed",
        model: "gpt-6.3-astra",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      });
    }) as typeof fetch;

    const firstLog: RequestLogContext = { model: "", provider: "" };
    const first = await handleResponses(makeResponsesRequest("thread-9847-http"), relayConfig(), firstLog);
    expect(first.status).toBe(200);
    await first.text();

    expect(sent).toHaveLength(2);
    const firstReasoning = (sent[0]!.input as Array<Record<string, unknown>>).find(item => item.type === "reasoning");
    const retryReasoning = (sent[1]!.input as Array<Record<string, unknown>>).find(item => item.type === "reasoning");
    expect(firstReasoning?.encrypted_content).toBe(BLOB);
    expect(retryReasoning?.encrypted_content).toBeUndefined();
    expect(retryReasoning?.id).toBeUndefined();
    expect(firstLog.activeAttempt?.sendCount).toBe(2);
    expect(firstLog.activeAttempt?.recoveryKinds).toEqual(["opaque-blob-rejection"]);

    // Subsequent turn on the same thread strips pre-flight via the destination rejection memo.
    const secondLog: RequestLogContext = { model: "", provider: "" };
    const second = await handleResponses(makeResponsesRequest("thread-9847-http"), relayConfig(), secondLog);
    expect(second.status).toBe(200);
    await second.text();

    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2]!)).not.toContain(BLOB);
    expect(secondLog.activeAttempt?.sendCount).toBe(1);
    expect(secondLog.activeAttempt?.recoveryKinds).toEqual([]);
  });

  test("honors x-should-retry: false veto even when the message carries a relay suffix", async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({
        error: {
          message: `${DECRYPT_REASON} [hub-]`,
          type: "invalid_request_error",
          param: "",
          code: null,
        },
      }), {
        status: 400,
        headers: { "content-type": "application/json", "x-should-retry": "false" },
      });
    }) as typeof fetch;

    const response = await handleResponses(makeResponsesRequest("thread-9847-veto"), relayConfig(), { model: "", provider: "" });
    expect(response.status).toBe(400);
    await response.text();
    expect(sent).toHaveLength(1);
  });

  test("recovers a zero-output SSE error prelude carrying a relay-suffixed verification rejection", async () => {
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if (sent.length === 1) {
        const failed = {
          type: "response.failed",
          response: {
            id: "resp-failed-relay-sse",
            status: "failed",
            error: {
              type: "invalid_request_error",
              code: null,
              message: `${DECRYPT_REASON} [hub-]`,
            },
          },
        };
        return new Response(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const completed = {
        type: "response.completed",
        response: { id: "resp-recovered-relay-sse", status: "completed", model: "gpt-6.3-astra", output: [] },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const response = await handleResponses(makeResponsesRequest("thread-9847-sse", true), relayConfig(), { model: "", provider: "" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("resp-recovered-relay-sse");
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!)).not.toContain(BLOB);
  });
});
