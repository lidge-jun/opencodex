import { expect, test } from "bun:test";
import { parseRequest } from "../../src/responses/parser";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { withPersistentModeInput } from "../../src/adapters/openai-responses/persistent-mode-input";
import { persistentModeTexts } from "../../src/codex/catalog/persistent-reasoning";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import type { OcxProviderConfig } from "../../src/types";

const canonical: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
const relay: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://relay.example.invalid/codex", authMode: "forward" };
const system = { type: "message", role: "developer", content: [{ type: "input_text", text: "Keep answers brief." }] };
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] };

function wire(provider: OcxProviderConfig, model: string, effort: string, flagged: boolean): { input: Array<{ role?: string; content: Array<{ text: string }> }>; reasoning?: { effort?: string } } {
  const parsed = parseRequest({ model, input: [system, user], reasoning: { effort } });
  if (flagged) parsed._claudePersistentInstructions = true;
  const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(provider));
  return JSON.parse(adapter.buildRequest(parsed).body);
}

test("the texts render the catalog instructions with a deadline stable inside one refresh window", () => {
  const start = Date.UTC(2026, 11, 18, 0, 0, 0);
  const first = persistentModeTexts("gpt-6.3-astra", start + 60_000)!;
  expect(first).toHaveLength(2);
  expect(first[0]).toStartWith("<persistent_mode>\n");
  expect(first[0]).toEndWith("\n</persistent_mode>");
  expect(first[1]).toStartWith("<developer_instructions>");
  expect(first[1]).toEndWith("The task deadline is 2026-12-19 00:00:00 UTC.");
  expect(persistentModeTexts("gpt-6.3-astra", start + 11 * 3600_000)).toEqual(first);
  expect(persistentModeTexts("gpt-6.3-astra", start + 13 * 3600_000)![1]).toEndWith("2026-12-19 12:00:00 UTC.");
  expect(persistentModeTexts("gpt-6.2-sol", start)).toBeNull();
});

test("only a body that sends Persistent receives the texts, after the leading developer messages", () => {
  const body = { reasoning: { effort: "disabled" }, input: [system, user] };
  const out = withPersistentModeInput(body, "gpt-6.3-astra", 0) as typeof body;
  expect(out.input.map(item => item.role)).toEqual(["developer", "developer", "developer", "user"]);
  expect(out.input[0]).toBe(system);
  for (const effort of ["high", "persistent", undefined]) {
    const other = { reasoning: { effort }, input: [system, user] };
    expect(withPersistentModeInput(other, "gpt-6.3-astra", 0)).toBe(other);
  }
  const unpinned = { reasoning: { effort: "disabled" }, input: [user] };
  expect(withPersistentModeInput(unpinned, "gpt-6.2-sol", 0)).toBe(unpinned);
});

test("each canonical attempt decides from its own final effort", () => {
  const astra = wire(canonical, "gpt-6.3-astra", "persistent", true);
  expect(astra.reasoning?.effort).toBe("disabled");
  expect(astra.input.map(item => item.role)).toEqual(["developer", "developer", "developer", "user"]);
  expect(astra.input[1]!.content[0]!.text).toStartWith("<persistent_mode>");

  const lowered = wire(canonical, "gpt-6.2-sol", "persistent", true);
  expect(lowered.reasoning?.effort).not.toBe("disabled");
  expect(lowered.input.map(item => item.role)).toEqual(["developer", "user"]);

  expect(wire(canonical, "gpt-6.3-astra", "persistent", false).input).toHaveLength(2);
  expect(wire(relay, "gpt-6.3-astra", "persistent", true).input).toHaveLength(2);
});
