import { describe, expect, test } from "bun:test";
import {
  compactionOverflowShrinkNotice, compactionOverflowShrinkRatio, DEFAULT_SHRINK_RATIO, MIN_TOOL_OUTPUT_CHARS,
  parseContextOverflowTokens, REPORTED_LIMIT_SAFETY, shrinkCompactionInputForOverflow,
} from "../../src/responses/compaction-overflow-shrink";
import { applyReasoningRetention, isLocallyRetainedReasoningItem } from "../../src/responses/reasoning-retention";
import { anthropicProgressItems } from "../../src/responses/anthropic-progress";

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const developer = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const call = (id: string) => ({ type: "custom_tool_call", call_id: id, name: "exec", input: "ls" });
const output = (id: string, text: string) => ({ type: "custom_tool_call_output", call_id: id, output: [{ type: "input_text", text }] });
const fnCall = (id: string) => ({ type: "function_call", call_id: id, name: "exec_command", arguments: "{}" });
const fnOutput = (id: string, text: string) => ({ type: "function_call_output", call_id: id, output: text });
const size = (items: unknown[]) => items.reduce<number>((sum, item) => sum + JSON.stringify(item).length, 0);
const randomish = (length: number) => Array.from({ length }, (_, index) => "abcdefghijklmnopqrstuvwxyz0123456789"[(index * 7919) % 36]).join("");

describe("context overflow token parsing", () => {
  test("reads the oMLX, vLLM and Anthropic wording", () => {
    expect(parseContextOverflowTokens("Prompt is too long: 65618 tokens > 65536 maximum context length")).toEqual({ actual: 65618, limit: 65536 });
    expect(parseContextOverflowTokens("prompt is too long: 210,000 tokens > 200,000 maximum")).toEqual({ actual: 210000, limit: 200000 });
  });

  test("reads the OpenAI-compatible and llama.cpp wording", () => {
    expect(parseContextOverflowTokens("This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."))
      .toEqual({ actual: 9000, limit: 8192 });
    expect(parseContextOverflowTokens("request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it"))
      .toEqual({ actual: 9000, limit: 8192 });
  });

  test("ignores text without a definite overflow pair", () => {
    for (const text of [undefined, "", "Provider error 400", "rate limit: 100 tokens > 50 per minute later", "128 tokens > 256 maximum"]) {
      const parsed = parseContextOverflowTokens(text);
      if (parsed) expect(parsed.actual).toBeGreaterThan(parsed.limit);
    }
    expect(parseContextOverflowTokens("128 tokens > 256 maximum")).toBeNull();
    expect(parseContextOverflowTokens("Provider error 400")).toBeNull();
  });

  test("derives a bounded ratio from the reported pair", () => {
    expect(compactionOverflowShrinkRatio("Prompt is too long: 65618 tokens > 65536 maximum context length"))
      .toBeCloseTo((65536 / 65618) * REPORTED_LIMIT_SAFETY, 6);
    expect(compactionOverflowShrinkRatio("Provider error 400")).toBe(DEFAULT_SHRINK_RATIO);
    expect(compactionOverflowShrinkRatio("Prompt is too long: 9000000 tokens > 1000 maximum context length")).toBe(0.05);
  });
});

describe("same-route compaction input shrink", () => {
  test("shortens one oversized tool output and keeps its head and tail", () => {
    const big = "HEAD-MARKER " + randomish(120_000) + " TAIL-MARKER";
    const input = [developer("rules"), user("goal"), call("c1"), output("c1", big), assistant("done"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.5);
    expect(result.changed).toBe(true);
    expect(result.trimmedOutputs).toBe(1);
    expect(result.droppedItems).toBe(0);
    expect(result.afterChars).toBeLessThanOrEqual(result.targetChars + 200);
    const text = JSON.stringify(result.input);
    expect(text).toContain("HEAD-MARKER");
    expect(text).toContain("TAIL-MARKER");
    expect(text).toContain("characters omitted by OpenCodeX");
    expect(result.input.at(-1)).toEqual({ type: "compaction_trigger" });
    expect(JSON.stringify(input)).not.toContain("characters omitted");
  });

  // The first length puts the head cut inside a pair, the second the tail cut.
  test.each([20_002, 20_004])("never splits a surrogate pair at a trim boundary and reports the real omitted count (%d)", length => {
    const original = "😀".repeat(length);
    const input = [user("goal"), fnCall("c1"), fnOutput("c1", original), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.5);
    expect(result.trimmedOutputs).toBe(1);
    const trimmed = (result.input.find((item): item is { output: string } => (item as { type?: string }).type === "function_call_output"))!.output;
    expect(trimmed.isWellFormed()).toBe(true);
    const marker = /\n\[\.\.\. (\d+) characters omitted .*\]\n/.exec(trimmed);
    expect(marker).not.toBeNull();
    const kept = trimmed.slice(0, marker!.index) + trimmed.slice(marker!.index + marker![0].length);
    expect(Number(marker![1])).toBe(original.length - kept.length);
    expect(result.omittedChars).toBe(Number(marker![1]));
  });

  test("shares one cap across outputs instead of erasing only the largest", () => {
    const input = [user("goal"), fnCall("a"), fnOutput("a", randomish(60_000)), fnCall("b"), fnOutput("b", randomish(30_000)), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.4);
    const outputs = result.input.filter((item): item is { output: string } => (item as { type?: string }).type === "function_call_output");
    expect(outputs).toHaveLength(2);
    const lengths = outputs.map(item => item.output.length);
    expect(Math.abs(lengths[0]! - lengths[1]!)).toBeLessThan(400);
  });

  test("drops the oldest droppable items with their pairs once trimming bottoms out", () => {
    const input: unknown[] = [developer("rules"), user("first goal")];
    for (let index = 0; index < 40; index += 1) input.push(assistant("note " + index + " " + randomish(1_500)), fnCall("c" + index), fnOutput("c" + index, randomish(MIN_TOOL_OUTPUT_CHARS)));
    input.push(user("latest goal"), { type: "compaction", encrypted_content: "ocx1:" + Buffer.from("earlier summary").toString("base64") }, { type: "compaction_trigger" });
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    expect(result.droppedItems).toBeGreaterThan(0);
    expect(size(result.input)).toBeLessThanOrEqual(result.targetChars);
    const kept = result.input as Array<{ type?: string; role?: string; call_id?: string }>;
    expect(kept.filter(item => item.role === "user" || item.role === "developer")).toHaveLength(3);
    expect(kept.some(item => item.type === "compaction")).toBe(true);
    expect(kept.at(-1)).toEqual({ type: "compaction_trigger" });
    // No orphan: every kept output has its call and every kept call has its output.
    const calls = new Set(kept.filter(item => item.type === "function_call").map(item => item.call_id));
    const outputs = new Set(kept.filter(item => item.type === "function_call_output").map(item => item.call_id));
    expect([...calls].sort()).toEqual([...outputs].sort());
    // The oldest pairs left first, so the newest pair is still there.
    expect(calls.has("c39")).toBe(true);
    expect(calls.has("c0")).toBe(false);
  });

  test("reports no change when only protected items remain", () => {
    const input = [developer(randomish(50_000)), user(randomish(50_000)), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.2);
    expect(result.changed).toBe(false);
    expect(result.input).toEqual(input);
  });

  test("never rewrites unknown item types", () => {
    const opaque = { type: "future_item", payload: randomish(40_000) };
    const result = shrinkCompactionInputForOverflow([user("goal"), opaque, { type: "compaction_trigger" }], 0.2);
    expect(result.changed).toBe(false);
    expect(result.input[1]).toBe(opaque);
  });

  test.each([0.5, 0.05, 0.0001, Number.NaN, Number.POSITIVE_INFINITY])("an input of only protected items stays whole and unmutated at ratio %p", ratio => {
    const input = [
      { type: "message", role: "system", content: [{ type: "input_text", text: randomish(30_000) }] },
      developer(randomish(30_000)),
      { type: "function_call_output", id: "seed_1", name: "spawn_agent", namespace: "multi_agent", output: randomish(30_000) },
      { type: "compaction", encrypted_content: "ocx1:" + randomish(30_000) },
      { type: "future_item", payload: randomish(30_000) },
      { type: "configuration_update", settings: { effort: "high" } },
      user(randomish(30_000)),
      { type: "compaction_trigger" },
    ];
    const snapshot = structuredClone(input);
    const result = shrinkCompactionInputForOverflow(input, ratio);
    expect(result.changed).toBe(false);
    expect(result.trimmedOutputs).toBe(0);
    expect(result.droppedItems).toBe(0);
    expect(result.omittedChars).toBe(0);
    expect(result.afterChars).toBe(result.beforeChars);
    expect(result.input).toHaveLength(input.length);
    result.input.forEach((item, index) => expect(item).toBe(input[index]));
    expect(input).toEqual(snapshot);
  });

  test("the notice names what was cut", () => {
    const result = shrinkCompactionInputForOverflow([user("goal"), call("c"), output("c", randomish(80_000)), { type: "compaction_trigger" }], 0.5);
    expect(compactionOverflowShrinkNotice(result)).toContain("1 oversized tool output(s) were shortened");
  });

  test("keeps a call-less external task input seed whole while trimming real tool outputs", () => {
    const seed = { type: "function_call_output", id: "seed_1", name: "spawn_agent", namespace: "multi_agent", output: randomish(60_000) };
    const input = [seed, user("goal"), fnCall("a"), fnOutput("a", randomish(60_000)), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.2);
    expect(result.changed).toBe(true);
    expect(result.input[0]).toBe(seed);
  });

  test("drops paired history from a long tool log and keeps every pair whole", () => {
    const input: unknown[] = [user("goal")];
    for (let index = 0; index < 10_000; index += 1) input.push(fnCall("c" + index), fnOutput("c" + index, "ok " + index));
    input.push(user("latest"), { type: "compaction_trigger" });
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    const kept = result.input as Array<{ type?: string; call_id?: string }>;
    const calls = kept.filter(item => item.type === "function_call").map(item => item.call_id).sort();
    const outputs = kept.filter(item => item.type === "function_call_output").map(item => item.call_id).sort();
    expect(result.droppedItems).toBeGreaterThan(0);
    expect(calls).toEqual(outputs);
    expect(calls).toContain("c9999");
    expect(calls).not.toContain("c0");
  });

  test("budgets one marker per trimmed part, so a two-part output keeps its pair instead of being dropped", () => {
    const parts = [{ type: "input_text", text: "PART-A-HEAD " + randomish(10_000) + " PART-A-TAIL" }, { type: "input_text", text: "PART-B-HEAD " + randomish(10_000) + " PART-B-TAIL" }];
    const input = [user("goal"), call("c1"), { type: "custom_tool_call_output", call_id: "c1", output: parts }, { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.5);
    expect(result.droppedItems).toBe(0);
    expect(result.trimmedOutputs).toBe(1);
    expect(result.afterChars).toBeLessThanOrEqual(result.targetChars);
    const text = JSON.stringify(result.input);
    for (const marker of ["PART-A-HEAD", "PART-A-TAIL", "PART-B-HEAD", "PART-B-TAIL"]) expect(text).toContain(marker);
  });

  test("pairs a tool search call that carries its identity as id", () => {
    const searchCall = { type: "tool_search_call", id: "s", arguments: { query: randomish(30_000) } };
    const searchOutput = { type: "tool_search_output", call_id: "s", tools: [] };
    const result = shrinkCompactionInputForOverflow([user("goal"), searchCall, searchOutput, user("latest"), { type: "compaction_trigger" }], 0.3);
    const kept = result.input as Array<{ type?: string }>;
    expect(kept.some(item => item.type === "tool_search_call")).toBe(kept.some(item => item.type === "tool_search_output"));
    expect(result.droppedItems).toBe(2);
  });

  test("drops signed reasoning only together with the tool round it precedes", () => {
    const reasoning = { type: "reasoning", summary: [], encrypted_content: "sig-" + randomish(40_000) };
    const input = [user("goal"), reasoning, fnCall("r1"), fnOutput("r1", "done"), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    const kept = result.input as Array<{ type?: string }>;
    const keptReasoning = kept.some(item => item.type === "reasoning");
    expect(keptReasoning).toBe(false);
    expect(kept.some(item => item.type === "function_call")).toBe(keptReasoning);
    expect(kept.some(item => item.type === "function_call_output")).toBe(keptReasoning);
    expect(result.droppedItems).toBe(3);
  });

  test("keeps one model response together and leaves the next response for later", () => {
    const round = (id: string) => [
      { type: "reasoning", summary: [], encrypted_content: "sig-" + id + randomish(6_000) },
      assistant("note " + id + " " + randomish(6_000)), fnCall(id), fnOutput(id, "ok " + id),
    ];
    const input = [user("goal"), ...round("a"), ...round("b"), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.6);
    const kept = JSON.stringify(result.input);
    expect(result.droppedItems).toBe(4);
    expect(kept).not.toContain("sig-a");
    expect(kept).not.toContain("note a");
    expect(kept).toContain("sig-b");
    expect(kept).toContain("note b");
  });

  test("leaves locally retained reasoning in place and out of the budget", () => {
    const reasoning = { type: "reasoning", summary: [{ type: "summary_text", text: "LOCAL-REASONING " + randomish(30_000) }] };
    const frame = applyReasoningRetention([{ type: "reasoning", summary: [{ type: "summary_text", text: "EARLIER-FRAME " + randomish(10_000) }] }],
      { archiveDir: "/nonexistent-archive-dir" }).retainedReasoning![0]!;
    const sent = [user("goal"), assistant("draft " + randomish(20_000)), user("latest"), { type: "compaction_trigger" }];
    const input = [frame, sent[0], reasoning, sent[1], sent[2], sent[3]];
    expect(JSON.stringify(shrinkCompactionInputForOverflow(input, 0.6).input)).not.toContain("LOCAL-REASONING");
    const result = shrinkCompactionInputForOverflow(input, 0.6, { localOnly: isLocallyRetainedReasoningItem });
    const kept = JSON.stringify(result.input);
    expect(kept).toContain("LOCAL-REASONING");
    expect(kept).toContain("EARLIER-FRAME");
    expect(kept).not.toContain("draft ");
    expect(result.droppedItems).toBe(1);
    expect(result.beforeChars).toBe(size(sent));
    expect(result.afterChars).toBe(size([sent[0], sent[2], sent[3]]));
  });

  test("reports no change when only locally retained reasoning could leave", () => {
    const reasoning = { type: "reasoning", summary: [{ type: "summary_text", text: randomish(40_000) }] };
    const input = [user("goal"), reasoning, user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3, { localOnly: isLocallyRetainedReasoningItem });
    expect(result.changed).toBe(false);
    expect(result.input).toEqual(input);
  });

  test("reasoning never counts toward the budget, so a reasoning-heavy round keeps its trimmed tool pair", () => {
    const reasoning = { type: "reasoning", summary: [{ type: "summary_text", text: "THINKING " + randomish(100_000) }] };
    const input = [user("goal"), reasoning, fnCall("r1"), fnOutput("r1", "LOG " + randomish(40_000)), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.5);
    const kept = JSON.stringify(result.input);
    expect(result.droppedItems).toBe(0);
    expect(result.trimmedOutputs).toBe(1);
    expect(kept).toContain("THINKING ");
    expect(kept).toContain("characters omitted by OpenCodeX");
    expect(result.beforeChars).toBe(size(input.filter(item => item !== reasoning)));
  });

  test("a reasoning-only round never leaves, so nothing changes", () => {
    const reasoning = { type: "reasoning", summary: [], encrypted_content: "native-" + randomish(40_000) };
    const input = [user("goal"), reasoning, user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    expect(result.changed).toBe(false);
    expect(result.input).toEqual(input);
  });

  test("a tool catalog between signed reasoning and its call does not split the round", () => {
    // parseRequest skips additional_tools without ending the turn, so the thinking block still
    // belongs to the tool use that follows it.
    const signed = { type: "reasoning", summary: [], encrypted_content: "sig-" + randomish(2_000) };
    const catalog = { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "exec_command", parameters: {} }] };
    const input = [user("goal"), signed, catalog, fnCall("t1"), fnOutput("t1", "out " + randomish(3_000)), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    const kept = result.input as Array<{ type?: string }>;
    expect(kept.some(item => item.type === "reasoning")).toBe(kept.some(item => item.type === "function_call"));
    expect(kept.some(item => item.type === "additional_tools")).toBe(true);
    expect(result.droppedItems).toBe(3);
  });

  test("a system message between a signed response and its call does not split the round", () => {
    // parseRequest lifts a system message into the system prompt, so the call still joins the
    // assistant turn that carries the thinking block.
    const signed = { type: "reasoning", summary: [], encrypted_content: "sig-" + randomish(2_000) };
    const system = { type: "message", role: "system", content: [{ type: "input_text", text: "Lifted system note." }] };
    const input = [user("goal"), signed, assistant("draft " + randomish(6_000)), system, fnCall("s1"), fnOutput("s1", "out"), user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    const kept = result.input as Array<{ type?: string; role?: string }>;
    expect(kept.some(item => item.type === "reasoning")).toBe(kept.some(item => item.type === "function_call"));
    expect(kept.some(item => item.role === "system")).toBe(true);
    expect(result.droppedItems).toBe(4);
  });

  test("an assistant message without text never leaves on its own", () => {
    for (const content of ["", [], [{ type: "output_text", text: "" }]]) {
      const input = [user("goal"), { type: "message", role: "assistant", content }, user("latest " + randomish(4_000)), { type: "compaction_trigger" }];
      const result = shrinkCompactionInputForOverflow(input, 0.3);
      expect(result.changed).toBe(false);
      expect(result.input).toEqual(input);
    }
    // A refusal still becomes text, so that assistant turn counts and may leave.
    const refusal = [user("goal"), { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no " + randomish(4_000) }] }, user("latest"), { type: "compaction_trigger" }];
    expect(shrinkCompactionInputForOverflow(refusal, 0.3).droppedItems).toBe(1);
  });

  test("the latest final answer stays while an earlier image depends on it for omission", () => {
    // omitEarlierCompactionImages replaces images before the latest final answer with a note, so
    // removing that answer would make the retry send the image the first attempt left out.
    const image = { type: "message", role: "user", content: [{ type: "input_text", text: "chart" }, { type: "input_image", image_url: "data:image/png;base64,IMG" }] };
    const final = { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Total 42. " + randomish(6_000) }] };
    expect(shrinkCompactionInputForOverflow([image, final, user("latest"), { type: "compaction_trigger" }], 0.3).changed).toBe(false);
    expect(shrinkCompactionInputForOverflow([user("goal"), final, user("latest"), { type: "compaction_trigger" }], 0.3).droppedItems).toBe(1);
    // Only the latest final answer marks the boundary, so an older one may still leave.
    const older = { ...final, content: [{ type: "output_text", text: "Earlier answer " + randomish(6_000) }] };
    const result = shrinkCompactionInputForOverflow([image, older, user("more"), final, user("latest"), { type: "compaction_trigger" }], 0.5);
    expect(JSON.stringify(result.input)).not.toContain("Earlier answer");
    expect(JSON.stringify(result.input)).toContain("Total 42.");
  });

  test("an Anthropic progress mirror is weightless like the reasoning it copies", () => {
    const [carrier, mirror] = anthropicProgressItems("PROGRESS-NOTE " + randomish(6_000), "sig-progress");
    const input = [user("goal"), carrier, mirror, user("latest"), { type: "compaction_trigger" }];
    const result = shrinkCompactionInputForOverflow(input, 0.3);
    expect(result.changed).toBe(false);
    expect(result.input).toEqual(input);
    expect(result.beforeChars).toBe(size([input[0], input[3], input[4]]));
  });
});
