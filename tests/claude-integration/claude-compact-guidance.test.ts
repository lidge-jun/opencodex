import { describe, expect, test } from "bun:test";
import {
  CLAUDE_COMPACT_GUIDANCE,
  claudeCompactGuidanceText,
  isClaudeCodeCompactPrompt,
} from "../../src/claude/compact-guidance";
import { anthropicToResponsesTranslation, nativeAnthropicProjection } from "../../src/claude/inbound";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { messagesConversationToIr } from "../../src/protocols/codecs/messages-ir";

/**
 * The structural shape of Claude Code's compact prompt (observed from 2.1.346, 2.1.348 and 2.1.351
 * on the wire): a text-only preamble, the numbered sections, examples, an optional
 * "Additional Instructions:" section carrying `/compact <args>`, and a closing tool reminder.
 * Section bodies are placeholders; only the anchors matter.
 */
function compactPrompt(args?: string): string {
  const sections = [
    "1. Primary Request and Intent:", "2. Key Technical Concepts:", "3. Files and Code Sections:", "4. Errors and fixes:",
    "5. Problem Solving:", "6. All user messages:", "7. Pending Tasks:", "8. Current Work:", "9. Optional Next Step:",
  ].map(heading => `${heading} placeholder.`).join("\n");
  return [
    "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.",
    "",
    "- Do NOT use any tool.",
    "",
    "Your task is a summary.",
    "",
    "Your summary should include the following sections:",
    "",
    sections,
    "",
    "<example>",
    "<summary>",
    "1. Primary Request and Intent:",
    "9. Optional Next Step:",
    "</summary>",
    "</example>",
    "",
    "Record each check that was run.",
    "",
    ...(args === undefined ? [] : ["Additional Instructions:", args, ""]),
    "REMINDER: Do NOT call any tools. Respond with plain text only — a <summary> block.",
  ].join("\n");
}

const MODEL = "openai/gpt-6.3-astra";
const body = (content: unknown) => ({
  model: MODEL,
  max_tokens: 128_000,
  stream: true,
  messages: [
    { role: "user", content: "Fix the flaky test." },
    { role: "assistant", content: [{ type: "text", text: "Fixed it." }] },
    { role: "user", content },
  ],
});
const guided = (source: { messages: unknown[] }) => claudeCompactGuidanceText(source.messages, { compactGuidance: true });

describe("Claude Code compact recognition", () => {
  test("recognizes the plain and argument forms", () => {
    expect(isClaudeCodeCompactPrompt(compactPrompt())).toBe(true);
    expect(isClaudeCodeCompactPrompt(compactPrompt("keep it under 500 words"))).toBe(true);
    expect(isClaudeCodeCompactPrompt(`\n${compactPrompt()}\n`)).toBe(true);
  });

  test("leaves prompts that quote, extend or abridge the template alone", () => {
    const full = compactPrompt();
    expect(isClaudeCodeCompactPrompt(`Review this prompt for me:\n${full}`)).toBe(false);
    expect(isClaudeCodeCompactPrompt(`${full}\n\nAlso, what do you think of it?`)).toBe(false);
    expect(isClaudeCodeCompactPrompt(`${full}\nAlso, what do you think of it?`)).toBe(false);
    expect(isClaudeCodeCompactPrompt(`${full.replaceAll("\n", "\r\n")}\r\nAlso, what do you think of it?`)).toBe(false);
    expect(isClaudeCodeCompactPrompt(full.replace("8. Current Work:", "8. Work:"))).toBe(false);
    expect(isClaudeCodeCompactPrompt(full.replace("2. Key Technical Concepts:", "2. Concepts:"))).toBe(false);
    expect(isClaudeCodeCompactPrompt(full.replace("\n2. Key Technical Concepts: placeholder.", ""))).toBe(false);
    expect(isClaudeCodeCompactPrompt(full.replace("Your summary should include the following sections:", "Sections:"))).toBe(false);
    expect(isClaudeCodeCompactPrompt(full.replace(/\nREMINDER: Do NOT call any tools\.[^\n]*$/, ""))).toBe(false);
    expect(isClaudeCodeCompactPrompt("Please summarize our conversation in under 500 words.")).toBe(false);
  });
});

describe("compact guidance placement", () => {
  test("goes before the closing reminder of a plain compact", () => {
    const text = guided(body(compactPrompt()))!;
    expect(text).toContain(`Record each check that was run.\n\n${CLAUDE_COMPACT_GUIDANCE}\n\nREMINDER: Do NOT call any tools.`);
  });

  test("goes before the user's own /compact instructions, which keep the last word", () => {
    const text = guided(body(compactPrompt("keep it under 500 words")))!;
    expect(text).toContain(`${CLAUDE_COMPACT_GUIDANCE}\n\nAdditional Instructions:\nkeep it under 500 words\n\nREMINDER:`);
    expect(text.indexOf(CLAUDE_COMPACT_GUIDANCE)).toBe(text.lastIndexOf(CLAUDE_COMPACT_GUIDANCE));
    // The paragraph itself defers to any length or detail the user asked for.
    expect(CLAUDE_COMPACT_GUIDANCE).toContain("ask for a different length or level of detail, follow them instead");
  });

  test("keeps the same placement with CRLF line endings", () => {
    const crlf = compactPrompt("keep it under 500 words").replaceAll("\n", "\r\n");
    const text = guided(body(crlf))!;
    expect(text).toContain(`${CLAUDE_COMPACT_GUIDANCE}\r\n\r\nAdditional Instructions:\r\nkeep it under 500 words\r\n`);
    expect(text.indexOf(CLAUDE_COMPACT_GUIDANCE)).toBeLessThan(text.indexOf("keep it under 500 words"));
  });

  test("derives only the final text and leaves all source metadata intact", () => {
    const source = body([
      { type: "text", text: "<system-reminder>context</system-reminder>" },
      { type: "text", text: compactPrompt(), cache_control: { type: "ephemeral" } },
    ]);
    const before = structuredClone(source);
    expect(guided(source)).toContain(CLAUDE_COMPACT_GUIDANCE);
    const cc = { compactGuidance: true };
    for (const output of [anthropicToResponsesTranslation(source, cc).body.input,
      messagesConversationToIr(source, cc, createTranslatorBudget(), MODEL)]) {
      const serialized = JSON.stringify(output);
      expect(serialized).toContain("Fix the flaky test.");
      expect(serialized).toContain("Fixed it.");
      expect(serialized).toContain("<system-reminder>context</system-reminder>");
      expect(serialized).toContain(CLAUDE_COMPACT_GUIDANCE);
    }
    expect(source).toEqual(before);
  });

  test("skips a compact that is not the final user block", () => {
    expect(guided(body([{ type: "text", text: compactPrompt() }, { type: "text", text: "and one more thing" }]))).toBeUndefined();
    const assistantLast = { ...body(compactPrompt()), messages: [...body(compactPrompt()).messages, { role: "assistant", content: "ok" }] };
    expect(guided(assistantLast)).toBeUndefined();
    const earlierCompact = { ...body("next question"), messages: [{ role: "user", content: compactPrompt() }, ...body("next question").messages] };
    expect(guided(earlierCompact)).toBeUndefined();
  });
});

describe("claudeCode.compactGuidance on translated routes", () => {
  for (const lane of ["bridge", "direct"] as const) {
    test(`${lane} applies guidance at the final position without copying either input array`, () => {
      const block = Object.freeze({ type: "text", text: compactPrompt("keep every path") });
      const content = [block, block];
      const source = body(content);
      // Even a shared object must be translated by position, not by identity.
      source.messages[0] = source.messages[2]!;
      for (const array of [content, source.messages]) {
        Object.defineProperty(array, "slice", { value: () => { throw new Error("unexpected input copy"); } });
        Object.freeze(array);
      }
      const cc = { compactGuidance: true };
      const result = JSON.stringify(lane === "bridge"
        ? anthropicToResponsesTranslation(source, cc).body.input
        : messagesConversationToIr(source, cc, createTranslatorBudget(), MODEL));
      expect(result.split("keep every path")).toHaveLength(5);
      expect(result.split(CLAUDE_COMPACT_GUIDANCE)).toHaveLength(2);
      expect(result.indexOf(CLAUDE_COMPACT_GUIDANCE)).toBeGreaterThan(result.lastIndexOf("CRITICAL: Respond"));
      expect(block.text).toBe(compactPrompt("keep every path"));
    });
  }

  const raw = body(compactPrompt());
  const bridgeText = (cc: Parameters<typeof anthropicToResponsesTranslation>[1]) =>
    JSON.stringify(anthropicToResponsesTranslation(structuredClone(raw), cc).body.input);

  test("is off unless literally true", () => {
    for (const cc of [undefined, {}, { compactGuidance: false }, { compactGuidance: "true" as unknown as boolean }]) {
      expect(bridgeText(cc)).not.toContain("Summary length:");
      expect(claudeCompactGuidanceText(raw.messages, cc)).toBeUndefined();
    }
  });

  test("reaches the bridge and the direct decoder, and never the native projection", () => {
    expect(bridgeText({ compactGuidance: true })).toContain("Summary length:");
    const decoded = messagesConversationToIr(structuredClone(raw), { compactGuidance: true }, createTranslatorBudget(), MODEL);
    expect(JSON.stringify(decoded)).toContain("Summary length:");
    expect(JSON.stringify(nativeAnthropicProjection(structuredClone(raw), createTranslatorBudget()))).not.toContain("Summary length:");
  });

  test("leaves an ordinary request untouched even when enabled", () => {
    const ordinary = body("Summarize the conversation so far in five bullets.");
    expect(guided(ordinary)).toBeUndefined();
  });

  test("reaches the final prompt of a long synthetic history on both translated lanes", () => {
    // Issue #9691 reported a 1,937-message synthetic history; keep the same shape offline.
    const history = Array.from({ length: 1_936 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `history-${index} ${"context ".repeat(64)}`,
    }));
    const long = {
      model: MODEL,
      max_tokens: 128_000,
      stream: true,
      messages: [...history, { role: "user", content: compactPrompt("keep the exact migration steps") }],
    };
    const before = structuredClone(long);
    const cc = { compactGuidance: true };
    const outputs = [
      anthropicToResponsesTranslation(long, cc).body.input,
      messagesConversationToIr(long, cc, createTranslatorBudget(), MODEL),
    ];
    expect(long).toEqual(before);
    for (const output of outputs) {
      const serialized = JSON.stringify(output);
      expect(serialized.split(CLAUDE_COMPACT_GUIDANCE)).toHaveLength(2);
      expect(serialized).toContain("history-0 ");
      expect(serialized).toContain("history-1935 ");
      expect(serialized).toContain("keep the exact migration steps");
      expect(serialized.indexOf(CLAUDE_COMPACT_GUIDANCE)).toBeGreaterThan(serialized.lastIndexOf("history-1935 "));
    }
  });
});

