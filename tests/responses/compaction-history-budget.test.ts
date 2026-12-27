import { describe, expect, test } from "bun:test";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses/passthrough";
import { budgetCompactionHistory, HISTORY_BUDGET_NOTICE } from "../../src/responses/compaction-history-budget";
import { frameCompactionHistory } from "../../src/responses/compaction-history-framing";
import { COMPACT_PROMPT, SUMMARY_PREFIX, encodeCompactionSummary } from "../../src/responses/compaction";
import { parseRequest } from "../../src/responses/parser";
import { estimateTokens } from "../../src/lib/token-estimate";
import type { OcxProviderConfig } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const checkpoint = user(`${SUMMARY_PREFIX}\nPrior work is complete; keep the authorized pending task.`);
const pending = user("Continue the authorized task; preserve zebra_42. Do not deploy.");
const current = user("Only verify the fix.");
const old = () => Array.from({ length: 180 }, (_, index) => user(`old_${index} ` + "Earlier synthetic work. 中文🦓 ".repeat(80)));
const gateway: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://gw.example.invalid/v1", authMode: "key", apiKey: "synthetic-key" };

function frozen<T>(value: T): T {
  if (value && typeof value === "object") { Object.freeze(value); for (const child of Object.values(value)) frozen(child); }
  return value;
}

function wire(provider: OcxProviderConfig, input: unknown[], budget?: number, compact = false) {
  const body = frozen({ model: "m", input, stream: false });
  const parsed = parseRequest(body);
  parsed._compactionHistoryMaxTokens = budget;
  if (compact) parsed._compactionRequest = true;
  const request = withTestTranslatorBudget(createResponsesPassthroughAdapter(provider)).buildRequest(parsed, { headers: new Headers() });
  return { body, parsed, sent: JSON.parse(request.body) as { input: unknown[] } };
}

describe("outbound retained-history budget", () => {
  test("181 old user items: newest-first budget preserves task, checkpoint, new input and canonical bytes", () => {
    const body = frozen(frameCompactionHistory({ instructions: "rules", input: [...old(), pending, checkpoint, current] }));
    const before = JSON.stringify(body);
    const result = budgetCompactionHistory(body, 2000);
    expect(JSON.stringify(body)).toBe(before);
    expect(result.input.length).toBeLessThan(10);
    expect(result.input.at(-3)).toBe(body.input.at(-3));
    expect(result.input.at(-2)).toBe(checkpoint);
    expect(result.input.at(-1)).toBe(current);
    expect(result.instructions).toBe(body.instructions);
    const historical = result.input.slice(0, -3);
    expect(historical.reduce((sum, item) => sum + estimateTokens(JSON.stringify(item)), 0)).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(result)).not.toContain("old_0 " );
    expect(JSON.stringify(result)).toContain("old_179 " );
    expect(JSON.stringify(result)).toContain("zebra_42");
    expect(JSON.stringify(result).split(HISTORY_BUDGET_NOTICE)).toHaveLength(2);
    expect(budgetCompactionHistory(result, 2000)).toBe(result);
  });

  test("protected items are not a hard total-input cap, including Unicode and multipart metadata", () => {
    const task = { ...user("current 🦓 中文 ".repeat(3000)), id: "msg_task" };
    const image = { role: "user", content: [{ type: "input_image", image_url: "https://example.invalid/image" }] };
    const rules = user("# AGENTS.md instructions\nDo not deploy.");
    const tool = { type: "function_call_output", call_id: "call_1", output: "tool 🦓" };
    const body = frozen({ input: [...old(), rules, image, tool, task, checkpoint, current] });
    const result = budgetCompactionHistory(body, 256);
    for (const item of [rules, image, tool, task, checkpoint, current]) expect(result.input).toContain(item);
    expect(estimateTokens(JSON.stringify(result))).toBeGreaterThan(256);
    expect(JSON.stringify(result)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  test("no checkpoint, no opt-in, under budget, unknown/opaque checkpoints and unresolved state are untouched", () => {
    const body = { input: [user("a"), pending, checkpoint, current] };
    expect(budgetCompactionHistory(body, 2000)).toBe(body);
    for (const max of [undefined, NaN, 0, 255, 256.5]) expect(budgetCompactionHistory(body, max)).toBe(body);
    const noCheckpoint = { input: [...old(), pending] };
    expect(budgetCompactionHistory(noCheckpoint, 256)).toBe(noCheckpoint);
    const opaque = { input: [...old(), { type: "compaction", encrypted_content: "opaque-native" }] };
    expect(budgetCompactionHistory(opaque, 256)).toBe(opaque);
    const unresolved = { ...body, previous_response_id: "resp_unknown" };
    expect(budgetCompactionHistory(unresolved, 256)).toBe(unresolved);
  });

  test("latest readable checkpoint bounds history; portable checkpoints work without mutating their envelope", () => {
    const portable = { type: "compaction", encrypted_content: encodeCompactionSummary("Portable handoff.") };
    const afterFirst = user("Work done after the first checkpoint.");
    const body = frozen({ input: [...old(), pending, checkpoint, afterFirst, portable, current] });
    const result = budgetCompactionHistory(body, 256);
    expect(result.input).toContain(checkpoint);
    expect(result.input).toContain(afterFirst);
    expect(result.input.at(-2)).toBe(portable);
    expect(result.input.at(-1)).toBe(current);
  });

  test("real adapter: generation and remote/local summarization use bounded views; raw replay is unchanged", () => {
    for (const suffix of [[], [{ type: "compaction_trigger" }], [user(COMPACT_PROMPT)]]) {
      const input = [...old(), pending, checkpoint, current, ...suffix];
      const compact = suffix.some(item => "type" in item && item.type === "compaction_trigger");
      const result = wire(gateway, input, 2000, compact);
      expect(JSON.stringify(result.sent)).toContain(HISTORY_BUDGET_NOTICE);
      expect(JSON.stringify(result.sent)).not.toContain("old_0 " );
      expect(JSON.stringify(result.sent)).toContain("zebra_42");
      expect(result.parsed._rawBody).toBe(result.body);
      expect(result.body.input).toHaveLength(input.length);
      expect(JSON.stringify(result.body)).not.toContain(HISTORY_BUDGET_NOTICE);
    }
  });

  test("default and OpenAI-operated wires are unaffected even by an inherited private budget", () => {
    const input = [...old(), pending, checkpoint, current];
    expect(JSON.stringify(wire(gateway, input).sent)).not.toContain(HISTORY_BUDGET_NOTICE);
    const native = { ...gateway, baseUrl: "https://api.openai.com/v1" };
    expect(wire(native, input, 256).sent).toEqual(wire(native, input).sent);
    expect(JSON.stringify(wire(native, input, 256).sent)).toContain("old_0 " );
  });

  test("orphan output repair cannot become the protected request or a removable history candidate", () => {
    const task = user("Preserve the original pending task zebra_pending. ".repeat(100));
    for (const type of ["function_call_output", "custom_tool_call_output", "shell_call_output", "local_shell_call_output"]) {
      const orphan = { type, call_id: "missing_call", output: "Synthetic orphan output zebra_output. ".repeat(100) };
      for (const capability of [{ statelessResponses: true }, { requiresPairedResponsesToolResults: true }]) {
        for (const suffix of [[], [{ type: "compaction_trigger" }], [user(COMPACT_PROMPT)]]) {
          const input = [...old().slice(0, 3), task, orphan, checkpoint, current, ...suffix];
          const compact = suffix.some(item => "type" in item && item.type === "compaction_trigger");
          const result = wire({ ...gateway, ...capability }, input, 256, compact);
          expect(JSON.stringify(result.sent)).toContain("zebra_pending");
          expect(JSON.stringify(result.sent)).toContain("zebra_output");
          expect(JSON.stringify(result.sent)).not.toContain("old_0 ");
          expect(result.body.input).toEqual(input);
        }
      }
    }
  });
});
