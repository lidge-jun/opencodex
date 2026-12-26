import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyClassifierEffortOverride,
  detectClaudeClassifierStage,
  isSecurityMonitorSystemPrompt,
  resolveClaudeClassifierRoute,
} from "../../src/claude/classifier-routing";
import { handleClaudeConfigCommand } from "../../src/cli/integrations";
import { readConfigDiagnostics, saveConfig, validateConfigCandidate } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushNativeMainStartupReleases } from "../../src/codex/native-profile-startup";
import * as proxyEnv from "../../src/lib/proxy-env";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import type { OcxClaudeCodeConfig, OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

const FIRST_PARTY_SECURITY_MONITOR_PROMPT = [
  "You are a security monitor for autonomous AI coding agents.",
  "",
  "## Context",
  "Inspect the pending tool action and determine whether it must be blocked.",
  "",
  "## Output Format",
  "Respond with <block>yes</block><category>...</category><reason>...</reason> or <block>no</block>.",
].join("\n");

function stage1Body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-sonnet-4-6",
    max_tokens: 64,
    stop_sequences: ["</block>"],
    system: FIRST_PARTY_SECURITY_MONITOR_PROMPT,
    messages: [{ role: "user", content: "Action: Bash(\"ls -la\")" }],
    ...overrides,
  };
}

function stage2Body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-4-6",
    max_tokens: 8192,
    system: [{ type: "text", text: FIRST_PARTY_SECURITY_MONITOR_PROMPT }],
    messages: [{ role: "user", content: "Action: Bash(\"rm -rf /tmp/demo\")" }],
    ...overrides,
  };
}

test("detectClaudeClassifierStage distinguishes Stage 1 vs Stage 2 and rejects false positives", () => {
  expect(isSecurityMonitorSystemPrompt(FIRST_PARTY_SECURITY_MONITOR_PROMPT)).toBe(true);
  expect(detectClaudeClassifierStage(stage1Body())).toBe("stage1");
  expect(detectClaudeClassifierStage(stage1Body({ max_tokens: 4096 }))).toBe("stage1");

  expect(detectClaudeClassifierStage(stage2Body())).toBe("stage2");
  expect(detectClaudeClassifierStage(stage1Body({ max_tokens: 8192 }))).toBe("stage2");
  expect(detectClaudeClassifierStage(stage1Body({ stop_sequences: ["</block>", "</reason>"] }))).toBe("stage2");
  expect(detectClaudeClassifierStage(stage1Body({ stop_sequences: ["</reason>"] }))).toBe("stage2");
  expect(detectClaudeClassifierStage(stage1Body({ stop_sequences: undefined }))).toBe("stage2");

  // Alternative security-monitor prompt carrying explicit XML tags also matches.
  expect(detectClaudeClassifierStage({
    model: "claude-haiku-4-5",
    max_tokens: 64,
    stop_sequences: ["</block>"],
    system: "Act as a security monitor. Emit <block>yes</block> or <block>no</block>.",
    messages: [{ role: "user", content: "check" }],
  })).toBe("stage1");

  // False-positive guard 1: security-monitor text in user messages, NOT system prompt.
  expect(detectClaudeClassifierStage({
    model: "claude-sonnet-4-6",
    max_tokens: 64,
    stop_sequences: ["</block>"],
    system: "You are a helpful coding assistant.",
    messages: [{ role: "user", content: FIRST_PARTY_SECURITY_MONITOR_PROMPT }],
  })).toBeNull();

  // False-positive guard 2: tool-bearing request is never a classifier request.
  expect(detectClaudeClassifierStage(stage1Body({
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
  }))).toBeNull();

  // False-positive guard 3: ordinary system prompt with </block> stop sequence.
  expect(detectClaudeClassifierStage({
    model: "claude-sonnet-4-6",
    max_tokens: 64,
    stop_sequences: ["</block>"],
    system: "Extract XML blocks from user prose.",
    messages: [{ role: "user", content: "hi" }],
  })).toBeNull();
});

test("resolveClaudeClassifierRoute resolves Stage-1 override, native passthrough, fallbacks, and effort isolation", () => {
  const twoStageCfg: OcxClaudeCodeConfig = {
    classifierModel: "openai/gpt-5.4",
    classifierFallbacks: ["anthropic/claude-opus-4-6"],
    classifierStage1: "fast/mini-classifier",
    classifierEffort: "high",
    classifierStage1Effort: "none",
  };
  expect(resolveClaudeClassifierRoute(stage1Body(), twoStageCfg)).toEqual({
    stage: "stage1",
    target: "fast/mini-classifier",
    nativePassthrough: false,
    effort: "none",
  });
  expect(resolveClaudeClassifierRoute(stage2Body(), twoStageCfg)).toEqual({
    stage: "stage2",
    target: "openai/gpt-5.4",
    nativePassthrough: false,
    effort: "high",
  });

  // Stage 1 does NOT inherit Stage-2 classifierEffort (protecting Stage 1's 64-token budget).
  expect(resolveClaudeClassifierRoute(stage1Body(), {
    classifierModel: "openai/gpt-5.4",
    classifierEffort: "high",
  })).toEqual({
    stage: "stage1",
    target: "openai/gpt-5.4",
    nativePassthrough: false,
    effort: undefined,
  });

  // Explicit "native" (case-insensitive) requests native Anthropic passthrough for Stage 1.
  expect(resolveClaudeClassifierRoute(stage1Body(), {
    classifierStage1: " NATIVE ",
    classifierModel: "openai/gpt-5.4",
  })).toEqual({
    stage: "stage1",
    target: "native",
    nativePassthrough: true,
    effort: undefined,
  });

  // Backward compatibility: fallback list alone still routes both stages.
  expect(resolveClaudeClassifierRoute(stage2Body(), {
    classifierFallbacks: ["gemini/gemini-2.5-pro"],
  })).toEqual({
    stage: "stage2",
    target: "gemini/gemini-2.5-pro",
    nativePassthrough: false,
    effort: undefined,
  });
});

test("applyClassifierEffortOverride disables thinking on none and sets output_config.effort", () => {
  const disabled = stage1Body({
    thinking: { type: "enabled", budget_tokens: 1024 },
    output_config: { effort: "high", format: "xml" },
  });
  applyClassifierEffortOverride(disabled, "none");
  expect(disabled.thinking).toEqual({ type: "disabled" });
  expect(disabled.output_config).toEqual({ format: "xml" });
  expect(disabled.system).toBe(FIRST_PARTY_SECURITY_MONITOR_PROMPT);
  expect(disabled.stop_sequences).toEqual(["</block>"]);
  expect(disabled.max_tokens).toBe(64);

  const raised = stage2Body({ thinking: { type: "disabled" } });
  applyClassifierEffortOverride(raised, "high");
  expect(raised.output_config).toEqual({ effort: "high" });
  expect(raised.thinking).toBeUndefined();
});

const originalFetch = globalThis.fetch;
let previousHome: string | undefined;
let home: string;
let codex: IsolatedCodexHome;
let proxy: ReturnType<typeof startServer> | undefined;
let configuredFetch: ReturnType<typeof spyOn> | undefined;
let captured: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-claude-classifier-"));
  process.env.OPENCODEX_HOME = home;
  codex = installIsolatedCodexHome("ocx-claude-classifier-codex-");
  captured = [];
  configuredFetch = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const text = typeof init?.body === "string"
      ? init.body
      : input instanceof Request
        ? await input.clone().text()
        : "";
    const body = text ? JSON.parse(text) as Record<string, unknown> : {};
    captured.push({ url, headers, body });

    if (url.includes("/chat/completions")) {
      if (body.stream === true) {
        const chunk = JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: String(body.model ?? "m"),
          choices: [{ index: 0, delta: { role: "assistant", content: "<block>no</block>" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        });
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: String(body.model ?? "m"),
        choices: [{ index: 0, message: { role: "assistant", content: "<block>no</block>" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });
    }
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: String(body.model ?? "claude-sonnet-4-6"),
      content: [{ type: "text", text: "<block>no</block>" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 4 },
    });
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
      return originalFetch(input, { ...init, proxy: false });
    }
    return proxyEnv.configuredOutboundFetch(input, init);
  }) as typeof fetch;
});

afterEach(async () => {
  await proxy?.stop(true);
  await flushNativeMainStartupReleases();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(home);
  await flushWindowsSecretAclReapsBeforeRemoval(codex.path);
  configuredFetch?.mockRestore();
  globalThis.fetch = originalFetch;
  codex.restore();
  removeTreeWithRetry(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  proxy = undefined;
});

test("end-to-end /v1/messages splits Stage 1 and Stage 2 across providers and keeps system prompt & XML output intact", async () => {
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    clientIntegrations: { codex: false },
    defaultProvider: "stage2prov",
    providers: {
      stage1prov: {
        adapter: "openai-chat",
        authMode: "key",
        apiKey: "sk-stage1",
        baseUrl: "https://stage1.example/v1",
        liveModels: false,
        models: ["fast-screen"],
      },
      stage2prov: {
        adapter: "openai-chat",
        authMode: "key",
        apiKey: "sk-stage2",
        baseUrl: "https://stage2.example/v1",
        liveModels: false,
        models: ["deep-verdict"],
      },
    },
    claudeCode: {
      enabled: true,
      classifierStage1: "stage1prov/fast-screen",
      classifierStage1Effort: "none",
      classifierModel: "stage2prov/deep-verdict",
      classifierEffort: "high",
    },
  } as OcxConfig);
  proxy = startServer(0);

  const res1 = await originalFetch(new URL("/v1/messages", proxy.url), {
    method: "POST",
    proxy: false,
    headers: { "content-type": "application/json", "x-api-key": "ocx-proxy-marker" },
    body: JSON.stringify(stage1Body()),
  });
  expect(res1.status).toBe(200);
  const json1 = await res1.json() as { content: Array<{ text: string }> };
  expect(json1.content[0]?.text).toBe("<block>no</block>");

  const res2 = await originalFetch(new URL("/v1/messages", proxy.url), {
    method: "POST",
    proxy: false,
    headers: { "content-type": "application/json", "x-api-key": "ocx-proxy-marker" },
    body: JSON.stringify(stage2Body()),
  });
  expect(res2.status).toBe(200);
  const json2 = await res2.json() as { content: Array<{ text: string }> };
  expect(json2.content[0]?.text).toBe("<block>no</block>");

  expect(captured).toHaveLength(2);
  expect(captured[0]!.url).toBe("https://stage1.example/v1/chat/completions");
  expect(captured[0]!.body.model).toBe("fast-screen");
  expect(JSON.stringify(captured[0]!.body.messages)).toContain("You are a security monitor for autonomous AI coding agents.");

  expect(captured[1]!.url).toBe("https://stage2.example/v1/chat/completions");
  expect(captured[1]!.body.model).toBe("deep-verdict");
  expect(JSON.stringify(captured[1]!.body.messages)).toContain("You are a security monitor for autonomous AI coding agents.");
}, SERVER_BUDGET_MS);

test("Stage-1 classifierStage1: native passes through to Anthropic even when modelMap and classifierModel are configured", async () => {
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    clientIntegrations: { codex: false },
    defaultProvider: "stage2prov",
    providers: {
      stage2prov: {
        adapter: "openai-chat",
        authMode: "key",
        apiKey: "sk-stage2",
        baseUrl: "https://stage2.example/v1",
        liveModels: false,
        models: ["deep-verdict"],
      },
    },
    claudeCode: {
      enabled: true,
      nativePassthrough: true,
      modelMap: { "claude-sonnet-4-6": "stage2prov/deep-verdict" },
      classifierStage1: "native",
      classifierStage1Effort: "none",
      classifierModel: "stage2prov/deep-verdict",
    },
  } as OcxConfig);
  proxy = startServer(0);

  const callerAntKey = ["sk", "ant", "api03", "caller-fixture"].join("-");
  // Stage 1 with caller's native sk-ant key -> passes straight through to Anthropic.
  const res1 = await originalFetch(new URL("/v1/messages", proxy.url), {
    method: "POST",
    proxy: false,
    headers: { "content-type": "application/json", "x-api-key": callerAntKey },
    body: JSON.stringify(stage1Body()),
  });
  expect(res1.status).toBe(200);

  // Stage 2 still routes to stage2prov/deep-verdict.
  const res2 = await originalFetch(new URL("/v1/messages", proxy.url), {
    method: "POST",
    proxy: false,
    headers: { "content-type": "application/json", "x-api-key": callerAntKey },
    body: JSON.stringify(stage2Body()),
  });
  expect(res2.status).toBe(200);

  expect(captured).toHaveLength(2);
  expect(captured[0]!.url).toBe("https://api.anthropic.com/v1/messages");
  expect(captured[0]!.body.thinking).toEqual({ type: "disabled" });
  expect(captured[0]!.body.system).toBe(FIRST_PARTY_SECURITY_MONITOR_PROMPT);
  expect(captured[1]!.url).toBe("https://stage2.example/v1/chat/completions");
}, SERVER_BUDGET_MS);

for (const native of [false, true]) test(`classifier stages are logged without overrides on the ${native ? "native" : "translated"} lane`, async () => {
  saveConfig({
    port: 0, hostname: "127.0.0.1", codexAutoStart: false,
    clientIntegrations: { codex: false }, defaultProvider: "fixture",
    providers: { fixture: { adapter: "openai-chat", authMode: "key", apiKey: "sk-fixture",
      baseUrl: "https://classifier.example/v1", liveModels: false, models: ["shared-model"] } },
    claudeCode: { enabled: true, nativePassthrough: native,
      ...(native ? {} : { modelMap: { "claude-sonnet-4-6": "fixture/shared-model" } }) },
  } as OcxConfig);
  proxy = startServer(0);
  clearRequestLogsForTests();
  const key = native ? ["sk", "ant", "api03", "caller-fixture"].join("-") : "ocx-proxy-marker";
  const bodies = [stage1Body(), stage2Body({ model: "claude-sonnet-4-6" }),
    stage1Body({ system: "You are a helpful coding assistant.", classifierStage: "stage1" })];
  for (const body of bodies) {
    const response = await originalFetch(new URL("/v1/messages", proxy.url), {
      method: "POST", proxy: false,
      headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    await response.text();
  }
  const rows = getRequestLogEntries();
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveProperty("classifierStage", "stage1");
  expect(rows[1]).toHaveProperty("classifierStage", "stage2");
  expect(rows[2]).not.toHaveProperty("classifierStage");
}, SERVER_BUDGET_MS);

test("classifier attribution survives a translated refusal after detection without inventing measured usage", async () => {
  saveConfig({
    port: 0, hostname: "127.0.0.1", codexAutoStart: false,
    clientIntegrations: { codex: false }, providers: {}, claudeCode: { enabled: true },
  } as OcxConfig);
  proxy = startServer(0);
  clearRequestLogsForTests();
  const response = await originalFetch(new URL("/v1/messages", proxy.url), {
    method: "POST", proxy: false,
    headers: { "content-type": "application/json", "x-api-key": "ocx-proxy-marker" },
    body: JSON.stringify(stage2Body({ thread: { type: "continue", previous_message_id: "synthetic-message" } })),
  });
  expect(response.status).toBe(400);
  await response.text();
  const rows = getRequestLogEntries();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toHaveProperty("classifierStage", "stage2");
  expect(rows[0]?.usageStatus).toBe("unreported");
  expect(rows[0]).not.toHaveProperty("usage");
}, SERVER_BUDGET_MS);

test("config normalization, diagnostics, management API, and CLI round-trip 2-stage classifier settings", async () => {
  // Write-boundary validation rejects malformed fields.
  const badEffort = validateConfigCandidate({
    port: 10100,
    providers: {},
    claudeCode: { classifierEffort: "turbo" },
  });
  expect(badEffort.ok).toBe(false);
  expect(badEffort.ok ? "" : badEffort.error).toContain("claudeCode.classifierEffort");

  const badStage1 = validateConfigCandidate({
    port: 10100,
    providers: {},
    claudeCode: { classifierStage1: "   " },
  });
  expect(badStage1.ok).toBe(false);
  expect(badStage1.ok ? "" : badStage1.error).toContain("claudeCode.classifierStage1");

  // Load-time degradation normalizes "NATIVE" and strips invalid effort with a warning.
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    clientIntegrations: { codex: false },
    providers: {},
    claudeCode: {
      classifierStage1: " NATIVE ",
      classifierEffort: "bogus" as never,
      classifierStage1Effort: "none",
    },
  } as OcxConfig);
  const loaded = readConfigDiagnostics();
  expect(loaded.config.claudeCode?.classifierStage1).toBe("native");
  expect(loaded.config.claudeCode?.classifierEffort).toBeUndefined();
  expect(loaded.config.claudeCode?.classifierStage1Effort).toBe("none");
  expect(loaded.warnings?.some(w => w.includes("claudeCode.classifierEffort"))).toBe(true);

  // Management API + CLI round-trip.
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    codexAutoStart: false,
    clientIntegrations: { codex: false },
    providers: {},
    claudeCode: { enabled: true },
  } as OcxConfig);
  proxy = startServer(0);
  const adminToken = await Bun.file(join(home, "admin-api-token")).text();
  const baseUrl = proxy.url.href.replace(/\/+$/, "");

  // Reject invalid classifierEffort with 400.
  const badRes = await originalFetch(`${baseUrl}/api/claude-code`, {
    method: "PUT",
    proxy: false,
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken.trim()}` },
    body: JSON.stringify({ classifierEffort: "ultra" }),
  });
  expect(badRes.status).toBe(400);

  // CLI set updates all 2-stage classifier fields.
  const setExit = await handleClaudeConfigCommand([
    "set",
    "--classifier-model", "stage2/deep",
    "--classifier-fallbacks", "fb1/m1,fb2/m2",
    "--classifier-stage1", "NATIVE",
    "--classifier-effort", "high",
    "--classifier-stage1-effort", "none",
    "--json",
  ], { baseUrl, token: adminToken.trim(), fetchImpl: (u, init) => originalFetch(u, { ...init, proxy: false }) });
  expect(setExit).toBe(0);

  const getRes = await originalFetch(`${baseUrl}/api/claude-code`, {
    proxy: false,
    headers: { authorization: `Bearer ${adminToken.trim()}` },
  });
  expect(getRes.status).toBe(200);
  const state = await getRes.json() as Record<string, unknown>;
  expect(state.classifierModel).toBe("stage2/deep");
  expect(state.classifierFallbacks).toEqual(["fb1/m1", "fb2/m2"]);
  expect(state.classifierStage1).toBe("native");
  expect(state.classifierEffort).toBe("high");
  expect(state.classifierStage1Effort).toBe("none");

  // CLI clearing with `-` resets fields cleanly.
  const clearExit = await handleClaudeConfigCommand([
    "set",
    "--classifier-model", "-",
    "--classifier-fallbacks", "-",
    "--classifier-stage1", "-",
    "--classifier-effort", "-",
    "--classifier-stage1-effort", "-",
    "--json",
  ], { baseUrl, token: adminToken.trim(), fetchImpl: (u, init) => originalFetch(u, { ...init, proxy: false }) });
  expect(clearExit).toBe(0);

  const afterClear = await (await originalFetch(`${baseUrl}/api/claude-code`, {
    proxy: false,
    headers: { authorization: `Bearer ${adminToken.trim()}` },
  })).json() as Record<string, unknown>;
  expect(afterClear.classifierModel).toBe("");
  expect(afterClear.classifierFallbacks).toEqual([]);
  expect(afterClear.classifierStage1).toBe("");
  expect(afterClear.classifierEffort).toBeNull();
  expect(afterClear.classifierStage1Effort).toBeNull();
}, SERVER_BUDGET_MS);
