import { describe, expect, test } from "bun:test";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";

type Block = { type: string; text?: string; id?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Wire = Array<{ role: string; content: string | Block[] }>;

async function replay(history: unknown[]): Promise<Wire> {
  const adapter = createAnthropicAdapter({ adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k" } as never);
  const request = await adapter.buildRequest({
    modelId: "claude-sonnet",
    context: { messages: [{ role: "user", content: "start", timestamp: 0 }, ...history] },
    stream: true,
    options: {},
  } as never);
  return JSON.parse(request.body as string).messages;
}

const calls = (...ids: string[]) => ({
  role: "assistant", model: "claude-sonnet", timestamp: 0,
  content: ids.map(id => ({ type: "toolCall", id, name: "read_file", arguments: {} })),
});
const result = (id: string, content: unknown = "output of " + id) =>
  ({ role: "toolResult", toolCallId: id, toolName: "read_file", content, isError: false, timestamp: 0 });
const note = (content: string) => ({ role: "developer", content, timestamp: 0 });
const user = (content: string) => ({ role: "user", content, timestamp: 0 });
const textOf = (message: Wire[number]) => typeof message.content === "string"
  ? message.content : message.content.map(b => b.text ?? "").join("");

describe("Anthropic replay of a tool result recorded after a mid-turn message", () => {
  test("a hook note between a call and its result moves behind the result", async () => {
    const wire = await replay([calls("call_1"), note("hook note"), result("call_1"), user("continue")]);
    expect(JSON.stringify(wire)).not.toContain("missing tool_result");
    expect(JSON.stringify(wire)).not.toContain("without adjacent tool_use");
    expect(wire[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", content: "output of call_1" }]);
    expect((wire[2]?.content as Block[])[0]?.is_error).toBeUndefined();
    expect(wire.slice(3).map(textOf)).toEqual(["hook note", "continue"]);
  });

  test("parallel results on both sides of several messages stay in one turn and keep every order", async () => {
    const wire = await replay([
      calls("call_1", "call_2", "call_3"), result("call_1"), note("first"), result("call_2"), note("second"), note("third"), result("call_3"),
    ]);
    expect((wire[2]?.content as Block[]).map(b => b.tool_use_id)).toEqual(["call_1", "call_2", "call_3"]);
    expect(wire.slice(3).map(textOf)).toEqual(["first", "second", "third"]);
  });

  test("an image result behind a note stays a tool_result", async () => {
    const image = { type: "image", imageUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" };
    const wire = await replay([calls("call_1"), note("hook note"), result("call_1", [{ type: "text", text: "shot" }, image])]);
    expect((wire[2]?.content as Block[]).map(b => b.type)).toEqual(["tool_result"]);
    const inner = (wire[2]?.content as Block[])[0]?.content;
    expect(inner).toMatchObject([
      { type: "text", text: "shot" },
      { type: "image", source: { type: "base64", media_type: expect.stringMatching(/^image\//), data: expect.any(String) } },
    ]);
    expect(textOf(wire[3]!)).toBe("hook note");
  });

  test("a call that never got a result is still reported, and the note keeps its place", async () => {
    const wire = await replay([calls("call_1"), note("hook note"), user("continue")]);
    expect(wire[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", is_error: true }]);
    expect(wire.slice(3).map(textOf)).toEqual(["hook note", "continue"]);
  });

  test("a user message between a call and its result still ends the search", async () => {
    const wire = await replay([calls("call_1"), note("hook note"), user("stop"), result("call_1")]);
    expect(wire[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", is_error: true }]);
    expect(wire.slice(3, 5).map(textOf)).toEqual(["hook note", "stop"]);
    expect(textOf(wire[5]!)).toContain("output of call_1");
  });

  test("a result behind the next assistant message is not pulled back across it", async () => {
    const wire = await replay([calls("call_1"), note("hook note"), calls("call_2"), result("call_2"), result("call_1")]);
    expect(wire[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", is_error: true }]);
    expect(textOf(wire[3]!)).toBe("hook note");
    expect((wire[5]?.content as Block[]).map(b => b.type)).toEqual(["tool_result", "text"]);
    expect(textOf(wire[5]!)).toContain("without adjacent tool_use");
  });

  test("a repeated result between a note and the last awaited result stays behind the note", async () => {
    const wire = await replay([
      calls("call_1", "call_2"), result("call_1"), note("hook note"), result("call_1", "again"), result("call_2"), user("continue"),
    ]);
    expect(wire[2]?.content).toMatchObject([
      { type: "tool_result", tool_use_id: "call_1", content: "output of call_1" },
      { type: "tool_result", tool_use_id: "call_2", content: "output of call_2" },
    ]);
    expect(wire[2]?.content).toHaveLength(2);
    expect(textOf(wire[3]!)).toBe("hook note");
    expect(textOf(wire[4]!)).toContain("again");
    expect(textOf(wire[5]!)).toBe("continue");
  });

  test("a repeated or foreign result behind a note does not hold the note back", async () => {
    const wire = await replay([calls("call_1"), result("call_1"), note("hook note"), result("call_1", "again"), result("call_9")]);
    expect(wire[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_1", content: "output of call_1" }]);
    expect(textOf(wire[3]!)).toBe("hook note");
    expect(wire.slice(4).map(textOf).join("\n")).toContain("again");
    expect(wire.slice(4).map(textOf).join("\n")).toContain("output of call_9");
  });

  test("a late replayed hosted-search result behind a note still enables preserved-thinking prefix checks", async () => {
    const adapter = createAnthropicAdapter({ adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k" } as never);
    const sig = "Eq0BCgIYAhIM" + "A".repeat(48);
    const request = await adapter.buildRequest({
      modelId: "claude-opus-5-6",
      context: {
        messages: [
          { role: "user", content: "start", timestamp: 0 },
          {
            role: "assistant",
            model: "claude-opus-5-6",
            timestamp: 0,
            content: [{ type: "toolCall", id: "ws_1", name: "web_search", arguments: { query: "fixture" } }],
          },
          note("hook note"),
          { role: "toolResult", toolCallId: "ws_1", toolName: "web_search", content: "search summary", isError: false, timestamp: 0 },
          {
            role: "assistant",
            model: "claude-opus-5-6",
            timestamp: 0,
            content: [
              { type: "thinking", thinking: "pondering", signature: sig },
              { type: "text", text: "found it" },
            ],
          },
          user("continue"),
        ],
      },
      _replayedWebSearchCells: [{ callId: "ws_1", query: "fixture" }],
      stream: true,
      options: { reasoning: "high" },
    } as never);
    const body = JSON.parse(request.body as string);
    const betas = (request.headers["anthropic-beta"] ?? "").split(",");
    expect(JSON.stringify(body.messages)).not.toContain("missing tool_result");
    expect(body.messages[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "ws_1", content: "search summary" }]);
    expect(textOf(body.messages[3])).toBe("hook note");
    expect(body.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
    expect(betas).toContain("thinking-binding-controls-2026-08-01");
  });
});
