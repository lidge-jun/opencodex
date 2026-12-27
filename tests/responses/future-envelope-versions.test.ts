import { describe, expect, test } from "bun:test";
import { sanitizeReasoningInputContent } from "../../src/adapters/openai-responses/reasoning";
import { scrubOcxCompactionItems } from "../../src/adapters/openai-responses/request-strips";
import { devinAssistantReasoning } from "../../src/adapters/devin/reasoning-signature";
import { anthropicToResponsesBody, nativeAnthropicProjection } from "../../src/claude/inbound";
import { responsesJsonToAnthropicMessage, responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { rewriteOcxCompactionsForNativeReplay } from "../../src/codex/ocx-compaction-history";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { messagesConversationToIr } from "../../src/protocols/codecs/messages-ir";
import { decodeCompactionSummary, encodeCompactionSummary, OPAQUE_COMPACTION_NOTE } from "../../src/responses/compaction";
import { parseRequest } from "../../src/responses/parser";
import {
  decodeReasoningEnvelope, encodeReasoningEnvelope, isFutureReasoningEnvelope,
} from "../../src/responses/reasoning-envelope";
import {
  decodeRetainedCompaction, encodeRetainedCompaction, expandRetainedCompactionInput,
  findInvalidRetainedCompactionEnvelope, isFutureRetainedCompaction,
} from "../../src/responses/retained-compaction";
import type { OcxAssistantMessage } from "../../src/types";

const base64 = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
// The payload is a complete v1 body, so decoding it as v1 would succeed if the version were ignored.
const futureReasoning = ["ocxr2:", "ocxr9:", "ocxr10:"].map(prefix => prefix + base64({ sig: "S".repeat(24), txt: "hidden" }));
const futureCompaction = [
  "ocx3:" + base64("future summary"),
  "ocx12:" + base64("future summary"),
  "ocx2:" + base64({ version: 3, summary: "future summary", reasoning: [], added: { any: 1 } }),
];

describe("reasoning envelopes from a newer build", () => {
  const history = (signature: string) => ({
    model: "m",
    messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "visible", signature }, { type: "text", text: "done" }] }],
  });

  test("are recognized by version and never decoded as v1", () => {
    for (const value of futureReasoning) {
      expect(isFutureReasoningEnvelope(value)).toBe(true);
      expect(decodeReasoningEnvelope(value)).toBeNull();
    }
    for (const value of [encodeReasoningEnvelope({ txt: "v1" }), "ocxr1:garbage", "ocxr0:x", "ocxr:x", "ocxr02:x", "xocxr2:x", "OCXR2:x", "gAAAAnative", ""]) {
      expect(isFutureReasoningEnvelope(value)).toBe(false);
    }
  });

  test.each(futureReasoning)("a Messages thinking signature stays byte-identical: %s", (signature) => {
    const body = anthropicToResponsesBody(history(signature)) as { input: Record<string, unknown>[] };
    expect(body.input[0]).toMatchObject({
      type: "reasoning", summary: [{ type: "summary_text", text: "visible" }], encrypted_content: signature,
    });
    const parsed = parseRequest({ ...body, model: "m" });
    // Wrapped as a v1 `sig`, this value reached Devin as a signature some provider had issued.
    expect(devinAssistantReasoning(parsed.context.messages[0] as OcxAssistantMessage)).toEqual({ thinking: "visible" });
  });

  test.each(futureReasoning)("the direct Messages decoder keeps it too: %s", (signature) => {
    const conversation = messagesConversationToIr(history(signature), undefined, createTranslatorBudget(), "m");
    const [part] = conversation.context.messages[0]!.content as { type: string; thinking: string; signature: string }[];
    expect(part).toMatchObject({ type: "thinking", thinking: "visible" });
    expect(JSON.parse(part!.signature)).toMatchObject({ type: "reasoning", encrypted_content: signature });
  });

  test.each(["ocxr:provider", "ocxr02:provider", "ocxr2provider", "ocxrs2:provider", "sig-ocxr2:provider"])(
    "a provider signature outside the reserved prefix still reaches its provider: %s", (signature) => {
      const bridged = parseRequest({ ...anthropicToResponsesBody(history(signature)), model: "m" }).context;
      const direct = messagesConversationToIr(history(signature), undefined, createTranslatorBudget(), "m").context;
      for (const context of [bridged, direct]) {
        expect(devinAssistantReasoning(context.messages[0] as OcxAssistantMessage)).toEqual({ thinking: "visible", signature });
      }
    });

  test("the native Messages projection and the Responses sanitizer leave it in place", () => {
    for (const signature of futureReasoning) {
      const messages = { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature }] }] };
      expect(nativeAnthropicProjection(messages, createTranslatorBudget())).toBe(messages);
      const responses = { input: [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: signature }] };
      expect(sanitizeReasoningInputContent(responses)).toBe(responses);
    }
  });

  describe.each([["tagged", () => "f".repeat(64)], ["untagged", undefined]] as const)("Messages output, %s", (_name, tagFor) => {
    test.each(["visible", ""])("hands the envelope to the client byte-identical: summary %j", async (text) => {
      for (const signature of futureReasoning) {
        const summary = text ? [{ type: "summary_text", text }] : [];
        const item = { type: "reasoning", id: "rs_1", summary, encrypted_content: signature };
        const json = responsesJsonToAnthropicMessage({ output: [item] }, "m", createTranslatorBudget(), tagFor);
        expect(json.content).toEqual([{ type: "thinking", thinking: text, signature }]);

        const frames = [
          { type: "response.output_item.added", output_index: 0, item: { ...item, summary: [], encrypted_content: undefined } },
          ...(text ? [{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: text }] : []),
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item] } },
        ].map(data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
        const stream = await new Response(responsesSseToAnthropicSse(new Response(frames).body!, "m", {
          translatorBudget: createTranslatorBudget(), nativeReasoningTagFor: tagFor,
        })).text();
        const deltas = [...stream.matchAll(/"type":"signature_delta","signature":"([^"]*)"/g)].map(match => match[1]);
        expect(deltas).toEqual([signature]);
        expect(stream).not.toContain("ocxr1:");
      }
    });
  });

  test("malformed v1 is still rejected", () => {
    expect(() => anthropicToResponsesBody({
      model: "m", messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "ocxr1:not-base64!!!" }] }],
    })).toThrow("malformed ocxr1 reasoning signature");
  });
});

describe("compaction envelopes from a newer build", () => {
  const item = (encrypted_content: string) => ({ type: "compaction", id: "cmp_1", encrypted_content });

  test.each(futureCompaction)("stays opaque instead of failing the request: %s", (value) => {
    const input = [item(value)];
    expect(decodeCompactionSummary(value)).toBeNull();
    expect(decodeRetainedCompaction(value)).toBeNull();
    expect(findInvalidRetainedCompactionEnvelope(input)).toBeNull();
    expect(expandRetainedCompactionInput(input)).toEqual([item(value)]);

    // A destination that relays native ciphertext gets the same bytes; any other one gets the note.
    const body = { input };
    expect(scrubOcxCompactionItems(body, true, false)).toEqual(body);
    expect(JSON.stringify(scrubOcxCompactionItems(body, false, false))).toContain(OPAQUE_COMPACTION_NOTE);
    const messages = parseRequest({ model: "m", input: [...input, { role: "user", content: "go on" }] }).context.messages;
    expect(messages.map(message => message.content)).toEqual([OPAQUE_COMPACTION_NOTE, "go on"]);
    expect(input).toEqual([item(value)]);
  });

  test("history recovery leaves the stored line byte-identical", () => {
    for (const value of futureCompaction) {
      const line = JSON.stringify({ type: "compacted", payload: { replacement_history: [item(value)] } }) + "\n";
      expect(rewriteOcxCompactionsForNativeReplay(line)).toEqual({ content: line, replaced: 0 });
    }
  });

  test("a mixed history expands the known envelope and keeps the newer one", () => {
    const newer = item(futureCompaction[2]!);
    const expanded = expandRetainedCompactionInput([item(encodeRetainedCompaction("known", ["why"])), newer]) as unknown[];
    expect(expanded).toEqual([
      item(encodeCompactionSummary("known")),
      { type: "message", role: "user", content: [{ type: "input_text", text: "why" }] },
      newer,
    ]);
  });

  test.each([
    ["not base64", "ocx2:%%%"],
    ["not an object", "ocx2:" + base64([3])],
    ["no version", "ocx2:" + base64({ summary: "s", reasoning: [] })],
    ["version as string", "ocx2:" + base64({ version: "3", summary: "s", reasoning: [] })],
    ["fractional version", "ocx2:" + base64({ version: 2.5, summary: "s", reasoning: [] })],
    ["older version", "ocx2:" + base64({ version: 1, summary: "s", reasoning: [] })],
    ["v2 with an unknown field", "ocx2:" + base64({ version: 2, summary: "s", reasoning: [], added: 1 })],
  ])("a malformed ocx2 envelope is still refused: %s", (_name, value) => {
    expect(isFutureRetainedCompaction(value)).toBe(false);
    expect(findInvalidRetainedCompactionEnvelope([item(value)])).not.toBeNull();
    expect(() => expandRetainedCompactionInput([item(value)])).toThrow("Invalid OpenCodex retained compaction envelope");
    expect(() => parseRequest({ model: "m", input: [item(value)] })).toThrow("Invalid OpenCodex retained compaction envelope");
  });
});
