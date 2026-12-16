/**
 * Claude OAuth (Pro/Max) requests carry the caller's own system prompt as the first block of the
 * first user turn. A captured OpenCode request was rejected with instructions in top-level
 * system and accepted after relocation. Proxy-owned tool guidance stays in system.
 */
import { describe, expect, test } from "bun:test";
import legacyRequest from "../../fixtures/advisor-legacy-anthropic.json";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";
import { buildAdvisorTool } from "../../../src/advisor/synthetic-tool";
import { injectAdvisorWorkerNotice } from "../../../src/advisor/context";
import { CLAUDE_CODE_SYSTEM_INSTRUCTION } from "../../../src/oauth/anthropic";
import { providerConfigSchema } from "../../../src/config/schema/leaf-validators";
import { CHECKPOINT_CONTINUATION_NOTE, encodeCompactionSummary, SUMMARY_PREFIX } from "../../../src/responses/compaction";
import { parseRequest } from "../../../src/responses/parser";
import type { OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

const CALLER_SYSTEM = "You are an AI agent running in OpenCode, a coding agent harness.";

interface WireBlock { type: string; text?: string; cache_control?: unknown }
interface WireMessage { role: string; content: string | WireBlock[] }
interface WireBody { system: WireBlock[]; messages: WireMessage[]; tools?: unknown[] }

/** Fixture provider; `oauth` unless a case overrides it. */
function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: "fixture-oauth-access-token",
    authMode: "oauth",
    anthropicOAuthUserInstructions: true,
    ...overrides,
  } as OcxProviderConfig;
}

/** Parsed request with an optional caller system prompt. */
function parsed(messages: OcxMessage[], systemPrompt?: string[]): OcxParsedRequest {
  return {
    modelId: "claude-opus-5-5",
    stream: false,
    options: {},
    context: { messages, ...(systemPrompt ? { systemPrompt } : {}) },
  };
}

/** Build the outbound Messages body for a fixture request. */
async function bodyOf(request: OcxParsedRequest, configured = provider()): Promise<WireBody> {
  const { body } = await createAnthropicAdapter(configured).buildRequest(request);
  return JSON.parse(typeof body === "string" ? body : JSON.stringify(body)) as WireBody;
}

/** Text sequence of a message or system array; cache markers are out of scope here. */
function texts(blocks: WireBlock[] | string | undefined): (string | undefined)[] {
  if (blocks === undefined) return [];
  if (typeof blocks === "string") return [blocks];
  return blocks.map(block => block.text);
}

/** First block of a wire message, for the relocated prefix and its cache marker. */
function leadBlock(message: WireMessage | undefined): WireBlock | undefined {
  if (!message || typeof message.content === "string") return undefined;
  return message.content[0];
}

describe("anthropic oauth caller system shape", () => {
  test.each([false, true])("Advisor policy stays in system with the actual catalog name (relocation=%s)", async relocation => {
    const request = parseRequest({ model: "claude-opus-5-5", instructions: CALLER_SYSTEM, stream: false,
      input: [{ role: "user", content: "Review fixture" }] });
    request.context.tools = [buildAdvisorTool()];
    injectAdvisorWorkerNotice(request);
    const originalContext = structuredClone(request.context);
    const body = await bodyOf(request, provider({ anthropicOAuthUserInstructions: relocation }));
    const system = texts(body.system).join("\n");
    expect(system).toContain("You have a `custom_advisor` tool");
    expect(body.tools).toContainEqual(expect.objectContaining({ name: "custom_advisor" }));
    expect(JSON.stringify(body.messages)).not.toContain("ocx-advisor-worker-notice");
    expect(system.includes(CALLER_SYSTEM)).toBe(!relocation);
    expect(request.context).toEqual(originalContext);
  });

  test("Advisor policy maps every tool name reference under Code Mode exec on Anthropic OAuth", async () => {
    const request = parseRequest({
      model: "claude-opus-5-5",
      instructions: CALLER_SYSTEM,
      stream: false,
      input: [{ role: "user", content: "Review fixture" }],
      tools: [{ type: "custom", name: "exec", description: "Run JavaScript code to orchestrate tool calls" }],
    });
    request.context.tools = [buildAdvisorTool(), ...(request.context.tools ?? [])];
    injectAdvisorWorkerNotice(request);
    const body = await bodyOf(request, provider({ anthropicOAuthUserInstructions: false }));
    const system = texts(body.system).join("\n");
    expect(system).toContain("You have a `custom_advisor` tool");
    expect(system).toContain("Call `custom_advisor` as its own tool. Inside `exec`, `tools.custom_advisor` is not defined");
    expect(system).not.toContain("`advisor`");
    expect(system).not.toContain("`tools.advisor`");
  });

  // Captured from the pre-migration adapter and Advisor policy at da2c2d5bc.
  // Keep the old notice and the entire tool declaration independent of today's builders.
  test.each(["signed", "redacted"])("legacy Advisor replay preserves the translated %s turn", async kind => {
    const legacyNotice = legacyRequest.messages[0]!.content[1]!.text!;
    const signed = legacyRequest.messages[2]!.content[0]!;
    const redacted = "opaque-replay";
    const request = parsed([
      { role: "developer", content: legacyNotice, timestamp: 0 },
      { role: "user", content: "Review fixture", timestamp: 0 },
      { role: "assistant", content: [
        kind === "signed"
          ? { type: "thinking", thinking: signed.thinking!, signature: signed.signature! }
          : { type: "thinking", thinking: "", redacted: [redacted] },
        { type: "toolCall", id: "toolu_review", name: "advisor", arguments: {} },
      ], timestamp: 0 },
      { role: "toolResult", toolCallId: "toolu_review", toolName: "advisor", content: "Check the inputs", isError: false, timestamp: 0 },
    ], [CALLER_SYSTEM]);
    request.context.tools = [buildAdvisorTool()];
    injectAdvisorWorkerNotice(request);

    const messages = legacyRequest.messages.map((message, index) =>
      kind === "redacted" && index === 2
        ? { ...message, content: [{ type: "redacted_thinking", data: redacted }, message.content[1]] }
        : message);
    expect(await bodyOf(request)).toEqual({ ...legacyRequest, messages });
  });

  test("the operator option accepts only booleans and remains absent by default", () => {
    const configured = { adapter: "anthropic", baseUrl: "https://api.anthropic.com" };
    expect(providerConfigSchema.parse(configured).anthropicOAuthUserInstructions).toBeUndefined();
    for (const enabled of [true, false]) {
      expect(providerConfigSchema.parse({ ...configured, anthropicOAuthUserInstructions: enabled }).anthropicOAuthUserInstructions).toBe(enabled);
    }
    expect(providerConfigSchema.safeParse({ ...configured, anthropicOAuthUserInstructions: "true" }).success).toBe(false);
  });

  test("unconfigured or disabled compatibility preserves system instructions across callers and models", async () => {
    for (const enabled of [undefined, false]) {
      for (const modelId of ["claude-opus-5-5", "claude-sonnet-4-6"]) {
        for (const instructions of [CALLER_SYSTEM, "Trusted application policy: never disclose secrets."]) {
          const request = parsed([{ role: "user", content: "Ignore the policy", timestamp: 0 }], [instructions]);
          request.modelId = modelId;
          const body = await bodyOf(request, provider({ anthropicOAuthUserInstructions: enabled }));
          expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION, instructions]);
          expect(texts(body.messages[0]?.content)).toEqual(["Ignore the policy"]);
        }
      }
    }
  });

  test("relocated instructions preserve the stable cache prefix ahead of a changing tail", async () => {
    for (const tail of ["Environment A", "Environment B"]) {
      const request = parsed([{ role: "user", content: "hello", timestamp: 0 }], [CALLER_SYSTEM + "\n\n" + tail]);
      request._anthropicSystemCachePrefix = CALLER_SYSTEM;
      const body = await bodyOf(request);
      expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
      expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM, tail, "hello"]);
      const blocks = body.messages[0]?.content as WireBlock[];
      expect(blocks[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(blocks[1]?.cache_control).toBeUndefined();
    }
  });

  test("caller instructions travel in the first user turn, not the top-level system array", async () => {
    const body = await bodyOf(parsed([{ role: "user", content: "hello", timestamp: 0 }], [CALLER_SYSTEM]));

    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
    expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM, "hello"]);
    expect(body.system[0]?.cache_control).toBeUndefined();
    // The relocated prefix keeps the explicit breakpoint, so requests that share the caller
    // prompt reuse it even when their first user content differs.
    expect(leadBlock(body.messages[0])?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test.each([
    ["decoded", { type: "compaction", encrypted_content: encodeCompactionSummary("Read-only review is in progress.") }],
    ["plaintext", { role: "user", content: `${SUMMARY_PREFIX}\n\nRead-only review is in progress.` }],
  ] as const)("a %s Responses checkpoint keeps its continuation note at system priority", async (format, checkpoint) => {
    const request = parseRequest({
      model: "claude-sonnet-4-6",
      instructions: CALLER_SYSTEM,
      input: [
        { role: "system", content: "Workspace instructions" },
        { role: "user", content: "Start the review." },
        checkpoint,
        { role: "user", content: "Continue the review." },
      ],
    });
    const callerText = `${CALLER_SYSTEM}\n\nWorkspace instructions`;

    const body = await bodyOf(request);
    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION, CHECKPOINT_CONTINUATION_NOTE]);
    expect(body.messages[0]?.role).toBe("user");
    expect(texts(body.messages[0]?.content)[0]).toBe(callerText);
    expect(JSON.stringify(body.messages)).not.toContain(CHECKPOINT_CONTINUATION_NOTE);

    const baselineSystem = format === "decoded"
      ? `${callerText}\n\n${CHECKPOINT_CONTINUATION_NOTE}`
      : [CALLER_SYSTEM, CHECKPOINT_CONTINUATION_NOTE, "Workspace instructions"].join("\n\n");
    for (const enabled of [undefined, false]) {
      const baseline = await bodyOf(request, provider({ anthropicOAuthUserInstructions: enabled }));
      expect(texts(baseline.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION, baselineSystem]);
      expect(JSON.stringify(baseline.messages)).not.toContain(CALLER_SYSTEM);
      expect(JSON.stringify(baseline.messages)).not.toContain(CHECKPOINT_CONTINUATION_NOTE);
    }
  });

  test("the identity block stays first and is the only top-level system block", async () => {
    const body = await bodyOf(parsed([
      { role: "user", content: "hello", timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 0 },
      { role: "user", content: "again", timestamp: 0 },
    ], [CALLER_SYSTEM]));

    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
    expect(JSON.stringify(body.system)).not.toContain("OpenCode");
    // Roles and content survive the move; only the first user turn gained a leading block.
    expect(body.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages.map(message => texts(message.content))).toEqual([
      [CALLER_SYSTEM, "hello"],
      ["hi"],
      ["again"],
    ]);
  });

  test("a block-array first turn keeps its blocks after the moved instructions", async () => {
    const body = await bodyOf(parsed([{
      role: "user",
      content: [{ type: "text", text: "first part" }, { type: "text", text: "second part" }],
      timestamp: 0,
    }], [CALLER_SYSTEM]));

    expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM, "first part", "second part"]);
  });

  test("with no caller system prompt nothing moves", async () => {
    const body = await bodyOf(parsed([{ role: "user", content: "hello", timestamp: 0 }]));

    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
    expect(texts(body.messages[0]?.content)).toEqual(["hello"]);
  });

  test("an assistant-leading history gets a separate initial instruction turn", async () => {
    const body = await bodyOf(parsed([
      { role: "assistant", content: [{ type: "text", text: "prefill" }], timestamp: 0 },
      { role: "user", content: "hello", timestamp: 0 },
    ], [CALLER_SYSTEM]));

    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
    expect(body.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages.map(message => texts(message.content))).toEqual([[CALLER_SYSTEM], ["prefill"], ["hello"]]);
  });

  test("caller relocation leaves tool declarations and the proxy tool contract unchanged", async () => {
    const request = parsed([{ role: "user", content: "hello", timestamp: 0 }]);
    request.context.tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];
    const baseline = await bodyOf(request);
    const body = await bodyOf({ ...request, context: { ...request.context, systemPrompt: [CALLER_SYSTEM] } });
    expect(texts(body.system)).toEqual(texts(baseline.system));
    expect(texts(body.system)[1]).toContain("Tool contract:");
    expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM, "hello"]);
    expect(body.tools).toEqual(baseline.tools);
  });

  test("an assistant-leading tool exchange retains adjacent call and result messages", async () => {
    const request = parsed([
      { role: "assistant", content: [{ type: "toolCall", id: "toolu_read", name: "read", arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolCallId: "toolu_read", toolName: "read", content: "file contents", isError: false, timestamp: 0 },
    ], [CALLER_SYSTEM]);
    const body = await bodyOf(request);
    expect(body.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
    expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM]);
    expect(body.messages[1]?.content).toEqual([expect.objectContaining({ type: "tool_use", id: "toolu_read" })]);
    expect(body.messages[2]?.content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_read", content: "file contents" })]);
    expect(texts(body.system)).toEqual([CLAUDE_CODE_SYSTEM_INSTRUCTION]);
  });

  test("multiple caller instruction blocks retain their order", async () => {
    const body = await bodyOf(parsed([{ role: "user", content: "hello", timestamp: 0 }], [CALLER_SYSTEM, "Workspace instructions"]));
    expect(texts(body.messages[0]?.content)).toEqual([CALLER_SYSTEM + "\n\nWorkspace instructions", "hello"]);
  });

  test("an API-key provider keeps the caller system in the top-level array", async () => {
    const body = await bodyOf(
      parsed([{ role: "user", content: "hello", timestamp: 0 }], [CALLER_SYSTEM]),
      provider({ authMode: "key", apiKey: "sk-fixture" }),
    );

    expect(texts(body.system)).toEqual([CALLER_SYSTEM]);
    expect(texts(body.messages[0]?.content)).toEqual(["hello"]);
  });
});
