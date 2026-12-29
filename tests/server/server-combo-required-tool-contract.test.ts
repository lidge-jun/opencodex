import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagementRequest as Request } from "../helpers/management-auth";
import { comboProviderFactory } from "../helpers/combo-provider";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { addFinalRequestLog, clearRequestLogsForTests, type RequestLogContext } from "../../src/server/request-log";
import {
  clearResponseStateForTests,
  flushResponseState,
  responseStatePersistPendingForTests,
} from "../../src/responses/state";
import type { OcxConfig } from "../../src/types";
import { item as hostedImage } from "../fixtures/hosted-image-display";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { deliverPassthroughResponse } from "../../src/server/responses/passthrough-delivery";
import { encryptedInput } from "../helpers/agent-task-recovery";

/**
 * #7456: a Responses combo child that answers a `tool_choice`-required request with a buffered
 * `status: "completed"` body carrying zero call items is a false success. The combo used to
 * accept any 200 before commit, so the client received `completed` with nothing to execute and
 * its agent loop ended silently — the hop machinery was only reachable from a non-OK response.
 *
 * The scope is exactly the safe half of the issue's acceptance criteria: buffered non-streaming
 * successful children, requests that explicitly require a tool, judged before any commit.
 * The streaming sibling now owns terminal judgment after commitment; its control below pins
 * that the buffered fallback never replays visible text.
 */

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const provider = comboProviderFactory(() => undefined);
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-combo-required-tool-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-combo-required-tool-"));
  process.env.OPENCODEX_HOME = testDir;
  // Direct handler dispatches need the writer lease that startServer normally holds.
  releaseSpendHome = acquireOwnedSpendHome();
  clearComboSelectionState();
  clearComboRecallForTests();
  clearComboTargetCooldowns();
  clearKeyCooldowns();
  clearCodexUpstreamHealth();
  clearRequestLogsForTests();
  clearResponseStateForTests();
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  let responseStatePending = true;
  try {
    for (const server of servers.splice(0)) await server.stop(true);
    await flushResponseState();
    responseStatePending = responseStatePersistPendingForTests();
  } finally {
    clearResponseStateForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    isolatedCodexHome?.restore();
    isolatedCodexHome = null;
    if (testDir) removeTreeWithRetry(testDir);
    clearComboSelectionState();
    clearComboRecallForTests();
    clearComboTargetCooldowns();
    clearKeyCooldowns();
    clearCodexUpstreamHealth();
    clearRequestLogsForTests();
  }
  expect(responseStatePending).toBe(false);
});

/** Loopback upstream whose lifetime the afterEach owns. */
function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function baseUrl(server: ReturnType<typeof Bun.serve>): string {
  return `${server.url.toString().replace(/\/$/, "")}/v1`;
}

function comboConfig(providers: OcxConfig["providers"]): OcxConfig {
  return {
    port: 0,
    defaultProvider: Object.keys(providers)[0]!,
    providers,
    combos: {
      free: {
        strategy: "failover",
        targets: Object.keys(providers).map((name, index) => ({ provider: name, model: `m${index + 1}` })),
      },
    },
  };
}

/** A completed buffered Responses body whose output is only a text message. */
function completedNoCall(model: string, text: string): Record<string, unknown> {
  return {
    id: `resp-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{
      id: "msg_a",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

/** A completed buffered Responses body whose only output item is a tool call. */
function completedWithCall(
  model: string,
  name: string,
  itemType: "function_call" | "custom_tool_call" = "function_call",
): Record<string, unknown> {
  return {
    id: `resp-call-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{ id: `call_${model}`, type: itemType, name, call_id: `call_${model}`, arguments: "{}" }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

/** A completed buffered Responses body whose only output item is a hosted-tool call. */
function completedWithHostedCall(model: string, itemType: string): Record<string, unknown> {
  return {
    id: `resp-hosted-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{ id: `hs_${model}`, type: itemType, status: "completed" }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

const tools = [{ type: "function", name: "shell", parameters: { type: "object" } }];

function requiredRequest(extra: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/free", input: "hello", stream: false, tools, ...extra }),
  });
}

describe("combo required-tool contract on buffered children (#7456)", () => {
  test("checks mandatory tool support on the redirected wire for an ACP selector", async () => {
    let sends = 0;
    const upstream = serve(async request => {
      sends++;
      expect(await request.json()).toMatchObject({ model: "m2", tool_choice: "required" });
      return Response.json(completedWithCall("m2", "shell"));
    });
    const config = comboConfig({ a: { adapter: "agy-acp", baseUrl: "https://fixture.invalid", models: ["m1"] } });
    config.providers.b = provider("openai-responses", baseUrl(upstream), "key-b");
    config.blockedModelRedirects = { m1: "b/m2" };
    const response = await handleResponsesWith(config, requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ output: [{ type: "function_call", name: "shell" }] });
    expect(sends).toBe(1);
  });

  test.each(["chat", "chat-fast", "chat-effort", "chat-only", "wire-chat", "virtual-chat", "other-provider", "unknown-virtual"])(
    "virtual Chat eligibility follows the actual wire policy: %s", async mode => {
      const virtual = mode === "unknown-virtual" ? "gpt-5.6-sol-pro-unknown" : "gpt-5.6-sol-pro";
      const wire = "gpt-5.6-sol", name = mode === "other-provider" ? "fixture" : "openai-apikey";
      const sent: Array<{ path: string; model: string; tool_choice: unknown }> = [];
      const fetchWire = (async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; tool_choice: unknown };
        const path = new URL(input instanceof globalThis.Request ? input.url : String(input)).pathname; sent.push({ path, ...body });
        return path.endsWith("/responses") ? Response.json(completedNoCall(body.model, "virtual wire response"))
          : Response.json({ id: "chat-virtual", object: "chat.completion", choices: [{ index: 0,
            message: { role: "assistant", content: null, tool_calls: [{ id: "call_search", type: "function",
              function: { name: "tool_search", arguments: '{"query":"lookup"}' } }] }, finish_reason: "tool_calls" }] });
      }) as typeof fetch;
      const primary = provider(mode === "wire-chat" || mode === "virtual-chat" ? "openai-responses" : "openai-chat", "https://api.openai.com/v1", "key-a", {
        fetch: fetchWire,
        models: [virtual], autoToolChoiceOnlyModels: [mode === "virtual-chat" ? virtual : wire],
        // The registry defaults this provider to Responses; explicit per-model overrides
        // distinguish virtual and wire policy, rather than relying on the provider fallback.
        ...(mode.startsWith("chat") ? { modelAdapters: { [virtual]: "openai-chat", [wire]: "openai-chat" } }
          : mode === "wire-chat" ? { modelAdapters: { [wire]: "openai-chat" } }
          : mode === "virtual-chat" || mode === "unknown-virtual" ? { modelAdapters: { [virtual]: "openai-chat" } } : {}),
      });
      const cfg = comboConfig({ [name]: primary, ...(mode === "chat-only" ? {} : { backup: provider("openai-chat", "https://backup.fixture.invalid/v1", "key-b", { fetch: fetchWire }) }) });
      cfg.combos!.free!.targets[0]!.model = virtual + (mode === "chat-fast" ? "--fast" : mode === "chat-effort" ? "--high" : "");
      cfg.cursorEffortRows = mode === "chat-effort";
      const response = await handleResponses(requiredRequest({ tools: [{ type: "tool_search" }], tool_choice: { type: "tool_search" } }), cfg, {} as RequestLogContext);
      if (mode === "chat-only") {
        expect(response.status).toBe(503); expect(await response.text()).toContain("mandatory tool_choice"); expect(sent).toEqual([]); return;
      }
      expect(response.status).toBe(200); await response.text();
      expect(sent).toHaveLength(1);
      if (mode.startsWith("chat") || mode === "wire-chat") {
        expect(sent[0]).toMatchObject({ model: "m2", path: "/v1/chat/completions", tool_choice: { type: "function", function: { name: "tool_search" } } });
      } else if (mode === "virtual-chat") {
        expect(sent[0]).toMatchObject({ model: wire, path: "/v1/responses", tool_choice: { type: "function", name: "tool_search" } });
      } else expect(sent[0]).toMatchObject({ model: virtual, path: "/v1/chat/completions", tool_choice: { type: "function", function: { name: "tool_search" } } });
    });

  for (const choice of ["required", { type: "function", name: "tool_search" }, { type: "tool_search" },
    { type: "allowed_tools", mode: "required", tools: [{ type: "tool_search" }] }]) {
    for (const [backup, suffix] of [[false, ""], [true, ""], [false, "--fast"], [true, "--fast"], [false, "--high"], [true, "--high"]] as const) {
      test(`auto-only Chat cannot consume a mandatory choice (${JSON.stringify(choice)}, backup=${backup}, suffix=${suffix})`, async () => {
        const sent: Array<{ model: string; tool_choice: unknown }> = [];
        const upstream = serve(async request => {
          const body = await request.json() as { model: string; tool_choice: unknown }; sent.push(body);
          return Response.json({ id: "chat-auto-policy", object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{
              id: "call_search", type: "function", function: { name: "tool_search", arguments: '{"query":"lookup"}' },
            }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        });
        const providers = { a: provider("openai-chat", baseUrl(upstream), "key-a", { autoToolChoiceOnlyModels: ["m1"] }),
          ...(backup ? { b: provider("openai-chat", baseUrl(upstream), "key-b") } : {}) };
        const cfg = comboConfig(providers);
        cfg.cursorEffortRows = suffix === "--high";
        cfg.combos!.free!.targets[0]!.model += suffix;
        const response = await handleResponses(requiredRequest({ tools: [{ type: "tool_search" }], tool_choice: choice }),
          cfg, {} as RequestLogContext);
        expect(response.status).toBe(backup ? 200 : 503);
        const text = await response.text();
        if (!backup) { expect(text).toContain("mandatory tool_choice"); expect(sent).toEqual([]); }
        else {
          expect(sent).toHaveLength(1); expect(sent[0]?.model).toBe("m2");
          expect(sent[0]?.tool_choice).toEqual(typeof choice === "string" || choice.type === "allowed_tools"
            ? "required" : { type: "function", function: { name: "tool_search" } });
        }
      });
    }
  }

  for (const choice of [{ type: "computer_use" },
    { type: "allowed_tools", mode: "required", tools: [{ type: "mcp", server_label: "docs", name: null }] }]) {
    test(`untranslatable mandatory Chat choice skips before send: ${JSON.stringify(choice)}`, async () => {
      let chatSends = 0; let backupSends = 0;
      const chat = provider("openai-chat", "https://chat.fixture.invalid/v1", "key-a", {
        fetch: (async () => { chatSends++; throw new Error("unexpected Chat send"); }) as typeof fetch });
      const backup = serve(() => { backupSends++; return Response.json(completedNoCall("m2", "eligible Responses target")); });
      const response = await handleResponses(requiredRequest({ tool_choice: choice }),
        comboConfig({ a: chat, b: provider("openai-responses", baseUrl(backup), "key-b") }), {} as RequestLogContext);
      expect(response.status).toBe(200); expect(await response.text()).toContain("eligible Responses target");
      expect(chatSends).toBe(0); expect(backupSends).toBe(1);
    });
    test(`untranslatable mandatory Chat choice fails closed without a backup: ${JSON.stringify(choice)}`, async () => {
      let sends = 0;
      const chat = provider("openai-chat", "https://chat.fixture.invalid/v1", "key-a", {
        fetch: (async () => { sends++; throw new Error("unexpected Chat send"); }) as typeof fetch });
      const response = await handleResponses(requiredRequest({ tool_choice: choice }), comboConfig({ a: chat }), {} as RequestLogContext);
      expect(response.status).toBe(503); expect(await response.text()).toContain("mandatory tool_choice");
      expect(sends).toBe(0);
    });
  }

  for (const [carrier, extra] of [
    ["tools", { tools: [{ type: "file_search" }], tool_choice: "required" }],
    ["additional_tools", {
      tools: [], tool_choice: "required",
      input: [{ role: "user", content: "hi" }, { type: "additional_tools", tools: [{ type: "file_search" }] }],
    }],
    ["tool_search_output", {
      tools: [], tool_choice: "required",
      input: [{ role: "user", content: "hi" },
        { type: "tool_search_output", call_id: "ts_1", status: "completed", tools: [{ type: "file_search" }] }],
    }],
  ] as const) {
    test(`parsed-catalog mandatory refusal hops the combo to a compatible child: ${carrier}`, async () => {
      // The static eligibility check runs without the parsed catalog, so a hosted-only
      // declaration that buildTools drops still looks preservable to it. Request preparation
      // is the first point that sees the empty catalog — its refusal must keep the local
      // refusal identity or the combo reports the child's bare 400 instead of hopping.
      let chatSends = 0;
      const bodies: unknown[] = [];
      const backup = serve(async request => {
        bodies.push(await request.json());
        return Response.json(completedWithHostedCall("m2", "file_search_call"));
      });
      const chat = provider("openai-chat", "https://chat.fixture.invalid/v1", "key-a", {
        fetch: (async () => { chatSends++; throw new Error("unexpected Chat send"); }) as typeof fetch });
      const response = await handleResponsesWith(comboConfig({
        a: chat,
        b: provider("openai-responses", baseUrl(backup), "key-b"),
      }), requiredRequest(extra));
      expect(response.status).toBe(200);
      await response.text();
      expect(chatSends).toBe(0);
      expect(bodies).toHaveLength(1);
    });
    test(`parsed-catalog mandatory refusal reports combo exhaustion: ${carrier}`, async () => {
      let sends = 0;
      const chat = provider("openai-chat", "https://chat.fixture.invalid/v1", "key-a", {
        fetch: (async () => { sends++; throw new Error("unexpected Chat send"); }) as typeof fetch });
      const response = await handleResponsesWith(comboConfig({ a: chat }), requiredRequest(extra));
      expect(response.status).toBe(503);
      const { error } = await response.json() as { error: { message: string; combo?: unknown } };
      expect(error.message).toContain("attempted targets cannot preserve mandatory tool_choice");
      // #7965: the same refusal is machine-readable as an unsupported request.
      expect(error.combo).toEqual({ cause: "unsupported", targets: 1, attempted: 1, causes: { unsupported: 1 } });
      expect(sends).toBe(0);
    });
  }

  test("a mandatory tool_choice refusal keeps a cooling target's quota class (#7965)", async () => {
    let sends = 0;
    const chat = provider("openai-chat", "https://chat.fixture.invalid/v1", "key-a", {
      fetch: (async () => { sends++; throw new Error("unexpected Chat send"); }) as typeof fetch });
    const responses = provider("openai-responses", "https://responses.fixture.invalid/v1", "key-b", {
      fetch: (async () => { sends++; throw new Error("unexpected Responses send"); }) as typeof fetch });
    // The compatible target is cooling after a 429, so it is skipped, not unsupported.
    coolComboTarget("free", { provider: "b", model: "m2" }, { retryAfter: "120", status: 429 });
    const response = await handleResponsesWith(comboConfig({ a: chat, b: responses }),
      requiredRequest({ tools: [{ type: "file_search" }], tool_choice: "required" }));
    expect(response.status).toBe(503);
    const { error } = await response.json() as { error: { combo?: unknown } };
    expect(error.combo).toEqual({ cause: "mixed", targets: 2, attempted: 1, causes: { unsupported: 1, quota: 1 } });
    expect(sends).toBe(0);
  });

  test.each(["ordinary", "exact-suffix", "disabled-fast"])("translated Chat child preserves forced tool_search on its actual wire: %s", async mode => {
    const bodies: unknown[] = [];
    const upstream = serve(async request => {
      bodies.push(await request.json());
      return Response.json({ id: "chat-forced-search", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{
          id: "call_search", type: "function", function: { name: "tool_search", arguments: '{"query":"lookup"}' },
        }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    const model = mode === "ordinary" ? "m1" : "m1--fast";
    const cfg = comboConfig({ a: provider("openai-chat", baseUrl(upstream), "key-a", {
      autoToolChoiceOnlyModels: [mode === "ordinary" ? "another-model" : "m1"],
      ...(mode === "exact-suffix" ? { models: [model] } : {}),
    }) });
    cfg.combos!.free!.targets[0]!.model = model;
    if (mode === "disabled-fast") cfg.fastRows = false;
    const response = await handleResponses(requiredRequest({ tools: [{ type: "tool_search" }],
      tool_choice: { type: "tool_search" } }), cfg, {} as RequestLogContext);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("tool_search");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model, tool_choice: { type: "function", function: { name: "tool_search" } } });
  });

  test.each(["auto", "none"])("auto-only Chat retains optional %s behavior on its wire", async choice => {
    const bodies: unknown[] = [];
    const upstream = serve(async request => { bodies.push(await request.json());
      return Response.json({ id: "chat-optional", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "optional done" }, finish_reason: "stop" }] }); });
    const response = await handleResponses(requiredRequest({ tool_choice: choice }), comboConfig({
      a: provider("openai-chat", baseUrl(upstream), "key-a", { autoToolChoiceOnlyModels: ["m1"] }),
    }), {} as RequestLogContext);
    expect(response.status).toBe(200); expect(await response.text()).toContain("optional done");
    expect(bodies).toHaveLength(1); expect(bodies[0]).toMatchObject({ model: "m1" });
    if (choice === "auto") expect(bodies[0]).toMatchObject({ tool_choice: "auto" });
    else { expect(bodies[0]).not.toHaveProperty("tools"); expect(bodies[0]).not.toHaveProperty("tool_choice"); }
  });

  for (const choice of [{ type: "web_search" }, { type: "mcp", server_label: "docs" },
    { type: "tool_search" }, { type: "computer_use" }, { type: "image_gen" },
    { type: "mcp", server_label: "docs", name: null },
    { type: "allowed_tools", mode: "required", tools: [{ type: "mcp", server_label: "docs", name: null }] }]) {
    for (const stream of [false, true]) {
      test(`direct hosted choice skips Meta before send (${JSON.stringify(choice)}, stream=${stream})`, async () => {
        const bodies: unknown[] = []; let metaSends = 0;
        const upstream = serve(async request => {
          bodies.push(await request.json());
          const response = completedNoCall("m2", "hosted terminal owner");
          return stream ? new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
            { headers: { "content-type": "text/event-stream" } }) : Response.json(response);
        });
        const declaration = choice.type === "mcp" ? { ...choice, server_url: "https://docs.example.invalid/mcp" } : choice;
        const response = await handleResponsesWith(comboConfig({
          a: provider("openai-responses", "https://api.meta.ai/v1", "key-a", {
            fetch: (async () => { metaSends++; throw new Error("unexpected Meta send"); }) as typeof fetch }),
          b: provider("openai-responses", baseUrl(upstream), "key-b"),
        }), requiredRequest({ tools: [declaration], tool_choice: choice, stream }));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("hosted terminal owner");
        expect(metaSends).toBe(0); expect(bodies).toHaveLength(1);
        // Noncanonical Responses targets retain the existing private tool-search lowering.
        const upstreamChoice = choice.type === "tool_search" ? { type: "function", name: "tool_search" } : choice;
        expect(bodies[0]).toMatchObject({ tool_choice: upstreamChoice });
      });
    }
    test(`direct hosted choice reports all-Meta exhaustion (${JSON.stringify(choice)})`, async () => {
      let sends = 0;
      const meta = provider("openai-responses", "https://api.meta.ai/v1", "key-a", {
        fetch: (async () => { sends++; throw new Error("unexpected Meta send"); }) as typeof fetch });
      const response = await handleResponsesWith(comboConfig({ a: meta, b: meta }), requiredRequest({ tool_choice: choice }));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("mandatory tool_choice");
      expect(sends).toBe(0);
    });
  }
  test("direct hosted selectors keep their terminal owner and reject malformed selector shapes", async () => {
    const { hasMandatoryToolChoice, requiredToolContractOf } = await import("../../src/server/responses/combo-required-tool-contract");
    const { createComboRequiredToolStreamGuard } = await import("../../src/server/responses/combo-required-tool-stream");
    for (const choice of [{ type: "web_search" }, { type: "mcp", server_label: "docs" }, { type: "tool_search" },
      { type: "mcp", server_label: "docs", name: null }, { type: "computer_use" }, { type: "image_gen" }]) {
      const body = { tools: [choice], tool_choice: choice };
      expect(hasMandatoryToolChoice(body)).toBe(true);
      expect(requiredToolContractOf(body)).toBeUndefined();
      expect(createComboRequiredToolStreamGuard(body, new Set())).toBeUndefined();
    }
    for (const choice of [{ type: "web_search", name: 5 }, { type: "web_search", name: " " },
      { type: "mcp" }, { type: "mcp", server_label: 5 }, { type: "mcp", server_label: " " },
      { type: "mcp", server_label: "docs", name: " " }, { type: "mcp", server_label: "docs", name: 123 },
      { type: "function", name: null }, { type: "custom", name: null }, { type: "unknown_hosted" }]) {
      expect(hasMandatoryToolChoice({ tool_choice: choice })).toBe(false);
    }
  });
  for (const choice of ["required", { type: "function", name: "shell" },
    { type: "allowed_tools", mode: "required", tools: [{ type: "function", name: "shell" }] }]) {
  test(`Meta mandatory tool choice selects the next target before send (#7964): ${JSON.stringify(choice)}`, async () => {
    const bodies: unknown[] = [];
    let metaSends = 0;
    const b = serve(async request => {
      bodies.push(await request.json());
      return Response.json(completedWithCall("m2", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", "https://api.meta.ai/v1", "key-a", { fetch: (async () => { metaSends++; throw new Error("unexpected Meta send"); }) as typeof fetch }),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({ tool_choice: choice }));
    expect(response.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(metaSends).toBe(0);
    expect(bodies[0]).toMatchObject({ tool_choice: choice });
  });
  }
  for (const choice of ["auto", "none"]) {
    test(`Meta accepts ${choice} without a hop`, async () => {
      let sends = 0;
      const meta = provider("openai-responses", "https://api.meta.ai/v1", "key-a", {
        fetch: (async () => { sends++; return Response.json(completedNoCall("m1", "meta")); }) as typeof fetch,
      });
      const response = await handleResponsesWith(comboConfig({ a: meta }), requiredRequest({ tool_choice: choice }));
      expect(response.status).toBe(200);
      expect(sends).toBe(1);
    });
  }
  test("malformed choice remains a local Meta 400", async () => {
    let sends = 0;
    const meta = provider("openai-responses", "https://api.meta.ai/v1", "key-a", {
      fetch: (async () => { sends++; throw new Error("unexpected send"); }) as typeof fetch,
    });
    const response = await handleResponsesWith(comboConfig({ a: meta }), requiredRequest({ tool_choice: { type: "function" } }));
    expect(response.status).toBe(400);
    expect(sends).toBe(0);
  });
  test("#7982 chat configuration with Responses override skips Meta", async () => {
    const bodies: unknown[] = [];
    const next = serve(async request => { bodies.push(await request.json()); return Response.json(completedWithCall("m2", "shell")); });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-chat", "https://api.meta.ai/v1", "key-a", { modelAdapters: { m1: "openai-responses" } }),
      b: provider("openai-responses", baseUrl(next), "key-b"),
    }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ tool_choice: "required" });
  });
  test("#7982 Responses configuration with Chat override sends to Meta Chat", async () => {
    let sends = 0;
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", "https://api.meta.ai/v1", "key-a", {
        modelAdapters: { m1: "openai-chat" },
        fetch: (async () => { sends++; return Response.json({ id: "chat-1", object: "chat.completion", model: "m1", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "shell", arguments: "{}" } }] } }] }); }) as typeof fetch,
      }),
    }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    await response.text();
    expect(sends).toBe(1);
  });
  test("#7982 unknown and malformed hosted selectors do not exclude Meta", async () => {
    const { hasMandatoryToolChoice } = await import("../../src/server/responses/combo-required-tool-contract");
    for (const entry of [{ type: "not_a_tool" }, { type: "web_search", name: 5 }, { type: "mcp" }, { type: "mcp", server_label: 5 }]) {
      const choice = { type: "allowed_tools", mode: "required", tools: [entry] };
      expect(hasMandatoryToolChoice({ tool_choice: choice })).toBe(false);
      const response = await handleResponsesWith(comboConfig({ a: provider("openai-responses", "https://api.meta.ai/v1", "key-a") }), requiredRequest({ tool_choice: choice }));
      expect(response.status).toBe(400);
    }
    for (const entry of [{ type: "web_search" }, { type: "mcp", server_label: "docs" }]) {
      expect(hasMandatoryToolChoice({ tool_choice: { type: "allowed_tools", mode: "required", tools: [entry] } })).toBe(true);
    }
  });
  test("#7982 encrypted recovery selection cannot pick a Meta target", async () => {
    const response = await handleResponsesWith(comboConfig({ a: provider("openai-responses", "https://api.meta.ai/v1", "key-a") }),
      requiredRequest({ input: encryptedInput(), tool_choice: "required" }));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("mandatory tool_choice");
  });
  for (const [extra, expectedUrl] of [
    [{ responsesPath: "/other/responses" }, "https://api.meta.ai/other/responses"],
    [{ authMode: "forward" as const, responsesPath: "/ignored" }, "https://api.meta.ai/responses"],
  ] as const) {
    test(`#7982 resolved Meta URL excludes mandatory choice: ${JSON.stringify(extra)}`, async () => {
      const response = await handleResponsesWith(comboConfig({ a: provider("openai-responses", "https://api.meta.ai", "key-a", extra) }), requiredRequest({ tool_choice: "required" }));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("mandatory tool_choice");
      let sentUrl = "";
      const auto = await handleResponsesWith(comboConfig({ a: provider("openai-responses", "https://api.meta.ai", "key-a", {
        ...extra, fetch: (async input => { sentUrl = String(input); return Response.json(completedNoCall("m1", "meta")); }) as typeof fetch,
      }) }), requiredRequest({ tool_choice: "auto" }));
      expect(auto.status).toBe(200);
      expect(sentUrl).toBe(expectedUrl);
    });
  }
  test("selector eligibility recognizes custom choices and abstains on malformed allowed lists", async () => {
    const { hasMandatoryToolChoice } = await import("../../src/server/responses/combo-required-tool-contract");
    expect(hasMandatoryToolChoice({ tool_choice: { type: "custom", name: "shell" } })).toBe(true);
    for (const choice of [
      { type: "function", name: "" },
      { type: "allowed_tools", mode: "required", tools: [] },
      { type: "allowed_tools", mode: "required", tools: [{ type: "function" }] },
      { type: "allowed_tools", mode: "required", tools: [{ type: 5 }] },
      { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "shell" }] },
    ]) expect(hasMandatoryToolChoice({ tool_choice: choice })).toBe(false);
  });
  test("all Meta targets report the mandatory choice constraint", async () => {
    const meta = provider("openai-responses", "https://api.meta.ai/v1", "key-a");
    const response = await handleResponsesWith(comboConfig({ a: meta, b: meta }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("mandatory tool_choice");
  });
  test("a non-Meta first target remains eligible for mandatory tools", async () => {
    let sends = 0;
    const upstream = serve(() => { sends++; return Response.json(completedWithCall("m1", "shell")); });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(upstream), "key-a"),
      b: provider("openai-responses", "https://api.meta.ai/v1", "key-b"),
    }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    expect(sends).toBe(1);
  });
  test("streaming mandatory choice skips Meta before the first send", async () => {
    const bodies: Record<string, unknown>[] = [];
    const upstream = serve(async request => {
      bodies.push(await request.json() as Record<string, unknown>);
      const payload = completedWithCall("m2", "shell");
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response: payload })}\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", "https://api.meta.ai/v1", "key-a"),
      b: provider("openai-responses", baseUrl(upstream), "key-b"),
    }), requiredRequest({ stream: true, tool_choice: "required" }));
    expect(response.status).toBe(200);
    await response.text();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.tool_choice).toBe("required");
  });
  test("a folded-SSE contract failure settles reported usage without completion effects", async () => {
    let effects = 0;
    let settled: unknown;
    const context: RequestLogContext = { provider: "fixture", model: "m1", spendTracker: { settle(usage) { settled = usage; } } };
    const request = requiredRequest({ tools: [...tools, { type: "image_generation" }], tool_choice: { type: "function", name: "shell" } });
    const result = await deliverCanonicalBufferedImage(request, hostedImage, () => { effects++; }, context);
    expect(result.status).toBe(400);
    addFinalRequestLog("folded-required-tool", Date.now(), context, result.status, undefined, () => {});
    expect(settled).toMatchObject({ inputTokens: 7, outputTokens: 2 });
    expect(effects).toBe(0);
  });
  test("buffered image display validation precedes completion effects", async () => {
    let effects = 0;
    const request = requiredRequest({ tools: [{ type: "image_generation" }], tool_choice: "required" });
    request.headers.set("originator", "Codex Desktop");
    const result = await deliverCanonicalBufferedImage(request, {
      ...hostedImage, internal_chat_message_metadata_passthrough: { value: "x".repeat(256 * 1024) },
    }, () => { effects++; });
    expect(result.status).toBe(502);
    expect(effects).toBe(0);
  });
  for (const format of ["json", "sse"]) for (const named of [false, true]) {
    test(`local Codex image display preserves required-tool evidence (${format}, named=${named})`, async () => {
      let sends = 0;
      const upstream = serve(() => {
        sends++;
        const payload = { id: "resp_image_required", object: "response", status: "completed", model: "m1", output: [hostedImage] };
        return format === "json" ? Response.json(payload) : new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: payload })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      });
      const config = comboConfig({ a: provider("openai-responses", baseUrl(upstream), "key-a") });
      const request = new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", originator: "Codex Desktop" },
        body: JSON.stringify({ model: "combo/free", input: "synthetic image", stream: false,
          tools: [...tools, { type: "image_generation" }],
          tool_choice: named ? { type: "function", name: "shell" } : "required" }),
      });
      const response = format === "sse" ? await deliverCanonicalBufferedImage(request) : await handleResponses(request, config, { model: "", provider: "" }, {
        admission: { kind: "loopback", source: "loopback" }, inboundWire: "responses",
      });
      expect(sends).toBe(format === "sse" ? 0 : 1);
      expect(response.status).toBe(named ? 400 : 200);
      const body = await response.text();
      if (named) {
        expect(body).toContain("required_tool_contract_unsatisfied");
        expect(response.headers.get("x-should-retry")).toBe("false");
      } else {
        expect(body).toContain("Generated image");
        expect(body).not.toContain("image_generation_call");
      }
    });
  }

  test("buffered completed with zero call items hops when tool_choice requires a tool", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedNoCall("m1", "false success text"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedWithCall("m2", "shell"));
    });
    const parent: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({ tool_choice: "required" }), parent);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("call_m2");
    expect(body).not.toContain("false success text");
    expect(hits).toEqual(["a", "b"]);
    expect(parent).toMatchObject({
      provider: "combo",
      model: "combo/free",
      resolvedModel: "m2",
      attempts: [
        { ordinal: 1, provider: "a", model: "m1", status: 502 },
        { ordinal: 2, provider: "b", model: "m2" },
      ],
    });
  });

  test("a named tool_choice violation hops; a matching call is accepted", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithCall("m1", "web"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedWithCall("m2", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({
      tool_choice: { type: "function", name: "shell" },
      // Declare BOTH tools: with `web` undeclared the existing undeclared-tool guard would be
      // what hops, and the named-choice arm of the contract would go untested.
      tools: [
        { type: "function", name: "shell", parameters: { type: "object" } },
        { type: "function", name: "web", parameters: { type: "object" } },
      ],
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("call_m2");
    expect(hits).toEqual(["a", "b"]);
  });

  test("a satisfied required contract is accepted on the first target", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithCall("m1", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("call_m1");
    expect(hits).toEqual(["a"]);
  });

  test("a custom_tool_call item satisfies a required contract", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithCall("m1", "apply_patch", "custom_tool_call"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({
      tool_choice: "required",
      // The undeclared-tool guard must not be what answers here: declare the custom tool the
      // fixture calls, so only the required-tool contract is under test.
      tools: [{ type: "custom", name: "apply_patch" }],
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("call_m1");
    expect(hits).toEqual(["a"]);
  });

  test("a hosted-tool call satisfies a required contract when the hosted tool is declared", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithHostedCall("m1", "web_search_call"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({
      tool_choice: "required",
      // The combo forwards hosted-tool declarations to children verbatim, so a child that
      // honors `required` with a hosted call is a legitimate success, not a violation.
      tools: [{ type: "web_search" }],
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("web_search_call");
    expect(hits).toEqual(["a"]);
  });

  test("a hosted-tool call cannot satisfy a named function-tool demand", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithHostedCall("m1", "web_search_call"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedWithCall("m2", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({
      tool_choice: { type: "function", name: "shell" },
      tools: [
        { type: "function", name: "shell", parameters: { type: "object" } },
        { type: "web_search" },
      ],
    }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("required_tool_contract_unsatisfied");
    expect(hits).toEqual(["a"]); // The hosted call may already have executed.
  });

  test("a hosted call for a hosted tool the request never declared still violates", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithHostedCall("m1", "web_search_call"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedWithCall("m2", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({
      // Function-only catalog: with the default `shell` tools there is no hosted capability
      // this child was allowed to execute, so its web_search_call satisfies nothing — were
      // hosted items trusted unconditionally, every target could skip its real job this way.
      tool_choice: "required",
    }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("required_tool_contract_unsatisfied");
    expect(hits).toEqual(["a"]); // Undeclared hosted effects cannot authorize replay either.
  });

  test("a declared hosted capability does not whitelist a different hosted capability", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithHostedCall("m1", "file_search_call"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedWithCall("m2", "shell"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({
      tool_choice: "required",
      // Declare shell too, so the accepting target's call is not what the undeclared-tool
      // guard would answer here — only the hosted-capability mismatch is under test.
      tools: [
        { type: "web_search" },
        { type: "function", name: "shell", parameters: { type: "object" } },
      ],
    }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("required_tool_contract_unsatisfied");
    expect(hits).toEqual(["a"]);
  });

  test("an alias declaration covers its capability", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedWithHostedCall("m1", "web_search_call"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({
      tool_choice: "required",
      // hosted-tool-policy folds web_search_preview onto the same capability as web_search.
      tools: [{ type: "web_search_preview" }],
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("web_search_call");
    expect(hits).toEqual(["a"]);
  });

  test("no tool_choice means the contract is never judged", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedNoCall("m1", "ordinary answer"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ordinary answer");
    expect(hits).toEqual(["a"]);
  });

  test("every target violating returns the typed compatibility error, not a false completed", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json(completedNoCall("m1", "first false success"));
    });
    const b = serve(() => {
      hits.push("b");
      return Response.json(completedNoCall("m2", "second false success"));
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    }), requiredRequest({ tool_choice: "required" }));
    expect(hits).toEqual(["a", "b"]);
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain("required_tool_contract_unsatisfied");
    expect(body).not.toContain("first false success");
    expect(body).not.toContain("second false success");
  });

  test("an incomplete buffered child stays delivered even with a required contract", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json({
        ...completedNoCall("m1", "ran out of budget"),
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      });
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({ tool_choice: "required" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ran out of budget");
    expect(hits).toEqual(["a"]);
  });

  test("a streaming missing-call completion fails without replaying committed text", async () => {
    const hits: string[] = [];
    const sse = (events: unknown[]) => new Response(
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
    const a = serve(() => {
      hits.push("a");
      return sse([
        { type: "response.created", response: { id: "r1", status: "in_progress" } },
        { type: "response.output_text.delta", delta: "streamed text" },
        { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
      ]);
    });
    const response = await handleResponsesWith(comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(a), "key-b"),
    }), requiredRequest({ stream: true, tool_choice: "required" }));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("required_tool_contract_unsatisfied");
    expect(body).toContain("response.failed");
    expect(body).toContain("streamed text");
    expect(hits).toEqual(["a"]);
  });

  test("151-tool fallback preserves upstream choice, catalog, call ID, usage and result continuation", async () => {
    const catalog = Array.from({ length: 151 }, (_, i) => ({
      type: "function", name: `marker_${i}`, parameters: { type: "object", properties: {} },
    }));
    const sent: Array<{ target: string; body: Record<string, unknown>; authorization: string | null }> = [];
    const upstream = (target: string) => serve(async request => {
      const body = await request.json() as Record<string, unknown>;
      sent.push({ target, body, authorization: request.headers.get("authorization") });
      if (body.tool_choice === "auto") {
        expect(body.input).toContainEqual({ type: "function_call_output", call_id: "call_m2", output: "synthetic result" });
        return Response.json(completedNoCall(String(body.model), "synthetic result received"));
      }
      return Response.json(target === "a" ? completedNoCall("m1", "false success") : completedWithCall("m2", "marker_150"));
    });
    const a = upstream("a"), b = upstream("b");
    const config = comboConfig({ a: provider("openai-responses", baseUrl(a), "key-a"), b: provider("openai-responses", baseUrl(b), "key-b") });
    const parent: RequestLogContext = { model: "", provider: "" };
    const first = await handleResponsesWith(config, requiredRequest({ tools: catalog, tool_choice: "required", store: false }), parent);
    const firstBody = await first.json() as { output: Array<Record<string, unknown>> };
    expect(first.status).toBe(200);
    expect(firstBody.output).toHaveLength(1);
    expect(firstBody.output[0]).toMatchObject({ type: "function_call", name: "marker_150", call_id: "call_m2" });
    expect(sent.map(x => x.target)).toEqual(["a", "b"]);
    for (const request of sent) {
      expect(request.body.tools).toEqual(catalog);
      expect(request.body.tool_choice).toBe("required");
      expect(request.authorization).toBe(`Bearer key-${request.target}`);
    }
    expect(parent.model).toBe("combo/free");
    expect(parent.resolvedModel).toBe("m2");
    expect(parent.attempts?.[0]?.usage).toMatchObject({ inputTokens: 2, outputTokens: 1 });
    const second = await handleResponsesWith(config, requiredRequest({
      tools: catalog, tool_choice: "auto", store: false,
      input: [{ role: "user", content: "Use a marker" }, firstBody.output[0],
        { type: "function_call_output", call_id: "call_m2", output: "synthetic result" }],
    }));
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("synthetic result received");
    expect(sent).toHaveLength(3);
    expect(sent[2]!.body.tools).toEqual(catalog);
  });

  test("a retrying client cannot repeat a hosted-effect violation", async () => {
    let sends = 0;
    const a = serve(() => { sends++; return Response.json(completedWithHostedCall("m1", "web_search_call")); });
    const config = comboConfig({ a: provider("openai-responses", baseUrl(a), "key-a") });
    let result!: Response;
    // Stainless clients honor x-should-retry before their 408/409/429/5xx status table;
    // Codex's configured policy retries 5xx and does not retry ordinary 400s.
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await handleResponsesWith(config, requiredRequest({ tool_choice: { type: "function", name: "shell" } }));
      if (result.headers.get("x-should-retry") === "false"
        || !([408, 409, 429].includes(result.status) || result.status >= 500)) break;
      await result.text();
    }
    expect(sends).toBe(1);
    expect(result.status).toBe(400);
    expect(result.headers.get("x-should-retry")).toBe("false");
    expect(result.headers.get("retry-after")).toBeNull();
    expect(await result.json()).toMatchObject({ error: { code: "required_tool_contract_unsatisfied" } });
  });
});

const { handleResponses } = await import("../../src/server/responses");

// The canonical forward lane buffers SSE for JSON clients; noncanonical SSE stays streaming.
async function deliverCanonicalBufferedImage(request: Request, image: Record<string, unknown> = hostedImage, observed = () => {}, logCtx: RequestLogContext = { model: "", provider: "" }): Promise<Response> {
  const rawBody = await request.json();
  const payload = { id: "resp_image_required", object: "response", status: "completed", model: "m1", output: [image],
    usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } };
  const upstream = new AbortController();
  return deliverPassthroughResponse(
    { req: request, config: { providers: {} }, logCtx, options: { comboAttempt: true,
      admission: { kind: "loopback", source: "loopback" }, inboundWire: "responses" } } as Parameters<typeof deliverPassthroughResponse>[0],
    { authCtx: { kind: "none" } } as Parameters<typeof deliverPassthroughResponse>[1],
    { parsed: { stream: true, modelId: "m1", _rawBody: rawBody }, clientRequestedStream: false,
      translatorBudget: createTestTranslatorBudget(), route: { provider: { adapter: "openai-responses", authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex" }, providerName: "fixture", modelId: "m1", staticPolicy: { model: {} } } } as Parameters<typeof deliverPassthroughResponse>[2],
    { requestBindings: new Map() } as Parameters<typeof deliverPassthroughResponse>[3], {} as Parameters<typeof deliverPassthroughResponse>[4],
    { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
      routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
      commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false } as Parameters<typeof deliverPassthroughResponse>[5],
    { upstreamResponse: new Response(`data: ${JSON.stringify({ type: "response.completed", response: payload })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } }), upstream, request, connectMs: 0,
      imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
      routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(["shell"]),
      routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
      providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
      undeclaredToolGuardActive: true, rememberPassthroughResponse: false, rememberPassthroughResponseChecked() {}, noteInspectedPayload: observed,
      normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}" } as Parameters<typeof deliverPassthroughResponse>[6],
  );
}
const { guardBufferedComboRequiredTool, judgeBufferedRequiredTool, requiredToolContractOf } = await import("../../src/server/responses/combo-required-tool-contract");
const { attachResponseToolOwnership, responseToolOwnership } = await import("../../src/server/responses/response-tool-ownership");
const { isNonReplayableResponse, markResponseNonReplayable } = await import("../../src/lib/upstream-retry");
const { formatErrorResponse } = await import("../../src/bridge/errors");

describe("buffered required-tool safety controls", () => {
  for (const choice of ["required", { type: "function", name: "shell" }]) {
    test(`provider-owned custom calls cannot be replayed as client calls: ${JSON.stringify(choice)}`, async () => {
      const original = attachResponseToolOwnership(Response.json({ status: "completed", output: [{
        type: "custom_tool_call", name: "x_keyword_search", call_id: "xs_call-1", input: "synthetic search",
      }] }), new Set([{ itemType: "custom_tool_call", callIdPrefix: "xs_call-" }]));
      const result = await guardBufferedComboRequiredTool(original, { tools, tool_choice: choice }, "openai-responses");
      expect(result.status).toBe(400);
      expect(result.headers.get("x-should-retry")).toBe("false");
      expect(isNonReplayableResponse(result)).toBe(true);
      expect(await result.json()).toMatchObject({ error: { code: "required_tool_contract_unsatisfied" } });
    });
  }
  test("error formatter retains the contract code without overriding cyber-policy precedence", async () => {
    const response = formatErrorResponse(502, "upstream_error", "missing required call", { code: "required_tool_contract_unsatisfied" });
    expect(await response.json()).toMatchObject({ error: { code: "required_tool_contract_unsatisfied" } });
    const cyber = formatErrorResponse(400, "cyber_policy", "cyber policy refusal", { code: "required_tool_contract_unsatisfied" });
    expect(await cyber.json()).toMatchObject({ error: { code: "cyber_policy" } });
  });
  test("accepted rebuild preserves ownership and removes stale representation headers", async () => {
    const payload = completedWithCall("m1", "shell");
    const original = attachResponseToolOwnership(new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "999" },
    }), new Set([{ itemType: "custom_tool_call", callIdPrefix: "xs_call-" }]));
    const accepted = await judgeBufferedRequiredTool(original, { kind: "named", name: "shell" });
    expect(accepted.headers.get("content-encoding")).toBeNull();
    expect(accepted.headers.get("content-length")).toBeNull();
    expect(responseToolOwnership(accepted)).toEqual(new Set([{ itemType: "custom_tool_call", callIdPrefix: "xs_call-" }]));
    expect(await accepted.json()).toEqual(payload);
  });

  for (const text of ["not JSON", "null", '{"status":"completed"}', '{"status":"failed","output":[]}', '{"status":"incomplete","output":[]}']) {
    test(`opaque or non-completed payload is not a contract verdict: ${text}`, async () => {
      const result = await judgeBufferedRequiredTool(new Response(text), { kind: "named", name: "shell" });
      expect(result.status).toBe(200);
      expect(await result.text()).toBe(text);
    });
  }

  for (const choice of [undefined, "auto", "none", null, {}]) {
    test(`no mandatory choice is inferred from ${JSON.stringify(choice)}`, () => {
      expect(requiredToolContractOf({ tools, tool_choice: choice })).toBeUndefined();
    });
  }
  test("unrecognized hosted output contracts abstain", () => {
    for (const type of ["tool_search", "local_shell", "x_search", "future_tool", "namespace"]) {
      expect(requiredToolContractOf({ tools: [{ type }], tool_choice: "required" })).toBeUndefined();
    }
    expect(requiredToolContractOf({ tools: [], tool_choice: "required" })).toBeUndefined();
  });

  test("a non-replayable success is neither consumed nor converted into a hop", async () => {
    const original = Response.json(completedNoCall("m1", "already executed"));
    markResponseNonReplayable(original);
    const result = await guardBufferedComboRequiredTool(original, { tools, tool_choice: "required" }, "openai-responses");
    expect(result).toBe(original);
    expect(result.bodyUsed).toBe(false);
    expect(isNonReplayableResponse(result)).toBe(true);
  });
  for (const adapter of ["openai-chat", "test-run-turn", undefined]) {
    test(`adapter terminal ownership stays with ${adapter}`, async () => {
      const original = Response.json(completedNoCall("m1", "adapter-owned"));
      expect(await guardBufferedComboRequiredTool(original, { tools, tool_choice: "required" }, adapter)).toBe(original);
      expect(original.bodyUsed).toBe(false);
    });
  }
  test("body-read failures propagate without inventing required-tool evidence", async () => {
    const failure = new Error("synthetic body failure");
    const original = new Response(new ReadableStream({ start(controller) { controller.error(failure); } }));
    expect(judgeBufferedRequiredTool(original, { kind: "named", name: "shell" })).rejects.toBe(failure);
  });
});

async function handleResponsesWith(config: OcxConfig, request: Request, parent?: RequestLogContext) {
  return handleResponses(request, config, parent ?? { model: "", provider: "" });
}
