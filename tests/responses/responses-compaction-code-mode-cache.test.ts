import { describe, expect, test } from "bun:test";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../src/adapters/openai-responses";
import { normalizeResponsesCodeMode } from "../../src/adapters/responses-code-mode";
import { CODE_MODE_HOST_CONTRACT_SENTENCE } from "../../src/adapters/exec-tool-result-normalize";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { parseRequest } from "../../src/responses/parser";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createResponsesPassthroughAdapter = (...args: Parameters<typeof createResponsesPassthroughAdapterProduction>) =>
  withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

describe("native compaction keeps the routed code-mode cache prefix", () => {
  const routed = { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "key" as const };
  const native = { ...routed, baseUrl: "https://gateway.example/v1", supportsNativeCompactionTrigger: true };
  const exec = { type: "custom", name: "exec", description: "Run JavaScript in a V8 isolate." };
  const empty = "Script completed\nWall time 0.2 seconds\nOutput:\n";
  const raw = () => ({
    model: "grok-4.6", instructions: "Keep this instruction.",
    tools: [{ type: "namespace", name: "functions", tools: [exec] }],
    input: [
      { type: "custom_tool_call", name: "exec", call_id: "call_probe", input: 'await tools.exec_command({cmd: "printf marker"})' },
      { type: "custom_tool_call_output", call_id: "call_probe", output: empty },
    ],
  });
  const compactionOf = (body: ReturnType<typeof raw>) => ({ ...body, input: [...body.input, { type: "compaction_trigger" }] });

  test("a native compaction trigger keeps the ordinary code-mode prompt prefix", () => {
    const body = {
      ...raw(),
      prompt_cache_key: "code-mode-compaction-fixture",
      reasoning: { effort: "medium" },
      input: [
        { type: "additional_tools", role: "developer", tools: [exec] },
        ...raw().input,
      ],
    };
    const compaction = { ...body, input: [...body.input, { type: "compaction_trigger" }] };
    const adapter = createResponsesPassthroughAdapter(native);
    const ordinary = JSON.parse(adapter.buildRequest(parseRequest(body)).body);
    const compact = JSON.parse(adapter.buildRequest(parseRequest(compaction)).body);

    expect(ordinary.instructions).toContain(CODE_MODE_HOST_CONTRACT_SENTENCE);
    expect(compact.instructions).toBe(ordinary.instructions);
    expect(compact.tools).toEqual(ordinary.tools);
    expect(compact.input).toEqual([...ordinary.input, { type: "compaction_trigger" }]);
    expect(compact.prompt_cache_key).toBe(body.prompt_cache_key);
    expect(compact.reasoning).toEqual(ordinary.reasoning);
  });

  test("a portable override leaves native code-mode guidance out of the summary request", () => {
    const body = compactionOf(raw());
    const parsed = parseRequest(body);
    expect(parsed._compactionRequest).toBe(true);
    parsed._portableCompaction = true;
    expect(normalizeResponsesCodeMode(body, parsed, native)).toBe(body);
  });

  test("a route without native compaction support keeps its compaction body untouched", () => {
    const body = compactionOf(raw());
    const parsed = parseRequest(body);
    expect(parsed._compactionRequest).toBe(true);
    expect(normalizeResponsesCodeMode(body, parsed, routed)).toBe(body);
  });

  test.each([
    ["the canonical forward backend", { adapter: "openai-responses", baseUrl: CODEX_FORWARD_BASE_URL, authMode: "forward" as const }],
    ["the official OpenAI API", { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key" as const, supportsNativeCompactionTrigger: true }],
  ])("%s receives native compaction without code-mode guidance", (_label, provider) => {
    const body = compactionOf(raw());
    const parsed = parseRequest(body);
    expect(parsed._compactionRequest).toBe(true);
    expect(normalizeResponsesCodeMode(body, parsed, provider)).toBe(body);
  });
});
