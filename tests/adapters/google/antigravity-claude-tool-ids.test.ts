import { describe, expect, test } from "bun:test";
import { ensureAntigravityClaudeToolCallIds } from "../../../src/adapters/google-antigravity-wire";

describe("Antigravity Claude missing tool call ID synthesis (CLIProxyAPI 0037714)", () => {
  test("synthesizes paired IDs for single and parallel tool calls while preserving existing IDs verbatim", () => {
    const contents = [
      { role: "user", parts: [{ text: "Check weather and time" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "get_weather", args: { city: "Seoul" } } },
          { functionCall: { id: "toolu_existing_1", name: "get_time", args: { tz: "KST" } } },
          { functionCall: { name: "get_weather", args: { city: "Tokyo" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "get_weather", response: { result: "22C" } } },
          { functionResponse: { name: "get_time", response: { result: "19:00" } } },
          { functionResponse: { name: "get_weather", response: { result: "20C" } } },
        ],
      },
    ];

    const changed = ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", contents);
    expect(changed).toBe(true);

    const calls = (contents[1]!.parts as Array<{ functionCall: { id?: string; name: string } }>).map(p => p.functionCall);
    const resps = (contents[2]!.parts as Array<{ functionResponse: { id?: string; name: string } }>).map(p => p.functionResponse);

    expect(calls[0]!.id).toBe("call_1");
    expect(calls[1]!.id).toBe("toolu_existing_1");
    expect(calls[2]!.id).toBe("call_2");

    expect(resps[0]!.id).toBe("call_1");
    expect(resps[1]!.id).toBe("toolu_existing_1");
    expect(resps[2]!.id).toBe("call_2");
  });

  test("handles nameless functionResponse positionally, avoids colliding with pre-existing call_1, and ignores non-Claude models", () => {
    const contents = [
      {
        role: "model",
        parts: [
          { functionCall: { id: "call_1", name: "alpha", args: {} } },
          { functionCall: { name: "beta", args: {} } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "call_1", name: "alpha", response: { result: "ok" } } },
          { functionResponse: { response: { result: "nameless" } } },
        ],
      },
    ];

    // Non-Claude model is untouched
    const geminiClone = structuredClone(contents);
    expect(ensureAntigravityClaudeToolCallIds("gemini-3.1-pro", geminiClone)).toBe(false);
    expect((geminiClone[0]!.parts[1] as { functionCall: { id?: string } }).functionCall.id).toBeUndefined();

    // Claude model synthesizes call_2 (skipping already-used call_1) and pairs the nameless response
    expect(ensureAntigravityClaudeToolCallIds("claude-opus-4-6-thinking", contents)).toBe(true);
    expect((contents[0]!.parts[1] as { functionCall: { id?: string } }).functionCall.id).toBe("call_2");
    expect((contents[1]!.parts[1] as { functionResponse: { id?: string } }).functionResponse.id).toBe("call_2");
  });

  test("does not modify already-complete Claude tool exchanges and handles consecutive exchanges uniquely", () => {
    const complete = [
      { role: "model", parts: [{ functionCall: { id: "toolu_a", name: "f", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "toolu_a", name: "f", response: { result: "1" } } }] },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", complete)).toBe(false);

    const consecutive = [
      { role: "model", parts: [{ functionCall: { name: "step", args: { n: 1 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "step", response: { result: "1" } } }] },
      { role: "model", parts: [{ functionCall: { name: "step", args: { n: 2 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "step", response: { result: "2" } } }] },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", consecutive)).toBe(true);
    const id1 = (consecutive[0]!.parts[0] as { functionCall: { id?: string } }).functionCall.id;
    const r1 = (consecutive[1]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id;
    const id2 = (consecutive[2]!.parts[0] as { functionCall: { id?: string } }).functionCall.id;
    const r2 = (consecutive[3]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id;
    expect(id1).toBe("call_1");
    expect(r1).toBe("call_1");
    expect(id2).toBe("call_2");
    expect(r2).toBe("call_2");

    // Existing non-blank IDs are copied verbatim onto paired responses without silently diverging
    const verbatim = [
      { role: "model", parts: [{ functionCall: { id: " toolu_padded ", name: "f", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "f", response: { result: "ok" } } }] },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", verbatim)).toBe(true);
    expect((verbatim[1]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id).toBe(" toolu_padded ");

    // Reverse partial-ID pairing: response has an explicit ID while call omits it -> reuse response ID
    const reversePartial = [
      { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "toolu_keep", name: "f", response: { result: "ok" } } }] },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", reversePartial)).toBe(true);
    expect((reversePartial[0]!.parts[0] as { functionCall: { id?: string } }).functionCall.id).toBe("toolu_keep");
    expect((reversePartial[1]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id).toBe("toolu_keep");

    // Combined named ID-less response + nameless explicit-ID response must reserve the named call
    // first so reverse positional pairing pairs the explicit ID with the unreserved sibling call.
    const combinedPartial = [
      {
        role: "model",
        parts: [
          { functionCall: { name: "A", args: {} } },
          { functionCall: { name: "B", args: {} } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "A", response: { result: "from_a" } } },
          { functionResponse: { id: "X", response: { result: "from_b" } } },
        ],
      },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", combinedPartial)).toBe(true);
    const callA = (combinedPartial[0]!.parts[0] as { functionCall: { id?: string } }).functionCall.id;
    const callB = (combinedPartial[0]!.parts[1] as { functionCall: { id?: string } }).functionCall.id;
    const respA = (combinedPartial[1]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id;
    const respB = (combinedPartial[1]!.parts[1] as { functionResponse: { id?: string } }).functionResponse.id;
    expect(callA).toBe("call_1");
    expect(respA).toBe("call_1");
    expect(callB).toBe("X");
    expect(respB).toBe("X");

    // Repeated tool name with partial IDs preserves FIFO ownership: first call pairs with first
    // response (synthesized call_1), second call reuses the second response's explicit ID "X".
    const repeatedNamePartial = [
      {
        role: "model",
        parts: [
          { functionCall: { name: "f", args: { n: 1 } } },
          { functionCall: { name: "f", args: { n: 2 } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "f", response: { result: "1" } } },
          { functionResponse: { id: "X", name: "f", response: { result: "2" } } },
        ],
      },
    ];
    expect(ensureAntigravityClaudeToolCallIds("claude-sonnet-4-6", repeatedNamePartial)).toBe(true);
    expect((repeatedNamePartial[0]!.parts[0] as { functionCall: { id?: string } }).functionCall.id).toBe("call_1");
    expect((repeatedNamePartial[1]!.parts[0] as { functionResponse: { id?: string } }).functionResponse.id).toBe("call_1");
    expect((repeatedNamePartial[0]!.parts[1] as { functionCall: { id?: string } }).functionCall.id).toBe("X");
    expect((repeatedNamePartial[1]!.parts[1] as { functionResponse: { id?: string } }).functionResponse.id).toBe("X");
  });
});
