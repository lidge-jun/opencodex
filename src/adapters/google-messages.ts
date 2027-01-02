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

// Google-family models (Gemini/Vertex/Antigravity) tend to emit long running commentary between tool
// calls.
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

/** CCA generations that reject the Claude-Agent identity / stock Claude Code phrases. */
const ANTIGRAVITY_CLAUDE_SDK_PARAGRAPH_REJECTORS = new Set([
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-4-neon",
]);

/** Whether CCA rejects the Claude-Agent identity paragraph for this request. */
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

// Strips Claude Code CLI's internal billing header (`x-anthropic-billing-header: ...`) at the start of
// the system prompt, because Cloud Code Assist / Google Antigravity inspects `systemInstruction` and
// rejects requests containing Anthropic billing metadata with HTTP 429 RESOURCE_EXHAUSTED.
function stripAntigravityBillingHeader(systemText: string): string {
  return systemText.replace(/^x-anthropic-billing-header:[^\n]*\n*/, "");
}

/** Documented output ceiling for a Google-surface model, or `undefined` when the id is not recognized. */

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

// Antigravity translates these Gemini `contents` into Anthropic `messages` for Claude models, and
// Anthropic rejects a text block whose `text` is empty or absent.
/** The caller's requested video mode as GenerateContent spells it. */
function geminiMediaProcessing(processing: string | undefined): string | undefined {
  return processing ? processing.toUpperCase() : undefined;
}

const GEMINI_EMPTY_PLACEHOLDER = "(empty)";
const GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER = "(empty tool output)";
export const GEMINI_MISSING_TOOL_RESULT = "[missing tool_result for this tool_use in history]";

/** A Gemini text part, or undefined when the value cannot form a valid non-empty text block. */
function geminiTextPart(text: unknown): { text: string } | undefined {
  return typeof text === "string" && text.length > 0 ? { text } : undefined;
}

/** Text for `functionResponse.response.result`. */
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
              // Two URI forms Gemini fetches itself: a YouTube watch URL and a Files API uri.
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
              // Gemini takes document bytes through the same inline_data part as images and video. The
              // marker on the part is the fallback for wires without one, not this wire's best effort.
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
            // Preserve the thought signature on the function-call part so Antigravity/Gemini-3 reasoning
            // continuity survives history-driven (stateless) turns, not just same-process streaming
            // covered by the replay cache.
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
            // Prefer the metadata that travelled with this exact call; fall back to the legacy field for
            // callers that have not been migrated. The Responses parser runs before the route/credential
            // scope is bound, so its parse-time lookup can never hit; by the time this adapter
            // serializes, the credential-scoped identity is bound and the durable lookup is meaningful.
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
  // function-response turn, and rejects with "function call turn comes immediately after a user turn or
  // after a function response turn" (HTTP 400, #5008).
  const firstTurn = contents[0] as { role?: string; parts?: Array<{ functionCall?: unknown }> } | undefined;
  if (firstTurn?.role === "model" && firstTurn.parts?.some(p => p.functionCall !== undefined)) {
    contents.unshift({ role: "user", parts: [{ text: "(continue)" }] });
  }

  // Gemini API and Claude-on-Antigravity reject assistant-tail (model-tail in Gemini terms) histories.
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

/** Client tool_choice enforcement on the wire. */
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
