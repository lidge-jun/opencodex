/** Offline projection contracts only; these tests do not establish live model behavior. */
import { describe, expect, test } from "bun:test";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses/passthrough";
import { SUMMARY_PREFIX, encodeCompactionSummary } from "../../src/responses/compaction";
import {
  frameCompactionHistory, HISTORICAL_REQUEST_END, HISTORICAL_REQUEST_END_SHORT, HISTORICAL_REQUEST_START, HISTORICAL_REQUEST_START_SHORT,
} from "../../src/responses/compaction-history-framing";
import { parseRequest } from "../../src/responses/parser";
import { keyProviderConfig } from "../helpers/compaction-routing-fixtures";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

type Item = Record<string, unknown>;
const block = (text: string) => ({ type: "input_text", text });
const user = (text: string) => ({ type: "message", role: "user", content: [block(text)] });
const delivery = (id: string, output: unknown) => ({ type: "function_call_output", id, name: "send_message_to_thread", namespace: "codex_app", output });
const task = "<codex_delegation>Review alpha.txt within the existing scope.</codex_delegation>";
const checkpoint = user(`${SUMMARY_PREFIX}\nEarlier requests are complete. The review is unfinished.`);
const portable = { type: "compaction", encrypted_content: encodeCompactionSummary("Earlier requests are complete. The review is unfinished.") };
const full = (text: string) => [HISTORICAL_REQUEST_START, text, HISTORICAL_REQUEST_END].join("\n");
const short = (text: string) => [HISTORICAL_REQUEST_START_SHORT, text, HISTORICAL_REQUEST_END_SHORT].join("\n");
const fullBlocks = (...content: unknown[]) => [block(HISTORICAL_REQUEST_START), ...content, block(HISTORICAL_REQUEST_END)];
const shortBlocks = (...content: unknown[]) => [block(HISTORICAL_REQUEST_START_SHORT), ...content, block(HISTORICAL_REQUEST_END_SHORT)];
const count = (value: unknown, marker: string) => JSON.stringify(value).split(marker).length - 1;

function textLength(input: readonly unknown[]): number {
  let total = 0;
  for (const item of input as Array<{ content: string | Array<{ text: string }> }>) {
    total += typeof item.content === "string" ? item.content.length : item.content.reduce((sum, part) => sum + part.text.length, 0);
  }
  return total;
}

describe("historical frame overhead", () => {
  test("400 retained requests add at most 15% of a full frame per request", () => {
    const texts = Array.from({ length: 400 }, (_, index) => `Request ${index}: review file_${index}.txt and report.`);
    const shapes = {
      blocks: { retained: texts.map(user), separators: 0 },
      string: { retained: texts.map(text => ({ role: "user", content: text })), separators: 2 },
    };
    for (const { retained, separators } of Object.values(shapes)) {
      const input = [...retained, checkpoint];
      const framed = frameCompactionHistory({ input }).input;
      const added = textLength(framed) - textLength(input);
      // What the projection added while every retained request carried the full guidance.
      const fullFramePerRequest = texts.length * (HISTORICAL_REQUEST_START.length + HISTORICAL_REQUEST_END.length + separators);
      expect(added).toBeGreaterThan(0);
      expect(added / fullFramePerRequest).toBeLessThanOrEqual(0.15);
      texts.forEach((text, index) => expect(JSON.stringify(framed[index])).toContain(text));
      expect(count(framed, HISTORICAL_REQUEST_START_SHORT)).toBe(texts.length - 1);
      expect(count(framed.at(-2), HISTORICAL_REQUEST_END)).toBe(1);
    }
  });

  test("only the last retained item before the checkpoint carries the full guidance", () => {
    const blocks = [{ type: "input_text", text: "Second request.\r\n" }, { type: "text", text: "zebra_42", extra: 1 }];
    const input: Item[] = [user("First request."), { role: "assistant", content: "done" }, delivery("fco_a", task),
      { role: "user", content: blocks }, { role: "user", content: " Third request. " },
      user("<environment_context>cwd</environment_context>"), checkpoint, user("Pause the review.")];
    const framed = frameCompactionHistory({ input }).input;
    expect(framed[0]!.content).toEqual(shortBlocks(block("First request.")));
    expect(framed[2]!.output).toBe(short(task));
    expect(framed[3]!.content).toEqual(shortBlocks(...blocks));
    blocks.forEach((part, index) => expect((framed[3]!.content as unknown[])[index + 1]).toBe(part));
    expect(framed[4]!.content).toBe(full(" Third request. "));
    for (const index of [1, 5, 6, 7]) expect(framed[index]).toBe(input[index]);
    expect(count(framed, HISTORICAL_REQUEST_START)).toBe(1);
    expect(count(framed, HISTORICAL_REQUEST_END)).toBe(1);

    const parts = [block("Review beta.txt."), { type: "input_image", image_url: "https://example.invalid/item.png" }];
    const taskLast = frameCompactionHistory({ input: [user("First request."), delivery("fco_b", parts), checkpoint] as Item[] }).input;
    expect(taskLast[0]!.content).toEqual(shortBlocks(block("First request.")));
    expect(taskLast[1]!.output).toEqual(fullBlocks(...parts));
  });

  test("complete old and short frames are normalized once and remain stable", () => {
    const framedAs = (text: (value: string) => string, parts: (...content: unknown[]) => unknown[], id: string): Item[] => [
      { role: "user", content: text("String request.") },
      { type: "message", role: "user", content: parts(block("Block request.")) },
      delivery(`fco_${id}_string`, text(task)),
      delivery(`fco_${id}_blocks`, parts(block(task))),
    ];
    // Older histories may contain a full frame on every item.
    const legacy = framedAs(full, fullBlocks, "full");
    const current = framedAs(short, shortBlocks, "short");
    for (const retained of [legacy, current]) {
      const body = { input: [...retained, portable] };
      const result = frameCompactionHistory(body);
      expect(frameCompactionHistory(result)).toBe(result);
      expect(count(result.input, HISTORICAL_REQUEST_END)).toBe(1);
    }
    const input = [...legacy, ...current, user("Unframed request."), { role: "user", content: "Unframed last request." }, checkpoint];
    const mixed = frameCompactionHistory({ input });
    current.forEach((item, index) => expect(mixed.input[index + legacy.length]).toBe(item));
    expect(mixed.input[8]!.content).toEqual(shortBlocks(block("Unframed request.")));
    expect(mixed.input[9]!.content).toBe(short("Unframed last request."));
    expect(count(mixed.input, HISTORICAL_REQUEST_END)).toBe(1);
    expect(frameCompactionHistory(mixed)).toBe(mixed);
  });

  for (const statelessResponses of [false, true]) {
    test(`parser and routed Responses give the full guidance to the same item (stateless=${statelessResponses})`, () => {
      const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(keyProviderConfig({ statelessResponses }).providers.gw!));
      for (const { input, last } of [
        { input: [user("First request."), delivery("fco_a", task), user("Second request."), portable, user("Pause the review.")], last: 2 },
        { input: [user("First request."), delivery("fco_a", task), portable, user("Pause the review.")], last: 1 },
      ]) {
        const body = { model: "some-model", input };
        // The stateless gateway frames task deliveries in a pass of their own before orphan repair.
        const outbound = JSON.parse(adapter.buildRequest(parseRequest(body)).body).input as unknown[];
        for (const projected of [outbound, parseRequest(body).context.messages as unknown[]]) {
          expect(count(projected, HISTORICAL_REQUEST_END)).toBe(1);
          expect(count(projected[last], HISTORICAL_REQUEST_END)).toBe(1);
          expect(count(projected, HISTORICAL_REQUEST_END_SHORT)).toBe(last);
          projected.slice(0, last).forEach(item => expect(count(item, HISTORICAL_REQUEST_START_SHORT)).toBe(1));
        }
        expect(outbound[1]).toEqual(user(last === 1 ? full(task) : short(task)));
      }
    });
  }

  for (const [label, prior] of [
    ["incomplete marker", HISTORICAL_REQUEST_START_SHORT + "\nrequest"],
    ["short-only history", short("request")],
    ["marker text inside user content", "request " + HISTORICAL_REQUEST_START_SHORT + " more"],
  ]) {
    test(`${label} receives complete guidance`, () => {
      const body: { input: Item[]; instructions?: unknown } = { input: [{ role: "user", content: prior }, checkpoint] };
      const result = frameCompactionHistory(body);
      expect(count(result.input, HISTORICAL_REQUEST_START)).toBe(1);
      expect(count(result.input, HISTORICAL_REQUEST_END)).toBe(1);
      expect(result.instructions).toBeDefined();
      expect(frameCompactionHistory(result)).toEqual(result);
    });
  }

  const multimodal = delivery("fco_x", [block(task), { type: "input_image", image_url: "https://example.invalid/item.png" }]);
  const orphan = { type: "function_call_output", call_id: "orphan", output: "result" };
  for (const [label, input, selected] of [
    ["multimodal delivery", [user("first"), multimodal, portable], 1],
    ["following orphan", [delivery("fco_x", task), orphan, portable], 0],
  ] as const) {
    test(`repair preserves selection for ${label}`, () => {
      const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(keyProviderConfig({ statelessResponses: true }).providers.gw!));
      const body = { model: "some-model", input };
      const outbound = JSON.parse(adapter.buildRequest(parseRequest(body)).body).input;
      expect(count(outbound, HISTORICAL_REQUEST_START)).toBe(1);
      expect(count(outbound, HISTORICAL_REQUEST_END)).toBe(1);
      expect(count(outbound[selected], HISTORICAL_REQUEST_END)).toBe(1);
    });
  }

  test("the projection is deterministic and a remote summary keeps the ordinary request's prefix (#7307)", () => {
    const retained = [user("First request."), delivery("fco_a", task), user("Second request.")];
    for (const latest of [checkpoint, portable]) {
      const ordinary = frameCompactionHistory({ input: [...retained, latest] });
      const remote = frameCompactionHistory({ input: [...retained, latest, { type: "compaction_trigger" }] });
      expect(remote.input.slice(0, -1)).toEqual(ordinary.input);
      expect(JSON.stringify(frameCompactionHistory({ input: [...retained, latest] }))).toBe(JSON.stringify(ordinary));
      expect(count(ordinary.input, HISTORICAL_REQUEST_END)).toBe(1);
      expect(count(ordinary.input, HISTORICAL_REQUEST_END_SHORT)).toBe(2);
    }
  });
});
