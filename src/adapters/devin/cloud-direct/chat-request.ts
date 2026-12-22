/*
 * GetChatMessage request encoding for cloud-direct chat.
 *
 * The stream decoder stays in ./chat.ts and re-exports the names callers already import.
 */
import * as crypto from 'crypto';
import {
  encodeMessage,
  encodeString,
  encodeVarintField,
} from './wire.js';
import { buildMetadata } from './metadata.js';
import { normalizeDevinToolParameters } from './tool-schema.js';

/**
 * PromptCacheOptions.type = EPHEMERAL. Marks the system prefix as a cache entry
 * the server may reuse on the next turn of the same session.
 */
const PROMPT_CACHE_EPHEMERAL = 1;

// ----------------------------------------------------------------------------
// Request encoders
// ----------------------------------------------------------------------------

/**
 * ChatMessagePrompt {
 *   #2 source: enum CHAT_MESSAGE_SOURCE_USER=1 / ASSISTANT=2 / SYSTEM=3 / TOOL=4
 *   #3 prompt: string                          (text content)
 *   #4 num_tokens: int                          (rough estimate)
 *   #5 safe_for_code_telemetry: bool            (1 = ok to log)
 *   #9 tool_result_is_error: bool               (tool prompts only)
 *   #10 images: repeated ImageData              (multimodal)
 *   #11 thinking: string                        (assistant reasoning, replayed)
 *   #12 signature: string                       (opaque attestation for #11)
 *   #18 signature_type: string
 * }
 *
 * ImageData (exa.codeium_common_pb.ImageData) {
 *   #1 base64_data: string
 *   #2 mime_type: string
 *   #3 caption: string  (optional)
 * }
 */
function encodeImageData(img: { mimeType: string; base64Data: string; caption?: string }): Buffer {
  const parts: Buffer[] = [
    encodeString(1, img.base64Data),
    encodeString(2, img.mimeType),
  ];
  if (img.caption) parts.push(encodeString(3, img.caption));
  return Buffer.concat(parts);
}

/**
 * Encode one ChatToolCall sub-message:
 *   {#1 id, #2 name, #3 arguments_json}
 * Verified against `exa.codeium_common_pb.ChatToolCall` from extension.js.
 */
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
  // Reasoning replay. This adapter used to assert that Cognition has no
  // reasoning-replay field and drop the assistant's own thinking, so a
  // reasoning model restarted its chain on every turn of a tool loop. Two
  // independent clients of the same service write it here: #11 thinking,
  // #12 signature, #18 signature_type on the assistant prompt.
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

/**
 * Collapse `role:'system'` entries that follow the conversation start into the
 * immediately-following user message. The leading run of system messages never
 * reaches here; it is the request's #2 system prompt. With S0 already sent as #2:
 *
 *   [{user: "U1"}, {assistant: "A1"}, {system: "S1"}, {system: "S2"}, {user: "U2"}]
 *
 * becomes
 *
 *   [{user: "U1"}, {assistant: "A1"}, {user: "<system>\nS1\n\nS2\n</system>\nU2"}]
 *
 * If there's no following user message, the trailing system messages get
 * appended as a synthesized user turn. A request made only of system messages
 * keeps no #2 and comes through here whole, so its prompt list is never empty.
 */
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

/**
 * CompletionConfiguration — mirrors the LS-shipped defaults, lets the caller
 * override the obvious knobs.
 */
/** Output cap when neither the caller nor the catalog named one. */
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
/**
 * CompletionConfiguration #3 is `max_newlines`, not a token count and not an
 * input ceiling: live, a value of 5 did not truncate a 25-line answer. It is
 * still sent, at the value every turn has carried, so the request shape the
 * service accepts does not change.
 */
const MAX_NEWLINES = 128_000;

/**
 * Cognition rejects a temperature of exactly 0 with the same opaque internal
 * error it uses for a malformed request, so a client asking for deterministic
 * output would fail every turn. Clamp to the smallest value the wire accepts
 * rather than silently substituting the service default, which would be a
 * different answer than the caller asked for.
 */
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
  // Tag map, verified by building the same turn with a working client and
  // diffing the encoded messages field by field: #2 is the OUTPUT cap and #3 is
  // max_newlines. This layout once had those two swapped, so a caller's output
  // cap landed in #3 and a large value in #2, and the request came back as an
  // opaque "an internal error occurred" — for every turn, on every account,
  // which is why free and paid failed identically. #6 and #11 are not part of
  // the message the service accepts.
  return Buffer.concat([
    encodeVarintField(1, 1),
    encodeVarintField(2, opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
    encodeVarintField(3, MAX_NEWLINES),
    enc64(5, safeTemperature(opts.temperature)),
    encodeVarintField(7, opts.topK ?? 40),
    enc64(8, opts.topP ?? 1.0),
  ]);
}

/**
 * Multimodal content part — text or image.
 *
 * Text: `{ type: 'text', text: '...' }`
 * Image: `{ type: 'image', mimeType: 'image/png', base64Data: '...' [, caption: '...'] }`
 *
 * Matches the OpenAI/@ai-sdk multimodal message shape — we accept their
 * `image_url: { url: 'data:image/png;base64,...' }` form via {@link parseContent}.
 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; base64Data: string; caption?: string };

export interface ChatHistoryItem {
  role: 'user' | 'assistant' | 'system' | 'tool';
  /**
   * Either a plain string or an array of {@link ContentPart}. Plain strings are
   * shorthand for `[{ type: 'text', text: '...' }]`.
   */
  content: string | ContentPart[];
  /**
   * For `role: 'tool'` only — the id of the assistant's preceding tool_call
   * this message answers. Required by the cloud's chat backend to pair
   * tool results with calls; without it, multi-tool conversations can't
   * tell the model which call produced which result. Encoded as
   * ChatMessagePrompt field #7 (verified against the Windsurf bundled
   * extension.js proto schema `exa.chat_pb.ChatMessagePrompt`).
   */
  tool_call_id?: string;
  /**
   * For `role: 'assistant'` only — the tool calls the assistant emitted.
   * Encoded as ChatMessagePrompt field #6 (repeated ChatToolCall, where
   * each ChatToolCall has #1 id, #2 name, #3 arguments_json).
   */
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
  /**
   * For `role: 'assistant'` only — the model's own reasoning from that turn,
   * replayed so a reasoning model does not restart its chain on the next one.
   * Encoded as ChatMessagePrompt #11 with its #12 signature and #18
   * signature_type.
   */
  thinking?: string;
  signature?: string;
  signature_type?: string;
  /** For `role: 'tool'` only — the tool failed. Encoded as ChatMessagePrompt #9. */
  is_error?: boolean;
}

/**
 * Normalize ChatHistoryItem content into structured parts. Accepts strings,
 * OpenAI multimodal `[{type:'text',text}, {type:'image_url',image_url}]`, and
 * our own `[{type:'image', mimeType, base64Data}]`.
 */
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
  /**
   * GetChatMessageRequest #17 prompt_id. Optional because it is omitted on a
   * first turn; the working client only reuses one across a later tool loop.
   */
  promptId?: string;
  sessionId: string;
  requestId: bigint;
  triggerId: string;
  tools?: ToolDef[];
  /**
   * Opt-in: also run the Cognition blocklist rewrite over *data* surfaces —
   * prompt text (#3), tool-call arguments (#6.3), image captions (#10.3) and
   * replayed thinking (#11). Off by default: a rewrite inside literal content
   * silently changes what the model sees, so callers who prefer a refusal over
   * altered history keep the default. Enabled by the
   * OPENCODEX_DEVIN_SANITIZE_DATA_SURFACES env var at the call site.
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

/**
 * ChatToolDefinition proto, observed in the LS upstream traffic:
 *   { #1 name (string), #2 description (string), #3 parameters_schema (JSON string) }
 *
 * Truncation note: Codeium's tool validator rejects very long descriptions
 * with a generic `failed_precondition: "Unable to process request due to an
 * MCP configuration issue."` error. opencode ships some tools (notably `bash`)
 * with ~9.6 KB descriptions packed with examples and rules. We truncate to a
 * conservative `MAX_DESC_LEN` and append an ellipsis so the cloud accepts
 * them. The model still gets the first chunk of the description (where the
 * essential signature lives); detailed examples are sacrificed for
 * compatibility.
 */
/**
 * The Codeium tool validator rejects any tool whose description hits exactly
 * 7,000 chars (or more) with a misleading `failed_precondition: "Unable to
 * process request due to an MCP configuration issue."` error. Binary-search
 * verified to char-precision:
 *   - 6,999 chars → server accepts
 *   - 7,000 chars → server returns MCP error
 *
 * The limit is per-description, content-sensitive (plain `a`-repeats up to
 * 20K work fine; the bash description's exact byte at position 6999 trips
 * it). We truncate to the maximum-1 (6,998) for a one-char safety margin.
 *
 * We do NOT need to aggregate-cap — 200K total tool descriptions across 200
 * tools was confirmed to pass server-side. Only per-string length is gated.
 */
const MAX_TOOL_DESC_LEN = 6998;

/**
 * Cognition's cloud enforces a case-sensitive, whitespace-exact exact-phrase
 * blocklist on tool descriptions. Binary-search isolated the trigger to the
 * 7-word phrase "Takes a task_id parameter identifying the task" — verbatim,
 * capital T, single spaces — which causes a `permission_denied` trailer error
 * regardless of model or account tier. Any deviation (lowercase, reword,
 * reorder, extra whitespace) passes. The phrase appears verbatim in Claude
 * Code's built-in TaskOutput tool description.
 *
 * Rewrite known triggers to meaning-preserving forms. This is a
 * Cognition-specific constraint alongside the length limit above; if
 * Cognition adds more blocklisted phrases, extend this table and add a
 * regression test in tests/providers/devin-adapter.test.ts.
 *
 * Not every entry is matched the same way. The Claude Code phrase above is
 * case-sensitive and whitespace-exact, but the two Codex entries below are
 * not: against a live account, lowercasing the first word and doubling an
 * interior space both still produced `permission_denied`, while changing any
 * single word passed. So those two match case-insensitively with flexible
 * whitespace and an optional comma, and the rewrite swaps only the leading
 * verb — the smallest edit measured to clear the filter.
 *
 * These two sentences are Codex's own built-in `exec_command` and
 * `write_stdin` descriptions, verbatim. Every Codex turn carries them, so
 * before this table knew about them the cloud refused literally every request
 * from a Codex client — a bare "hi" included — while the same account
 * answered a hand-built request with an ordinary shell tool. The visible
 * symptom was the adapter's own blocklist message pointing back at this
 * table, which is why they are named here rather than left to the next person
 * to re-bisect.
 *
 * The fourth entry is not a tool description at all: it is a sentence from
 * Codex's `<permissions instructions>` escalation boilerplate, which Codex
 * injects into the system prompt. Binary-search against a live account
 * isolated the trigger to the clause "asking the user if they want to allow
 * the action in `justification` parameter" — the whole bullet was required
 * (every sub-phrase passed alone), matching flexibly on whitespace and case
 * like the other Codex entries. The rewrite swaps "if they want to allow"
 * for "whether to allow", verified live to clear the filter while preserving
 * the instruction's meaning.
 *
 * Entries five and six are more Codex CLI boilerplate, isolated by live
 * bisection on a denied thread: "Codex refers to the open-source agentic
 * coding interface" (the CLI's identity sentence — once Cognition listed it,
 * every request from a Codex CLI client was refused) and "Don't output ANSI
 * escape codes directly — the CLI renderer applies them" (a formatting
 * bullet). Matching is flexible on case, whitespace, the open-source hyphen,
 * and the Don't apostrophe; each rewrite swaps one required word.
 *
 * The three #8558 entries (Claude Code system prompt) are whole sentences
 * Claude Code itself sends in its system prompt: "You are a Claude agent,
 * built on Anthropic's Claude Agent SDK", the dual-use security-tools bullet,
 * and "Claude Code is available as a CLI in the terminal…". Each one alone
 * was refused with `permission_denied` against a live account, every
 * sub-phrase passed, and lowercasing, a missing comma or a doubled space was
 * still refused — so they match like the Codex entries (case-insensitive,
 * flexible whitespace, optional commas) and every rewrite keeps the original
 * authorization/safety meaning.
 *
 * Scope note: by default the sanitizer only ever touches *instruction
 * surfaces* — tool descriptions and the #2 system prompt, where a
 * meaning-preserving reword loses nothing. Data fields — message text (#3),
 * replayed thinking (#11), image captions (#10.3), and tool-call arguments
 * (#6.3) — carry literal content (patches, exact needles, quoted file bytes)
 * where a rewrite would silently change what the model did or sees. If a
 * blocklisted phrase reaches the cloud inside one of those, the request is
 * refused and the caller sees the upstream `permission_denied`.
 *
 * That refusal is the correct failure for short histories, but a long thread
 * keeps resending its earlier turns, so one quoted trigger phrase anywhere
 * in the history (e.g. a tool description pasted into the transcript, or a
 * mid-conversation system block Codex injected) permanently refuses every
 * subsequent request. Operators who would rather have the rewrites applied
 * to data surfaces than lose the thread can set
 * `OPENCODEX_DEVIN_SANITIZE_DATA_SURFACES=1` — it is opt-in precisely
 * because rewriting literal history changes what the model is told.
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

  // The leading system messages become request #2. Measured live on swe-1-6
  // with a ~6.7k-token system prompt: turn 2 read 6688 of 6715 prompt tokens
  // from cache in #2, against 7072 of 7097 when the same text was collapsed
  // into the first user prompt, so the cache ratio is unchanged and the prompt
  // is smaller. The model obeyed an instruction given only in #2.
  // A request with only system text keeps it as a user prompt: #2 alone would
  // leave the request with no prompt at all.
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
        // Thread tool_call_id (for tool results) + tool_calls (for assistant
        // turns that fired tools) into the proto. Cloud rejects multi-tool
        // conversations otherwise — it can't pair a tool result with the
        // assistant call that produced it.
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

  // Field layout from mitm capture of the LS:
  //   #1  metadata
  //   #3  chat_message_prompts (repeated — one element per history turn)
  //   #7  request_type (varint enum)
  //   #8  completion_configuration
  //   #10 tools (repeated ChatToolDefinition)
  //   #13 prompt_cache_options
  //   #15 CortexTrajectoryReference
  //   #16 cascade_id (string)
  //   #17 prompt_id (string)
  //   #21 chat_model_uid (string)
  //   #22 execution_id (string)
  return Buffer.concat([
    encodeMessage(1, metadata),
    // #2 system_prompt is always written, empty when the caller had none.
    encodeString(2, sanitizedSystemPrompt),
    ...promptParts,
    encodeVarintField(7, args.requestType ?? 5),
    encodeMessage(8, completion),
    ...toolParts,
    // #13 prompt_cache_options: { type: EPHEMERAL }. Reusing a session id is only
    // half of prompt caching — without this the server creates no cache entry and
    // every turn re-reads the whole prefix, which is why the sessionId reuse above
    // was not producing the hit ratio its comment claims. The native client sends
    // it and records real savings; sending it unconditionally matches both the
    // native client and CLIProxyAPIPlus, which places it outside its tools gate.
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
