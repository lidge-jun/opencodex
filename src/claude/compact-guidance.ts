/**
 * Opt-in length guidance for Claude Code's `/compact` on translated routes (#9691).
 *
 * Claude Code asks the model for a nine-section handoff summary in the last user message of a
 * compact request. Routed to a non-Claude model that request carries no length target, and a
 * long session can produce a summary that takes many minutes to generate. With
 * `claudeCode.compactGuidance: true` a translated compact request gets one short paragraph that
 * asks for a concise summary and defers to any length or detail the user gave with
 * `/compact <instructions>`. Nothing is truncated, and native Anthropic passthrough never sees it.
 *
 * Recognition is structural: the whole final user text must open with Claude Code's text-only
 * compact preamble, list all nine numbered summary sections in order, and close with its tool
 * reminder. A prompt that only quotes part of the template is left alone. A verbatim copy of the
 * complete template sent as the final user message cannot be told apart from a real compact and
 * is treated as one.
 */

import type { OcxClaudeCodeConfig } from "../types";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);

const COMPACT_OPENING = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
const COMPACT_SECTIONS_INTRO = "Your summary should include the following sections:";
const COMPACT_SECTION_HEADINGS = [
  "1. Primary Request and Intent:",
  "2. Key Technical Concepts:",
  "3. Files and Code Sections:",
  "4. Errors and fixes:",
  "5. Problem Solving:",
  "6. All user messages:",
  "7. Pending Tasks:",
  "8. Current Work:",
  "9. Optional Next Step:",
] as const;
const COMPACT_CLOSING = "REMINDER: Do NOT call any tools.";
const USER_INSTRUCTIONS_LABEL = "\nAdditional Instructions:";

/** The paragraph added to a recognized compact prompt; fixed text with no conversation content. */
export const CLAUDE_COMPACT_GUIDANCE = "Summary length: keep the whole summary concise, about 3,000 to 5,000 tokens."
  + " Use short bullet points. Keep file paths, identifiers, commands, error messages and the user's explicit"
  + " instructions exact, but summarize long tool output and code instead of copying it, and leave out"
  + " superseded attempts. Never drop pending tasks, the current work or the next step to save space."
  + " If other instructions in this request ask for a different length or level of detail, follow them instead.";

/** Where the guidance goes in a recognized compact prompt, or undefined when the text is not one. */
function guidanceInsertAt(text: string): number | undefined {
  if (!text.trimStart().startsWith(COMPACT_OPENING)) return undefined;
  const closing = text.lastIndexOf(`\n${COMPACT_CLOSING}`);
  // The reminder is the final line (it continues on that line); any later line means extra text.
  if (closing < 0 || text.slice(closing + 1).trimEnd().includes("\n")) return undefined;
  const intro = text.indexOf(COMPACT_SECTIONS_INTRO);
  if (intro < 0 || intro > closing) return undefined;
  let cursor = intro;
  for (const heading of COMPACT_SECTION_HEADINGS) {
    cursor = text.indexOf(`\n${heading}`, cursor);
    if (cursor < 0 || cursor > closing) return undefined;
  }
  // The user's own /compact instructions stay after the guidance so they have the last word.
  const user = text.lastIndexOf(USER_INSTRUCTIONS_LABEL, closing);
  const labelEnd = user + USER_INSTRUCTIONS_LABEL.length;
  const labelLine = user > cursor && /^[ \t]*\r?\n/.test(text.slice(labelEnd, closing + 1));
  return labelLine ? user + 1 : closing + 1;
}

/** True when `text` is a complete Claude Code compact prompt. */
export function isClaudeCodeCompactPrompt(text: string): boolean {
  return guidanceInsertAt(text) !== undefined;
}

function withGuidance(text: string): string | undefined {
  const at = guidanceInsertAt(text);
  if (at === undefined) return undefined;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return `${text.slice(0, at)}${CLAUDE_COMPACT_GUIDANCE}${eol}${eol}${text.slice(at)}`;
}

/**
 * A copy of a Messages body whose final user message is a Claude Code compact prompt, with the
 * length guidance added to that prompt; undefined when the body is not a compact request. The
 * prompt must be the message's string content or its last content block; the caller's body and
 * its message objects are never modified.
 */
export function withClaudeCompactGuidance(body: Rec): Rec | undefined {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const last = messages[messages.length - 1];
  if (!isRec(last) || last.role !== "user") return undefined;
  let content: unknown;
  if (typeof last.content === "string") {
    content = withGuidance(last.content);
  } else if (Array.isArray(last.content) && last.content.length > 0) {
    const block = last.content[last.content.length - 1];
    const text = isRec(block) && block.type === "text" && typeof block.text === "string" ? withGuidance(block.text) : undefined;
    if (text !== undefined) content = [...last.content.slice(0, -1), { ...block, text }];
  }
  if (content === undefined) return undefined;
  return { ...body, messages: [...messages.slice(0, -1), { ...last, content }] };
}

/**
 * The messages a translated route converts: the caller's own, or a copy with the compact guidance
 * when `claudeCode.compactGuidance` is literally true. Shared by the bridge and the direct decoder.
 */
export function claudeTranslatedMessages(raw: Rec & { messages: unknown[] }, cc: OcxClaudeCodeConfig | undefined): unknown[] {
  if (cc?.compactGuidance !== true) return raw.messages;
  const guided = withClaudeCompactGuidance(raw)?.messages;
  return Array.isArray(guided) ? guided : raw.messages;
}

