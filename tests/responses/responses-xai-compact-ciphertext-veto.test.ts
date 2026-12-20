import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { resetThoughtSignatureReplayForTests } from "../../src/responses/thought-signature-replay";
import { handleResponsesCompact } from "../../src/server/responses";
import { handleResponses } from "../../src/server/responses/core";
import { clearCompactHandoffRoutesForTests } from "../../src/server/responses/compact";
import { COMPACT_PROMPT, OPAQUE_COMPACTION_NOTE } from "../../src/responses/compaction";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import type { OcxConfig } from "../../src/types";
import { saveConfig } from "../../src/config";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeCompactionFixture } from "../helpers/compaction-routing-fixtures";

const originalFetch = globalThis.fetch;
const originalOpenCodexHome = process.env.OPENCODEX_HOME;
const PROVIDER = "xg";
const THREAD = "thread-9893";
const FOREIGN_BLOB = "foreign-provider-reasoning-ciphertext";
const FOREIGN_ID = "rs_foreign_1";
const UNRELATED_BLOB = "xai-minted-reasoning-ciphertext";
const UNRELATED_ID = "rs_xai_2";
const OPAQUE_COMPACTION = { type: "compaction", encrypted_content: "native-compaction-fixture" };
const XAI_DECRYPT_ERROR = JSON.stringify({
  code: "invalid-argument",
  error: "Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.",
});
const XAI_COMPACTION_ERROR = JSON.stringify({ code: "invalid-argument", error: "Could not decode the compaction blob: invalid payload" });
const ORDINARY_ERROR = JSON.stringify({ code: "invalid-argument", error: "max_output_tokens must be positive" });
const OPENAI_BLOB_ERROR = JSON.stringify({
  error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." },
});

let testDir = "";
let releaseSpendHome: (() => void) | undefined;
let sent: Array<{ url: string; body: Record<string, unknown> }>;
let answers: Array<() => Response>;
let handler: ((url: string, body: Record<string, unknown>) => Response | Promise<Response>) | undefined;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-xai-compact-veto-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  clearCompactHandoffRoutesForTests();
  sent = [];
  answers = [];
  handler = undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url: String(input), body });
    const next = answers.shift();
    if (next) return next();
    if (handler) return handler(String(input), body);
    throw new Error("Unexpected upstream send in #9893 fixture");
  }) as typeof fetch;
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  clearCompactHandoffRoutesForTests();
  if (originalOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpenCodexHome;
  await removeCompactionFixture(testDir);
});

function config(options: {
  native?: boolean;
  baseUrl?: string;
  apiKey?: string;
  decodes?: boolean;
  preserveReasoningContent?: boolean;
  dropReasoningItems?: boolean;
  adapter?: string;
  modelAdapter?: string;
} = {}): OcxConfig {
  return {
    defaultProvider: PROVIDER,
    providers: { [PROVIDER]: {
      adapter: options.adapter ?? "openai-responses", baseUrl: options.baseUrl ?? "https://api.x.ai/v1", authMode: "key",
      apiKey: options.apiKey ?? "test-xai-key",
      ...(options.native === false ? {} : { supportsNativeCompactEndpoint: true }),
      ...(options.decodes === true ? { decodesNativeCompactionBlobs: true } : {}),
      ...(options.preserveReasoningContent === true ? { preserveResponsesReasoningContent: true } : {}),
      ...(options.dropReasoningItems === true ? { dropResponsesReasoningItems: true } : {}),
      ...(options.modelAdapter ? { modelAdapters: { "grok-4.7": options.modelAdapter } } : {}),
    } },
  } as OcxConfig;
}

function history(extra: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Remember marker ALPHA-729." }] },
    {
      type: "reasoning", id: FOREIGN_ID,
      summary: [{ type: "summary_text", text: "earlier plan" }], encrypted_content: FOREIGN_BLOB,
    },
    { type: "function_call", call_id: "call_pair_1", name: "shell", arguments: "{}" },
    { type: "function_call_output", call_id: "call_pair_1", output: "recorded result" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Noted." }] },
    ...extra,
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply OK." }] },
  ];
}

function compactRequest(input = history(), headers: Record<string, string> = { "x-codex-parent-thread-id": THREAD }): Request {
  return new Request("http://localhost/v1/responses/compact", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: `${PROVIDER}/grok-4.7`, stream: false, store: true, input }),
  });
}

function responsesRequest(input = history(), headers: Record<string, string> = { "x-codex-parent-thread-id": THREAD }): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: `${PROVIDER}/grok-4.7`, stream: false, store: true, input }),
  });
}

function vetoed(body: string = XAI_DECRYPT_ERROR, status = 400): () => Response {
  return () => new Response(body, { status, headers: { "content-type": "application/json", "x-should-retry": "false" } });
}

/** A recoverable decrypt refusal seeds the blanket memo for the serving identity. */
function seedBlanketMemo(): () => Response {
  return () => new Response(XAI_DECRYPT_ERROR, { status: 400, headers: { "content-type": "application/json" } });
}

const compactPromptItem = { type: "message", role: "user", content: [{ type: "input_text", text: COMPACT_PROMPT }] };

function compactOk(): () => Response {
  return () => Response.json({ status: "completed", output: [{ type: "compaction", encrypted_content: "xai-compacted-blob" }] });
}

function routedCompactReply(): () => Response {
  return () => Response.json({
    id: "resp-compact-ok", object: "response", status: "completed", model: "grok-4.7",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Compacted summary" }] }],
  });
}

function responseOk(): () => Response {
  return () => Response.json({ id: "resp-control", object: "response", status: "completed", model: "grok-4.7", output: [] });
}

const reasoningItems = (body: Record<string, unknown>) =>
  (body.input as Array<Record<string, unknown>>).filter(item => item.type === "reasoning");

async function sendCompact(request: Request, settings = config()): Promise<Response> {
  const response = await handleResponsesCompact(request, settings, { model: "", provider: "" });
  await response.clone().text();
  return response;
}

async function sendResponses(request: Request, settings = config()): Promise<Response> {
  const response = await handleResponses(request, settings, { model: "", provider: "" });
  await response.clone().text();
  return response;
}

async function expectContextUnavailable(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: {
      code: "context_length_exceeded",
      message: expect.stringContaining("Resume this conversation on the original provider or start from a readable summary."),
    },
  });
}

describe("xAI compact reasoning ciphertext veto memo (#9893)", () => {
  test("native compact returns the first 400 and the next submission succeeds in exactly two sends", async () => {
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : compactOk()();
    const first = await sendCompact(compactRequest());
    expect(first.status).toBe(400);
    expect(first.headers.get("x-should-retry")).toBe("false");
    expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://api.x.ai/v1/responses/compact");
    expect(JSON.stringify(sent[0]!.body)).toContain(FOREIGN_BLOB);

    const second = await sendCompact(compactRequest());
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      output: [{ type: "compaction", encrypted_content: "xai-compacted-blob" }],
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toBe(sent[0]!.url);
    const serialized = JSON.stringify(sent[1]!.body);
    expect(serialized).not.toContain(FOREIGN_BLOB);
    expect(serialized).not.toContain(FOREIGN_ID);
    expect(serialized).toContain("earlier plan");
    expect(serialized).toContain("Remember marker ALPHA-729.");
    expect(serialized).toContain("Reply OK.");
    expect(serialized).toContain("recorded result");
    const input = sent[1]!.body.input as Array<Record<string, unknown>>;
    expect(input.map(item => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output", "message", "message",
    ]);
    expect(reasoningItems(sent[1]!.body)).toEqual([{ type: "reasoning", summary: [{ type: "summary_text", text: "earlier plan" }] }]);
    expect(input.filter(item => item.type === "function_call" || item.type === "function_call_output")).toEqual([
      { type: "function_call", call_id: "call_pair_1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "call_pair_1", output: "recorded result" },
    ]);
  });

  test("routed compact records and applies the same veto memo", async () => {
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : compactOk()();
    const settings = config({ native: false });
    const first = await sendCompact(compactRequest(), settings);
    expect(first.status).toBe(400);
    expect(sent[0]!.url).toBe("https://api.x.ai/v1/responses");
    expect(sent[0]!.body.input).toContainEqual(compactPromptItem);
    expect(JSON.stringify(sent[0]!.body)).not.toContain("compaction_trigger");
    const second = await sendCompact(compactRequest(), settings);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.input).toContainEqual(compactPromptItem);
    expect(JSON.stringify(sent[1]!.body)).not.toContain("compaction_trigger");
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);
    expect(JSON.stringify(sent[1]!.body)).toContain("Remember marker ALPHA-729.");
    expect(JSON.stringify(sent[1]!.body)).toContain("earlier plan");
  });

  test("the registry xAI Responses fixture records and applies the memo on routed compact", async () => {
    const settings = {
      defaultProvider: "xai",
      providers: { xai: {
        adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "key", apiKey: "test-xai-key",
        modelAdapters: { "grok-4.7": "openai-responses" },
      } },
    } as OcxConfig;
    const request = () => new Request("http://localhost/v1/responses/compact", {
      method: "POST", headers: { "content-type": "application/json", "x-codex-parent-thread-id": THREAD },
      body: JSON.stringify({ model: "xai/grok-4.7", stream: false, store: true, input: history() }),
    });
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : compactOk()();
    expect((await sendCompact(request(), settings)).status).toBe(400);
    expect((await sendCompact(request(), settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);
  });

  test("mixed blobs keep the unrelated reasoning, id, order and opaque compaction item", async () => {
    const settings = config({ decodes: true });
    answers.push(vetoed(), compactOk());
    const first = await sendCompact(compactRequest(), settings);
    expect(first.status).toBe(400);
    const unrelated = {
      type: "reasoning", id: UNRELATED_ID, summary: [{ type: "summary_text", text: "xai plan" }],
      encrypted_content: UNRELATED_BLOB,
    };
    const secondInput = [
      ...history().slice(0, 5),
      unrelated,
      OPAQUE_COMPACTION,
      ...history().slice(5),
    ];
    const second = await sendCompact(compactRequest(secondInput), settings);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    const serialized = JSON.stringify(sent[1]!.body);
    expect(serialized).not.toContain(FOREIGN_BLOB);
    expect(serialized).not.toContain(FOREIGN_ID);
    expect(serialized).toContain(UNRELATED_BLOB);
    expect(serialized).toContain(UNRELATED_ID);
    expect(sent[1]!.body.input).toContainEqual(unrelated);
    expect(sent[1]!.body.input).toContainEqual(OPAQUE_COMPACTION);
    const reasoning = reasoningItems(sent[1]!.body);
    expect(reasoning.map(item => item.encrypted_content)).toEqual([undefined, UNRELATED_BLOB]);
    expect(reasoning.map(item => item.id)).toEqual([undefined, UNRELATED_ID]);
    expect(reasoning[0]!.summary).toEqual([{ type: "summary_text", text: "earlier plan" }]);
  });

  test("normal Responses control and cross-path normal-to-compact memo matching agree", async () => {
    answers.push(vetoed(), responseOk());
    const first = await sendResponses(responsesRequest());
    expect(first.status).toBe(400);
    const normal = await sendResponses(responsesRequest());
    expect(normal.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);

    clearReasoningReplayCacheForTests();
    sent = [];
    answers = [vetoed(), compactOk()];
    expect((await sendResponses(responsesRequest())).status).toBe(400);
    const unrelated = {
      type: "reasoning", id: UNRELATED_ID, summary: [{ type: "summary_text", text: "xai plan" }],
      encrypted_content: UNRELATED_BLOB,
    };
    const compact = await sendCompact(compactRequest(history([unrelated])), config({ decodes: true }));
    expect(compact.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);
    expect(JSON.stringify(sent[1]!.body)).toContain(UNRELATED_BLOB);
    expect(JSON.stringify(sent[1]!.body)).toContain(UNRELATED_ID);
  });

  test("same-provider compact without a refusal preserves reasoning", async () => {
    answers.push(compactOk(), compactOk());
    expect((await sendCompact(compactRequest())).status).toBe(200);
    expect((await sendCompact(compactRequest())).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(reasoningItems(sent[1]!.body)).toEqual(reasoningItems(sent[0]!.body));
    expect(reasoningItems(sent[1]!.body)[0]!.encrypted_content).toBe(FOREIGN_BLOB);
  });

  test.each([
    { label: "another thread", headers: { "x-codex-parent-thread-id": "thread-other" }, settings: config() },
    { label: "another credential", headers: { "x-codex-parent-thread-id": THREAD }, settings: config({ apiKey: "other-xai-key" }) },
    { label: "another destination", headers: { "x-codex-parent-thread-id": THREAD }, settings: config({ baseUrl: "https://api.x.ai.us.example/v1" }) },
    { label: "no scope", headers: {}, settings: config() },
  ])("$label leaves unrelated scope state untouched", async row => {
    answers.push(vetoed(), compactOk());
    expect((await sendCompact(compactRequest())).status).toBe(400);
    const second = await sendCompact(compactRequest(history(), row.headers), row.settings);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_ID);
  });

  test.each([
    { label: "ordinary vetoed 400", body: ORDINARY_ERROR, status: 400 },
    { label: "non-xAI encrypted_content refusal", body: OPENAI_BLOB_ERROR, status: 400 },
    { label: "compaction decode refusal", body: XAI_COMPACTION_ERROR, status: 400 },
    { label: "vetoed 429 with decrypt wording", body: XAI_DECRYPT_ERROR, status: 429 },
    { label: "vetoed 500 with decrypt wording", body: XAI_DECRYPT_ERROR, status: 500 },
    { label: "oversized truncated body", body: XAI_DECRYPT_ERROR + " ".repeat(70_000), status: 400 },
  ])("$label records nothing", async row => {
    answers.push(vetoed(row.body, row.status), compactOk());
    expect((await sendCompact(compactRequest())).status).toBe(row.status);
    expect((await sendCompact(compactRequest())).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_ID);
  });

  test("aborted response records nothing and expired memo does not carry over", async () => {
    let clock = 1000;
    clearReasoningReplayCacheForTests(() => clock);
    const controller = new AbortController();
    handler = () => {
      controller.abort(new DOMException("fixture abort", "AbortError"));
      return vetoed()();
    };
    const aborted = await handleResponsesCompact(
      new Request("http://localhost/v1/responses/compact", {
        method: "POST", headers: { "content-type": "application/json", "x-codex-parent-thread-id": THREAD },
        body: JSON.stringify({ model: `${PROVIDER}/grok-4.7`, stream: false, store: true, input: history() }),
        signal: controller.signal,
      }), config(), { model: "", provider: "" });
    await aborted.clone().text();
    expect(aborted.status).toBe(499);
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : compactOk()();
    expect((await sendCompact(compactRequest())).status).toBe(400);
    expect(sent).toHaveLength(2);
    clock += 5 * 60 * 1000;
    answers.push(compactOk());
    expect((await sendCompact(compactRequest())).status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[2]!.body)).toContain(FOREIGN_ID);
  });

  test("a rejection without a readable continuation returns the typed context error", async () => {
    answers.push(vetoed());
    const onlyReasoning = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB,
    }];
    expect((await sendCompact(compactRequest(onlyReasoning))).status).toBe(400);
    const second = await sendCompact(compactRequest(onlyReasoning));
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        message: expect.stringContaining("Resume this conversation on the original provider or start from a readable summary."),
      },
    });
    expect(sent).toHaveLength(1);
  });

  test("routed compact with only refused reasoning returns context error without another send", async () => {
    const settings = config({ native: false });
    const onlyReasoning = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB,
    }];
    answers.push(vetoed());
    const first = await sendCompact(compactRequest(onlyReasoning), settings);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://api.x.ai/v1/responses");
    expect(sent[0]!.body.input).toContainEqual(compactPromptItem);
    expect(JSON.stringify(sent[0]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[0]!.body)).not.toContain("compaction_trigger");
    const second = await sendCompact(compactRequest(onlyReasoning), settings);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        message: expect.stringContaining("Resume this conversation on the original provider or start from a readable summary."),
      },
    });
    expect(sent).toHaveLength(1);
  });

  test("native 404 fallback records the veto and rejects a no-history follow-up", async () => {
    const settings = config();
    const onlyReasoning = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB,
    }];
    handler = (url, body) => {
      if (url.endsWith("/responses/compact")) {
        return new Response(JSON.stringify({ error: { message: "Missing endpoint fixture." } }), {
          status: 404, headers: { "content-type": "application/json" },
        });
      }
      return JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : compactOk()();
    };
    const first = await sendCompact(compactRequest(onlyReasoning), settings);
    expect(first.status).toBe(400);
    expect(sent.map(item => new URL(item.url).pathname)).toEqual(["/v1/responses/compact", "/v1/responses"]);
    expect(sent[1]!.body.input).toContainEqual(compactPromptItem);
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain("compaction_trigger");
    const second = await sendCompact(compactRequest(onlyReasoning), settings);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        message: expect.stringContaining("Resume this conversation on the original provider or start from a readable summary."),
      },
    });
    expect(sent).toHaveLength(2);
  });

  test("healthy native 404 fallback still compacts with readable history and synthetic prompt", async () => {
    const settings = config();
    handler = (url, _body) => {
      if (url.endsWith("/responses/compact")) {
        return new Response(JSON.stringify({ error: { message: "Missing endpoint fixture." } }), {
          status: 404, headers: { "content-type": "application/json" },
        });
      }
      return compactOk()();
    };
    const response = await sendCompact(compactRequest(), settings);
    expect(response.status).toBe(200);
    expect(sent.map(item => new URL(item.url).pathname)).toEqual(["/v1/responses/compact", "/v1/responses"]);
    expect(sent[1]!.body.input).toContainEqual(compactPromptItem);
    expect(JSON.stringify(sent[1]!.body)).toContain("Remember marker ALPHA-729.");
    expect(JSON.stringify(sent[1]!.body)).toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain("compaction_trigger");
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("rejection memo with no readable history returns context error: $label", async row => {
    const onlyReasoning = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB,
    }];
    answers.push(seedBlanketMemo(), responseOk());
    const seeded = await sendResponses(responsesRequest(), row.settings);
    expect(seeded.status).toBe(200);
    expect(sent).toHaveLength(2);
    const compact = await sendCompact(compactRequest(onlyReasoning), row.settings);
    expect(compact.status).toBe(400);
    expect(await compact.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        message: expect.stringContaining("Resume this conversation on the original provider or start from a readable summary."),
      },
    });
    expect(sent).toHaveLength(2);
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("empty messages and captured control items do not satisfy the guard: $label", async row => {
    const controlOnly = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      { type: "message", role: "user", content: [] },
      { type: "message", role: "user", content: "   " },
    ];
    answers.push(vetoed());
    expect((await sendCompact(compactRequest(controlOnly), row.settings)).status).toBe(400);
    await expectContextUnavailable(await sendCompact(compactRequest(controlOnly), row.settings));
    expect(sent).toHaveLength(1);

    if (row.label === "routed") {
      // additional_tools is stripped by routed xAI serialization, so it cannot keep a
      // contextless follow-up alive even though it is accepted as a client input item.
      const controlOnlyFollowUp = [
        { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
        { type: "additional_tools", tools: [{ type: "function", name: "lookup" }] },
        { type: "configuration_update", reasoning: { effort: "high" } },
      ];
      await expectContextUnavailable(await sendCompact(compactRequest(controlOnlyFollowUp), row.settings));
      expect(sent).toHaveLength(1);
    }
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("blanket memo ignores reasoning content the destination blanks: $label", async row => {
    const reasoningOnly = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], content: [{ type: "reasoning_text", text: "remaining context" }],
    }];
    answers.push(seedBlanketMemo(), responseOk());
    expect((await sendResponses(responsesRequest(history()), row.settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    await expectContextUnavailable(await sendCompact(compactRequest(reasoningOnly), row.settings));
    expect(sent).toHaveLength(2);
  });

  test("routed guard retains plaintext reasoning only when the resolved destination preserves it", async () => {
    const settings = config({ native: false, preserveReasoningContent: true });
    const reasoningOnly = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], content: [{ type: "reasoning_text", text: "remaining context" }],
    }];
    answers.push(seedBlanketMemo(), responseOk(), compactOk());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect((await sendCompact(compactRequest(reasoningOnly), settings)).status).toBe(200);
    expect(sent).toHaveLength(3);
    const reasoning = reasoningItems(sent[2]!.body)[0]!;
    expect(reasoning.content).toEqual([{ type: "reasoning_text", text: "remaining context" }]);
  });

  test("routed guard ignores reasoning content when the resolved destination drops reasoning items", async () => {
    const seedSettings = config({ native: false });
    const settings = config({ native: false, preserveReasoningContent: true, dropReasoningItems: true });
    const reasoningOnly = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], content: [{ type: "reasoning_text", text: "remaining context" }],
    }];
    answers.push(seedBlanketMemo(), responseOk());
    const seeded = await sendResponses(responsesRequest(history()), seedSettings);
    if (seeded.status !== 200) throw new Error(`seed ${seeded.status}: ${await seeded.clone().text()}`);
    expect(seeded.status).toBe(200);
    await expectContextUnavailable(await sendCompact(compactRequest(reasoningOnly), settings));
    expect(sent).toHaveLength(2);
  });

  test("routed guard retains reasoning summary text even when raw content is blanked", async () => {
    const settings = config({ native: false });
    const summaryOnly = [{
      type: "reasoning", id: FOREIGN_ID, summary: [{ type: "summary_text", text: "kept summary" }],
      content: [{ type: "reasoning_text", text: "private raw text" }],
    }];
    answers.push(seedBlanketMemo(), responseOk(), compactOk());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect((await sendCompact(compactRequest(summaryOnly), settings)).status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(reasoningItems(sent[2]!.body)[0]).toMatchObject({ summary: [{ type: "summary_text", text: "kept summary" }] });
    expect(reasoningItems(sent[2]!.body)[0]!.content).toEqual([]);
  });

  test("routed guard preserves real messages, tool exchanges, and readable compaction payloads", async () => {
    const seedSettings = config({ native: false });
    const settings = config({ native: false, decodes: true });
    const cases = [
      { label: "message", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "keep me" }] }], value: "keep me" },
      { label: "tool exchange", input: [...history().slice(2, 4)], value: "recorded result" },
      { label: "portable compaction", input: [{ type: "compaction", encrypted_content: "ocx1:" + Buffer.from("portable summary").toString("base64") }], value: "portable summary" },
      { label: "opaque compaction", input: [OPAQUE_COMPACTION], value: OPAQUE_COMPACTION_NOTE },
    ];
    for (const item of cases) {
      sent = [];
      clearReasoningReplayCacheForTests();
      answers = [seedBlanketMemo(), responseOk(), compactOk()];
      const seeded = await sendResponses(responsesRequest(history()), seedSettings);
      if (seeded.status !== 200) throw new Error(`seed ${seeded.status}: ${await seeded.clone().text()}`);
      expect(seeded.status).toBe(200);
      expect((await sendCompact(compactRequest(item.input), settings)).status).toBe(200);
      expect(sent).toHaveLength(3);
      expect(JSON.stringify(sent[2]!.body)).toContain(item.value);
    }
  });

  test("blanket memo keeps a forced xAI wire on the native compact path and rejects content-only reasoning", async () => {
    const settings = config({ adapter: "openai-chat", modelAdapter: "openai-responses" });
    const reasoningOnly = [{
      type: "reasoning", id: FOREIGN_ID, summary: [], content: [{ type: "reasoning_text", text: "remaining context" }],
    }];
    answers.push(seedBlanketMemo(), responseOk());
    const seeded = await sendResponses(responsesRequest(history()), settings);
    if (seeded.status !== 200) throw new Error(`seed ${seeded.status}: ${await seeded.clone().text()}`);
    expect(seeded.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toBe("https://api.x.ai/v1/responses");
    await expectContextUnavailable(await sendCompact(compactRequest(reasoningOnly), settings));
    expect(sent).toHaveLength(2);
  });

  test("routed guard does not count a bridge raw-summary display copy that the serializer blanks", async () => {
    const settings = config({ native: false });
    const rawText = "bridge raw reasoning only";
    const bridgeItem = {
      type: "reasoning", id: FOREIGN_ID, summary: [{ type: "summary_text", text: rawText }],
      encrypted_content: encodeReasoningEnvelope({ txt: rawText, rawSummary: true }),
    };
    answers.push(seedBlanketMemo(), responseOk());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    answers.push(routedCompactReply());
    await expectContextUnavailable(await sendCompact(compactRequest([bridgeItem]), settings));
    expect(sent).toHaveLength(2);
  });

  test("routed guard rejects leftover legacy bridge text the selective memo itself stripped", async () => {
    const settings = config({ native: false });
    const rawText = "selective legacy bridge raw reasoning only";
    const bridgeItem = {
      type: "reasoning", id: UNRELATED_ID, summary: [{ type: "summary_text", text: rawText }],
      encrypted_content: encodeReasoningEnvelope({ txt: rawText }),
    };
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : routedCompactReply()();
    const first = await sendCompact(compactRequest([
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      bridgeItem,
    ]), settings);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);
    await expectContextUnavailable(await sendCompact(compactRequest([
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      bridgeItem,
    ]), settings));
    expect(sent).toHaveLength(1);
  });

  test("routed guard rejects the legacy single-copy bridge summary after a blanket memo", async () => {
    const settings = config({ native: false });
    const rawText = "legacy bridge raw reasoning only";
    const bridgeItem = {
      type: "reasoning", id: UNRELATED_ID, summary: [{ type: "summary_text", text: rawText }],
      encrypted_content: encodeReasoningEnvelope({ txt: rawText }),
    };
    answers.push(seedBlanketMemo(), responseOk());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    await expectContextUnavailable(await sendCompact(compactRequest([bridgeItem]), settings));
    expect(sent).toHaveLength(2);
  });

  test("routed guard ignores hidden ocxr1 content that serialization removes", async () => {
    const settings = config({ native: false });
    const hiddenBridge = {
      type: "reasoning", id: UNRELATED_ID, summary: [],
      encrypted_content: encodeReasoningEnvelope({ sig: "provider-signature", txt: "hidden reasoning" }),
    };
    handler = (_url, body) => JSON.stringify(body).includes(FOREIGN_BLOB) ? vetoed()() : routedCompactReply()();
    const first = await sendCompact(compactRequest([
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      hiddenBridge,
    ]), settings);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);
    await expectContextUnavailable(await sendCompact(compactRequest([
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      hiddenBridge,
    ]), settings));
    expect(sent).toHaveLength(1);
  });

  test("routed guard keeps a signed legacy envelope's provider summary readable", async () => {
    const settings = config({ native: false });
    const summaryText = "signed provider summary";
    const bridgeItem = {
      type: "reasoning", id: UNRELATED_ID, summary: [{ type: "summary_text", text: summaryText }],
      encrypted_content: encodeReasoningEnvelope({ sig: "provider-signature", txt: summaryText }),
    };
    answers.push(seedBlanketMemo(), responseOk(), routedCompactReply());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect((await sendCompact(compactRequest([bridgeItem]), settings)).status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(reasoningItems(sent[2]!.body)[0]).toMatchObject({
      summary: [{ type: "summary_text", text: summaryText }],
    });
  });

  test("a fitting later veto extends the shared selective memo deadline", async () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    const scope = {
      clientThreadId: THREAD,
      current: {
        clientPrincipalId: null,
        providerName: PROVIDER,
        providerDestinationDurableIdentity: "xai-compact-destination",
        adapterName: "openai-responses",
        modelId: "grok-4.7",
        credentialDurableIdentity: "xai-compact-credential",
      },
    } as Record<string, unknown>;
    const { rememberReasoningReplayOpaqueBlobRejection, getReasoningReplayOpaqueBlobRejection } =
      await import("../../src/responses/reasoning-replay-cache");
    rememberReasoningReplayOpaqueBlobRejection(scope as never, new Set(["a".repeat(64)]), "veto");
    clock += 200_000;
    rememberReasoningReplayOpaqueBlobRejection(scope as never, new Set(["b".repeat(64)]), "veto");
    expect(getReasoningReplayOpaqueBlobRejection(scope as never)).toEqual({
      mode: "selective", fingerprints: new Set(["a".repeat(64), "b".repeat(64)]),
    });
    clock = 1_000 + 500_000 - 1;
    expect(getReasoningReplayOpaqueBlobRejection(scope as never)).toEqual({
      mode: "selective", fingerprints: new Set(["a".repeat(64), "b".repeat(64)]),
    });
    clock = 1_000 + 500_000;
    expect(getReasoningReplayOpaqueBlobRejection(scope as never)).toBeUndefined();
    clearReasoningReplayCacheForTests();
  });

  test("routed guard retains bridge text when the resolved destination preserves raw reasoning", async () => {
    const settings = config({ native: false, preserveReasoningContent: true });
    const rawText = "bridge raw reasoning preserved";
    const bridgeItem = {
      type: "reasoning", id: FOREIGN_ID, summary: [{ type: "summary_text", text: rawText }],
      encrypted_content: encodeReasoningEnvelope({ txt: rawText, rawSummary: true }),
    };
    answers.push(seedBlanketMemo(), responseOk(), routedCompactReply());
    expect((await sendResponses(responsesRequest(history()), settings)).status).toBe(200);
    expect((await sendCompact(compactRequest([bridgeItem]), settings)).status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2]!.body)).toContain(rawText);
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("memo with removed reasoning and only an opaque compaction checkpoint returns context error: $label", async row => {
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      OPAQUE_COMPACTION,
    ];
    answers.push(vetoed());
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(400);
    expect(sent).toHaveLength(1);
    await expectContextUnavailable(await sendCompact(compactRequest(input), row.settings));
    expect(sent).toHaveLength(1);
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("blanket memo with removed reasoning and only an opaque compaction checkpoint returns context error: $label", async row => {
    answers.push(seedBlanketMemo(), responseOk());
    expect((await sendResponses(responsesRequest(), row.settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      OPAQUE_COMPACTION,
    ];
    await expectContextUnavailable(await sendCompact(compactRequest(input), row.settings));
    expect(sent).toHaveLength(2);
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("memo keeps a readable compaction checkpoint after removing reasoning: $label", async row => {
    const portableSummary = "portable compacted summary";
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      { type: "compaction", encrypted_content: "ocx1:" + Buffer.from(portableSummary).toString("base64") },
    ];
    handler = (url, body) => JSON.stringify(body).includes(FOREIGN_BLOB)
      ? vetoed()()
      : url.endsWith("/responses/compact") ? compactOk()() : routedCompactReply()();
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(400);
    expect(sent).toHaveLength(1);
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);
    expect(JSON.stringify(sent[1]!.body)).toContain(portableSummary);
  });

  test.each([
    { label: "native", settings: config({ decodes: true }) },
    { label: "routed", settings: config({ native: false, decodes: true }) },
  ])("memo keeps an opaque native checkpoint readable when the destination decodes it: $label", async row => {
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      OPAQUE_COMPACTION,
    ];
    handler = (url, body) => JSON.stringify(body).includes(FOREIGN_BLOB)
      ? vetoed()()
      : url.endsWith("/responses/compact") ? compactOk()() : routedCompactReply()();
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(400);
    expect(sent).toHaveLength(1);
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_BLOB);
    expect(JSON.stringify(sent[1]!.body)).not.toContain(FOREIGN_ID);
    expect(sent[1]!.body.input).toContainEqual(OPAQUE_COMPACTION);
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
  ])("memo still allows compact when unrelated readable history remains beside an opaque checkpoint: $label", async row => {
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      OPAQUE_COMPACTION,
      { type: "message", role: "user", content: [{ type: "input_text", text: "Keep this history." }] },
    ];
    handler = (url, body) => JSON.stringify(body).includes(FOREIGN_BLOB)
      ? vetoed()()
      : url.endsWith("/responses/compact") ? compactOk()() : routedCompactReply()();
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(400);
    expect(sent).toHaveLength(1);
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]!.body)).toContain("Keep this history.");
  });

  test.each([
    { label: "native", settings: config() },
    { label: "routed", settings: config({ native: false }) },
    { label: "native decoding destination", settings: config({ decodes: true }) },
    { label: "routed decoding destination", settings: config({ native: false, decodes: true }) },
  ])("memo rejects an empty proxy-owned checkpoint as the only remaining history: $label", async row => {
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      { type: "compaction", encrypted_content: "ocx1:" },
    ];
    handler = (url, body) => JSON.stringify(body).includes(FOREIGN_BLOB)
      ? vetoed()()
      : url.endsWith("/responses/compact") ? compactOk()() : routedCompactReply()();
    expect((await sendCompact(compactRequest(input), row.settings)).status).toBe(400);
    expect(sent).toHaveLength(1);
    await expectContextUnavailable(await sendCompact(compactRequest(input), row.settings));
    expect(sent).toHaveLength(1);
  });

  test("routed compact re-checks readable history after key rotation strips refused reasoning", async () => {
    const onlyReasoning = [{ type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB }];
    // Key B refuses the ciphertext once, which records its memo.
    answers.push(vetoed());
    expect((await sendCompact(compactRequest(onlyReasoning), config({ native: false, apiKey: "key-b" }))).status).toBe(400);
    const pool = config({ native: false, apiKey: "key-a" });
    pool.providers[PROVIDER]!.apiKeyPool = [{ id: "a", key: "key-a", addedAt: 1 }, { id: "b", key: "key-b", addedAt: 2 }];
    saveConfig(pool);
    const keys: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      keys.push(key);
      return key === "key-a"
        ? new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 })
        : routedCompactReply()();
    }) as typeof fetch;
    await expectContextUnavailable(await sendCompact(compactRequest(onlyReasoning), pool));
    expect(keys).toEqual(["key-a"]);
    expect(keys).not.toContain("key-b");
  });
});
