import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { clearComboSelectionState, getCombo, noteComboSuccess, pickComboTarget, targetKey } from "../../src/combos";
import { clampComboCallerEffort, comboCapabilityGate, estimateComboInputTokens, resolveJevEstimatedInputTokens, type ComboTargetRouter } from "../../src/combos/request-capability";
import * as responsesParser from "../../src/responses/parser";
import { normalizeComboConfig } from "../../src/combos/types";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const textOnly: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "http://127.0.0.1:9/v1",
  modelCapabilities: { "text-model": { inputModalities: ["text"] } },
};
const vision: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "http://127.0.0.1:9/v1",
  modelCapabilities: { "vision-model": { inputModalities: ["text", "image"] } },
};

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return { port: 0, providers: { sub: textOnly, key: vision }, ...overrides } as OcxConfig;
}

const router = (cfg: OcxConfig): ComboTargetRouter => target => {
  const provider = cfg.providers[target.provider];
  return provider ? { providerName: target.provider, provider, modelId: target.model } : undefined;
};

const union = normalizeComboConfig({
  capabilityPolicy: "union",
  targets: [{ provider: "sub", model: "text-model" }, { provider: "key", model: "vision-model" }],
});
const imageBody = {
  model: "combo/x",
  input: [{ role: "user", content: [{ type: "input_text", text: "what is this" }, { type: "input_image", image_url: "data:image/png;base64,AA==" }] }],
};
const textBody = { model: "combo/x", input: "hello" };
const audioBody = {
  model: "combo/x",
  input: [{ role: "user", content: [{ type: "input_audio", audio_url: "data:audio/wav;base64,AA==" }] }],
};
const first = union.targets[0]!;
const second = union.targets[1]!;

describe("combo capabilityPolicy: request filtering", () => {
  test("intersection never filters", async () => {
    const cfg = config({ visionSidecar: { enabled: false } });
    const gate = await comboCapabilityGate(cfg, { ...union, capabilityPolicy: undefined }, imageBody, router(cfg));
    expect(gate.eligible(first)).toBe(true);
    expect(gate.unservable).toBe(false);
  });

  test("a text-only member stays eligible for an image while the vision sidecar can describe it", async () => {
    const cfg = config();
    const gate = await comboCapabilityGate(cfg, union, imageBody, router(cfg), undefined, async () => true);
    expect(gate.eligible(first)).toBe(true);
    expect(gate.requiresVisionPlan(first)).toBe(true);
    expect(gate.eligible(second)).toBe(true);
    expect(gate.requiresVisionPlan(second)).toBe(false);
  });

  test("with the sidecar disabled the text-only member is skipped and the vision member serves", async () => {
    const cfg = config({ visionSidecar: { enabled: false } });
    const gate = await comboCapabilityGate(cfg, union, imageBody, router(cfg));
    expect(gate.eligible(first)).toBe(false);
    expect(gate.eligible(second)).toBe(true);
    expect(gate.unservable).toBe(false);
  });

  test("a request without an image never filters", async () => {
    const cfg = config({ visionSidecar: { enabled: false } });
    expect((await comboCapabilityGate(cfg, union, textBody, router(cfg))).eligible(first)).toBe(true);
  });

  test("audio stays with a capable member and is refused if none can take it", async () => {
    const audio: OcxProviderConfig = { ...vision, modelCapabilities: { "vision-model": { inputModalities: ["text", "audio"] } } };
    const cfg = config({ providers: { sub: textOnly, key: audio } });
    const gate = await comboCapabilityGate(cfg, union, audioBody, router(cfg));
    expect(gate.unservable).toBe(false);
    expect(gate.eligible(first)).toBe(false);
    expect(gate.eligible(second)).toBe(true);

    const noAudio = config();
    expect((await comboCapabilityGate(noAudio, union, audioBody, router(noAudio))).unservable).toBe("audio");
  });

  const toolAudioBody = (base64Length: number) => ({
    model: "combo/x",
    input: [
      { role: "user", content: [{ type: "input_text", text: "what was in the recording" }] },
      { type: "function_call", call_id: "c1", name: "listen", arguments: "{}" },
      {
        type: "function_call_output", call_id: "c1",
        output: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${"A".repeat(base64Length)}` }],
      },
    ],
  });

  test("tool-output audio does not exclude a Messages member, user audio still does", async () => {
    const messages: OcxProviderConfig = { adapter: "anthropic", baseUrl: "http://127.0.0.1:9" };
    const cfg = config({ providers: { sub: messages, key: vision } });
    const gate = await comboCapabilityGate(cfg, union, toolAudioBody(4), router(cfg));
    expect(gate.unservable).toBe(false);
    expect(gate.eligible(first)).toBe(true);

    const direct = await comboCapabilityGate(cfg, union, audioBody, router(cfg));
    expect(direct.eligible(first)).toBe(false);
    expect(direct.unservable).toBe("audio");
  });

  test("a Google member takes declared user audio, but not tool-output audio or a Claude model", async () => {
    const eligible = async (body: unknown, model = "gemini", extra: Partial<OcxProviderConfig> = {}) => {
      const google: OcxProviderConfig = { adapter: "google", baseUrl: "http://127.0.0.1:9", modelInputModalities: { [model]: ["text", "audio"] }, ...extra };
      const cfg = config({ providers: { sub: google, key: textOnly } });
      const combo = { ...union, targets: [{ ...first, model }, { ...second, model: "text-model" }] };
      return (await comboCapabilityGate(cfg, combo, body, router(cfg))).eligible(combo.targets[0]!);
    };
    const antigravity = { googleMode: "cloud-code-assist" } as const;
    expect(await eligible(audioBody)).toBe(true);
    expect(await eligible(audioBody, "gemini", { modelInputModalities: {} })).toBe(false);
    expect(await eligible(toolAudioBody(4))).toBe(false);
    expect(await eligible({ ...audioBody, input: [...audioBody.input, ...toolAudioBody(4).input] })).toBe(false);
    expect(await eligible(audioBody, "gemini-3-flash", antigravity)).toBe(true);
    expect(await eligible(audioBody, "claude-opus-4-6-thinking", antigravity)).toBe(false);
  });

  test("a Messages member's context fit is judged on the audio marker, not the bytes", async () => {
    const messages: OcxProviderConfig = { adapter: "anthropic", baseUrl: "http://127.0.0.1:9", contextWindow: 3_000 };
    const cfg = config({ providers: { sub: messages, key: vision } });
    const gate = await comboCapabilityGate(cfg, union, toolAudioBody(1_048_576), router(cfg));
    expect(gate.unservable).toBe(false);
    expect(gate.eligible(first)).toBe(true);
  });

  test("a member with an unknown adapter does not fail the whole combo", async () => {
    const cfg = config({ providers: { sub: { ...textOnly, adapter: "unknown", contextWindow: 100_000 }, key: vision } });
    const gate = await comboCapabilityGate(cfg, union, textBody, router(cfg));
    expect(gate.unservable).toBe(false);
    expect(gate.eligible(second)).toBe(true);
  });

  test("every enabled member unable opens the gate and reports unservable", async () => {
    const cfg = config({ visionSidecar: { enabled: false }, providers: { sub: textOnly, key: { ...vision, disabled: true } } });
    const gate = await comboCapabilityGate(cfg, union, imageBody, router(cfg));
    expect(gate.unservable).toBe("image");
    expect(gate.eligible(first)).toBe(true);
  });

  test("an unresolved route or unproven capability is treated as native, like the child's pass-through", async () => {
    const cfg = config({ visionSidecar: { enabled: false }, providers: { sub: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1" }, key: vision } });
    const gate = await comboCapabilityGate(cfg, union, imageBody, router(cfg));
    expect(gate.eligible(first)).toBe(true);
    expect((await comboCapabilityGate(cfg, union, imageBody, () => undefined)).eligible(first)).toBe(true);
  });
});

describe("combo capabilityPolicy: selection under each strategy", () => {
  afterEach(() => clearComboSelectionState());

  for (const strategy of ["failover", "round-robin"] as const) {
    test(`${strategy} never picks a member unable to take the image, and still uses it for text`, async () => {
      const cfg = config({
        visionSidecar: { enabled: false },
        providers: {
          sub: { ...textOnly, apiKey: "k", models: ["text-model"], liveModels: false },
          key: { ...vision, apiKey: "k", models: ["vision-model"], liveModels: false },
        },
        combos: { u: { strategy, capabilityPolicy: "union", targets: [{ provider: "sub", model: "text-model" }, { provider: "key", model: "vision-model" }] } },
      });
      const combo = getCombo(cfg, "u")!;
      const picks = async (body: unknown) => {
        const gate = await comboCapabilityGate(cfg, combo, body, router(cfg));
        return Array.from({ length: 4 }, () => {
          const pick = pickComboTarget(cfg, "u", { eligible: gate.eligible })!;
          noteComboSuccess("u", combo, pick.target);
          return targetKey(pick.target);
        });
      };
      expect(new Set(await picks(imageBody))).toEqual(new Set(["key/vision-model"]));
      clearComboSelectionState();
      expect(await picks(textBody)).toContain("sub/text-model");
    });
  }
});

describe("combo capabilityPolicy: effort clamp", () => {
  const ask = (body: Record<string, unknown>, ladder: string[] | undefined) => {
    const clone = structuredClone(body);
    clampComboCallerEffort(clone, ladder, { provider: "sub" });
    return clone;
  };

  test("a rung the member lacks snaps to its highest rung at or below", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      expect(ask({ reasoning: { effort: "xhigh", summary: "auto" } }, ["low", "medium", "high"]).reasoning)
        .toEqual({ effort: "high", summary: "auto" });
      expect(ask({ reasoning_effort: "max" }, ["low", "high"]).reasoning_effort).toBe("high");
      expect(debug).toHaveBeenCalledWith("[opencodex] combo effort clamped to target ladder", expect.objectContaining({ requestedEffort: "xhigh", effort: "high" }));
    } finally {
      debug.mockRestore();
    }
  });

  test("a rung below the whole ladder rises to its lowest rung, the rule the default effort uses", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      expect(ask({ reasoning: { effort: "low" } }, ["high"]).reasoning).toEqual({ effort: "high" });
    } finally {
      debug.mockRestore();
    }
  });

  test("a rung the member has, an unknown ladder, or an empty ladder are left alone", () => {
    expect(ask({ reasoning: { effort: "medium" } }, ["low", "medium", "high"]).reasoning).toEqual({ effort: "medium" });
    expect(ask({ reasoning: { effort: "xhigh" } }, undefined).reasoning).toEqual({ effort: "xhigh" });
    expect(ask({ reasoning: { effort: "xhigh" } }, []).reasoning).toEqual({ effort: "xhigh" });
  });
});

describe("combo capabilityPolicy: context window", () => {
  afterEach(() => clearComboSelectionState());

  // Combo admission keeps at least 1,024 tokens of output room when the caller declares none, so
  // the small window must exceed that for a short turn to fit while the long body still overflows.
  const small: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", models: ["s"], liveModels: false, contextWindow: 2_000 };
  const large: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", models: ["l"], liveModels: false, contextWindow: 100_000 };
  const longBody = { model: "combo/u", input: "word ".repeat(2_000) };
  const hugeBody = { model: "combo/u", input: "word ".repeat(200_000) };
  const contextConfig = (strategy: "failover" | "round-robin", policy?: "union") => config({
    providers: { small, large },
    combos: { u: { strategy, ...(policy ? { capabilityPolicy: policy } : {}), targets: [{ provider: "small", model: "s" }, { provider: "large", model: "l" }] } },
  });

  for (const strategy of ["failover", "round-robin"] as const) {
    test(`${strategy} skips a member whose window cannot hold the input, and still uses it for a short turn`, async () => {
      const cfg = contextConfig(strategy, "union");
      const combo = getCombo(cfg, "u")!;
      const picks = async (body: unknown) => {
        const gate = await comboCapabilityGate(cfg, combo, body, router(cfg));
        expect(gate.unservable).toBe(false);
        return Array.from({ length: 4 }, () => {
          const pick = pickComboTarget(cfg, "u", { eligible: gate.eligible })!;
          noteComboSuccess("u", combo, pick.target);
          return targetKey(pick.target);
        });
      };
      expect(new Set(await picks(longBody))).toEqual(new Set(["large/l"]));
      clearComboSelectionState();
      expect(await picks(textBody)).toContain("small/s");
    });
  }

  test("no member can hold the input: only the largest window stays eligible and the gate reports context", async () => {
    const cfg = contextConfig("failover", "union");
    const gate = await comboCapabilityGate(cfg, getCombo(cfg, "u")!, hugeBody, router(cfg));
    expect(gate.unservable).toBe("context");
    expect(gate.eligible({ provider: "small", model: "s" })).toBe(false);
    expect(gate.eligible({ provider: "large", model: "l" })).toBe(true);
  });

  test("intersection never filters on context, and a compaction turn is never filtered", async () => {
    const cfg = contextConfig("failover");
    const intersection = await comboCapabilityGate(cfg, getCombo(cfg, "u")!, longBody, router(cfg));
    expect(intersection.eligible({ provider: "small", model: "s" })).toBe(true);
    const unionCfg = contextConfig("failover", "union");
    const compaction = { ...hugeBody, input: [{ role: "user", content: "word ".repeat(200_000) }, { type: "compaction_trigger" }] };
    const gate = await comboCapabilityGate(unionCfg, getCombo(unionCfg, "u")!, compaction, router(unionCfg));
    expect(gate.unservable).toBe(false);
    expect(gate.eligible({ provider: "small", model: "s" })).toBe(true);
  });

  test("an unknown window fits, like the child's fail-open", async () => {
    const cfg = config({
      providers: { small: { ...small, contextWindow: undefined }, large },
      combos: { u: { capabilityPolicy: "union", targets: [{ provider: "small", model: "s" }, { provider: "large", model: "l" }] } },
    });
    expect((await comboCapabilityGate(cfg, getCombo(cfg, "u")!, hugeBody, router(cfg))).eligible({ provider: "small", model: "s" })).toBe(true);
  });

  test("exposes positive estimatedInputTokens on union gate and helper, omitting compaction turns", async () => {
    const cfg = contextConfig("failover", "union");
    const gate = await comboCapabilityGate(cfg, getCombo(cfg, "u")!, longBody, router(cfg));
    expect(gate.estimatedInputTokens).toBeGreaterThan(1_000);
    expect(Number.isSafeInteger(gate.estimatedInputTokens)).toBe(true);
    expect(estimateComboInputTokens(longBody)).toBe(gate.estimatedInputTokens);
    const compaction = { ...hugeBody, input: [{ role: "user", content: "word ".repeat(2_000) }, { type: "compaction_trigger" }] };
    expect(estimateComboInputTokens(compaction)).toBeUndefined();
  });

  test("union gate computes estimatedInputTokens once when all union targets have unknown windows", async () => {
    const unknownCfg = config({
      providers: {
        small: { ...small, contextWindow: undefined },
        large: { ...large, contextWindow: undefined },
      },
      combos: {
        u: { capabilityPolicy: "union", targets: [{ provider: "small", model: "s" }, { provider: "large", model: "l" }] },
      },
    });
    const parseSpy = spyOn(responsesParser, "parseRequest");
    try {
      const gate = await comboCapabilityGate(unknownCfg, getCombo(unknownCfg, "u")!, longBody, router(unknownCfg));
      expect(gate.estimatedInputTokens).toBe(estimateComboInputTokens(longBody));
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("resolveJevEstimatedInputTokens avoids double-parsing union bodies and skips non-System-One or Vercel /decisions endpoints", () => {
    const cfg = config({
      providers: {
        small,
        large,
        "ollama-tev1": { adapter: "jev-decision", baseUrl: "http://127.0.0.1:11434/v1/systemone", defaultModel: "tev1:4b" },
        "vercel-decider": { adapter: "jev-decision", baseUrl: "https://ai-gateway.vercel.sh/v1/systemone", defaultModel: "tev1:4b" },
      },
    });
    const parseSpy = spyOn(responsesParser, "parseRequest");
    try {
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: undefined }, {}, longBody)).toBeUndefined();
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: undefined, decisionProvider: "jev" }, {}, longBody)).toBeUndefined();
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: undefined, decisionProvider: "ollama-tev1", decisionModel: "small/s" }, {}, longBody)).toBeUndefined();
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: undefined, decisionProvider: "vercel-decider" }, {}, longBody)).toBeUndefined();
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: "union", decisionProvider: "vercel-decider" }, { estimatedInputTokens: 4_200 }, longBody)).toBeUndefined();
      // Union combo reuses capability.estimatedInputTokens directly (never re-parsing, even when undefined).
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: "union", decisionProvider: "ollama-tev1" }, { estimatedInputTokens: 4_200 }, longBody)).toBe(4_200);
      expect(resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: "union", decisionProvider: "ollama-tev1" }, {}, longBody)).toBeUndefined();
      expect(parseSpy).toHaveBeenCalledTimes(0);

      const estimated = resolveJevEstimatedInputTokens(cfg, { capabilityPolicy: undefined, decisionProvider: "ollama-tev1" }, {}, longBody);
      expect(estimated).toBeGreaterThan(1_000);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });
});
