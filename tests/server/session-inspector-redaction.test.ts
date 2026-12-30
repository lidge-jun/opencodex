import { describe, expect, test } from "bun:test";
import { parsePromptPayload } from "../../src/session-inspector/parser";
import { SseResponseAccumulator } from "../../src/session-inspector/response-capture";

describe("Session Inspector long tool arguments", () => {
  // A 49-character key that straddles the 64,000 character raw-data limit.
  const key = `ocx_data_${"a1".repeat(20)}`;
  const content = `${"x".repeat(63_970)} ${key} tail${"y".repeat(500)}`;
  const parse = (redactSecrets: boolean) => parsePromptPayload({
    model: "claude-sonnet-4-6",
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Write", input: { content } }] }],
  }, { wireFormatHint: "anthropic", redactSecrets });

  test("redacts a credential that the length limit would cut in half", () => {
    const stored = JSON.stringify(parse(true).blocks);
    expect(stored).toContain("[REDACTED]");
    expect(stored).not.toContain("ocx_data_");
    expect(stored).toMatch(/\[truncated \d+ chars\]/);
  });

  test("redacts a credential that a streamed reply carries across its 200,000 character limit", () => {
    const stream = (text: string) => {
      const acc = new SseResponseAccumulator("openai-chat");
      for (let offset = 0; offset < text.length; offset += 50_000) {
        acc.push(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(offset, offset + 50_000) } }] })}\n\n`);
      }
      return acc.finish()[0]!;
    };
    const crossing = stream(`${"x".repeat(199_980)} ${key} tail${"y".repeat(20_000)}`);
    expect(crossing.text).not.toContain("ocx_data_");
    expect(crossing.truncated).toBe(true);
    expect(crossing.text!.length).toBeGreaterThan(199_000);
    expect(crossing.text!.length).toBeLessThan(200_100);
    // Redaction shortens this reply enough to pull the place where collection stopped below the limit.
    const shortened = stream(`${`${key} `.repeat(200)}${"x".repeat(194_075)} ${key.repeat(2)}`);
    expect(shortened.text).not.toContain("ocx_data_");
    expect(shortened.truncated).toBe(true);
  });

  test("still bounds the stored text", () => {
    for (const redactSecrets of [true, false]) {
      const block = parse(redactSecrets).blocks.find(entry => entry.toolName === "Write");
      expect((block?.rawData as { content: string }).content.length).toBeLessThan(64_100);
    }
  });
});
