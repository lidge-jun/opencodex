import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { toolsToChatFormatForProvider } from "../../src/adapters/openai-chat/tool-schema";
import { resolveOpenCodeGoTransport, OPENCODE_GO_SESSION_HEADER } from "../../src/providers/opencode-go-transport";
import { PROVIDER_REGISTRY_SHA256, catalog, registryEntryForProviderDestination } from "../../src/providers/registry/catalog";
import { resolveModelPolicy } from "../../src/providers/resolved-model-policy";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

describe.skipIf(skipped)("ocx-providers differential parity against live TS policy and quirks", () => {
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
    const manifest = repoPath("native", "ocx-providers", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "providers_parity"],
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
    parityBin = join(root, "debug", "examples", `providers_parity${suffix}`);
  }, 120_000);

  test("registry SHA-256 and engine-state.v1.json cover all 132 providers defaulting to ts", () => {
    const [shaOut] = runBatch(["REGISTRY_SHA256"]);
    expect(shaOut).toBe(`OK\t${PROVIDER_REGISTRY_SHA256}`);

    const state = JSON.parse(readFileSync(repoPath("data", "providers", "engine-state.v1.json"), "utf8")) as {
      schemaVersion: number;
      defaultEngine: string;
      providers: Record<string, string>;
    };
    expect(state.schemaVersion).toBe(1);
    expect(state.defaultEngine).toBe("ts");
    expect(Object.keys(state.providers)).toEqual(catalog.ordered.map(entry => entry.id));
    for (const id of Object.keys(state.providers)) {
      expect(state.providers[id], id).toBe("ts");
    }
  });

  test("resolveModelPolicy matches live TS across all 132 providers and edge cases", () => {
    type Case = {
      label: string;
      providerName: string;
      modelId: string;
      provider: OcxProviderConfig;
      registryEntryId?: string;
      transportMatchedRegistry: boolean;
      inboundWire?: "responses" | "chat" | "anthropic";
      effectiveAuth?: { authMode: NonNullable<OcxProviderConfig["authMode"]> };
    };

    const cases: Case[] = catalog.entries.map(entry => {
      const modelId = entry.defaultModel ?? entry.models?.[0] ?? "test-model";
      const baseUrl = /\{[^}]*\}/.test(entry.baseUrl)
        ? "https://example-res.openai.azure.com/openai"
        : entry.baseUrl;
      return {
        label: `registry:${entry.id}`,
        providerName: entry.id,
        modelId,
        provider: { adapter: entry.adapter, baseUrl, authMode: entry.authKind },
        registryEntryId: entry.id,
        transportMatchedRegistry: true,
        inboundWire: "responses",
      };
    });

    // Edge cases: OpenRouter non-canonical guard, Anthropic family CW + fastOptIn, openai-apikey cap clamp,
    // cline-pass legacy ladder, xAI OAuth vs key wire default, opencode-go hard pin, directReasoningEffortModels.
    cases.push(
      {
        label: "openrouter-lookalike-guard",
        providerName: "openrouter",
        modelId: "anthropic/claude-opus-4.6",
        provider: { adapter: "openai-chat", baseUrl: "https://openrouter.ai.evil.test/api/v1", authMode: "key" },
        registryEntryId: "openrouter",
        transportMatchedRegistry: true,
      },
      {
        label: "anthropic-family-cw-fast-opt-in",
        providerName: "anthropic",
        modelId: "claude-opus-4-6-20260101",
        provider: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
        registryEntryId: "anthropic",
        transportMatchedRegistry: true,
      },
      {
        label: "openai-apikey-cap-clamp",
        providerName: "openai-apikey",
        modelId: "gpt-5.6",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          authMode: "key",
          modelContextWindows: { "gpt-5.6": 999_999_999 },
        },
        registryEntryId: "openai-apikey",
        transportMatchedRegistry: true,
      },
      {
        label: "cline-pass-legacy-ladder",
        providerName: "cline-pass",
        modelId: "deepseek-r1",
        provider: {
          adapter: "openai-chat",
          baseUrl: "https://api.cline.bot/api/v1",
          authMode: "key",
          reasoningWireFormat: "gateway-object",
          reasoningEfforts: ["low"],
        },
        registryEntryId: "cline-pass",
        transportMatchedRegistry: true,
      },
      {
        label: "xai-oauth-wire-default",
        providerName: "xai",
        modelId: "grok-4.7",
        provider: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
        registryEntryId: "xai",
        transportMatchedRegistry: true,
        inboundWire: "responses",
      },
      {
        label: "xai-key-auth-override",
        providerName: "xai",
        modelId: "grok-4.7",
        provider: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
        registryEntryId: "xai",
        transportMatchedRegistry: true,
        inboundWire: "responses",
        effectiveAuth: { authMode: "key" },
      },
      {
        label: "opencode-go-hard-pin",
        providerName: "opencode-go",
        modelId: "claude-haiku-5-5",
        provider: { adapter: "openai-chat", baseUrl: "https://opencode.ai/zen/go/v1", authMode: "key" },
        registryEntryId: "opencode-go",
        transportMatchedRegistry: true,
      },
      {
        label: "alibaba-direct-reasoning-repair",
        providerName: "alibaba-token-plan",
        modelId: "qwen3.8-max",
        provider: {
          adapter: "openai-chat",
          baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
          authMode: "key",
        },
        registryEntryId: "alibaba-token-plan",
        transportMatchedRegistry: true,
      },
      {
        label: "unmatched-custom-row",
        providerName: "my-custom-provider",
        modelId: "custom-1",
        provider: {
          adapter: "openai-chat",
          baseUrl: "https://custom.example.test:8443/v1",
          authMode: "key",
          contextWindow: 128000,
          defaultMaxOutputTokens: 8192,
        },
        transportMatchedRegistry: false,
      },
    );

    const commands = cases.map(c =>
      `RESOLVE_POLICY\t${JSON.stringify({
        providerName: c.providerName,
        modelId: c.modelId,
        provider: c.provider,
        registryEntryId: c.registryEntryId,
        transportMatchedRegistry: c.transportMatchedRegistry,
        inboundWire: c.inboundWire,
        effectiveAuth: c.effectiveAuth,
      })}`,
    );
    const outputs = runBatch(commands);
    expect(outputs).toHaveLength(cases.length);

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const line = outputs[i]!;
      expect(line.startsWith("OK\t"), `${c.label}: ${line}`).toBe(true);
      const rustPolicy = JSON.parse(line.slice(3));
      const registryEntry = c.registryEntryId
        ? catalog.entries.find(e => e.id === c.registryEntryId)
        : undefined;
      const tsPolicy = resolveModelPolicy({
        providerName: c.providerName,
        modelId: c.modelId,
        provider: c.provider,
        registryEntry,
        transportMatchedRegistry: c.transportMatchedRegistry,
        inboundWire: c.inboundWire,
        effectiveAuth: c.effectiveAuth,
      });
      expect(rustPolicy, c.label).toEqual(tsPolicy);
    }
  });

  test("destination matching, tool-schema key ordering, and OpenCode Go session derivation match TS", () => {
    const destProbes: OcxProviderConfig[] = [
      { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://api.deepseek.com:443/", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://api.deepseek.com.evil.test", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://api.deepseek.com:8443", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://api.deepseek.com/wrong/path", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://opencode.ai/inference/go/v1", authMode: "key" },
      { adapter: "openai-chat", baseUrl: "https://api.mistral.ai/v1", authMode: "key" },
    ];
    const destOutputs = runBatch(destProbes.map(p => `DESTINATION_MATCH\t${JSON.stringify(p)}`));
    for (let i = 0; i < destProbes.length; i += 1) {
      const expected = registryEntryForProviderDestination(destProbes[i]!)?.id ?? "";
      expect(destOutputs[i], destProbes[i]!.baseUrl).toBe(`OK\t${expected}`);
    }

    // Tool-schema numeric key order ("2", "10", "a") parity on DeepSeek Artifact & generic provider
    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.deepseek.com/v1",
      authMode: "key",
    };
    const rawParams = JSON.parse(
      '{"type":"object","encrypted":true,"properties":{"10":{"type":"string","pattern":"^[a-z]+$"},"2":{"type":"string"},"a":{"type":"number"}},"anyOf":[{"required":["2"]}]}',
    );
    const parsed = {
      modelId: "deepseek-chat",
      stream: false,
      context: {
        messages: [],
        tools: [{ name: "Artifact", parameters: rawParams, strict: true }],
      },
      options: {},
    } as unknown as OcxParsedRequest;
    const tsTools = toolsToChatFormatForProvider(parsed, provider);
    const body = {
      tools: [{ type: "function", function: { name: "Artifact", parameters: rawParams, strict: true } }],
    };
    const [toolOut] = runBatch([`SANITIZE_TOOLS\t${JSON.stringify(provider)}\tdeepseek-chat\t${JSON.stringify(body)}`]);
    expect(toolOut.startsWith("OK\t")).toBe(true);
    const rustToolsJson = toolOut.slice(3);
    expect(JSON.parse(rustToolsJson)).toEqual({ tools: tsTools });
    // Verify exact JS OrdinaryOwnPropertyKeys ordering ("2" before "10" before "a") in serialized bytes
    expect(rustToolsJson).toContain('"properties":{"2":{"type":"string"},"10":{"type":"string"},"a":{"type":"number"}}');
    const rustProps = (JSON.parse(rustToolsJson) as { tools: Array<{ function: { parameters: { properties: Record<string, unknown> } } }> })
      .tools[0]!.function.parameters.properties;
    const tsProps = (tsTools as Array<{ function: { parameters: { properties: Record<string, unknown> } } }>)
      [0]!.function.parameters.properties;
    expect(Object.keys(rustProps)).toEqual(Object.keys(tsProps));
    expect(Object.keys(rustProps)).toEqual(["2", "10", "a"]);

    // OpenCode Go session pinning key derivation parity
    const goProvider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://opencode.ai/zen/go/v1",
      authMode: "key",
    };
    const tsGo = resolveOpenCodeGoTransport(goProvider, "session-lane-42", goProvider);
    const [goOut] = runBatch(["OPENCODE_GO_SESSION\tsession-lane-42\topenai-chat"]);
    expect(goOut).toBe(`OK\t${tsGo.headers?.[OPENCODE_GO_SESSION_HEADER]}`);
  });
});
