import { expect, test } from "bun:test";
import { createKiroAdapter } from "../../../src/adapters/kiro";
import type { OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

const provider = { adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth", apiKey: "***" } as unknown as OcxProviderConfig;

function parsedWith(messages: unknown[]): OcxParsedRequest {
  return { modelId: "claude-sonnet-4.5", stream: true, options: {}, context: { messages } } as unknown as OcxParsedRequest;
}

// Without a cache point Kiro bills every turn as a full prompt read, so a long conversation
// re-pays for the entire prefix each turn (issue #9333).
test("the current user turn carries a cache point so the prompt prefix is cacheable", async () => {
  const messages = [
    { role: "user", content: "first" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: "second" },
  ];
  const { body } = await createKiroAdapter(provider).buildRequest(parsedWith(messages));
  const state = JSON.parse(body).conversationState;

  // One point at the end of the prefix is what makes the whole history cacheable; earlier
  // turns do not need their own.
  expect(state.currentMessage.userInputMessage.cachePoint).toEqual({ type: "default" });
  expect(state.history.every((h: { userInputMessage?: Record<string, unknown> }) => !h.userInputMessage?.cachePoint)).toBe(true);
});
