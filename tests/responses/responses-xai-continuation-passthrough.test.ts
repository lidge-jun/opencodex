import { afterEach, describe, expect, test } from "bun:test";
import { createResponsesPassthroughAdapter as productionAdapter } from "../../src/adapters/openai-responses";
import { passthroughBuildErrorResponse } from "../../src/server/responses/passthrough-build-error";
import { handleResponses } from "../../src/server/responses";
import { encodeCompactionSummary } from "../../src/responses/compaction";
import type { OcxConfig } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
let releaseSpendHome: (() => void) | undefined;
const takeSpendHome = (): void => { releaseSpendHome ??= acquireOwnedSpendHome(); };
afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; });
const createResponsesPassthroughAdapter = (...args: Parameters<typeof productionAdapter>) => withTestTranslatorBudget(productionAdapter(...args));
describe("xAI continuation replay", () => {
  const expandedRawBody = {
    model: "gpt-5.5",
    previous_response_id: "resp_1",
    input: [
      { role: "user", content: "first" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ],
  };
  const deltaRawBody = {
    ...expandedRawBody,
    input: [{ type: "function_call_output", call_id: "call_1", output: "done" }],
  };
  const parsedBase = {
    modelId: "gpt-5.5",
    previousResponseId: "resp_1",
    context: { messages: [] },
    stream: true,
    options: {},
  };
  const meta = { headers: new Headers({ authorization: "Bearer token" }) };

  test("xAI refuses a lossy unexpanded continuation but preserves a complete replay", () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      authMode: "key" as const,
      apiKey: "sk-t",
    });
    const checkpoint = { type: "compaction", encrypted_content: encodeCompactionSummary("prior context") };
    for (const extra of [
      { instructions: "Use this turn's instructions." },
      { input: [...deltaRawBody.input, checkpoint] },
    ]) {
      expect(() => adapter.buildRequest({
        ...parsedBase, _rawBody: { ...deltaRawBody, ...extra },
      }, meta)).toThrow("resend the complete conversation");
    }
    const idOnly = JSON.parse(adapter.buildRequest({
      ...parsedBase, _rawBody: deltaRawBody,
    }, meta).body);
    expect(idOnly.previous_response_id).toBe("resp_1");
    const expanded = JSON.parse(adapter.buildRequest({
      ...parsedBase,
      _previousResponseInputExpanded: true,
      _rawBody: {
        ...expandedRawBody,
        input: [...expandedRawBody.input, checkpoint],
        instructions: "Use this turn's instructions.",
      },
    }, meta).body);
    expect(expanded.previous_response_id).toBeUndefined();
    expect(expanded.instructions).toContain("Use this turn's instructions.");
    expect(JSON.stringify(expanded.input)).toContain("prior context");
    expect(expanded.input).toHaveLength(expandedRawBody.input.length + 1);
  });

  test("xAI typed refusal asks for full replay without exposing the latest instructions", async () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "key", apiKey: "sk-fixture",
    });
    let response: Response | undefined;
    try {
      adapter.buildRequest({
        ...parsedBase, _rawBody: { ...deltaRawBody, instructions: "fixture instruction marker" },
      }, meta);
    } catch (error) { response = passthroughBuildErrorResponse(error); }
    expect(response?.status).toBe(400);
    const body = await response?.json();
    expect(body.error.code).toBe("previous_response_not_found");
    expect(JSON.stringify(body)).not.toContain("fixture instruction marker");
  });

  test("xAI local admission returns full replay before any HTTP dispatch", async () => {
    takeSpendHome();
    const previousFetch = globalThis.fetch;
    let sends = 0;
    const fixtureFetch = (async () => {
      sends += 1;
      throw new Error("the test must not dispatch");
    }) as typeof fetch;
    globalThis.fetch = fixtureFetch;
    try {
      const cfg = {
        defaultProvider: "fixture",
        providers: {
          fixture: { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "key",
            apiKey: "fixture-only", models: ["fixture-model"], fetch: fixtureFetch },
        },
      } as OcxConfig;
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "fixture/fixture-model", instructions: "new turn",
          previous_response_id: "resp_missing_fixture", input: [{ role: "user", content: "continue" }] }),
      }), cfg, { model: "", provider: "" });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("previous_response_not_found");
      expect(sends).toBe(0);
    } finally { globalThis.fetch = previousFetch; }
  });

  test("stateless xAI keeps instructions when it strips the continuation id", () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      authMode: "key" as const,
      apiKey: "sk-test",
      statelessResponses: true,
    });

    const body = JSON.parse(adapter.buildRequest({
      ...parsedBase,
      _rawBody: {
        ...deltaRawBody,
        input: [{ role: "user", content: "continue" }],
        instructions: "You are Codex.",
      },
    }, meta).body);
    expect(body.previous_response_id).toBeUndefined();
    expect(body.instructions).toBe("You are Codex.");
  });

});
