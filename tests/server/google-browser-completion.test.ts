import { test, expect } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const marker = '::browser-complete{title="Checked the preview"}';
const answer = "The preview is ready.";
const model = "gemini-4-neon";

async function run(stream: boolean, first: string, finishReason = "STOP", browser = true, next = answer, hosted = false, nextFinish: string | null = "STOP") {
  const release = acquireOwnedSpendHome();
  const original = globalThis.fetch;
  const requests: string[] = [];
  const mock = (async (input, init) => {
    requests.push(String(init?.body));
    const text = requests.length === 1 ? first : next;
    const call = { functionCall: { name: "read", args: {} } };
    const parts = text === "tool" ? [call] : text === "both" ? [{ text: marker }, call] : [{ text }];
    const frame = {
      candidates: [{ content: { role: "model", parts }, finishReason: requests.length === 1 ? finishReason : nextFinish ?? undefined }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
    };
    return String(input instanceof Request ? input.url : input).includes("streamGenerateContent") ? new Response("data: " + JSON.stringify(frame) + "\n\n", {
      headers: { "content-type": "text/event-stream" },
    }) : Response.json(frame);
  }) as typeof fetch;
  const config = {
    defaultProvider: "fixture",
    webSearchSidecar: { enabled: hosted, backend: "exa", exaApiKey: "synthetic-not-a-key" },
    providers: { fixture: {
      adapter: "google", googleMode: "vertex", baseUrl: "https://aiplatform.googleapis.com", authMode: "key",
      apiKey: "synthetic-test-key", models: [model], project: "fixture-project", location: "global", fetch: mock,
    } },
  } as unknown as OcxConfig;
  try {
    globalThis.fetch = mock;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "fixture/" + model, stream, store: false,
        input: [
          { role: "user", content: "Check the preview and continue." },
          ...(browser ? [
            { type: "function_call", namespace: "mcp__cua_repl", name: "js", call_id: "call_1", arguments: "{}" },
            { type: "function_call_output", call_id: "call_1", output: "Preview loaded" },
          ] : []),
        ],
        tools: [{ type: "function", name: "read", parameters: { type: "object" } },
          { type: "namespace", name: "mcp__cua_repl", tools: [
            { type: "function", name: "js", description: "Use the browser", parameters: { type: "object" } },
          ] }, ...(hosted ? [{ type: "web_search" }] : [])],
      }),
    }), config, { model: "", provider: "" });
    const body = await response.text();
    const result = stream ? body.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)))
      .find(f => f.type === "response.completed")?.response : JSON.parse(body);
    return { requests, result, body };
  } finally {
    globalThis.fetch = original;
    release();
  }
}

for (const stream of [true, false]) {
  for (const inline of [true, false]) {
    test("Vertex browser completion, stream=" + stream + ", inline=" + inline, async () => {
      const { requests, result } = await run(stream, inline ? marker + "\n" + answer : marker);
      expect(result?.output).toMatchObject([
        { type: "message", phase: "commentary", content: [{ text: marker }] },
        { type: "message", phase: "final_answer", content: [{ text: answer }] },
      ]);
      expect(requests).toHaveLength(inline ? 1 : 2);
      if (!inline) {
        expect(requests[1]).toContain("Preview loaded");
        expect(requests[1]).toContain("Do not repeat the marker");
      }
    });
  }
  test("Continue to a tool without redoing browser work, stream=" + stream, async () => {
    const { requests, result } = await run(stream, marker, "STOP", true, "tool");
    expect(requests).toHaveLength(2);
    expect(result?.output).toMatchObject([
      { type: "message", phase: "commentary", content: [{ text: marker }] },
      { type: "function_call", name: "read" },
    ]);
  });
  test("Hosted web search available, stream=" + stream, async () => {
    const { requests, result } = await run(stream, marker, "STOP", true, answer, true);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("web_search");
    expect(result?.output.at(-1)).toMatchObject({ phase: "final_answer", content: [{ text: answer }] });
  });
  test("No second continuation, stream=" + stream, async () => {
    for (const hosted of [false, true]) {
      for (const reason of ["STOP", "OTHER", null]) {
        const next = reason === "STOP" ? marker : "";
        const { requests, result, body } = await run(stream, marker, "STOP", true, next, hosted, reason);
        expect(requests).toHaveLength(2);
        expect(result?.status).not.toBe("completed");
        expect(body).toContain("terminal_continuation_failed");
      }
    }
  });
  test("Ignore unrelated, filtered and incomplete turns, stream=" + stream, async () => {
    for (const reason of ["SAFETY", "MAX_TOKENS", "UNEXPECTED_TOOL_CALL"]) {
      expect((await run(stream, marker, reason)).requests).toHaveLength(1);
    }
    expect((await run(stream, "both")).requests).toHaveLength(1);
    expect((await run(stream, marker, "STOP", false)).requests).toHaveLength(1);
    expect((await run(stream, "I will check the preview.")).requests).toHaveLength(1);
  });
}
