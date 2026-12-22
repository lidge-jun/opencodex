import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import { setClaudeUsagePreflightForTests } from "../../src/adapters/claude-cli/usage-admission";
import { getAdapterDefinition } from "../../src/adapters/registry";
import { handleResponses } from "../../src/server/responses";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const enc = new TextEncoder();

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  killed: boolean;
  exitCode: number | null;
  kill: (signal?: string) => boolean;
  written: string[];
}

function fakeChild(stdout: Uint8Array[]): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = Readable.from(stdout);
  child.stderr = Readable.from([]);
  child.written = [];
  child.stdin = new Writable({ write(chunk, _enc, cb) { child.written.push(String(chunk)); cb(); } });
  child.killed = false;
  child.exitCode = null;
  child.kill = () => { child.killed = true; return true; };
  setTimeout(() => { child.exitCode = 0; child.emit("close", 0); }, 3);
  return child;
}

function textDelta(text: string): Uint8Array {
  return enc.encode(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }) + "\n");
}

const initWithBridge = enc.encode('{"type":"system","subtype":"init","mcp_servers":[{"name":"opencodex","status":"connected"}]}\n');
const resultSuccess = enc.encode('{"type":"result","subtype":"success","is_error":false,"usage":{"input_tokens":4,"output_tokens":2}}\n');

function config(): OcxConfig {
  return { port: 0, defaultProvider: "claude-cli", providers: {
    "claude-cli": { adapter: "claude-cli", baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl, authMode: "key", selectedModels: ["claude-sonnet-5-5"] },
  } } as OcxConfig;
}

const originalCreate = getAdapterDefinition("claude-cli")!.create;
afterEach(() => {
  setClaudeUsagePreflightForTests();
  getAdapterDefinition("claude-cli")!.create = originalCreate;
});

function installAdapter(children: FakeChild[]) {
  let spawns = 0;
  let admissions = 0;
  const prompts: string[] = [];
  const definition = getAdapterDefinition("claude-cli")!;
  definition.create = provider => createClaudeCliAdapter(provider, {
    usageAdmission: async () => { admissions++; return { state: "unknown" }; },
    which: () => "/opt/homebrew/bin/claude",
    killGraceMs: 20,
    spawn: (_command, args) => {
      const promptFile = args[args.indexOf("--system-prompt-file") + 1];
      if (promptFile) prompts.push(readFileSync(promptFile, "utf8"));
      return children[spawns++] as unknown as ChildProcess;
    },
  });
  return { prompts, spawns: () => spawns, admissions: () => admissions };
}

const recordSchema = {
  type: "object",
  properties: { id: { type: "string" }, title: { type: "string" } },
  required: ["id", "title"],
  additionalProperties: false,
};
const lookupTool = {
  type: "function",
  name: "lookup_record",
  description: "Read one application record by id.",
  parameters: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
};

function toolCallFrame(index: number, id: string, name: string, args: string): Uint8Array {
  return enc.encode(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name } },
  }) + "\n" + JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } },
  }) + "\n" + JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_stop", index },
  }) + "\n" + JSON.stringify({
    type: "stream_event",
    event: { type: "message_stop" },
  }) + "\n");
}

describe("Claude CLI Responses structured output over HTTP", () => {
  test("a strict schema tool round trip returns a native function_call then validated final JSON", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const first = fakeChild([
      initWithBridge,
      toolCallFrame(0, "call_demo_1", "mcp__opencodex__lookup_record", '{"id":"demo-1"}'),
    ]);
    const second = fakeChild([
      initWithBridge,
      textDelta('{"id":"demo-1","title":"Example record"}'),
      resultSuccess,
    ]);
    const adapter = installAdapter([first, second]);
    const baseRequest = {
      model: "claude-cli/claude-sonnet-5-5",
      stream: false,
      store: true,
      input: "Read record demo-1 using lookup_record, then return its id and title.",
      tools: [lookupTool],
      text: { format: { type: "json_schema", name: "record_summary", strict: true, schema: recordSchema } },
    };
    try {
      const firstResponse = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(baseRequest),
      }), config(), { model: "", provider: "" });
      expect(firstResponse.status).toBe(200);
      const firstBody = await firstResponse.json() as { status: string; output: Array<Record<string, unknown>> };
      expect(firstBody.status).toBe("completed");
      const call = firstBody.output.find(item => item.type === "function_call");
      expect(call).toBeDefined();
      expect(call).toMatchObject({ type: "function_call", name: "lookup_record" });
      expect(typeof call!.call_id).toBe("string");
      expect((call!.call_id as string).length).toBeGreaterThan(0);
      expect(JSON.parse(call!.arguments as string)).toEqual({ id: "demo-1" });
      expect(firstBody.output.some(item => item.type === "message")).toBe(false);
      expect(adapter.spawns()).toBe(1);

      const secondRequest = {
        ...baseRequest,
        input: [
          { role: "user", content: "Read record demo-1 using lookup_record, then return its id and title." },
          { type: "function_call", call_id: call!.call_id, name: call!.name, arguments: call!.arguments },
          { type: "function_call_output", call_id: call!.call_id, output: '{"id":"demo-1","title":"Example record"}' },
        ],
      };
      const secondResponse = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(secondRequest),
      }), config(), { model: "", provider: "" });
      expect(secondResponse.status).toBe(200);
      const secondBody = await secondResponse.json() as { status: string; output: Array<Record<string, unknown>> };
      expect(secondBody.status).toBe("completed");
      const message = secondBody.output.find(item => item.type === "message");
      expect(message).toBeDefined();
      const text = ((message!.content as Array<{ type: string; text?: string }>) ?? [])
        .filter(part => part.type === "output_text")
        .map(part => part.text ?? "")
        .join("");
      expect(JSON.parse(text)).toEqual({ id: "demo-1", title: "Example record" });
      expect(adapter.spawns()).toBe(2);
      expect(adapter.admissions()).toBe(2);
      expect(adapter.prompts).toHaveLength(2);
      expect(adapter.prompts[0]).toContain("[Structured output contract]");
      expect(adapter.prompts[0]).toContain("record_summary");
      expect(adapter.prompts[1]).toContain("[Structured output contract]");
      expect(second.written.join("")).toContain("TOOL RESULT (call_id:");
      expect(second.written.join("")).toContain("Example record");
      expect(second.written.join("")).not.toContain("record_summary");
    } finally {
      releaseSpend();
    }
  });

  test("an unsupported strict schema is refused before executor preflight, admission or spawn", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const adapter = installAdapter([]);
    let preflightChecks = 0;
    setClaudeUsagePreflightForTests(async () => {
      preflightChecks++;
      return { state: "exhausted", checkedAt: Date.now(), resetAt: Date.now() + 60_000, message: "exhausted" };
    });
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          stream: false,
          input: "return a record",
          text: { format: { type: "json_schema", name: "record_summary", strict: true, schema: {
            type: "object", properties: { id: { type: "string" } }, required: ["id"],
          } } },
        }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(200);
      const body = await response.json() as { status: string; error: { type: string; code?: string; message: string } };
      expect(body.status).toBe("failed");
      expect(body.error).toMatchObject({ type: "invalid_request_error", code: "structured_output_schema_invalid" });
      expect(body.error.message).toContain("strict mode");
      expect(preflightChecks).toBe(0);
      expect(adapter.spawns()).toBe(0);
      expect(adapter.admissions()).toBe(0);
    } finally {
      releaseSpend();
    }
  });

  test("Chat Completions and Anthropic Messages surface the pre-spawn schema refusal before executor preflight or spawn", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const adapter = installAdapter([]);
    const strictSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    let preflightChecks = 0;
    setClaudeUsagePreflightForTests(async () => {
      preflightChecks++;
      return { state: "exhausted", checkedAt: Date.now(), resetAt: Date.now() + 60_000, message: "exhausted" };
    });
    try {
      const chat = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          stream: false,
          messages: [{ role: "user", content: "return a record" }],
          response_format: { type: "json_schema", json_schema: { name: "record_summary", strict: true, schema: strictSchema } },
        }),
      }), config(), { model: "", provider: "" });
      expect(chat.status).toBe(400);
      expect(await chat.json()).toMatchObject({
        error: { type: "invalid_request_error", code: "structured_output_schema_invalid" },
      });
      const messages = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          max_tokens: 16,
          stream: false,
          messages: [{ role: "user", content: "return a record" }],
          output_config: { format: { type: "json_schema", schema: {
            type: "object", properties: { id: { type: "string", format: "email" } }, required: ["id"],
          } } },
        }),
      }), config(), { model: "", provider: "" });
      expect(messages.status).toBe(400);
      expect(await messages.json()).toMatchObject({
        type: "error",
        error: { type: "invalid_request_error", code: "structured_output_schema_invalid" },
      });
      expect(preflightChecks).toBe(0);
      expect(adapter.spawns()).toBe(0);
      expect(adapter.admissions()).toBe(0);
    } finally {
      releaseSpend();
    }
  });

  test.each([
    ["missing schema with compatibility unset", undefined, { type: "json_schema" }],
    ["unrepresentable schema with compatibility shadow", "shadow", { type: "json_schema", schema: { description: "missing type" } }],
  ] as const)("a malformed Messages json_schema format is refused (%s) before preflight or spawn", async (_label, compatibility, format) => {
    const releaseSpend = acquireOwnedSpendHome();
    const adapter = installAdapter([]);
    let preflightChecks = 0;
    setClaudeUsagePreflightForTests(async () => {
      preflightChecks++;
      return { state: "available", checkedAt: Date.now() };
    });
    const cfg = {
      ...config(),
      ...(compatibility === undefined ? {} : { claudeCode: { compatibility } }),
    } as OcxConfig;
    try {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          max_tokens: 16,
          stream: false,
          messages: [{ role: "user", content: "return a record" }],
          output_config: { format },
        }),
      }), cfg, { model: "", provider: "" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        type: "error",
        error: { type: "invalid_request_error", code: "structured_output_schema_invalid" },
      });
      expect(preflightChecks).toBe(0);
      expect(adapter.spawns()).toBe(0);
      expect(adapter.admissions()).toBe(0);
    } finally {
      releaseSpend();
    }
  });

  test("Chat Completions returns the shared explicit error for non-conforming JSON", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const child = fakeChild([enc.encode('{"type":"system","subtype":"init"}\n'), textDelta('{"id":"demo-1"}'), resultSuccess]);
    const adapter = installAdapter([child]);
    try {
      const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          stream: false,
          messages: [{ role: "user", content: "return a record" }],
          response_format: { type: "json_schema", json_schema: { name: "record_summary", strict: true, schema: recordSchema } },
        }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        error: {
          type: "upstream_error",
          code: "structured_output_not_conforming",
          message: "The provider's final output did not conform to the requested structured output format.",
        },
      });
      expect(adapter.spawns()).toBe(1);
    } finally {
      releaseSpend();
    }
  });

  test("Anthropic Messages returns the shared explicit api_error for non-conforming JSON", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const child = fakeChild([enc.encode('{"type":"system","subtype":"init"}\n'), textDelta('{"id":"demo-1"}'), resultSuccess]);
    const adapter = installAdapter([child]);
    try {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          max_tokens: 16,
          stream: false,
          messages: [{ role: "user", content: "return a record" }],
          output_config: { format: { type: "json_schema", schema: recordSchema } },
        }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(502);
      const body = await response.json() as { type: string; error: Record<string, unknown> };
      expect(body).toMatchObject({
        type: "error",
        error: {
          type: "api_error",
          code: "structured_output_not_conforming",
          message: "The provider's final output did not conform to the requested structured output format.",
        },
      });
      expect(JSON.stringify(body)).not.toContain("overloaded_error");
      expect(adapter.spawns()).toBe(1);
    } finally {
      releaseSpend();
    }
  });

  test("non-conforming final JSON returns an incomplete Responses body with the shared reason", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const child = fakeChild([initWithBridge, textDelta('{"id":"demo-1"}'), resultSuccess]);
    const adapter = installAdapter([child]);
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          stream: false,
          input: "return a record",
          text: { format: { type: "json_schema", name: "record_summary", strict: true, schema: recordSchema } },
        }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(200);
      const body = await response.json() as { status: string; output: unknown[]; incomplete_details: Record<string, unknown> };
      expect(body.status).toBe("incomplete");
      expect(body.output).toEqual([]);
      expect(body.incomplete_details).toMatchObject({
        reason: "structured_output_not_conforming",
        retryable: false,
      });
      expect(adapter.spawns()).toBe(1);
    } finally {
      releaseSpend();
    }
  });

  test("streaming Responses delivers a non-conforming final JSON as a Codex-terminal response.failed", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    const child = fakeChild([initWithBridge, textDelta('{"id":"demo-1"}'), resultSuccess]);
    const adapter = installAdapter([child]);
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          model: "claude-cli/claude-sonnet-5-5",
          stream: true,
          input: "return a record",
          text: { format: { type: "json_schema", name: "record_summary", strict: true, schema: recordSchema } },
        }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(200);
      const wire = await response.text();
      expect(wire).toContain("event: response.failed");
      expect(wire).not.toContain("event: response.incomplete");
      expect(wire).toContain('"code":"invalid_prompt"');
      expect(wire).toContain('"message":"The provider\'s final output did not conform to the requested structured output format."');
      expect(wire).not.toContain('"text":"{\\"id\\":\\"demo-1\\"}"');
      expect(adapter.spawns()).toBe(1);
    } finally {
      releaseSpend();
    }
  });
});
