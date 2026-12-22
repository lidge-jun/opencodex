/**
 * OpenAI video understanding (#9564): a Files API video reference, the hosted video_read tool and its
 * call history reach a native Responses destination verbatim, while every translated wire refuses them
 * with unsupported_input_modality instead of answering about a video the model never saw.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { featuresFromResponsesBody } from "../../src/protocols/features";
import { untranslatedResponsesInputMedia } from "../../src/responses/input-media";
import { parseRequest } from "../../src/responses/parser";
import { handleResponses } from "../../src/server/responses";
import {
  hasMandatoryToolChoice, judgeBufferedRequiredTool, requiredToolContractOf,
} from "../../src/server/responses/combo-required-tool-contract";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
let releaseSpendHome: (() => void) | undefined;
let originalFetch: typeof fetch;
let sent: Array<{ url: string; body: Record<string, unknown> }> = [];

const reference = { type: "input_video_reference", execution: "server", file_id: "file-fixture-video" };
// Shapes follow the published Responses replay items: both call types require their id.
const metadataCall = { type: "video_metadata_call", id: "vmc_fixture", call_id: "call_meta", execution: "server", file_id: "file-fixture-video" };
const metadataOutput = {
  type: "video_metadata_call_output", call_id: "call_meta", execution: "server",
  output: { duration_seconds: 12, has_audio: true, width: 1280, height: 720 },
};
const readCall = {
  type: "video_read_call", id: "vrc_fixture", call_id: "call_read", status: "completed", execution: "server",
  file_id: "file-fixture-video", start_seconds: 0, end_seconds: 4, modalities: ["frames"], frames: { fps: 1 },
};
const readOutput = {
  type: "video_read_call_output", call_id: "call_read", execution: "server", status: "completed",
  output: { frames: [{ image_url: "data:image/png;base64,iVBORw0KGgo=", timestamp_seconds: 0.5 }] },
};
const history = [metadataCall, metadataOutput, readCall, readOutput];
function streamOf(item: Record<string, unknown>): string {
  return [
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item] } },
  ].map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}
let upstreamStream = streamOf(readCall);

beforeEach(() => {
  clearGenericFailoverHealth();
  originalFetch = globalThis.fetch;
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-video-read-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-video-read-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  sent = [];
  upstreamStream = streamOf(readCall);
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    sent.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(upstreamStream, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  clearGenericFailoverHealth();
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

function config(provider: "native" | "chat", unsupportedHostedTools?: string[]): OcxConfig {
  return {
    port: 0, hostname: "127.0.0.1", defaultProvider: provider,
    providers: {
      native: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-fixture",
        models: ["gpt-6.3-astra"], ...(unsupportedHostedTools ? { unsupportedHostedTools } : {}) },
      chat: { adapter: "openai-chat", baseUrl: "https://chat.example.test/v1", apiKey: "fixture-key", models: ["fixture-model"] },
    },
  } as OcxConfig;
}

function request(provider: "native" | "chat", input: unknown[], extra: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: provider === "native" ? "native/gpt-6.3-astra" : "chat/fixture-model", stream: true, input, ...extra }),
  });
}

const typedTurn = [{ type: "message", role: "user", content: [reference, { type: "input_text", text: "What happens?" }] }];
// SDK callers often omit the message type; the reference must not turn that into a parse error.
const untypedTurn = [{ role: "user", content: [reference, { type: "input_text", text: "What happens?" }] }, ...history];

describe("native Responses destination", () => {
  // store: false is how Codex sends every turn; the replayed call ids must survive the unstored id strip.
  test.each([["typed", typedTurn, {}], ["unstored untyped with call history", untypedTurn, { store: false }]] as const)(
    "forwards the %s video turn and the video_read declaration verbatim", async (_label, input, extra) => {
      const response = await handleResponses(request("native", [...input], {
        ...extra, tools: [{ type: "video_read", execution: "server" }], tool_choice: { type: "video_read" },
      }), config("native"), { model: "", provider: "" });
      expect(response.status).toBe(200);
      const relayed = await response.text();
      expect(relayed).toContain("video_read_call");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
      expect(sent[0]!.body.input).toEqual(input);
      expect(sent[0]!.body.tools).toEqual([{ type: "video_read", execution: "server" }]);
      expect(sent[0]!.body.tool_choice).toEqual({ type: "video_read" });
    });

  test("an operator can deny the hosted video_read declaration for a provider", async () => {
    // The deny list is a closed vocabulary validated on save; video_read must be a value an operator can persist.
    saveConfig(config("native", ["video_read"]));
    const loaded = loadConfig();
    expect(loaded.providers.native?.unsupportedHostedTools).toEqual(["video_read"]);
    const response = await handleResponses(request("native", [...typedTurn], {
      tools: [{ type: "video_read", execution: "server" }, { type: "function", name: "fixture_tool", parameters: { type: "object" } }],
    }), loaded, { model: "", provider: "" });
    await response.text();
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body.tools as Array<{ type: string }>).map(tool => tool.type)).toEqual(["function"]);
  });

  test("a video_read-only catalog still refuses a function call the caller never declared", async () => {
    // Like a search-only catalog, a hosted-only declaration is the caller's whole client tool surface.
    upstreamStream = streamOf({ type: "function_call", id: "fc_fixture", call_id: "call_invented", name: "invented_tool", arguments: "{}", status: "completed" });
    const response = await handleResponses(request("native", [...typedTurn], {
      tools: [{ type: "video_read", execution: "server" }],
    }), config("native"), { model: "", provider: "" });
    const relayed = await response.text();
    expect(sent).toHaveLength(1);
    expect(relayed).toContain("undeclared_tool_call");
  });
});

describe("translated destination", () => {
  const referenceOnly = [reference];
  test.each([
    ["a video reference", typedTurn],
    ["video_read call history", [{ role: "user", content: [{ type: "input_text", text: "again" }] }, ...history]],
    // Containers the translated parser flattens to text: the reference would vanish while siblings are answered.
    ["a video reference in a sub-agent message", [{ type: "agent_message", author: "child", content: [{ type: "input_text", text: "clip" }, ...referenceOnly] }]],
    ["a video reference in a local shell output", [{ type: "local_shell_call_output", call_id: "call_shell", output: [{ type: "input_text", text: "done" }, ...referenceOnly] }]],
    ["a video reference in a shell output", [
      { type: "shell_call", call_id: "call_sh", action: { commands: ["true"] }, status: "completed" },
      { type: "shell_call_output", call_id: "call_sh", output: [{ type: "input_text", text: "done" }, ...referenceOnly] },
    ]],
  ] as const)("refuses %s before any send instead of answering without the video", async (_label, input) => {
    const response = await handleResponses(request("chat", [...input]), config("chat"), { model: "", provider: "" });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("unsupported_input_modality");
    expect(sent).toHaveLength(0);
  });

  test("classifies each video understanding shape as untranslatable video", () => {
    for (const item of [{ role: "user", content: [reference] }, ...history]) {
      expect(untranslatedResponsesInputMedia(parseRequest({ model: "m", input: [item] })._rawBody)).toBe("video");
    }
    expect(untranslatedResponsesInputMedia({ input: [{ role: "user", content: [{ type: "input_text", text: "q" }] }] })).toBeUndefined();
    expect(untranslatedResponsesInputMedia({ input: [{ type: "agent_message", content: [{ type: "input_text", text: "q" }] }] })).toBeUndefined();
  });

  test("records the declaration as a hosted tool rather than a translatable function", () => {
    expect([...featuresFromResponsesBody({ tools: [{ type: "video_read", execution: "server" }] })]).toEqual(["request.hosted_tools"]);
  });
});

describe("required tool contract", () => {
  const tools = [{ type: "video_read", execution: "server" }, { type: "function", name: "fixture_tool", parameters: { type: "object" } }];

  test("tool_choice required stays enforced beside video_read and either video call satisfies it", async () => {
    const contract = requiredToolContractOf({ tools, tool_choice: "required" });
    expect(contract).toEqual({ kind: "any", hostedCallTypes: new Set(["video_metadata_call", "video_read_call"]) });
    const judge = (output: unknown[]) => judgeBufferedRequiredTool(
      Response.json({ status: "completed", output }), contract!,
    ).then(response => response.status);
    expect(await judge([metadataCall, { type: "message", role: "assistant", content: [] }])).toBe(200);
    expect(await judge([readCall])).toBe(200);
    expect(await judge([{ type: "message", role: "assistant", content: [] }])).toBe(502);
  });

  test("a forced video_read selector is a mandatory tool choice", () => {
    expect(hasMandatoryToolChoice({ tools, tool_choice: { type: "video_read" } })).toBe(true);
  });
});
