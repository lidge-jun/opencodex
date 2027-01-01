import { describe, expect, test } from "bun:test";
import { applyPersistentModeToSystem, decodeClaudePersistentSelector } from "../../src/claude/persistent-mode";
import { buildAnthropicModelInfos } from "../../src/claude/model-info";
import { renderAnthropicModelListing } from "../../src/server/index/anthropic-model-listing";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const canonical: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };

const config = {
  port: 0,
  defaultProvider: "mock",
  providers: {
    openai: canonical,
    other: {
      adapter: "openai-chat",
      baseUrl: "http://127.0.0.1:2/v1",
      allowPrivateNetwork: true,
      models: ["elsewhere"],
      modelReasoningEfforts: { elsewhere: ["high", "persistent"] },
    },
    mock: {
      alias: "m",
      adapter: "openai-chat",
      baseUrl: "http://127.0.0.1:1/v1",
      allowPrivateNetwork: true,
      models: ["opted", "plain", "twin", "twin--persistent", "org/slashed", "org/slashed--persistent", "aliased"],
      modelAliases: { plain: "aliased--persistent" },
      modelReasoningEfforts: { opted: ["high", "persistent"], plain: ["high"], twin: ["high", "persistent"], "org/slashed": ["high", "persistent"], aliased: ["high", "persistent"] },
    },
  },
} as unknown as OcxConfig;

describe("Claude --persistent selector", () => {
  test("decodes only selectors whose base route can run Persistent", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--persistent", config)).toBe("ocx-claude-native--gpt-6.3-astra");
    expect(decodeClaudePersistentSelector("ocx-claude-mock--opted--persistent", config)).toBe("ocx-claude-mock--opted");
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.2-sol--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-mock--plain--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra", config)).toBeNull();
  });

  test("a bare id resolves against the default provider like its qualified form", () => {
    expect(decodeClaudePersistentSelector("opted--persistent", config)).toBe("opted");
    expect(decodeClaudePersistentSelector("mock/opted--persistent", config)).toBe("mock/opted");
    expect(decodeClaudePersistentSelector("plain--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", config)).toBe("gpt-6.3-astra");
  });

  test("a bare id follows the router to the provider that lists it, not the default provider", () => {
    expect(decodeClaudePersistentSelector("elsewhere--persistent", config)).toBe("elsewhere");
    expect(decodeClaudePersistentSelector("other/elsewhere--persistent", config)).toBe("other/elsewhere");
    expect(decodeClaudePersistentSelector("mock/elsewhere--persistent", config)).toBeNull();
  });

  test("a real model whose id ends in the marker keeps its own selector", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-mock--twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("mock/twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("m/twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("org/slashed--persistent", config)).toBeNull();
  });

  test("a configured model alias ending in the marker keeps routing to its target", () => {
    expect(decodeClaudePersistentSelector("aliased--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("mock/aliased--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("m/aliased--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-mock--aliased--persistent", config)).toBeNull();
  });

  test("a Fast row composes with Persistent and keeps its marker for the Fast parser", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--fast--persistent", config)).toBe("ocx-claude-native--gpt-6.3-astra--fast");
    expect(decodeClaudePersistentSelector("mock/opted--fast--persistent", config)).toBe("mock/opted--fast");
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.2-sol--fast--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("mock/plain--fast--persistent", config)).toBeNull();
    // Only this order is a selector: the Fast parser never sees a marker that is not last.
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--persistent--fast", config)).toBeNull();
  });

  test("a Fast base is judged by the route a model-map entry on its bare model selects", () => {
    const mapped = (target: string) => ({ ...config, claudeCode: { modelMap: { "gpt-6.3-astra": target } } }) as OcxConfig;
    const id = "ocx-claude-native--gpt-6.3-astra--fast--persistent";
    expect(decodeClaudePersistentSelector(id, mapped("mock/plain"))).toBeNull();
    expect(decodeClaudePersistentSelector(id, mapped("mock/opted"))).toBe("ocx-claude-native--gpt-6.3-astra--fast");
  });

  test("with Fast rows off, a Fast base is not decoded", () => {
    const off = { ...config, fastRows: false } as OcxConfig;
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--fast--persistent", off)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--persistent", off)).toBe("ocx-claude-native--gpt-6.3-astra");
  });

  test("a real model whose id ends in the Fast marker is judged by its own ladder", () => {
    const mock = config.providers.mock!;
    const real = (efforts: string[]) => ({
      ...config,
      providers: { ...config.providers, mock: {
        ...mock, models: [...mock.models!, "opted--fast"], modelReasoningEfforts: { ...mock.modelReasoningEfforts, "opted--fast": efforts },
      } },
    }) as OcxConfig;
    expect(decodeClaudePersistentSelector("mock/opted--fast--persistent", real(["high"]))).toBeNull();
    expect(decodeClaudePersistentSelector("mock/opted--fast--persistent", real(["high", "persistent"]))).toBe("mock/opted--fast");
    // A model-map entry on the shorter id does not take the real model with it.
    const mapped = (cfg: OcxConfig) => ({ ...cfg, claudeCode: { modelMap: { "mock/opted": "mock/plain" } } }) as OcxConfig;
    expect(decodeClaudePersistentSelector("mock/opted--fast--persistent", mapped(real(["high", "persistent"])))).toBe("mock/opted--fast");
    expect(decodeClaudePersistentSelector("mock/opted--fast--persistent", mapped(config))).toBeNull();
  });

  test("an exact model-map entry keeps its own selector", () => {
    const mapped = { ...config, claudeCode: { modelMap: { "gpt-6.3-astra--persistent": "mock/plain" } } } as OcxConfig;
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", mapped)).toBeNull();
  });
});

describe("Persistent wire override", () => {
  test("a per-model Responses override on the canonical destination counts as native", () => {
    const overridden = {
      ...config,
      providers: {
        ...config.providers,
        fwd: { ...canonical, adapter: "openai-chat", modelAdapters: { "gpt-6.3-astra": "openai-responses" } },
      },
    } as OcxConfig;
    expect(decodeClaudePersistentSelector("fwd/gpt-6.3-astra--persistent", overridden)).toBe("fwd/gpt-6.3-astra");
    const body: Record<string, unknown> = { system: "keep" };
    expect(applyPersistentModeToSystem(body, "fwd/gpt-6.3-astra", overridden, 0)).toBe(true);
  });
});

describe("Persistent texts for token counting", () => {
  test("append to every system shape on a Persistent native destination", () => {
    for (const system of ["Keep answers brief.", [{ type: "text", text: "Keep answers brief." }], undefined]) {
      const body: Record<string, unknown> = system === undefined ? {} : { system };
      expect(applyPersistentModeToSystem(body, "gpt-6.3-astra", config, 0)).toBe(true);
      const blocks = body.system as Array<{ type: string; text: string }>;
      expect(blocks.map(block => block.type)).toEqual([...(system === undefined ? [] : ["text"]), "text", "text"]);
      expect(blocks.at(-2)!.text).toStartWith("<persistent_mode>");
    }
  });

  test("stay out of destinations without Persistent", () => {
    const noReasoning = {
      ...config,
      providers: { ...config.providers, openai: { ...canonical, noReasoningModels: ["gpt-6.3-astra"] } },
    } as OcxConfig;
    for (const [route, cfg] of [["mock/opted", config], ["gpt-6.2-sol", config], ["gpt-6.3-astra", noReasoning]] as const) {
      const body: Record<string, unknown> = { system: "keep" };
      expect(applyPersistentModeToSystem(body, route, cfg, 0)).toBe(false);
      expect(body.system).toBe("keep");
    }
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", noReasoning)).toBeNull();
  });
});

describe("Persistent discovery rows", () => {
  test("listing excludes native Persistent when destination disables reasoning", async () => {
    const noReasoning = { ...config, providers: { ...config.providers, openai: { ...canonical, noReasoningModels: ["gpt-6.3-astra"] } } } as OcxConfig;
    const url = new URL("http://localhost/v1/models?ids=cli");
    const response = await renderAnthropicModelListing({
      req: new Request(url), url, policy: noReasoning, config: noReasoning,
      desktopInputs: { nativeSlugs: ["gpt-6.3-astra"], routedModels: [], nativeContextCap: {} },
      wantsDesktopConfig: false, canInstallAliases: () => false, fastEligible: () => false,
    });
    const payload = await response.json() as { data: Array<{ id: string }> };
    const ids = payload.data.map(row => row.id);
    expect(ids).toContain("ocx-claude-native--gpt-6.3-astra");
    expect(ids).not.toContain("ocx-claude-native--gpt-6.3-astra--persistent");
    const allowed = await renderAnthropicModelListing({
      req: new Request(url), url, policy: config, config,
      desktopInputs: { nativeSlugs: ["gpt-6.3-astra"], routedModels: [], nativeContextCap: {} },
      wantsDesktopConfig: false, canInstallAliases: () => false, fastEligible: () => false,
    });
    const allowedPayload = await allowed.json() as { data: Array<{ id: string }> };
    expect(allowedPayload.data.map(row => row.id)).toContain("ocx-claude-native--gpt-6.3-astra--persistent");
  });

  test("listing drops only the row whose id does not select what it names", async () => {
    const list = async (cfg: OcxConfig) => {
      const url = new URL("http://localhost/v1/models?ids=cli");
      const response = await renderAnthropicModelListing({
        req: new Request(url), url, policy: cfg, config: cfg,
        desktopInputs: { nativeSlugs: ["gpt-6.3-astra"], routedModels: [], nativeContextCap: {} },
        wantsDesktopConfig: false, canInstallAliases: () => false, fastEligible: () => true,
      });
      const { data } = await response.json() as { data: Array<{ id: string }> };
      return data.map(row => row.id).filter(id => id.includes("--persistent") && !id.endsWith("[1m]"));
    };
    const plain = "ocx-claude-native--gpt-6.3-astra--persistent";
    const both = "ocx-claude-native--gpt-6.3-astra--fast--persistent";
    expect(await list(config)).toEqual([plain, both]);
    expect(await list({ ...config, claudeCode: { modelMap: { [both]: "mock/plain" } } } as OcxConfig)).toEqual([plain]);
    expect(await list({ ...config, claudeCode: { modelMap: { [plain]: "mock/plain" } } } as OcxConfig)).toEqual([both]);
    // A real model owns the intermediate Fast id and can run Persistent itself: the decoder accepts
    // it, but the pick would reach that model rather than the native Fast tier.
    const real = "gpt-6.3-astra--fast";
    const owned = { ...config, providers: { ...config.providers,
      openai: { ...canonical, models: [real], modelReasoningEfforts: { [real]: ["high", "persistent"] } } } } as OcxConfig;
    expect(decodeClaudePersistentSelector(both, owned)).toBe("ocx-claude-native--gpt-6.3-astra--fast");
    expect(await list(owned)).toEqual([plain]);
    // A mapped bare slug takes the Fast row elsewhere. The plain alias never consults that entry.
    for (const target of ["mock/plain", "mock/opted"]) {
      expect(await list({ ...config, claudeCode: { modelMap: { "gpt-6.3-astra": target } } } as OcxConfig)).toEqual([plain]);
    }
  });

  test("list a Persistent sibling only for readable natives that support it", () => {
    const readable = buildAnthropicModelInfos(["gpt-6.3-astra", "gpt-6.2-sol"], [], undefined, "readable").map(info => info.id);
    expect(readable.filter(id => id.endsWith("--persistent"))).toEqual(["ocx-claude-native--gpt-6.3-astra--persistent"]);
    const desktop = buildAnthropicModelInfos(["gpt-6.3-astra"], [], undefined, "desktop3p").map(info => info.id);
    expect(desktop.some(id => id.endsWith("--persistent"))).toBe(false);
  });

  test("list the Fast + Persistent sibling only where both rows are listed", () => {
    const build = (fastSlug: string | null, style: "readable" | "desktop3p" = "readable") => buildAnthropicModelInfos(
      ["gpt-6.3-astra", "gpt-6.2-sol"], [], undefined, style, undefined, undefined, undefined,
      fastSlug === null ? undefined : model => model.id === fastSlug,
    );
    const rows = build("gpt-6.3-astra");
    const both = rows.find(info => info.id === "ocx-claude-native--gpt-6.3-astra--fast--persistent");
    expect(both?.display_name).toBe("gpt-6.3-astra (native) · Fast · Persistent");
    expect(rows.filter(info => info.id.endsWith("--fast--persistent"))).toHaveLength(1);
    expect(build("gpt-6.2-sol").some(info => info.id.endsWith("--fast--persistent"))).toBe(false);
    expect(build(null).some(info => info.id.endsWith("--fast--persistent"))).toBe(false);
    expect(build("gpt-6.3-astra", "desktop3p").some(info => info.id.endsWith("--persistent"))).toBe(false);
  });
});
