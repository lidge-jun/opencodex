import { describe, expect, test } from "bun:test";
import { chatCompletionsToResponsesBody } from "../../src/chat/inbound";
import { effortFromOutputConfig } from "../../src/claude/inbound-model-options";
import { responsesRequestSchema } from "../../src/responses/schema";
import {
  extractLatestConfigurationUpdateEffort,
  normalizeConfigurationUpdateEffort,
} from "../../src/server/responses/configuration-update-effort";

function chat(extra: Record<string, unknown>): Record<string, unknown> {
  return { model: "m", messages: [{ role: "user", content: "hi" }], ...extra };
}

function reasoningOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
  return body.reasoning as Record<string, unknown> | undefined;
}

test("Chat thinking toggles survive translation independently of effort", () => {
  for (const enabled of [true, false]) {
    const native = chatCompletionsToResponsesBody(chat({ thinking: { type: enabled ? "enabled" : "disabled" } }));
    expect(reasoningOf(native)).toMatchObject({ enabled });
    expect(reasoningOf(native)?.effort).toBeUndefined();
    const both = chatCompletionsToResponsesBody(chat({ reasoning: { enabled, effort: "low" } }));
    expect(reasoningOf(both)).toMatchObject({ enabled, effort: "low" });
  }
});

describe("F7 explicit reasoning disable survives the Chat boundary", () => {
  test("preserves a flat reasoning_effort of none", () => {
    const body = chatCompletionsToResponsesBody(chat({ reasoning_effort: "none" }));
    expect(reasoningOf(body)?.effort).toBe("none");
  });

  test("preserves the nested reasoning.effort spelling", () => {
    const body = chatCompletionsToResponsesBody(chat({ reasoning: { effort: "none" } }));
    expect(reasoningOf(body)?.effort).toBe("none");
  });

  test("the produced body still validates against responsesRequestSchema", () => {
    const body = chatCompletionsToResponsesBody(chat({ reasoning_effort: "none" }));
    expect(responsesRequestSchema.safeParse(body).success).toBe(true);
  });

  test("every other ladder value is unchanged", () => {
    for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
      expect(reasoningOf(chatCompletionsToResponsesBody(chat({ reasoning_effort: effort })))?.effort).toBe(effort);
    }
  });

  test("an unknown effort is still ignored rather than forwarded", () => {
    for (const invalid of ["Bad Name", "auto", "enabled"]) {
      const body = chatCompletionsToResponsesBody(chat({ reasoning_effort: invalid }));
      expect(reasoningOf(body)?.effort).toBeUndefined();
    }
  });

  test("omitting an effort entirely still produces no effort", () => {
    const body = chatCompletionsToResponsesBody(chat({}));
    expect(reasoningOf(body)?.effort).toBeUndefined();
  });

  test("new reasoning levels survive Chat inbound, Claude output_config, and configuration_update normalization", () => {
    expect(reasoningOf(chatCompletionsToResponsesBody(chat({ reasoning_effort: "future" })))?.effort).toBe("future");
    expect(reasoningOf(chatCompletionsToResponsesBody(chat({ reasoning: { effort: "turbo" } })))?.effort).toBe("turbo");
    expect(reasoningOf(chatCompletionsToResponsesBody(chat({ reasoning_effort: "Bad Name", reasoning: { effort: "future" } })))?.effort).toBe("future");
    expect(effortFromOutputConfig({ effort: "future" })).toBe("future");
    expect(effortFromOutputConfig({ effort: "auto" })).toBeUndefined();
    expect(effortFromOutputConfig({ effort: "Bad Name" })).toBeUndefined();
    expect(normalizeConfigurationUpdateEffort("future")).toBe("future");
    expect(normalizeConfigurationUpdateEffort("  FUTURE ")).toBe("future");
    expect(normalizeConfigurationUpdateEffort("auto")).toBeUndefined();
    expect(extractLatestConfigurationUpdateEffort({
      input: [{ type: "configuration_update", reasoning: { effort: "future" } }],
    })).toBe("future");
  });
});
