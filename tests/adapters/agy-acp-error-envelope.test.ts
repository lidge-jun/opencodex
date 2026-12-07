import { describe, expect, test } from "bun:test";
import { run, script, terminal } from "../fixtures/agy-acp/harness";

const envelope = "INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].parameters: missing field.";
async function turn(text: string, activity?: "thinking" | "tool") {
  return run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    if (activity === "thinking") api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think" } });
    if (activity === "tool") api.notify({ sessionUpdate: "tool_call", toolCallId: "t", title: "read" });
    for (const part of [text.slice(0, 12), text.slice(12)]) api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    api.reply(frame.id, { stopReason: "end_turn" });
    return true;
  }));
}
const textOf = (events: Awaited<ReturnType<typeof turn>>["events"]) => events.filter(e => e.type === "text_delta").map(e => e.type === "text_delta" ? e.text : "").join("");
describe("upstream invalid argument envelope", () => {
  for (const text of [envelope, `\n⚠ ${envelope}\n`, `${envelope}\n* GenerateContentRequest.other: missing field.`]) test("maps a whole error envelope", async () => {
    const result = await turn(text);
    expect(terminal(result)).toEqual([{ type: "error", status: 400, errorType: "invalid_request_error", code: "agy_acp_upstream_invalid_argument", message: "Antigravity CLI (ACP) reported an invalid upstream request." }]);
    expect(textOf(result.events)).toBe("");
  });
  for (const [text, activity] of [[`The API returned ${envelope}`, undefined], [`${envelope}\nmore prose`, undefined], [envelope, "thinking"], [envelope, "tool"], [`${envelope}${"x".repeat(8192)}`, undefined], [`\`\`\`\n${envelope}\n\`\`\``, undefined]] as const) test("preserves non-envelope output", async () => {
    const result = await turn(text, activity);
    expect(textOf(result.events)).toBe(text);
    expect(terminal(result)[0]?.type).toBe("done");
  });
});
