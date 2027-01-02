import { beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { resolveProtocolSettings } from "../../src/protocols/settings";
import { nativeChatDeclineReason } from "../../src/server/chat-native-eligibility";
import { nativeMessagesDeclineReason, type NativeMessagesSelector } from "../../src/server/messages-native-eligibility";
import type { RouteResult } from "../../src/router";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

function makeRoute(overrides: {
  providerName?: string;
  modelId?: string;
  adapter?: string;
  authMode?: OcxProviderConfig["authMode"];
  baseUrl?: string;
  embeddingModels?: string[];
  noVisionModels?: string[];
  combo?: boolean;
  routeKind?: RouteResult["routeKind"];
}): RouteResult {
  const provider: OcxProviderConfig = {
    adapter: overrides.adapter ?? "openai-chat",
    baseUrl: overrides.baseUrl ?? "https://api.example.com/v1",
    ...(overrides.authMode !== undefined ? { authMode: overrides.authMode } : {}),
    ...(overrides.embeddingModels ? { embeddingModels: overrides.embeddingModels } : {}),
    ...(overrides.noVisionModels ? { noVisionModels: overrides.noVisionModels } : {}),
  };
  return {
    providerName: overrides.providerName ?? "p",
    provider,
    modelId: overrides.modelId ?? "m",
    ...(overrides.combo ? { combo: { id: "c", models: [] } as unknown as RouteResult["combo"] } : {}),
    ...(overrides.routeKind ? { routeKind: overrides.routeKind } : {}),
    staticPolicy: {
      effectiveAlias: overrides.providerName ?? "p",
      inboundWire: "chat",
    } as RouteResult["staticPolicy"],
  };
}

describe.skipIf(skipped)("ocx-wire EditPlan and route_classify parity against TypeScript", () => {
  let parityBin = "";

  const runBatch = (commands: readonly string[]): string[] => {
    const result = Bun.spawnSync([parityBin], {
      stdin: Buffer.from(commands.join("\n") + "\n", "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const lines = result.stdout.toString().replace(/\r\n/g, "\n").split("\n");
    expect(lines.pop()).toBe("");
    return lines;
  };

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "ocx-wire", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "ir_parity"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    parityBin = join(root, "debug", "examples", `ir_parity${suffix}`);
  }, 120_000);

  test("EditPlan matches JavaScript key order, array-index ordering, duplicate-key semantics, and untouched unknown fields", () => {
    const base = '{"z":1,"b":2,"2":20,"0":10,"z":3,"unknown":"${KEEP}","nested":{"old":"v","drop":true,"stay":9}}';
    const ops = [
      { stage: "finalize", op: "move_to_end", pointer: ["z"] },
      { stage: "route", op: "rename", parent: ["nested"], from: "old", to: "renamed" },
      { stage: "normalize", op: "remove", pointer: ["nested", "drop"] },
      { stage: "policy", op: "insert_object", parent: [], index: 1, key: "mid", value: "${ENV}" },
      { stage: "ingress", op: "set", pointer: ["b"], value: 42 },
    ];
    const [out] = runBatch([`EDIT_PLAN\t${base}\t${JSON.stringify(ops)}`]);
    expect(out).toStartWith("OK\t");
    const parsed = JSON.parse(out!.slice(3)) as {
      doc: Record<string, unknown>;
      trace: { stage: string; seq: number; outcome: string }[];
    };

    // Reproduce the exact JS object state after those ordered operations.
    const jsBase = JSON.parse(base) as Record<string, unknown>;
    jsBase.b = 42;
    delete (jsBase.nested as Record<string, unknown>).drop;
    const renamedNested: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(jsBase.nested as Record<string, unknown>)) {
      renamedNested[k === "old" ? "renamed" : k] = v;
    }
    jsBase.nested = renamedNested;
    const rebuilt: Record<string, unknown> = {};
    const entries = Object.entries(jsBase);
    const stringEntries = entries.filter(([k]) => !/^(?:0|[1-9]\d*)$/.test(k));
    const numericEntries = entries.filter(([k]) => /^(?:0|[1-9]\d*)$/.test(k));
    for (const [k, v] of numericEntries) rebuilt[k] = v;
    stringEntries.splice(1, 0, ["mid", "${ENV}"]);
    const zIdx = stringEntries.findIndex(([k]) => k === "z");
    const [zEntry] = stringEntries.splice(zIdx, 1);
    stringEntries.push(zEntry!);
    for (const [k, v] of stringEntries) rebuilt[k] = v;

    expect(JSON.stringify(parsed.doc)).toBe(JSON.stringify(rebuilt));
    expect(parsed.trace.map((entry) => entry.stage)).toEqual([
      "ingress",
      "normalize",
      "route",
      "policy",
      "finalize",
    ]);
    expect(parsed.trace.every((entry) => entry.outcome === "applied")).toBe(true);
  });

  test("resolve_protocol_settings matches TS resolveProtocolSettings across defaults, pools, anthropic2, and malformed containers", () => {
    const configs: Array<{ name: string; config: Record<string, unknown>; provider?: string }> = [
      { name: "empty default", config: {}, provider: "anthropic" },
      { name: "explicit managedMessagesNative", config: { protocols: { rollout: { managedMessagesNative: true } } }, provider: "anthropic" },
      { name: "oauth without key native", config: { protocols: { rollout: { managedMessagesNativeOAuth: true } } }, provider: "anthropic" },
      { name: "oauth with key native", config: { protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } } }, provider: "anthropic" },
      { name: "primary pool enabled default native", config: { anthropicAccountPool: { enabled: true } }, provider: "anthropic" },
      { name: "primary pool enabled nativeMessages false", config: { anthropicAccountPool: { enabled: true, nativeMessages: false } }, provider: "anthropic" },
      { name: "primary pool enabled rollout explicit false", config: { anthropicAccountPool: { enabled: true }, protocols: { rollout: { managedMessagesNative: false } } }, provider: "anthropic" },
      { name: "primary pool does not affect custom provider", config: { anthropicAccountPool: { enabled: true } }, provider: "custom-anth" },
      {
        name: "anthropic2 valid pool enabled",
        config: {
          providers: {
            anthropic2: {
              anthropicOAuthInstance: "anthropic2",
              adapter: "anthropic",
              authMode: "oauth",
              baseUrl: "https://api.anthropic.com",
              anthropicAccountPool: { enabled: true },
            },
          },
        },
        provider: "anthropic2",
      },
      {
        name: "anthropic2 disabled ignores pool",
        config: {
          providers: {
            anthropic2: {
              disabled: true,
              anthropicOAuthInstance: "anthropic2",
              adapter: "anthropic",
              authMode: "oauth",
              baseUrl: "https://api.anthropic.com",
              anthropicAccountPool: { enabled: true },
            },
          },
        },
        provider: "anthropic2",
      },
      {
        name: "malformed protocols container fails closed",
        config: { protocols: "bad", anthropicAccountPool: { enabled: true } },
        provider: "anthropic",
      },
      {
        name: "malformed rollout container fails closed",
        config: { protocols: { rollout: 123, unrepresentable: "reject", forcedToolChoice: "auto" }, anthropicAccountPool: { enabled: true } },
        provider: "anthropic",
      },
      {
        name: "explicit antigravityDirect false and reject policy",
        config: { protocols: { unrepresentable: "reject", forcedToolChoice: "refuse", rollout: { antigravityDirect: false, nativeChatCombos: true } } },
        provider: "openai",
      },
    ];

    const commands = configs.map(
      (c) => `RESOLVE_SETTINGS\t${JSON.stringify(c.config)}\t${c.provider ?? ""}`,
    );
    const outputs = runBatch(commands);
    for (let i = 0; i < configs.length; i += 1) {
      const tc = configs[i]!;
      const expected = resolveProtocolSettings(tc.config as unknown as OcxConfig, tc.provider);
      expect(outputs[i], tc.name).toBe(`OK\t${JSON.stringify(expected)}`);
    }
  });

  test("native_chat_decline_reason matches TS nativeChatDeclineReason across all decline rules and precedence", () => {
    const validAnthropicSig = "A".repeat(24);
    const cases: Array<{
      name: string;
      route: Parameters<typeof makeRoute>[0];
      body: Record<string, unknown>;
      config?: Partial<OcxConfig>;
      advisorInternal?: boolean;
      rustExtra?: Record<string, unknown>;
    }> = [
      { name: "eligible key chat", route: { adapter: "openai-chat", authMode: "key" }, body: { messages: [{ role: "user", content: "hi" }] } },
      { name: "eligible local chat", route: { adapter: "openai-chat", authMode: "local" }, body: { messages: [{ role: "user", content: "hi" }] } },
      { name: "embedding model", route: { adapter: "openai-chat", modelId: "emb-1", embeddingModels: ["emb-1"] }, body: {}, rustExtra: { declaredEmbeddingModel: true } },
      { name: "cross-wire adapter", route: { adapter: "openai-responses" }, body: {} },
      { name: "command code decision route", route: { adapter: "openai-chat", baseUrl: "https://api.commandcode.ai/v1", modelId: "typesafe/jev-1" }, body: {} },
      { name: "oauth not native", route: { adapter: "openai-chat", authMode: "oauth" }, body: {} },
      { name: "combo route", route: { adapter: "openai-chat", routeKind: "combo" }, body: {}, rustExtra: { isComboOrPolicy: true } },
      { name: "store true", route: { adapter: "openai-chat" }, body: { store: true } },
      { name: "previous_response_id", route: { adapter: "openai-chat" }, body: { previous_response_id: "resp_1" } },
      { name: "compaction_trigger", route: { adapter: "openai-chat" }, body: { compaction_trigger: {} } },
      {
        name: "anthropic reasoning_details format marker",
        route: { adapter: "openai-chat" },
        body: { messages: [{ role: "assistant", reasoning_details: [{ type: "reasoning.encrypted", format: "anthropic-claude-v1", data: "x" }] }] },
      },
      {
        name: "unmarked signed reasoning.text",
        route: { adapter: "openai-chat" },
        body: { messages: [{ role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "t", signature: validAnthropicSig }] }] },
      },
      {
        name: "unmarked signed reasoning.text with lone surrogate text",
        route: { adapter: "openai-chat" },
        body: { messages: [{ role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "\ud800", signature: validAnthropicSig }] }] },
      },
      {
        name: "google thought signature on backslash-confused evil host declines",
        route: { adapter: "openai-chat", baseUrl: "https://evil.com\\@generativelanguage.googleapis.com" },
        body: { messages: [{ role: "assistant", tool_calls: [{ id: "1", extra_content: { google: { thought_signature: "s" } } }] }] },
      },
      {
        name: "google thought signature on non-google host",
        route: { adapter: "openai-chat", baseUrl: "https://api.openai.com/v1" },
        body: { messages: [{ role: "assistant", tool_calls: [{ id: "1", extra_content: { google: { thought_signature: "s" } } }] }] },
      },
      {
        name: "google thought signature on google host stays native",
        route: { adapter: "openai-chat", baseUrl: "https://us-central1-aiplatform.googleapis.com/v1" },
        body: { messages: [{ role: "assistant", tool_calls: [{ id: "1", extra_content: { google: { thought_signature: "s" } } }] }] },
      },
      {
        name: "tool result image",
        route: { adapter: "openai-chat" },
        body: { messages: [{ role: "tool", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }] },
      },
      {
        name: "text-only model with user image",
        route: { adapter: "openai-chat", modelId: "blind-1", noVisionModels: ["blind-1"] },
        body: { messages: [{ role: "user", content: [{ type: "image", data: "AA==" }] }] },
        rustExtra: { requiresVisionPreprocessing: true },
      },
      {
        name: "hosted web_search tool",
        route: { adapter: "openai-chat" },
        body: { tools: [{ type: "web_search" }] },
      },
    ];

    const commands = cases.map((tc) => {
      const rustRoute = {
        providerName: tc.route.providerName ?? "p",
        modelId: tc.route.modelId ?? "m",
        adapter: tc.route.adapter ?? "openai-chat",
        authMode: tc.route.authMode ?? "key",
        baseUrl: tc.route.baseUrl ?? "https://api.example.com/v1",
        ...(tc.rustExtra ?? {}),
      };
      return `CHAT_DECLINE\t${JSON.stringify(rustRoute)}\t${JSON.stringify(tc.body)}`;
    });
    const outputs = runBatch(commands);
    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i]!;
      const tsResult = nativeChatDeclineReason(
        makeRoute(tc.route),
        tc.body,
        tc.config as OcxConfig | undefined,
        tc.advisorInternal ? { advisorInternal: true } : undefined,
      );
      expect(outputs[i], tc.name).toBe(`OK\t${tsResult ?? "none"}`);
    }
  });

  test("native_messages_decline_reason matches TS nativeMessagesDeclineReason across rollout, OAuth, pool, and forced tool choice", () => {
    const cases: Array<{
      name: string;
      route: Parameters<typeof makeRoute>[0];
      config: Record<string, unknown>;
      selector?: NativeMessagesSelector;
      body: Record<string, unknown>;
      rustRouteExtra?: Record<string, unknown>;
      rustSelExtra?: Record<string, unknown>;
    }> = [
      {
        name: "default managed anthropic key declines with rollout-disabled",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {} },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "managedMessagesNative true allows key route",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "anthropicAccountPool enabled allows key route natively",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, anthropicAccountPool: { enabled: true } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "oauth requires first-party api.anthropic.com",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "oauth", baseUrl: "https://proxy.example.com" },
        config: { providers: {}, anthropicAccountPool: { enabled: true } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "oauth first-party allowed with pool enabled",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, anthropicAccountPool: { enabled: true } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "effort row declines",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        selector: { effortRow: true },
        body: { messages: [{ role: "user", content: "hi" }] },
        rustSelExtra: { effortRow: true },
      },
      {
        name: "fast row declines",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        selector: { fastRow: true },
        body: { messages: [{ role: "user", content: "hi" }] },
        rustSelExtra: { fastRow: true },
      },
      {
        name: "web_search sidecar triggers bridge-only-policy",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        body: { messages: [{ role: "user", content: "hi" }], tools: [{ type: "web_search_20250305", name: "web_search" }] },
      },
      {
        name: "web_search with tool_choice none stays native",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        body: { messages: [{ role: "user", content: "hi" }], tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "none" } },
      },
      {
        name: "opus 5.5 forced client tool refused by default",
        route: { providerName: "anthropic", modelId: "claude-opus-5-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        body: {
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "lookup", input_schema: { type: "object" } }],
          tool_choice: { type: "tool", name: "lookup" },
        },
      },
      {
        name: "opus 5.5 forced client tool allowed for OpenCode 1.x user-agent",
        route: { providerName: "anthropic", modelId: "claude-opus-5-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        selector: { clientUserAgent: "opencode/1.19.6" },
        body: {
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "lookup", input_schema: { type: "object" } }],
          tool_choice: { type: "tool", name: "lookup" },
        },
        rustSelExtra: { clientUserAgent: "opencode/1.19.6" },
      },
      {
        name: "oauth rejects signed port +443 on api.anthropic.com",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com:+443" },
        config: { providers: {}, anthropicAccountPool: { enabled: true } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "oauth rejects backslash-confused host",
        route: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "oauth", baseUrl: "https://evil.com\\@api.anthropic.com" },
        config: { providers: {}, anthropicAccountPool: { enabled: true } },
        body: { messages: [{ role: "user", content: "hi" }] },
      },
      {
        name: "opus 5.5 non-string tool type null does not count as client tool",
        route: { providerName: "anthropic", modelId: "claude-opus-5-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        body: {
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: null, name: "weird" }],
          tool_choice: { type: "any" },
        },
      },
      {
        name: "opus 5.5 missing tool_choice name matches anonymous hosted tool",
        route: { providerName: "anthropic", modelId: "claude-opus-5-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } }, webSearchSidecar: { enabled: false } },
        body: {
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "web_search_20250305" }],
          tool_choice: { type: "tool" },
        },
        rustSelExtra: { webSearchSidecarEnabled: false },
      },
      {
        name: "opus 5.5 forced client tool refused for OpenCode 2.x",
        route: { providerName: "anthropic", modelId: "claude-opus-5-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        config: { providers: {}, protocols: { rollout: { managedMessagesNative: true } } },
        selector: { clientUserAgent: "opencode/2.0.0" },
        body: {
          messages: [{ role: "user", content: "hi" }],
          tools: [{ name: "lookup", input_schema: { type: "object" } }],
          tool_choice: { type: "tool", name: "lookup" },
        },
        rustSelExtra: { clientUserAgent: "opencode/2.0.0" },
      },
    ];

    const commands = cases.map((tc) => {
      const rustRoute = {
        providerName: tc.route.providerName ?? "anthropic",
        modelId: tc.route.modelId ?? "claude-sonnet-5",
        adapter: tc.route.adapter ?? "anthropic",
        authMode: tc.route.authMode ?? "key",
        baseUrl: tc.route.baseUrl ?? "https://api.anthropic.com",
        ...(tc.rustRouteExtra ?? {}),
      };
      return `MESSAGES_DECLINE\t${JSON.stringify(rustRoute)}\t${JSON.stringify(tc.config)}\t${JSON.stringify(tc.rustSelExtra ?? {})}\t${JSON.stringify(tc.body)}`;
    });
    const outputs = runBatch(commands);
    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i]!;
      const tsResult = nativeMessagesDeclineReason(
        makeRoute(tc.route),
        tc.body,
        tc.config as unknown as OcxConfig,
        tc.selector,
      );
      expect(outputs[i], tc.name).toBe(`OK\t${tsResult ?? "none"}`);
    }
  });

  test("classify_route_plan selects Native, Project, Ir, and Blocked consistently", () => {
    const cases: Array<{ name: string; input: Record<string, unknown>; body: Record<string, unknown>; expected: string }> = [
      {
        name: "caller-owned passthrough stays native",
        input: { inbound: "messages", callerOwnedPassthrough: true, config: {} },
        body: { messages: [{ role: "user", content: "hi" }] },
        expected: "OK\tnative:caller_owned",
      },
      {
        name: "managed anthropic default uses ir bridge with rollout-disabled",
        input: {
          inbound: "messages",
          config: {},
          destination: { providerName: "anthropic", modelId: "claude-sonnet-5", adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com" },
        },
        body: { messages: [{ role: "user", content: "hi" }] },
        expected: "OK\tir:bridge:rollout-disabled",
      },
      {
        name: "chat to responses selects project",
        input: {
          inbound: "chat",
          config: {},
          destination: { providerName: "openai", modelId: "gpt-5", adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1" },
        },
        body: { messages: [{ role: "user", content: "hi" }] },
        expected: "OK\tproject:cross-wire-ir",
      },
      {
        name: "disabled surface blocks",
        input: { inbound: "messages", surfaceEnabled: false, config: {} },
        body: {},
        expected: "OK\tblocked:surface-disabled",
      },
    ];
    const outputs = runBatch(
      cases.map((c) => `CLASSIFY_ROUTE\t${JSON.stringify(c.input)}\t${JSON.stringify(c.body)}`),
    );
    for (let i = 0; i < cases.length; i += 1) {
      expect(outputs[i], cases[i]!.name).toBe(cases[i]!.expected);
    }
  });
});
