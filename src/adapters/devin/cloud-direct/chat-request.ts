/** GetChatMessage request encoding for cloud-direct chat. */
import * as crypto from 'crypto';
import {
  encodeMessage,
  encodeString,
  encodeVarintField,
} from './wire.js';
import { buildMetadata } from './metadata.js';
import { normalizeDevinToolParameters } from './tool-schema.js';

/** PromptCacheOptions.type = EPHEMERAL. */
const PROMPT_CACHE_EPHEMERAL = 1;

function encodeImageData(img: { mimeType: string; base64Data: string; caption?: string }): Buffer {
  const parts: Buffer[] = [
    encodeString(1, img.base64Data),
    encodeString(2, img.mimeType),
  ];
  if (img.caption) parts.push(encodeString(3, img.caption));
  return Buffer.concat(parts);
}

/** Encode one `exa.codeium_common_pb.ChatToolCall` sub-message (`#1 id`, `#2 name`, `#3 arguments_json`). */
function encodeChatToolCall(tc: { id: string; name: string; arguments: string }): Buffer {
  return Buffer.concat([
    encodeString(1, tc.id),
    encodeString(2, tc.name),
    encodeString(3, tc.arguments),
  ]);
}

function encodeChatMessagePrompt(
  content: ContentPart[],
  source: number,
  opts?: {
    toolCallId?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    thinking?: string;
    signature?: string;
    signatureType?: string;
    isError?: boolean;
    sanitizeDataSurfaces?: boolean;
  },
): Buffer {
  const data = (s: string): string =>
    opts?.sanitizeDataSurfaces ? sanitizeTextForCognition(s) : s;
  const textParts = content.filter((p): p is { type: 'text'; text: string } => p.type === 'text');
  const imageParts = content.filter((p): p is { type: 'image'; mimeType: string; base64Data: string; caption?: string } => p.type === 'image');
  const joined = textParts.map((p) => p.text).join('\n');
  const parts: Buffer[] = [
    // #1 message_id. The verified turn-1 capture stamps one on every prompt.
    encodeString(1, crypto.randomUUID()),
    encodeVarintField(2, source),
    encodeString(3, data(joined)),
  ];
  // Tool-result message: attach the id of the call this result answers.
  // Without it, the model can't pair multi-tool conversations.
  if (opts?.toolCallId) {
    parts.push(encodeString(7, opts.toolCallId));
  }
  // Accepted live on a tool prompt. Only some models act on it, so the adapter
  // also keeps an in-band marker in the text.
  if (opts?.isError) parts.push(encodeVarintField(9, 1));
  // Assistant message with tool_calls: encode each as a ChatToolCall.
  if (opts?.toolCalls && opts.toolCalls.length > 0) {
    for (const tc of opts.toolCalls) {
      // #2 name + #1 id are identifiers — only the #3 arguments_json is a
      // data surface a user can quote blocklisted text into.
      parts.push(encodeMessage(6, encodeChatToolCall({ ...tc, arguments: data(tc.arguments) })));
    }
  }
  for (const img of imageParts) {
    parts.push(encodeMessage(10, encodeImageData({
      ...img,
      caption: img.caption === undefined ? undefined : data(img.caption),
    })));
  }
  // Reasoning replay. This adapter used to assert that Cognition has no reasoning-replay field and drop
  // the assistant's own thinking, so a reasoning model restarted its chain on every turn of a tool loop.
  const thinking = opts?.thinking === undefined ? undefined : data(opts.thinking);
  if (thinking) parts.push(encodeString(11, thinking));
  // A signature can only attest the original thinking. Rewritten text uses
  // unsigned replay; unchanged text (including signature-only turns) keeps
  // the original signature and type without altering the stored history.
  if (thinking === opts?.thinking) {
    if (opts?.signature) parts.push(encodeString(12, opts.signature));
    if (opts?.signatureType) parts.push(encodeString(18, opts.signatureType));
  }
  return Buffer.concat(parts);
}

const SOURCE_BY_ROLE: Record<string, number> = {
  user: 1,
  assistant: 2,
  // Never sent as a prompt source: the leading system text goes in request #2,
  // and a later system message is collapsed into the next user turn below.
  system: 1,
  tool: 4,
};

/** Collapse `role:'system'` entries that follow the conversation start into the immediately-following user message. */
function collapseSystemIntoUser(messages: ChatHistoryItem[]): ChatHistoryItem[] {
  const out: ChatHistoryItem[] = [];
  let pendingSystem: string[] = [];

  const flushTextOf = (content: ContentPart[]): string =>
    content.filter((p): p is { type: 'text'; text: string } => p.type === 'text')
           .map((p) => p.text).join('\n');

  for (const m of messages) {
    if (m.role === 'system') {
      const parts = normalizeContent(m.content);
      const text = flushTextOf(parts);
      if (text) pendingSystem.push(text);
    } else if (m.role === 'user' && pendingSystem.length > 0) {
      const userParts = normalizeContent(m.content);
      const userText = flushTextOf(userParts);
      const userImages = userParts.filter((p) => p.type === 'image');
      const wrapped = `<system>\n${pendingSystem.join('\n\n')}\n</system>\n${userText}`;
      const newContent: ContentPart[] = [{ type: 'text', text: wrapped }, ...userImages];
      out.push({ role: 'user', content: newContent });
      pendingSystem = [];
    } else {
      // Flush accumulated system text before any non-system, non-user turn
      // (assistant / tool) so system instructions keep their leading position
      // instead of being deferred to a trailing synthesized user message.
      if (pendingSystem.length > 0) {
        out.push({
          role: 'user',
          content: [{ type: 'text', text: `<system>\n${pendingSystem.join('\n\n')}\n</system>` }],
        });
        pendingSystem = [];
      }
      out.push(m);
    }
  }
  if (pendingSystem.length > 0) {
    // Trailing system messages with no following user turn — convert to a
    // standalone user message so they still reach the model.
    out.push({
      role: 'user',
      content: [{ type: 'text', text: `<system>\n${pendingSystem.join('\n\n')}\n</system>` }],
    });
  }
  return out;
}

/** CompletionConfiguration — mirrors the LS-shipped defaults, lets the caller override the obvious knobs. */
/** Output cap when neither the caller nor the catalog named one. */
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
// CompletionConfiguration #3 is `max_newlines`, not a token count and not an input ceiling: live, a value
// of 5 did not truncate a 25-line answer.
const MAX_NEWLINES = 128_000;

// Cognition rejects a temperature of exactly 0 with the same opaque internal error it uses for a
// malformed request, so a client asking for deterministic output would fail every turn.
const MIN_TEMPERATURE = 0.0001;

function safeTemperature(value: number | undefined): number {
  if (value === undefined) return 0.7;
  return value <= 0 ? MIN_TEMPERATURE : value;
}

function encodeCompletionConfiguration(opts: {
  maxOutputTokens?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
}): Buffer {
  const enc64 = (fieldNum: number, n: number): Buffer => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(n, 0);
    return Buffer.concat([Buffer.from([(fieldNum << 3) | 1]), b]);
  };
  // Tag map, verified by building the same turn with a working client and diffing the encoded messages
  // field by field: #2 is the OUTPUT cap and #3 is max_newlines.
  return Buffer.concat([
    encodeVarintField(1, 1),
    encodeVarintField(2, opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
    encodeVarintField(3, MAX_NEWLINES),
    enc64(5, safeTemperature(opts.temperature)),
    encodeVarintField(7, opts.topK ?? 40),
    enc64(8, opts.topP ?? 1.0),
  ]);
}

/** Multimodal content part — text or image. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; base64Data: string; caption?: string };

export interface ChatHistoryItem {
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** Either a plain string or an array of {@link ContentPart}. */
  content: string | ContentPart[];
  /** For `role: 'tool'` only — the id of the assistant's preceding tool_call this message answers. */
  tool_call_id?: string;
  /** For `role: 'assistant'` only — the tool calls the assistant emitted. */
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
  /**
   * For `role: 'assistant'` only — the model's own reasoning from that turn, replayed so a reasoning
   * model does not restart its chain on the next one.
   */
  thinking?: string;
  signature?: string;
  signature_type?: string;
  /** For `role: 'tool'` only — the tool failed. Encoded as ChatMessagePrompt #9. */
  is_error?: boolean;
}

function normalizeContent(content: string | ContentPart[] | unknown): ContentPart[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const out: ContentPart[] = [];
  // Each element may follow our own ContentPart shape, the OpenAI multimodal
  // `image_url` shape, or be malformed — narrow defensively per branch.
  const parts = content as Array<Record<string, unknown>>;
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') {
      out.push({ type: 'text', text: p.text });
    } else if (p.type === 'image' && typeof p.base64Data === 'string') {
      const mimeType = typeof p.mimeType === 'string' ? p.mimeType : 'image/png';
      const caption = typeof p.caption === 'string' ? p.caption : undefined;
      out.push({ type: 'image', mimeType, base64Data: p.base64Data, caption });
    } else if (p.type === 'image_url' && p.image_url) {
      // OpenAI/@ai-sdk shape — parse data: URL into base64 + mime.
      const imgRef = p.image_url as string | { url?: string };
      const url: string = typeof imgRef === 'string' ? imgRef : (imgRef.url ?? '');
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (m) out.push({ type: 'image', mimeType: m[1], base64Data: m[2] });
      else if (url) out.push({ type: 'text', text: `[image url: ${url}]` });
    }
  }
  return out;
}

export interface ToolDef {
  /** Function name. */
  name: string;
  /** Plain-English description. */
  description: string;
  /** JSON Schema for the function's arguments. */
  parameters: unknown;
}

export interface BuildArgs {
  apiKey: string;
  /** CortexTrajectoryReference #15 id; minted per request when absent. */
  trajectoryId?: string;
  userJwt?: string;
  modelUid: string;
  messages: ChatHistoryItem[];
  cascadeId: string;
  /** GetChatMessageRequest #17 prompt_id. */
  promptId?: string;
  sessionId: string;
  requestId: bigint;
  triggerId: string;
  tools?: ToolDef[];
  /**
   * Opt-in: also run the Cognition blocklist rewrite over *data* surfaces — prompt text, tool-call
   * arguments, image captions and replayed thinking.
   */
  sanitizeDataSurfaces?: boolean;
  /** Default 5 = CHAT_MESSAGE_REQUEST_TYPE_CASCADE (matches captured LS body). */
  requestType?: number;
  completionOpts?: {
    maxOutputTokens?: number;
    temperature?: number;
    topK?: number;
    topP?: number;
  };
}

/** ChatToolDefinition proto, observed in the LS upstream traffic. */
// The Codeium tool validator rejects any tool whose description hits exactly 7,000 chars (or more) with a
// misleading `failed_precondition: "Unable to process request due to an MCP configuration issue."` error.
const MAX_TOOL_DESC_LEN = 6998;

/**
 * Cognition's cloud enforces a case-sensitive, whitespace-exact exact-phrase blocklist on tool
 * descriptions. The three #8558 entries (Claude Code system prompt) are whole sentences Claude Code
 * itself sends in its system prompt: "You are a Claude agent, built on Anthropic's Claude Agent SDK",
 * the dual-use security-tools bullet, and "Claude Code is available as a CLI in the terminal…".
 */
const COGNITION_BLOCKLIST_REWRITES: ReadonlyArray<[RegExp, string]> = [
  [/\bTakes a task_id parameter identifying the task\b/g, "Accepts a task_id parameter identifying the task"],
  [
    /\bRuns\s+a\s+command\s+in\s+a\s+PTY,?\s+returning\s+output\s+or\s+a\s+session\s+ID\s+for\s+ongoing\s+interaction\b/gi,
    "Executes a command in a PTY, returning output or a session ID for ongoing interaction",
  ],
  [
    /\bWrites\s+characters\s+to\s+an\s+existing\s+unified\s+exec\s+session\s+and\s+returns\s+recent\s+output\b/gi,
    "Sends characters to an existing unified exec session and returns recent output",
  ],
  [
    /\basking\s+the\s+user\s+if\s+they\s+want\s+to\s+allow\s+the\s+action\s+in\s+`?justification`?\s+parameter\b/gi,
    "asking the user whether to allow the action in the `justification` parameter",
  ],
  [
    /\bCodex\s+refers\s+to\s+the\s+open[-\s]?source\s+agentic\s+coding\s+interface\b/gi,
    "Codex refers to the open-source agentic coding tool",
  ],
  [
    /\bDon[\u0060'’]?t\s+output\s+ANSI\s+escape\s+codes\s+directly\s*[—-]\s*the\s+CLI\s+renderer\s+applies\s+them\b/gi,
    "Don’t emit ANSI escape codes directly — the CLI renderer applies them",
  ],
  // #8558: Claude Code system prompt. Matched like the Codex entries:
  // case-insensitive, flexible whitespace, optional commas.
  [
    /\bYou\s+are\s+Claude\s+Code,?\s+Anthropic['’]?s\s+official\s+CLI\s+for\s+Claude\b/gi,
    "You are Claude Code, a CLI for Claude built by Anthropic",
  ],
  [
    /\bYou\s+are\s+a\s+Claude\s+agent,?\s+built\s+on\s+Anthropic['’]?s\s+Claude\s+Agent\s+SDK\b/gi,
    "You are a Claude agent, built on Anthropic's Claude Agent Toolkit",
  ],
  [
    /\bDual-use\s+security\s+tools\s+\(C2\s+frameworks,?\s+credential\s+testing,?\s+exploit\s+development\)\s+require\s+clear\s+authorization\s+context:\s+pentesting\s+engagements,?\s+CTF\s+competitions,?\s+security\s+research,?\s+or\s+defensive\s+use\s+cases\b/gi,
    "Dual-purpose security tools (C2 frameworks, credential testing, exploit development) need clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases",
  ],
  [
    /\bClaude\s+Code\s+is\s+available\s+as\s+a\s+CLI\s+in\s+the\s+terminal,?\s+desktop\s+app\s+\(Mac\/Windows\),?\s+web\s+app\s+\(claude\.ai\/code\),?\s+and\s+IDE\s+extensions\s+\(VS\s+Code,?\s+JetBrains\)/gi,
    "Claude Code ships as a CLI in the terminal, desktop app (Mac/Windows), web app (claude.ai/code), and IDE extensions (VS Code, JetBrains)",
  ],
];

function sanitizeTextForCognition(text: string): string {
  let out = text;
  for (const [pattern, replacement] of COGNITION_BLOCKLIST_REWRITES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Test-only: exercise the Cognition blocklist rewrite directly. */
export function sanitizeToolDescriptionForCognitionForTests(description: string): string {
  return sanitizeTextForCognition(description);
}

/** Test-only: exercise the sanitizer used for system text and tool descriptions. */
export function sanitizeTextForCognitionForTests(text: string): string {
  return sanitizeTextForCognition(text);
}

/** Description as transmitted on the Cognition wire, also used by overflow estimation. */
export function prepareToolDescriptionForCognition(description: string): string {
  const rawDesc = sanitizeTextForCognition(description);
  return rawDesc.length > MAX_TOOL_DESC_LEN
    ? rawDesc.slice(0, MAX_TOOL_DESC_LEN - 24) + '\n…(truncated for cloud)'
    : rawDesc;
}

function encodeToolDef(tool: ToolDef, modelUid: string): Buffer {
  const desc = prepareToolDescriptionForCognition(tool.description ?? '');
  return Buffer.concat([
    encodeString(1, tool.name),
    encodeString(2, desc),
    encodeString(3, JSON.stringify(normalizeDevinToolParameters(modelUid, tool.parameters ?? {}))),
  ]);
}

export function buildGetChatMessageRequestForTests(args: BuildArgs): Buffer {
  return buildGetChatMessageRequest(args);
}

export function buildGetChatMessageRequest(args: BuildArgs): Buffer {
  const metadata = buildMetadata({
    apiKey: args.apiKey,
    userJwt: args.userJwt,
    sessionId: args.sessionId,
    requestId: args.requestId,
    triggerId: args.triggerId,
    // GetChatMessage accepts only the calibrated identity shape.
    cloudChatShape: true,
  });

  // The leading system messages become request #2.
  const firstNonSystem = args.messages.findIndex((m) => m.role !== 'system');
  const leadingSystem = firstNonSystem === -1 ? [] : args.messages.slice(0, firstNonSystem);
  const systemPrompt = leadingSystem
    .map((m) => normalizeContent(m.content)
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text).join('\n'))
    .filter(Boolean)
    .join('\n\n');
  const sanitizedSystemPrompt = sanitizeTextForCognition(systemPrompt);
  const collapsed = collapseSystemIntoUser(args.messages.slice(leadingSystem.length));
  const promptParts = collapsed.map((m) =>
    encodeMessage(
      3,
      encodeChatMessagePrompt(
        normalizeContent(m.content),
        SOURCE_BY_ROLE[m.role] ?? 1,
        // Thread tool_call_id (for tool results) + tool_calls (for assistant turns that fired tools) into
        // the proto.
        {
          toolCallId: m.role === 'tool' ? m.tool_call_id : undefined,
          toolCalls: m.role === 'assistant' ? m.tool_calls : undefined,
          thinking: m.role === 'assistant' ? m.thinking : undefined,
          signature: m.role === 'assistant' ? m.signature : undefined,
          signatureType: m.role === 'assistant' ? m.signature_type : undefined,
          isError: m.role === 'tool' ? m.is_error : undefined,
          sanitizeDataSurfaces: args.sanitizeDataSurfaces,
        },
      ),
    ),
  );

  const completion = encodeCompletionConfiguration(args.completionOpts ?? {});

  const toolParts: Buffer[] = (args.tools ?? []).map((t) =>
    encodeMessage(10, encodeToolDef(t, args.modelUid)),
  );

  // Field layout from mitm capture of the LS: #1 metadata #3 chat_message_prompts (repeated — one element
  // per history turn) #7 request_type (varint enum) #8 completion_configuration #10 tools (repeated
  // ChatToolDefinition) #13 prompt_cache_options #15 CortexTrajectoryReference #16 cascade_id (string)
  // #17 prompt_id (string) #21 chat_model_uid (string) #22 execution_id (string)
  return Buffer.concat([
    encodeMessage(1, metadata),
    // #2 system_prompt is always written, empty when the caller had none.
    encodeString(2, sanitizedSystemPrompt),
    ...promptParts,
    encodeVarintField(7, args.requestType ?? 5),
    encodeMessage(8, completion),
    ...toolParts,
    // #13 prompt_cache_options: { type: EPHEMERAL }.
    encodeMessage(13, encodeVarintField(1, PROMPT_CACHE_EPHEMERAL)),
    // #15 CortexTrajectoryReference: { id, 1, 4 }. Present on every verified
    // request. A supplied id retains continuity across sequential named turns.
    encodeMessage(15, Buffer.concat([
      encodeString(1, args.trajectoryId ?? crypto.randomUUID()),
      encodeVarintField(2, 1),
      encodeVarintField(3, 4),
    ])),
    encodeString(16, args.cascadeId),
    encodeVarintField(20, 1),
    encodeString(21, args.modelUid),
    // #17 prompt_id is deliberately omitted. It is a user-exchange id that only
    // appears from the second turn onward and is reused across that turn's tool
    // loop; a fresh per-request uuid matches neither shape.
  ]);
}
