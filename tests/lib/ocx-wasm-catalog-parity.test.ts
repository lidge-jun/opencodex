import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  OCX_CORE_ABI_VERSION,
  createOcxCoreFallbackBridge,
  type AbiResponse,
} from "../../src/lib/ocx-wasm-bridge";
import {
  OCX_WASM_BRAIN_ENV,
  getOcxCoreBrain,
  resetOcxCoreBrainForTests,
} from "../../src/lib/ocx-core-brain";
import { repoPath } from "../helpers/repo-root";

const EXE = process.platform === "win32" ? "ocx-core-wasm-wasi.exe" : "ocx-core-wasm-wasi";
const RUST_BIN = repoPath("native", "target", "debug", EXE);
const HAS_RUST_BIN = existsSync(RUST_BIN);
const REQUIRE_RUST_BIN = process.env.OCX_REQUIRE_RUST_WASM_PARITY === "1";

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalizeJson(child);
    }
    return out;
  }
  return value;
}

function canonicalUtf8(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(canonicalizeJson(value)));
}

function dispatchRust(op: string, payload: unknown): AbiResponse<unknown> {
  const input = JSON.stringify({ op, payload });
  const proc = Bun.spawnSync([RUST_BIN], {
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode, `rust binary failed for ${op}: ${new TextDecoder().decode(proc.stderr)}`).toBe(0);
  return JSON.parse(new TextDecoder().decode(proc.stdout)) as AbiResponse<unknown>;
}

function dispatchTs(op: string, payload: unknown): AbiResponse<unknown> {
  const bridge = createOcxCoreFallbackBridge();
  return JSON.parse(bridge.dispatchRawJson(JSON.stringify({ op, payload }))) as AbiResponse<unknown>;
}

function assertByteIdenticalParity(op: string, payload: unknown, label: string): AbiResponse<unknown> {
  if (REQUIRE_RUST_BIN && !HAS_RUST_BIN) {
    throw new Error(`OCX_REQUIRE_RUST_WASM_PARITY=1 requires compiled Rust binary at ${RUST_BIN}`);
  }
  const tsResp = dispatchTs(op, payload);
  expect(tsResp.abiVersion, `${label}: ts abiVersion`).toBe(OCX_CORE_ABI_VERSION);
  if (HAS_RUST_BIN) {
    const rustResp = dispatchRust(op, payload);
    expect(rustResp.abiVersion, `${label}: rust abiVersion`).toBe(OCX_CORE_ABI_VERSION);
    expect(rustResp, `${label}: structural parity`).toEqual(tsResp);
    const rustBytes = canonicalUtf8(rustResp);
    const tsBytes = canonicalUtf8(tsResp);
    expect(Buffer.compare(Buffer.from(rustBytes), Buffer.from(tsBytes)), `${label}: UTF-8 byte parity`).toBe(0);
    return rustResp;
  }
  return tsResp;
}

describe("ocx-core-wasm <-> TS byte-identical model catalog parity (P16-27a)", () => {
  test("built-in pinned data, per-account entitlements, capabilities, and pricing status match byte-for-byte", () => {
    const pinned = assertByteIdenticalParity("catalog_native_metadata", { action: "pinned_slugs" }, "pinned_slugs");
    expect((pinned.data as { slugs: string[] }).slugs).toContain("gpt-6.3-astra");

    for (const slug of ["gpt-6-astra", "gpt-5.6-luna", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-daybreak-blue-latest", "gpt-6-astra-minor"]) {
      assertByteIdenticalParity("catalog_native_metadata", { action: "upstream_entry", slug }, `upstream_entry:${slug}`);
    }

    assertByteIdenticalParity(
      "catalog_native_metadata",
      {
        action: "native_model_rows",
        disabledModels: ["gpt-5.5", "gpt-6-luna", "anthropic/claude-opus-4"],
        shadowedNativeAliases: ["gpt-6-sol"],
        availableGated: ["gpt-daybreak-blue-latest"],
        limits: {
          cap: 450_000,
          providerWindow: 600_000,
          modelWindows: { "gpt-6.3-astra": 700_000 },
          modelAutoCompactTokenLimits: { "gpt-6.3-astra": 210_000 },
        },
        env: { configuredNativeModels: ["gpt-6.9-nova"] },
      },
      "native_model_rows:entitled",
    );

    assertByteIdenticalParity(
      "catalog_native_metadata",
      {
        action: "native_model_rows",
        disabledModels: [],
        shadowedNativeAliases: [],
        availableGated: [],
      },
      "native_model_rows:ungated",
    );

    assertByteIdenticalParity(
      "catalog_native_metadata",
      {
        action: "native_capabilities",
        slug: "gpt-6.3-astra",
        limits: { cap: 500_000, modelAutoCompactTokenLimits: { "gpt-6.3-astra": 220_000 } },
      },
      "native_capabilities:gpt-6.3-astra",
    );

    for (const [label, item, providerName] of [
      ["free-flat", { id: "m1", pricing: { prompt: "0", completion: 0, currency: "USD", unit: "per_million_tokens" } }, undefined],
      ["paid-flat", { id: "m2", pricing: { prompt: "0", completion: "0.002" } }, undefined],
      ["unknown-partial", { id: "m3", pricing: { prompt: "0" } }, undefined],
      ["free-go", { id: "m4", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }, "opencode-go"],
      ["non-go-cost", { id: "m5", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }, "openrouter"],
      ["go-empty-cache", { id: "m6", cost: { text: { input: { price: 0, cache: {} }, output: { price: 0 } } } }, "opencode-go"],
      ["go-numeric-cache", { id: "m7", cost: { text: { input: { price: 0, cache: 0 }, output: { price: 0 } } } }, "opencode-go"],
      ["go-unknown-cache-key", { id: "m8", cost: { text: { input: { price: 0, cache: { other: 0 } }, output: { price: 0 } } } }, "opencode-go"],
      ["plus-zero-str", { id: "m9", pricing: { prompt: "+0", completion: "0" } }, undefined],
      ["leading-dot-zero", { id: "m10", pricing: { prompt: ".0", completion: "0" } }, undefined],
      ["trailing-dot-zero", { id: "m11", pricing: { prompt: "0.", completion: "0" } }, undefined],
    ] as const) {
      const resp = assertByteIdenticalParity(
        "catalog_native_metadata",
        { action: "pricing_status", item, ...(providerName ? { providerName } : {}) },
        `pricing_status:${label}`,
      );
      if (label.startsWith("go-") || label.endsWith("-zero") || label === "plus-zero-str") {
        expect((resp.data as { pricingStatus: string }).pricingStatus, label).toBe("unknown");
      }
    }

    assertByteIdenticalParity(
      "catalog_native_metadata",
      { action: "native_model_rows", limits: null },
      "native_model_rows:null-limits",
    );
    assertByteIdenticalParity(
      "catalog_native_metadata",
      { action: "native_capabilities", slug: "gpt-6.3-astra", limits: null },
      "native_capabilities:null-limits",
    );
    assertByteIdenticalParity(
      "catalog_native_metadata",
      {
        action: "pricing_status",
        item: { id: "m-null-prov", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
        providerName: null,
      },
      "pricing_status:null-providerName",
    );

    const dupDiscovered = assertByteIdenticalParity(
      "catalog_native_metadata",
      {
        action: "upstream_entry",
        slug: "gpt-7.1-dup",
        env: {
          discoveredNativeRows: [
            { slug: "gpt-7.1-dup", display_name: "First Row", context_window: 200_000, visibility: "list" },
            { slug: "gpt-7.1-dup", display_name: "Last Row Wins", context_window: 500_000, visibility: "list" },
          ],
        },
      },
      "discovered_native_rows:last-wins",
    );
    expect((dupDiscovered.data as { entry: Record<string, unknown> }).entry.display_name).toBe("Last Row Wins");
  });

  test("effort clamping, version gating, and downloaded-catalog compatibility match byte-for-byte", () => {
    for (const [slug, effort] of [
      ["gpt-6.3-astra", "persistent"],
      ["gpt-6.3-astra", "disabled"],
      ["gpt-5.6-luna", "ultra"],
      ["gpt-5.6-luna", "persistent"],
      ["gpt-5.5", "max"],
      ["gpt-5.5", "ultra"],
      ["gpt-6.2-sol", "high"],
      ["anthropic/claude-opus-4", "max"],
    ] as const) {
      assertByteIdenticalParity(
        "catalog_resolve_effort",
        { action: "native_effort_clamp", slug, effort },
        `native_effort_clamp:${slug}:${effort}`,
      );
    }

    const sampleModels = [
      {
        slug: "gpt-6.3-astra",
        supported_reasoning_levels: [
          { effort: "low", description: "low" },
          { effort: "medium", description: "medium" },
          { effort: "high", description: "high" },
          { effort: "xhigh", description: "xhigh" },
          { effort: "max", description: "max" },
          { effort: "ultra", description: "ultra" },
          { effort: "persistent", description: "persistent" },
        ],
        default_reasoning_level: "persistent",
      },
      {
        slug: "anthropic/claude-sonnet-4",
        supported_reasoning_levels: [
          { effort: "low", description: "low" },
          { effort: "xhigh", description: "xhigh" },
          { effort: "turbo_think", description: "custom" },
          { effort: "max", description: "max" },
        ],
        default_reasoning_level: "xhigh",
      },
      {
        slug: "work/gpt-reserve",
        opencodex_catalog_kind: "account-selector-v1",
        opencodex_reserve_metadata_source: "gpt-reserve",
        supported_reasoning_levels: [{ effort: "xhigh", description: "xhigh" }],
        default_reasoning_level: "xhigh",
      },
      {
        slug: "codex-auto-review",
        supported_reasoning_levels: [
          { effort: "low", description: "low" },
          { effort: "turbo_think", description: "custom" },
        ],
        default_reasoning_level: "low",
      },
    ];

    for (const version of ["0.137.0", "0.150.0", "0.177.0"]) {
      assertByteIdenticalParity(
        "catalog_resolve_effort",
        {
          action: "clamp_catalog",
          models: sampleModels,
          supportedEfforts: ["low", "medium", "high"],
          version,
        },
        `clamp_catalog:${version}`,
      );
      assertByteIdenticalParity(
        "catalog_resolve_effort",
        {
          action: "check_compatibility",
          models: sampleModels,
          supportedEfforts: ["low", "medium", "high"],
          version,
        },
        `check_compatibility:${version}`,
      );
    }
  });

  test("visibility filtering, Antigravity effort families, dated variants, and native visibility match byte-for-byte", () => {
    const models = [
      {
        id: "gemini-4-argon",
        provider: "google-antigravity",
        antigravityEffortWireModelIds: {
          low: "gemini-4-argon-low",
          medium: "gemini-4-argon-medium",
          high: "gemini-4-argon-high",
        },
      },
      { id: "gemini-4-argon-low", provider: "google-antigravity" },
      { id: "gemini-4-argon-medium", provider: "google-antigravity" },
      { id: "claude-opus-4", provider: "anthropic" },
      { id: "vendor/deep-model", provider: "openrouter" },
      { id: "pending-model", provider: "pending-prov" },
      { id: "disabled-prov-model", provider: "off-prov" },
      { id: "combo-a", provider: "combo", alias: "public-combo" },
      { id: "combo-b", provider: "combo", alias: "gpt-6.2-sol", nativeAlias: true },
    ];
    const config = {
      disabledModels: ["openrouter/vendor-deep-model", "public-combo"],
      providers: {
        "google-antigravity": { selectedModels: ["gemini-4-argon-medium"] },
        "pending-prov": {
          initialModelSelection: {
            version: 1,
            registrationId: "550e8400-e29b-41d4-a716-446655440000",
            status: "pending",
          },
        },
        "off-prov": { disabled: true },
      },
      codexModelVisibility: {
        mode: "exclude",
        routes: ["anthropic/claude-opus-4"],
      },
    };
    assertByteIdenticalParity(
      "catalog_filter_visibility",
      { action: "filter_catalog_visible", models, config, codexClient: false },
      "filter_catalog_visible:global",
    );
    assertByteIdenticalParity(
      "catalog_filter_visibility",
      { action: "filter_catalog_visible", models, config, codexClient: true },
      "filter_catalog_visible:codex",
    );

    assertByteIdenticalParity(
      "catalog_filter_visibility",
      {
        action: "apply_native_visibility",
        entries: [
          { slug: "gpt-6.3-astra", visibility: "list" },
          { slug: "gpt-6.2-sol", visibility: "list" },
          { slug: "work/gpt-6.3-astra", opencodex_catalog_kind: "account-selector-v1", visibility: "list" },
          { slug: "work/gpt-6.2-sol", opencodex_catalog_kind: "account-selector-v1", visibility: "list" },
          { slug: "gpt-6-sol", opencodex_catalog_kind: "combo-native-alias-v1", visibility: "list" },
        ],
        disabledModels: ["gpt-6.3-astra", "work/gpt-6.2-sol"],
        hideBareNative: true,
      },
      "apply_native_visibility",
    );

    for (const [liveId, configuredId] of [
      ["claude-opus-4-20260228", "claude-opus-4"],
      ["claude-opus-4-20260229", "claude-opus-4"],
      ["claude-opus-4-20240229", "claude-opus-4"],
      ["grok-4-260806", "grok-4"],
      ["gpt-4o-0813", "gpt-4o"],
      ["glm-4-2512", "glm-4"],
      ["glm-4-9999", "glm-4"],
    ] as const) {
      assertByteIdenticalParity(
        "catalog_filter_visibility",
        { action: "is_dated_variant", liveId, configuredId },
        `is_dated_variant:${liveId}`,
      );
    }

    for (const [providerName, modelId] of [
      ["xai", "grok-4.20-multi-agent-beta-latest"],
      ["xai", "grok-4.7-build-fast"],
      ["xai", "grok-4.7"],
    ] as const) {
      assertByteIdenticalParity(
        "catalog_filter_visibility",
        { action: "should_expose_provider_model", providerName, modelId },
        `should_expose:${providerName}/${modelId}`,
      );
    }

    const bareRouteVis = assertByteIdenticalParity(
      "catalog_filter_visibility",
      {
        action: "filter_catalog_visible",
        codexClient: true,
        models: [
          { id: "claude-sonnet-4", provider: "anthropic" },
          { id: "fast-combo", provider: "combo", alias: "my-combo" },
        ],
        config: { codexModelVisibility: { mode: "include", routes: ["my-combo"] } },
      },
      "codex_visibility:invalid-bare-route-dropped",
    );
    expect((bareRouteVis.data as { models: unknown[] }).models).toHaveLength(2);
    assertByteIdenticalParity(
      "catalog_filter_visibility",
      {
        action: "filter_catalog_visible",
        codexClient: true,
        models: [
          { id: "claude-sonnet-4", provider: "anthropic" },
          { id: "fast-combo", provider: "combo", alias: "my-combo" },
        ],
        config: {
          codexModelVisibility: {
            mode: "include",
            routes: Array.from({ length: 5001 }, (_, i) => `anthropic/m-${i}`),
          },
        },
      },
      "codex_visibility:over-5000-routes-dropped",
    );
  });

  test("native priority, picker presets, subagent ordering, and effective roster match byte-for-byte", () => {
    assertByteIdenticalParity(
      "catalog_order_priority",
      {
        action: "apply_native_priority",
        entry: { slug: "gpt-6.2-sol", priority: 9 },
        slug: "gpt-6.2-sol",
        featured: ["gpt-6.3-astra"],
        source: { baseline: { "gpt-6.2-sol": 2 }, retainedBySlug: { "gpt-6.2-sol": 4 } },
      },
      "apply_native_priority",
    );

    const pickerModels = [
      { id: "claude-opus-4", provider: "anthropic" },
      { id: "claude-opus-4[1m]", provider: "anthropic" },
      { id: "claude-opus-4@v1", provider: "anthropic" },
      { id: "claude-opus-4+fast", provider: "anthropic" },
      { id: "gpt-5.6", provider: "openai" },
      { id: "gpt-50", provider: "openai" },
      { id: "gpt-5a", provider: "openai" },
      { id: "gemini-3-pro", provider: "google" },
      { id: "vendor/alpha-1", provider: "openrouter" },
      { id: "combo-fast", provider: "combo", alias: "gpt-6.2-sol", nativeAlias: true },
    ];
    assertByteIdenticalParity(
      "catalog_order_priority",
      { action: "order_for_subagents", models: pickerModels, featured: ["openrouter/vendor-alpha-1", "gpt-6.2-sol"] },
      "order_for_subagents",
    );
    for (const mode of ["provider", "alphabetical", "most-used"] as const) {
      assertByteIdenticalParity(
        "catalog_order_priority",
        {
          action: "order_for_model_picker",
          models: pickerModels,
          order: ["google/gemini-3-pro", "anthropic/claude-opus-4"],
          featured: ["anthropic/claude-opus-4"],
          mode,
        },
        `order_for_model_picker:${mode}`,
      );
    }

    assertByteIdenticalParity(
      "catalog_order_priority",
      {
        action: "effective_subagent_roster",
        configuredModels: ["gpt-6.3-astra", "anthropic/claude-opus-4", "missing/model"],
        surface: "v2",
        entries: [
          {
            slug: "work/gpt-6.3-astra",
            opencodex_catalog_kind: "account-selector-v1",
            visibility: "list",
            priority: 0,
            multi_agent_version: "v2",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
          },
          {
            slug: "anthropic/claude-opus-4",
            visibility: "list",
            priority: 1,
            multi_agent_version: "disabled",
            supported_reasoning_levels: [{ effort: "medium" }],
          },
        ],
      },
      "effective_subagent_roster:v2",
    );
  });

  test("derive_entry, build_entries, and merge_entries match byte-for-byte across combos, aliases, accounts, hidden rows, and effort overrides", () => {
    const templateResp = assertByteIdenticalParity(
      "catalog_native_metadata",
      { action: "upstream_entry", slug: "gpt-6.2-sol" },
      "template:gpt-6.2-sol",
    );
    const template = (templateResp.data as { entry: Record<string, unknown> }).entry;

    assertByteIdenticalParity(
      "catalog_derive_entry",
      {
        template,
        slug: "google-antigravity/gemini-4-argon",
        desc: "Routed via opencodex → google-antigravity (google).",
        priority: 5,
        model: {
          id: "gemini-4-argon",
          provider: "google-antigravity",
          contextWindow: 1_048_576,
          maxInputTokens: 900_000,
          inputModalities: ["text", "image", "video"],
          reasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
          supportsServiceTier: true,
          supportsFlexTier: true,
          supportsVerbosity: false,
          supportsReasoningSummaries: true,
          quotaInactiveReason: "no_credit",
        },
        routedDefaults: {
          includeSkillsUsageInstructions: true,
          includePluginUsageInstructions: true,
          defaultVerbosity: "medium",
        },
      },
      "derive_entry:templated-routed",
    );

    const agyNoAlias = assertByteIdenticalParity(
      "catalog_derive_entry",
      {
        template,
        slug: "google-antigravity/gemini-4-argon",
        desc: "Routed via opencodex → google-antigravity (google).",
        priority: 5,
        model: { id: "gemini-4-argon", provider: "google-antigravity", providerAlias: null },
      },
      "derive_entry:agy-provider-alias-null",
    );
    expect((agyNoAlias.data as { entry: Record<string, unknown> }).entry.display_name).toBe("google-antigravity/gemini-4-argon");

    const builtinMeta = assertByteIdenticalParity(
      "catalog_derive_entry",
      {
        template,
        slug: "anthropic/claude-sonnet-4-20250514",
        desc: "Routed via opencodex → anthropic (anthropic).",
        priority: 5,
        model: { id: "claude-sonnet-4-20250514", provider: "anthropic" },
      },
      "derive_entry:builtin-generated-model-metadata",
    );
    expect((builtinMeta.data as { entry: Record<string, unknown> }).entry.context_window).toBe(200_000);
    expect((builtinMeta.data as { entry: Record<string, unknown> }).entry.input_modalities).toEqual(["text", "image"]);

    const caseFoldMeta = assertByteIdenticalParity(
      "catalog_derive_entry",
      {
        template,
        slug: "minimax/minimax-m2.5",
        desc: "Routed via opencodex → minimax (minimax).",
        priority: 5,
        model: { id: "minimax-m2.5", provider: "minimax" },
      },
      "derive_entry:case-fold-minimax-metadata",
    );
    expect((caseFoldMeta.data as { entry: Record<string, unknown> }).entry.context_window).toBe(204_800);

    const ufTemplate = {
      ...template,
      service_tiers: [
        { id: "priority", name: "Fast", description: "Fast" },
        { id: "ultrafast", name: "Ultra", description: "Ultra" },
      ],
      additional_speed_tiers: ["fast", "ultrafast"],
    };
    for (const ultraFastTierOptIn of [false, true]) {
      assertByteIdenticalParity(
        "catalog_derive_entry",
        {
          template: ufTemplate,
          slug: "openai/custom-uf",
          desc: "Routed via opencodex → openai (openai).",
          priority: 5,
          model: { id: "custom-uf", provider: "openai" },
          ultraFastTierOptIn,
        },
        `derive_entry:ultraFastTierOptIn=${ultraFastTierOptIn}`,
      );
    }

    assertByteIdenticalParity(
      "catalog_derive_entry",
      {
        template: null,
        slug: "cursor/claude-sonnet-4",
        desc: "Routed via opencodex → cursor (cursor).",
        priority: 5,
        model: {
          id: "claude-sonnet-4",
          provider: "cursor",
          supportsThinkingToggle: true,
          supportsReasoningEffort: false,
          defaultThinkingEnabled: true,
          codexToolMode: "shell",
        },
      },
      "derive_entry:cursor-fallback",
    );

    const buildPayload = {
      template,
      gptSlugs: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.6-luna"],
      goModels: [
        {
          id: "combo-sol",
          provider: "combo",
          alias: "gpt-6.2-sol",
          nativeAlias: true,
          description: "Combo shadowing Sol",
          inputModalities: ["text", "image"],
          reasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "high",
          supportsServiceTier: true,
          supportsUltraFastTier: true,
        },
        {
          id: "combo-public",
          provider: "combo",
          alias: "fast-pair",
          inputModalities: ["text"],
          reasoningEfforts: ["low", "medium"],
          defaultReasoningEffort: "medium",
        },
        {
          id: "org/model-x",
          provider: "openrouter",
          contextWindow: 200_000,
          inputModalities: ["text", "image"],
          reasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
          supportsServiceTier: true,
          supportsUltraFastTier: true,
          supportsFlexTier: true,
        },
        {
          id: "org-model-x",
          provider: "openrouter",
          contextWindow: 200_000,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "high",
        },
        {
          id: "custom-gpt",
          provider: "openai",
          catalogKind: "custom-model-v1",
          codexForwardNativeCapabilityAlias: true,
          contextWindow: 272_000,
          reasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
        },
      ],
      featured: ["gpt-6.3-astra", "openrouter/org-model-x", "gpt-6.2-sol"],
      modelPickerOrder: ["openrouter/org-model-x", "fast-pair"],
      modelPickerOrderMode: "alphabetical",
      wsEnabled: true,
      multiAgentMode: "v2",
      exactComboSlugs: ["gpt-6.2-sol", "fast-pair"],
      accountSelectors: ["acct-a", "acct-b"],
      suppressedBareNativeSlugs: ["gpt-5.6-luna"],
      disabledNativeAccountSlugs: ["gpt-5.6-luna"],
      multiAgentV2Enabled: true,
      keepNativeChatGptOnV1: true,
      multiAgentModeByModel: { "openrouter/org-model-x": "v1" },
      openaiContextCap: { cap: 500_000 },
      routedCatalogDefaults: { includeSkillsUsageInstructions: true, defaultVerbosity: "high" },
      applyLivePostPasses: true,
    };
    const built = assertByteIdenticalParity("catalog_build_entries", buildPayload, "catalog_build_entries:full");
    const builtEntries = (built.data as { entries: Record<string, unknown>[] }).entries;

    const routedOnly = builtEntries.filter(
      e => typeof e.slug === "string" && (e.slug === "openrouter/org-model-x" || e.slug === "gpt-6.2-sol" || e.slug === "fast-pair"),
    );
    const accountBound = builtEntries.filter(e => e.opencodex_catalog_kind === "account-selector-v1");

    const merged = assertByteIdenticalParity(
      "catalog_merge_entries",
      {
        ultraFastTier: true,
        observedUltraFastModelsBySelector: { "acct-a": ["gpt-6.3-astra"], "acct-b": [] },
        configuredUltraFastSlugs: ["openrouter/org-model-x"],
        retainedFlexPolicyBySlug: { "degraded/retained-flex": false },
        catalogModels: [
          ...builtEntries,
          {
            slug: "degraded/retained-flex",
            display_name: "degraded/retained-flex",
            description: "Routed via opencodex → degraded (degraded).",
            visibility: "list",
            priority: 5,
            comp_hash: "stale-hash",
            service_tiers: [
              { id: "priority", name: "Fast", description: "Fast" },
              { id: "flex", name: "Flex", description: "Flex" },
            ],
            additional_speed_tiers: ["fast", "flex"],
            default_service_tier: "flex",
            supported_reasoning_levels: [{ effort: "low", description: "low" }],
            default_reasoning_level: "low",
          },
          {
            slug: "anthropic/shadowed",
            owned_by: "combo",
            description: "Routed via opencodex → combo (combo).",
            visibility: "list",
            priority: 5,
          },
          {
            slug: "degraded/no-levels-max",
            description: "Routed via opencodex → degraded (degraded).",
            visibility: "list",
            priority: 5,
            default_reasoning_level: "max",
          },
        ],
        baselineCatalogModels: [
          {
            slug: "anthropic/shadowed",
            display_name: "anthropic/shadowed",
            description: "Foreign baseline row",
            visibility: "list",
            priority: 5,
            supported_reasoning_levels: [{ effort: "medium", description: "medium" }],
            default_reasoning_level: "medium",
          },
        ],
        routedEntries: routedOnly,
        baseline: { "gpt-6.3-astra": 1 },
        featured: ["gpt-6.3-astra", "openrouter/org-model-x"],
        modelPickerOrder: ["gpt-6.3-astra", "openrouter/org-model-x"],
        accountSelectors: ["acct-a", "acct-b"],
        wsEnabled: false,
        template,
        disabledModels: ["acct-b/gpt-6.3-astra"],
        selectedModelsByProvider: {},
        gatheredProviderNames: ["openrouter", "degraded"],
        pendingProviderNames: [],
        degradedProviderNames: ["degraded"],
        legacyCustomModelSlugs: [],
        multiAgentMode: "default",
        multiAgentV2Enabled: true,
        exactComboSlugs: ["gpt-6.2-sol", "fast-pair"],
        comboDescriptions: { "fast-pair": "Updated combo description" },
        hasPhysicalComboProvider: false,
        includeNativeOpenai: true,
        accountBoundEntries: accountBound,
        suppressedBareNativeSlugs: ["gpt-5.6-luna"],
        suppressedSyntheticMaxSlugs: ["degraded/retained-flex", "degraded/no-levels-max"],
        policy: { nativeBackfillSlugs: ["gpt-6.3-astra", "gpt-6.2-sol"], unsupportedNativeEntries: "drop" },
        openaiContextCap: { cap: 400_000 },
        nativeDisplayNames: { "gpt-6.3-astra": "Astra Custom Label" },
      },
      "catalog_merge_entries:full",
    );
    const mergedEntries = (merged.data as { entries: Record<string, unknown>[] }).entries;
    const restoredShadow = mergedEntries.find(e => e.slug === "anthropic/shadowed");
    expect(restoredShadow?.description).toBe("Foreign baseline row");
    const hiddenClone = mergedEntries.find(e => e.slug === "acct-b/gpt-6.3-astra");
    expect(hiddenClone?.visibility).toBe("hide");
    const clampedNoLevels = mergedEntries.find(e => e.slug === "degraded/no-levels-max");
    expect(clampedNoLevels?.default_reasoning_level).toBe("medium");

    assertByteIdenticalParity(
      "catalog_merge_entries",
      { catalogModels: [], routedEntries: [], openaiContextCap: null, modelPickerOrderMode: null },
      "catalog_merge_entries:null-options",
    );
  });

  test("negative malformed requests fail closed identically with zero outbound network calls", () => {
    const saved = process.env[OCX_WASM_BRAIN_ENV];
    const originalFetch = globalThis.fetch;
    let outboundCalls = 0;
    globalThis.fetch = (() => {
      outboundCalls += 1;
      throw new Error("unexpected outbound request during pure catalog computation");
    }) as unknown as typeof fetch;
    try {
      delete process.env[OCX_WASM_BRAIN_ENV];
      resetOcxCoreBrainForTests();
      const brain = getOcxCoreBrain();
      expect(brain.backend).toBe("ts-fallback");
      const meta = brain.catalogNativeMetadata({ action: "pinned_slugs" });
      expect(meta.ok).toBe(true);
      expect(outboundCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (saved === undefined) delete process.env[OCX_WASM_BRAIN_ENV];
      else process.env[OCX_WASM_BRAIN_ENV] = saved;
      resetOcxCoreBrainForTests();
    }

    for (const [op, payload] of [
      ["catalog_derive_entry", "not-an-object"],
      ["catalog_derive_entry", { slug: 42 }],
      ["catalog_derive_entry", { slug: "a/b", desc: "d", priority: 1, unknownField: true }],
      ["catalog_resolve_effort", { action: "nonexistent" }],
      ["catalog_resolve_effort", { action: "native_effort_clamp", extra: 1 }],
      ["catalog_filter_visibility", { action: "is_dated_variant", liveId: "a", configuredId: "b", extra: 1 }],
      ["catalog_order_priority", { action: "effective_subagent_roster", configuredModels: [], surface: "v99", entries: [] }],
      ["catalog_native_metadata", { action: "pinned_slugs", extra: 1 }],
      ["catalog_native_metadata", { action: "upstream_entry" }],
      ["catalog_unknown_op", {}],
    ] as const) {
      const tsResp = dispatchTs(op, payload);
      expect(tsResp.ok).toBe(false);
      expect(tsResp.abiVersion).toBe(OCX_CORE_ABI_VERSION);
      if (HAS_RUST_BIN) {
        const rustResp = dispatchRust(op, payload);
        expect(rustResp.ok).toBe(false);
        expect(rustResp.abiVersion).toBe(OCX_CORE_ABI_VERSION);
        expect(rustResp.error?.code).toBe(tsResp.error?.code);
      }
    }
  });
});
