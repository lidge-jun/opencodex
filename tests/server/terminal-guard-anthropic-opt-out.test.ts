import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

// #10449: finished replies that the announcement heuristic reads as a plan.
const FINISHED_REPLIES = [
  { user: "Can you check the logs?",
    reply: "I checked the logs and found no errors. Let me know if anything else comes up." },
  { user: "run the test",
    reply: "The Customer Data test is now running in the background, so you can keep chatting. I'll show you the drawing when it finishes." },
];

function anthropicReply(text: string, stream: boolean): Response {
  const content = text ? [{ type: "text", text }] : [];
  if (!stream) return Response.json({
    type: "message", role: "assistant", content, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 },
  });
  const frames = [
    { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
    ...content.flatMap(block => [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text } },
      { type: "content_block_stop", index: 0 },
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

function claudeConfig(guard: boolean | undefined, extra: object = {}): OcxConfig {
  return {
    port: 0, defaultProvider: "claude", ...extra,
    providers: { claude: {
      adapter: "anthropic", baseUrl: "https://example.test", apiKey: "sk-test",
      ...(guard === undefined ? {} : { terminalContinuationGuard: guard }),
    } },
  } as unknown as OcxConfig;
}

/** The items after the user's message: the model ran one tool and has its result. */
const afterTool = (user: string, namespace?: string) => [
  { role: "user", content: user },
  { type: "function_call", ...(namespace ? { namespace, name: "js" } : { name: "exec_command" }), call_id: "call_1", arguments: "{}" },
  { type: "function_call_output", call_id: "call_1", output: "OK" },
];
const execTool = { type: "function", name: "exec_command", description: "run a command", parameters: { type: "object" } };
const browserTool = { type: "namespace", name: "mcp__cua_repl", tools: [
  { type: "function", name: "js", description: "Use the browser", parameters: { type: "object" } },
] };

describe("terminalContinuationGuard on an anthropic provider", () => {
  let originalFetch: typeof fetch;
  let releaseSpendHome: () => void;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    releaseSpendHome = acquireOwnedSpendHome();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    releaseSpendHome();
  });

  /** Answer the upstream calls with `replies` in order, and return the output of the turn. */
  async function run(config: OcxConfig, stream: boolean, input: unknown, tool: object, replies: string[]) {
    let sends = 0;
    globalThis.fetch = (async () => anthropicReply(replies[Math.min(sends++, replies.length - 1)]!, stream)) as typeof fetch;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream, input, tools: [tool] }),
    }), config, { model: "", provider: "" });
    const body = await response.text();
    expect(response.status).toBe(200);
    const completed = stream
      ? body.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
          .find(frame => frame.type === "response.completed")?.response
      : JSON.parse(body);
    return { sends, output: completed.output as Array<{ phase?: string; content: Array<{ text: string }> }> };
  }

  for (const stream of [true, false]) {
    for (const { user, reply } of FINISHED_REPLIES) {
      test(`false delivers "${reply.slice(0, 20)}..." with one send (stream=${stream})`, async () => {
        const { sends, output } = await run(claudeConfig(false), stream, afterTool(user), execTool, [reply]);
        expect(sends).toBe(1);
        expect(output.map(item => item.content[0]!.text)).toEqual([reply]);
      });
    }

    test(`unset and true keep the re-ask (stream=${stream})`, async () => {
      const { user, reply } = FINISHED_REPLIES[0]!;
      for (const guard of [undefined, true]) {
        expect((await run(claudeConfig(guard), stream, afterTool(user), execTool, [reply])).sends).toBe(2);
      }
    });

    test(`false also covers the reply of an empty-completion retry (stream=${stream})`, async () => {
      const { user, reply } = FINISHED_REPLIES[0]!;
      const replies = ["", reply];
      const retry = { emptyCompletionRetry: true };
      expect((await run(claudeConfig(undefined, retry), stream, user, execTool, replies)).sends).toBe(3);
      expect((await run(claudeConfig(false, retry), stream, user, execTool, replies)).sends).toBe(2);
    });

    test(`false still asks for the answer after a bare browser completion marker (stream=${stream})`, async () => {
      const marker = '::browser-complete{title="Checked the preview"}';
      const { sends, output } = await run(claudeConfig(false), stream,
        afterTool("What is the price?", "mcp__cua_repl"), browserTool, [marker, "The price is 5 euros."]);
      expect(sends).toBe(2);
      expect(output).toMatchObject([
        { phase: "commentary", content: [{ text: marker }] },
        { phase: "final_answer", content: [{ text: "The price is 5 euros." }] },
      ]);
    });
  }
});
