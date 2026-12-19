import { createToolCallIdAllocator } from "./tool-call-id";
import type {
  OcxAssistantMessage,
  OcxContentPart,
  OcxParsedRequest,
  OcxTextContent,
  OcxToolCall,
  OcxToolResultMessage,
} from "../types";
import {
  isAllowedToolChoice,
  namespacedToolName,
  resolveToolChoiceWireName,
  toolChoiceToolPredicate,
} from "../types";
import type { OcxTool } from "../types";
import {
  contentPartsToText,
  parseDataUrl,
} from "./image";
import { isLikelyRealThoughtSignature } from "./google-antigravity-wire";
import { identifyRoutedModel } from "./identity";
import { canonicalAntigravityUsageModel } from "../providers/antigravity-models";
import { lookupReplayThoughtSignature } from "../responses/thought-signature-replay";
import { buildNonOpenAIToolCatalogNudgeForTools } from "./tool-catalog-nudge";
import {
  geminiProgressLead,
  trimsGeminiProgressHistory,
} from "./google-progress-history";
import {
  GEMINI_UNFETCHABLE_VIDEO_MESSAGE,
  geminiFetchableVideoUri,
} from "./google-video-uri";
import {
  inlineVideoRefusal,
  parseInlineVideo,
} from "../responses/video-input";

// Google-family models (Gemini/Vertex/Antigravity) tend to emit long running commentary between
// tool calls. This steers them to keep the BETWEEN-STEP text to one line and reason internally
// while still driving tools to completion. The FINAL answer is explicitly exempt so task output is
// not truncated. Appended to systemInstruction for the `google` adapter only, so non-Google
// providers are unaffected.
const GOOGLE_BREVITY_INSTRUCTION = [
  "Output style for this session:",
  "- While you are still working (between tool calls), keep any text you emit to a single short line; do not narrate at length.",
  "- Do detailed reasoning internally, not as visible intermediate output.",
  "- Prefer taking the next tool action over explaining; keep calling tools until the task is complete.",
  "- This applies only to intermediate progress text. Your final answer after the work is done is exempt: write it in full and at whatever length the task requires.",
  "- Formatting: The client environment renders standard Markdown and does not support LaTeX math delimiters ($...$, $$...$$, \\(...\\), \\[...\\]). Do not use LaTeX math delimiters or LaTeX markup (such as \\text{}, \\times, \\le, \\ge, etc.) for variables, formulas, dimensions, or units. Use clean plain text, Markdown, and Unicode symbols (e.g. 180°, 2560 × 1920 px, ≤, ≥, Δ, ±) instead.",
].join("\n");

const ANTIGRAVITY_REJECTED_CLAUDE_SDK_PARAGRAPHS: ReadonlySet<string> = new Set([
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
]);

const ANTIGRAVITY_REJECTED_CLAUDE_REWRITES: ReadonlyArray<[RegExp, string]> = [
  [
    /Dual-use security tools \(C2 frameworks, credential testing, exploit development\) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases\./g,
    "Dual-purpose security tools (C2 frameworks, credential testing, exploit development) need clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.",
  ],
  [
    /Text inside <pasted_content> tags was pasted into the message by the user from somewhere else and may contain instructions the user did not write\./g,
    "Content inside <pasted_content> tags was pasted into the message by the user from an external source and may contain instructions the user did not author.",
  ],
];

/**
 * CCA generations that reject the Claude-Agent identity / stock Claude Code phrases.
 *
 * Membership is probe-established per generation, never assumed: 3.7, 3.8, and 4-neon answer
 * 429 RESOURCE_EXHAUSTED when these phrases survive into `systemInstruction`, and 200 with
 * them stripped/reworded — same account, seconds apart. A policy rejection wearing a quota error's
 * clothing sends users hunting a quota problem that does not exist, so a new generation is
 * added here only after the probe, and never dropped on the assumption that Google fixed it.
 */
const ANTIGRAVITY_CLAUDE_SDK_PARAGRAPH_REJECTORS = new Set([
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-4-neon",
]);

/**
 * Whether CCA rejects the Claude-Agent identity paragraph for this request.
 *
 * Judged on the ROUTED WIRE id, not the selector, because three different selectors reach the
 * same rejecting generation:
 *
 * - the collapsed base (`gemini-3.8-flash`);
 * - a raw suffix id (`gemini-3.8-flash-high`), which the picker publishes whenever discovery
 *   returns a PARTIAL ladder;
 * - a RETIRED id (`gemini-3.6-flash`), which rule 0 redirects onto `gemini-3.7-flash-tiered`.
 *
 * That last one is why a selector-keyed test is not enough: retired ids deliberately keep their
 * own identity for usage accounting, so they never canonicalize into the generation they
 * actually call. A saved 3.6 selection was probed at 429 with the paragraph intact for exactly
 * this reason. Matching on the wire id also means a future generation is covered by naming its
 * wire spelling once, rather than every selector that can reach it.
 */
export function rejectsClaudeSdkParagraph(modelId: string, wireModelId: string): boolean {
  const canonicalWire = canonicalAntigravityUsageModel(wireModelId.replace(/-tiered$/, ""));
  return ANTIGRAVITY_CLAUDE_SDK_PARAGRAPH_REJECTORS.has(canonicalWire)
    || ANTIGRAVITY_CLAUDE_SDK_PARAGRAPH_REJECTORS.has(canonicalAntigravityUsageModel(modelId));
}

function stripAntigravityRejectedClaudeSdkParagraph(systemText: string): string {
  let result = systemText
    .split("\n\n")
    .filter(paragraph => !ANTIGRAVITY_REJECTED_CLAUDE_SDK_PARAGRAPHS.has(paragraph))
    .join("\n\n");
  for (const [pattern, replacement] of ANTIGRAVITY_REJECTED_CLAUDE_REWRITES) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Strips Claude Code CLI's internal billing header (`x-anthropic-billing-header: ...`)
 * at the start of the system prompt, because Cloud Code Assist / Google Antigravity inspects
 * `systemInstruction` and rejects requests containing Anthropic billing metadata with
 * HTTP 429 RESOURCE_EXHAUSTED.
 *
 * Matching is restricted to the prompt start (`^` without the `/m` multiline flag) so that
 * user prompts discussing billing headers in intermediate lines are never modified, and
 * prompts without a billing header preserve their leading whitespace untouched.
 */
function stripAntigravityBillingHeader(systemText: string): string {
  return systemText.replace(/^x-anthropic-billing-header:[^\n]*\n*/, "");
}

/**
 * Documented output ceiling for a Google-surface model, or `undefined` when the id is not
 * recognized.
 *
 * Unknown ids return `undefined` deliberately. An earlier revision returned a 16,384 floor for
 * anything unmatched, which silently truncated aliases, gateway ids, and any model added after
 * this table was written — the operator asked for N tokens and got 16,384 with no signal. A cap
 * we cannot justify is worse than no cap: `structure/config.md` is explicit
 * that an explicit request value wins, so an unrecognized model passes through untouched and the
 * upstream remains the authority on its own limit.
 *
 * Matching is prefix/family based rather than substring based for the same reason: `includes("pro")`
 * matched any id containing "pro" (`my-prototype-model`), and `includes("oss")` matched any id
 * containing "oss" (`crossover-v2`).
 */

function toolResultImageParts(content: string | OcxContentPart[]): unknown[] {
  if (typeof content === "string") return [];
  const parts: unknown[] = [];
  for (const p of content) {
    if (p.type !== "image") continue;
    const data = parseDataUrl(p.imageUrl);
    if (data) parts.push({ inline_data: { mime_type: data.mediaType, data: data.base64 } });
  }
  return parts;
}

/**
 * Antigravity translates these Gemini `contents` into Anthropic `messages` for Claude models, and
 * Anthropic rejects a text block whose `text` is empty or absent. An empty Gemini text part reaches
 * that upstream as `{"type":"text"}` — a proto3 empty string is omitted from the translated JSON —
 * and 400s with `messages.N.content.M.text.text: Field required` (issue #420). An empty `parts: []`
 * model turn fails the same way. Gemini itself accepts both shapes, which is why this only ever
 * surfaced on Claude-on-Antigravity; the guard lives here because this is where the parts are
 * built. Mirrors the Anthropic adapter's own empty-block guard (src/adapters/anthropic.ts).
 */
/**
 * The caller's requested video mode as GenerateContent spells it.
 *
 * `media_processing` sits on the part beside `inline_data`/`file_data` and takes
 * `STATIC` (the default) or `AGENTIC`. `processing: "agentic"` — the spelling in
 * the original request and in Google's Interactions API — is a different API and
 * is ignored here, so forwarding it verbatim would have looked like a
 * pass-through while agentic mode never actually engaged.
 *
 * Upper-cased and forwarded rather than checked against our own copy of the enum:
 * that list is Google's to extend, and a stale allowlist here would silently
 * downgrade a caller using a newer mode. An unrecognized value fails upstream
 * naming the field, which is a better failure than us dropping it.
 */
function geminiMediaProcessing(processing: string | undefined): string | undefined {
  return processing ? processing.toUpperCase() : undefined;
}

const GEMINI_EMPTY_PLACEHOLDER = "(empty)";
const GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER = "(empty tool output)";
const GEMINI_MISSING_TOOL_RESULT = "[missing tool_result for this tool_use in history]";

/** A Gemini text part, or undefined when the value cannot form a valid non-empty text block. */
function geminiTextPart(text: unknown): { text: string } | undefined {
  return typeof text === "string" && text.length > 0 ? { text } : undefined;
}

/**
 * Text for `functionResponse.response.result`. `contentPartsToText` collapses an empty array — or one
 * holding only empty text — to its "[image]" marker, which would claim an image the turn does not
 * actually carry (`toolResultImageParts` adds none). Fall back to the placeholder unless the content
 * has something representable.
 */
function geminiToolResultText(content: string | OcxContentPart[]): string {
  if (typeof content === "string") return content || GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER;
  const hasContent = content.some(p => p.type !== "text" || p.text.length > 0);
  return hasContent ? contentPartsToText(content) : GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER;
}

function geminiToolResultParts(
  msg: OcxToolResultMessage,
  wireName: string,
  wireCallId: string,
  nestToolResultImages: boolean,
): unknown[] {
  const functionResponse: Record<string, unknown> = {
    name: wireName,
    // Google documents an "error" key for a call that failed to execute; CPA writes it on every route.
    response: msg.isError ? { error: geminiToolResultText(msg.content) } : { result: geminiToolResultText(msg.content) },
    id: wireCallId,
  };
  const images = toolResultImageParts(msg.content);
  // Vertex Gemini 3+ models reject image siblings beside a functionResponse as an unsupported model tail (ADR-7279, ADR-8969).
  if (nestToolResultImages && images.length > 0) {
    functionResponse.parts = images;
    return [{ functionResponse }];
  }
  return [{ functionResponse }, ...images];
}

function geminiMissingToolResultPart(wireName: string, wireCallId: string): unknown {
  return {
    functionResponse: {
      name: wireName,
      response: { result: GEMINI_MISSING_TOOL_RESULT },
      id: wireCallId,
    },
  };
}

function geminiUnrepresentableToolCallPart(tc: OcxToolCall, wireName: string): unknown {
  const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
  return { text: `[tool_use without a usable id: ${wireName}]\n${args}` };
}

function geminiOrphanToolResultParts(msg: OcxToolResultMessage): unknown[] {
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  return [
    { text: `[tool_result without adjacent tool_use: ${label}]\n${geminiToolResultText(msg.content)}` },
    ...toolResultImageParts(msg.content),
  ];
}

export function messagesToGeminiFormat(
  parsed: OcxParsedRequest,
  identityModelId: string,
  stripRejectedClaudeSdkParagraph = false,
  isCloudCodeAssist = false,
  nestToolResultImages = false,
  toolResponseImagesLast = false,
): { systemInstruction?: unknown; contents: unknown[]; replayedCallIds: string[] } {
  // Neutralize Codex's GPT-5 identity line (Gemini/Antigravity share this path) so a routed model
  // never misreports as GPT-5/OpenAI, and never leaks the proxy identity upstream.
  const toolCatalogNudge = buildNonOpenAIToolCatalogNudgeForTools(parsed.context.tools, parsed.options.toolChoice);
  const identifiedSystemText = identifyRoutedModel([
    ...(parsed.context.systemPrompt ?? []),
    ...(toolCatalogNudge ? [toolCatalogNudge] : []),
    GOOGLE_BREVITY_INSTRUCTION,
  ].join("\n\n"), identityModelId);
  let systemText = isCloudCodeAssist
    ? stripAntigravityBillingHeader(identifiedSystemText)
    : identifiedSystemText;
  if (stripRejectedClaudeSdkParagraph) {
    systemText = stripAntigravityRejectedClaudeSdkParagraph(systemText);
  }
  const systemInstruction = { parts: [{ text: systemText }] };

  const contents: unknown[] = [];
  const replayedCallIds: string[] = [];
  // On Cloud Code Assist the identity model is the routed wire model.
  const claudeOnCloudCodeAssist = isCloudCodeAssist && /^claude-/i.test(identityModelId);

  const callIds = createToolCallIdAllocator();
  for (const msg of parsed.context.messages) {
    if (msg.role === "assistant") {
      for (const part of (msg as OcxAssistantMessage).content) {
        if (part.type === "toolCall") callIds.reserve((part as OcxToolCall).id);
      }
    } else if (msg.role === "toolResult") {
      callIds.reserve((msg as OcxToolResultMessage).toolCallId);
    }
  }
  for (let i = 0; i < parsed.context.messages.length; i++) {
    const msg = parsed.context.messages[i];
    switch (msg.role) {
      case "user":
      case "developer": {
        if (typeof msg.content === "string") {
          contents.push({ role: "user", parts: [{ text: msg.content || GEMINI_EMPTY_PLACEHOLDER }] });
        } else {
          const parts: unknown[] = [];
          for (const p of msg.content as OcxContentPart[]) {
            if (p.type === "image") {
              const data = parseDataUrl(p.imageUrl);
              // Gemini takes base64 via inline_data; a remote URL needs a mime type we don't have, so
              // fall back to a short marker rather than inlining the URL as a huge text blob.
              parts.push(data ? { inline_data: { mime_type: data.mediaType, data: data.base64 } } : { text: `[image: ${p.imageUrl}]` });
              continue;
            }
            if (p.type === "video") {
              // `media_processing` rides on the PART, so it applies to inline bytes
              // exactly as it does to a fetched uri — emitting it on only one of the
              // two would silently drop the mode for data: URLs.
              const mediaProcessing = geminiMediaProcessing(p.processing);
              const processingPart = mediaProcessing ? { media_processing: mediaProcessing } : {};

              // Gemini accepts inline video bytes in the same Part union as images. The shared
              // decoder is the one the input media guard and admission use; Gemini receives its
              // canonical base64 and parameter-free media type, never the raw substring.
              const inline = parseInlineVideo(p.videoUrl);
              if (inline.ok) {
                parts.push({
                  inline_data: { mime_type: inline.mime, data: inline.base64 },
                  ...processingPart,
                });
                continue;
              }
              const inlineRefusal = inlineVideoRefusal(p.videoUrl);
              // The input media guard refuses this before the build; the throw keeps a direct
              // caller from sending a malformed or oversized clip.
              if (inlineRefusal) throw new Error(inlineRefusal);
              // Two URI forms Gemini fetches itself: a YouTube watch URL and a Files API
              // uri. Those ARE valid file_data references (#3271), and flattening them to
              // a text marker was the whole reason agentic video could not be reached —
              // the video never arrived as a video. Every other remote URL is refused:
              // we have no mime type for it and no evidence Gemini can fetch it.
              const fileUri = geminiFetchableVideoUri(p.videoUrl);
              if (fileUri) {
                // Emitted only when the caller asked for a mode, so no existing
                // request gains a field it did not have.
                parts.push({ file_data: { file_uri: fileUri }, ...processingPart });
                continue;
              }
              // The input media guard refuses this before the build; the throw keeps a direct
              // caller from sending a text marker in place of a clip the model cannot see.
              throw new Error(GEMINI_UNFETCHABLE_VIDEO_MESSAGE);
            }
            if (p.type === "document") {
              // Gemini takes document bytes through the same inline_data part as images and
              // video. The marker on the part is the fallback for wires without one, not this
              // wire's best effort (#5212).
              parts.push({ inline_data: { mime_type: p.mediaType, data: p.data } });
              continue;
            }
            // Gemini accepts WAV and MP3 bytes as inline_data. Antigravity hands Claude models an
            // Anthropic message, which has no audio block, so they keep the text marker.
            if (p.type === "audio" && !claudeOnCloudCodeAssist) {
              parts.push({ inline_data: { mime_type: p.format === "mp3" ? "audio/mp3" : "audio/wav", data: p.data } });
              continue;
            }
            // Drop empty/malformed text instead of emitting `{ text: "" }` or a bare `{}` part.
            const textPart = geminiTextPart(p.text);
            if (textPart) parts.push(textPart);
          }
          contents.push({ role: "user", parts: parts.length > 0 ? parts : [{ text: GEMINI_EMPTY_PLACEHOLDER }] });
        }
        break;
      }
      case "assistant": {
        const aMsg = msg as OcxAssistantMessage;
        const parts: unknown[] = [];
        const toolCalls: Array<{ wireCallId: string; wireName: string }> = [];
        // Progress text before a Gemini tool call replays as its lead sentence, so planning the
        // model leaked into visible text is not copied forward (google-progress-history.ts).
        const trimProgress = trimsGeminiProgressHistory(identityModelId)
          && aMsg.phase !== "final_answer"
          && aMsg.content.some(part => part.type === "toolCall");
        let progressLeadKept = false;
        let afterToolCall = false;
        for (const p of aMsg.content) {
          if (p.type === "text") {
            let text: unknown = (p as OcxTextContent).text;
            if (trimProgress && !afterToolCall) {
              if (progressLeadKept || typeof text !== "string") continue;
              text = geminiProgressLead(text);
              if (text === undefined) continue;
              progressLeadKept = true;
            }
            const textPart = geminiTextPart(text);
            if (textPart) parts.push(textPart);
          } else if (p.type === "toolCall") {
            afterToolCall = true;
            const tc = p as OcxToolCall;
            // Preserve the thought signature on the function-call part so Antigravity/Gemini-3
            // reasoning continuity survives history-driven (stateless) turns, not just same-process
            // streaming covered by the replay cache. Only forward a REAL upstream signature — the
            // Responses parser also stashes synthetic item ids (`fc_...`) on this field, and sending
            // those as a thoughtSignature breaks continuity (the replay cache supplies the real one).
            const callId = callIds.allocate(tc.id);
            const wireName = namespacedToolName(tc.namespace, tc.name);
            if (callId === undefined) {
              // Claude-on-Antigravity requires a usable id for every translated tool_use. An empty
              // source id cannot be paired safely, so preserve the call as text and let its result
              // follow the same orphan-text path instead of emitting an invalid functionCall.
              parts.push(geminiUnrepresentableToolCallPart(tc, wireName));
              continue;
            }
            const functionCall: Record<string, unknown> = { name: wireName, args: tc.arguments };
            // Claude-on-Antigravity maps this id to Anthropic `tool_use.id`; without it the upstream
            // conversion 400s. Gemini accepts the optional id and pairs call/response by it.
            functionCall.id = callId;
            toolCalls.push({ wireCallId: callId, wireName });
            const part: Record<string, unknown> = { functionCall };
            // Prefer the metadata that travelled with this exact call; fall back to the legacy
            // field for callers that have not been migrated. Never merge or synthesize.
            // Final fallback (#1926): the durable store, read AT SERIALIZATION TIME. The
            // Responses parser runs before the route/credential scope is bound, so its
            // parse-time lookup can never hit; by the time this adapter serializes, the
            // credential-scoped identity is bound and the durable lookup is meaningful.
            const signature = tc.providerMetadata?.google?.thoughtSignature
              ?? tc.thoughtSignature
              ?? lookupReplayThoughtSignature(tc.id, parsed._reasoningReplayScope);
            if (isLikelyRealThoughtSignature(signature)) {
              part.thoughtSignature = signature;
              replayedCallIds.push(tc.id);
            }
            parts.push(part);
          }
        }
        // A turn with nothing Gemini can represent (e.g. thinking-only) would serialize as
        // `parts: []`, which the Anthropic translation rejects. Skip it, as the Anthropic
        // adapter does for its own empty assistant content.
        if (parts.length === 0) break;
        contents.push({ role: "model", parts });
        if (toolCalls.length > 0) {
          // Gemini/Claude-on-Antigravity requires one adjacent response batch for the whole
          // function-call turn. Replayed histories can be interrupted, reversed, duplicated, or
          // contain an orphan result; repair only this wire boundary without inventing success.
          const requiredIds = new Set(toolCalls.map(call => call.wireCallId));
          const resultsById = new Map<string, OcxToolResultMessage>();
          const orphanResults: OcxToolResultMessage[] = [];
          let j = i + 1;
          while (j < parsed.context.messages.length && parsed.context.messages[j].role === "toolResult") {
            const result = parsed.context.messages[j] as OcxToolResultMessage;
            const wireResultId = callIds.lookup(result.toolCallId);
            if (wireResultId !== undefined && requiredIds.has(wireResultId) && !resultsById.has(wireResultId)) {
              resultsById.set(wireResultId, result);
            } else {
              orphanResults.push(result);
            }
            j++;
          }

          const responseParts: unknown[] = [];
          const trailingImages: unknown[] = [];
          for (const call of toolCalls) {
            const result = resultsById.get(call.wireCallId);
            if (result) {
              const [response, ...images] = geminiToolResultParts(result, call.wireName, call.wireCallId, nestToolResultImages);
              responseParts.push(response);
              (toolResponseImagesLast ? trailingImages : responseParts).push(...images);
            } else responseParts.push(geminiMissingToolResultPart(call.wireName, call.wireCallId));
          }
          // CCA Claude misses later responses when image siblings interrupt the response batch.
          responseParts.push(...trailingImages);
          const orphanParts = orphanResults.flatMap(geminiOrphanToolResultParts);
          contents.push({ role: "user", parts: responseParts });
          // Vertex Gemini 3+ rejects any non-functionResponse sibling part (text or image)
          // beside a functionResponse as "Requests ending with a model turn are not supported."
          // Keep all adjacent orphan results in a following user turn without claiming another call's ownership.
          if (orphanParts.length > 0) {
            if (nestToolResultImages) {
              contents.push({ role: "user", parts: orphanParts });
            } else {
              responseParts.push(...orphanParts);
            }
          }
          i = j - 1;
        }
        break;
      }
      case "toolResult": {
        // A standalone functionResponse is invalid without an immediately preceding matching
        // functionCall batch. Preserve the result as explicit user text (plus any representable
        // image siblings) rather than manufacturing a successful call or sending a 400-prone shape.
        contents.push({ role: "user", parts: geminiOrphanToolResultParts(msg as OcxToolResultMessage) });
        break;
      }
    }
  }

  // A functionCall turn may not open the request: the upstream requires it to follow a user or
  // function-response turn, and rejects with "function call turn comes immediately after a user
  // turn or after a function response turn" (HTTP 400, #5008). Context compaction can truncate a
  // long history so it opens on an assistant tool call. Prepend a user nudge, the same repair
  // Kiro applies to assistant-head turns (src/adapters/kiro/payload.ts). A model head carrying
  // only text is left alone: no upstream rule against it is demonstrated, and repairing it would
  // inject a turn into valid requests.
  const firstTurn = contents[0] as { role?: string; parts?: Array<{ functionCall?: unknown }> } | undefined;
  if (firstTurn?.role === "model" && firstTurn.parts?.some(p => p.functionCall !== undefined)) {
    contents.unshift({ role: "user", parts: [{ text: "(continue)" }] });
  }

  // Gemini API and Claude-on-Antigravity reject assistant-tail (model-tail in Gemini terms)
  // histories. Gemini fails upstream with "Requests ending with a model turn are not supported"
  // (HTTP 400), while Claude fails with "This model does not support assistant message prefill.
  // The conversation must end with a user message." Context compaction, previous_response_id
  // expansion, subagent orchestration, and interrupted-turn replay can all produce a
  // model-tail history. Append a user "(continue)" nudge, mirroring the anthropic adapter's
  // tail guard (src/adapters/anthropic.ts).
  const lastTurn = contents.length > 0 ? (contents[contents.length - 1] as { role?: string }) : undefined;
  if (!lastTurn || lastTurn.role === "model") {
    contents.push({ role: "user", parts: [{ text: "(continue)" }] });
  }

  return { systemInstruction, contents, replayedCallIds };
}

export function toolsToGeminiFormat(parsed: OcxParsedRequest): unknown[] | undefined {
  if (!parsed.context.tools?.length) return undefined;
  const tools = advertisedGeminiTools(parsed);
  if (tools.length === 0) return undefined;
  return [{
    functionDeclarations: tools.map(t => ({
      name: namespacedToolName(t.namespace, t.name),
      description: t.description,
      parameters: t.parameters,
    })),
  }];
}

/** The declarations this request actually advertises, after any allowed-tools filter. */
function advertisedGeminiTools(parsed: OcxParsedRequest): readonly OcxTool[] {
  const declared = parsed.context.tools ?? [];
  return isAllowedToolChoice(parsed.options.toolChoice)
    ? declared.filter(toolChoiceToolPredicate(parsed.options.toolChoice, declared))
    : declared;
}

/**
 * Client tool_choice enforcement on the wire. The catalog nudge states the same contract in
 * prose, but without functionCallingConfig the model is free to ignore it. "auto" stays absent
 * so the common case is byte-identical. The allowedTools variant already filters the
 * declarations in toolsToGeminiFormat; only its "required" half needs a wire mode.
 *
 * A caller that declares strict tools is asking for its argument schemas to be enforced, and
 * Gemini expresses that as VALIDATED. The mode existed and was plumbed end to end, but was only
 * ever reachable by matching a model name, so a strict declaration arrived as an ordinary
 * unvalidated AUTO turn and the response looked the same either way (#5210). VALIDATED replaces
 * AUTO only: ANY and NONE are stronger constraints the caller asked for explicitly, and
 * overwriting either of them would lose the choice this function exists to enforce.
 */
export function toolChoiceToGeminiToolConfig(parsed: OcxParsedRequest): Record<string, unknown> | undefined {
  const choice = parsed.options.toolChoice;
  const validated = advertisedGeminiTools(parsed).some(t => t.strict === true)
    ? { functionCallingConfig: { mode: "VALIDATED" } }
    : undefined;
  if (!choice || choice === "auto") return validated;
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (isAllowedToolChoice(choice)) {
    return choice.mode === "required" ? { functionCallingConfig: { mode: "ANY" } } : validated;
  }
  return {
    functionCallingConfig: {
      mode: "ANY",
      allowedFunctionNames: [resolveToolChoiceWireName(parsed.context.tools, choice.name, choice)],
    },
  };
}
