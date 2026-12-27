import type { ProviderRegistryEntry } from "./types";
import { MIMO_THINKING_CAPABILITIES, MIMO_THINKING_MODELS } from "../mimo-thinking";
import {
  CODEBUDDY_CN_MODELS,
  CODEBUDDY_CN_MODEL_CONTEXT_WINDOWS,
  CODEBUDDY_CN_MODEL_DEFAULT_REASONING_EFFORTS,
  CODEBUDDY_CN_MODEL_MAX_OUTPUT_TOKENS,
  CODEBUDDY_CN_MODEL_REASONING_EFFORTS,
  CODEBUDDY_CN_NO_VISION_MODELS,
  CODEBUDDY_GLOBAL_MODELS,
  CODEBUDDY_GLOBAL_MODEL_CONTEXT_WINDOWS,
  CODEBUDDY_GLOBAL_MODEL_DEFAULT_REASONING_EFFORTS,
  CODEBUDDY_GLOBAL_MODEL_MAX_OUTPUT_TOKENS,
  CODEBUDDY_GLOBAL_MODEL_REASONING_EFFORTS,
  CODEBUDDY_REASONING_EFFORTS,
} from "../codebuddy-models";
import { QODER_CN_MODELS, QODER_GLOBAL_MODELS, QODER_REASONING_EFFORTS } from "../qoder-models";
import { AGY_ACP_DEFAULT_MODEL, AGY_ACP_SEED_MODELS } from "./agy-acp-models";
import { CURSOR_ACP_REGISTRY_ENTRY } from "./cursor-acp-models";
import {
  MINIMAX_MODELS,
  MINIMAX_MODEL_CONTEXT_WINDOWS,
  MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS,
  MINIMAX_MODEL_MAX_OUTPUT_TOKENS,
  MINIMAX_MODEL_REASONING_EFFORTS,
  MINIMAX_MODEL_INPUT_MODALITIES,
  MINIMAX_M3_REASONING_EFFORT_MAP,
  MINIMAX_M31_FLASH,
  MINIMAX_REASONING_SPLIT_MODELS,
  DEEPSEEK_GATEWAY_THINKING_MODELS,
  DEEPSEEK_VISION_PREVIEW_MODEL,
  OPENCODE_ZEN_FREE_DEEPSEEK_MODELS,
  OPENCODE_ZEN_TEXT_ONLY_MODELS,
  OPENCODE_ZEN_IMAGE_MODELS,
  deepseekThinkingEffortsFor,
  deepseekReasoningMapFor,
  KIMI_THINKING_MODELS,
  KIMI_CODING_NO_REASONING_MODELS,
  KIMI_CODING_LIVE_MODELS,
  KIMI_CODING_REASONING_EFFORTS,
  KIMI_CODING_DEFAULT_REASONING_EFFORTS,
  KIMI_CODING_REASONING_EFFORT_MAPS,
  KIMI_LOCKED_PARAMETER_MODELS,
  KIMI_AUTO_TOOL_CHOICE_ONLY_MODELS,
  KIMI_CODING_MODEL_CONTEXT_WINDOWS,
  KIMI_CODING_MODEL_INPUT_MODALITIES,
  OPPER_MODELS,
  OPPER_MODEL_CONTEXT_WINDOWS,
  OPPER_MODEL_MAX_OUTPUT_TOKENS,
  OPPER_MODEL_INPUT_MODALITIES,
  STEP_CLI_MODELS,
  STEP_CLI_MODEL_CONTEXT_WINDOWS,
  STEP_CLI_NO_VISION_MODELS,
  STEP_CLI_REASONING_EFFORTS,
  AISTUPIDLEVEL_ROUTING_MODES,
  AISTUPIDLEVEL_MODEL_CONTEXT_WINDOWS,
  AISTUPIDLEVEL_MODEL_MAX_OUTPUT_TOKENS,
  AISTUPIDLEVEL_MODEL_INPUT_MODALITIES,
  STEPFUN_MODELS,
  STEPFUN_MODEL_CONTEXT_WINDOWS,
  STEPFUN_MODEL_INPUT_MODALITIES,
  STEPFUN_NO_VISION_MODELS,
  STEPFUN_REASONING_EFFORTS,
  NOTHOLY_MODELS,
  NOTHOLY_MODEL_CONTEXT_WINDOWS,
  NOTHOLY_MODEL_MAX_OUTPUT_TOKENS,
  NOTHOLY_MODEL_INPUT_MODALITIES,
  ABLITERATEDLLM_MODELS,
  ABLITERATEDLLM_MODEL_CONTEXT_WINDOWS,
  ABLITERATEDLLM_MODEL_INPUT_MODALITIES,
  NODECODE_MODELS,
  NODECODE_MODEL_CONTEXT_WINDOWS,
  NODECODE_MODEL_MAX_OUTPUT_TOKENS,
  NODECODE_MODEL_INPUT_MODALITIES,
  NODEHELIX_MODELS,
  NODEHELIX_MODEL_CONTEXT_WINDOWS,
  NODEHELIX_MODEL_MAX_OUTPUT_TOKENS,
  NODEHELIX_MODEL_INPUT_MODALITIES,
  ANTHROPIC_MODELS,
  ANTHROPIC_MODEL_CONTEXT_WINDOWS,
  ANTHROPIC_MODEL_INPUT_MODALITIES,
  ANTHROPIC_MODEL_REASONING_EFFORTS,
  ANTHROPIC_REASONING_EFFORTS,
  ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS,
} from "./model-seeds";

export const PROVIDER_REGISTRY_GATEWAYS: readonly ProviderRegistryEntry[] = [
  // ZenMux native ids are vendor-namespaced (`<vendor>/<model>`), verified live against
  // https://zenmux.ai/api/v1/models on 2026-07-18. The static seed doubles as the
  // cold-cache decode source for the Codex slug codec (src/providers/slug-codec.ts);
  // live discovery still owns the full catalog.
  {
    id: "zenmux", label: "ZenMux", baseUrl: "https://zenmux.ai/api/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://zenmux.ai",
    models: ["moonshotai/kimi-k3-free", "moonshotai/kimi-k3"],
  },
  {
    id: "litellm", label: "LiteLLM (self-hosted)", baseUrl: "http://localhost:4000/v1", adapter: "openai-chat", authKind: "key",
    dashboardUrl: "https://docs.litellm.ai/docs/proxy/quick_start",
    allowPrivateNetworkByDefault: true,
    allowBaseUrlOverride: true,
    // A self-hosted proxy may legitimately run without a master key.
    keyOptional: true,
  },
  {
    id: "ollama-cloud",
    label: "Ollama Cloud",
    // The upstream /v1 spelling is deliberately unchanged: ollamaNativeChatUrl() normalizes it
    // to /api/chat, and live model discovery declares its own /v1/models path against the origin,
    // so the native transport needs no base-URL edit here or in the free-provider directory.
    baseUrl: "https://ollama.com/v1",
    // The native transport must be declared HERE, not in configuration. routedProviderConfig()
    // overwrites provider.adapter with the registry adapter for every row whose transport
    // matches, so a config-level adapter is silently discarded.
    adapter: "ollama-native",
    authKind: "key",
    dashboardUrl: "https://ollama.com/settings/keys",
    // Live IDs verified 2026-07-10; qwen3-coder:480b retires 2026-07-15.
    models: ["glm-5.3", "glm-5.3-flash", "glm-5.2", "qwen3-coder:480b", "gpt-oss:120b", "kimi-k2.6", "minimax-m3", "qwen3.5:397b", "gemma4:31b"],
    defaultModel: "glm-5.3",
    // Owner-audited exact outage fallback: these current Ollama Cloud GLM-5.3 rows have
    // 1,048,576-token context windows. Live discovery and successful /api/show enrichment keep
    // their existing precedence; these values prevent a failed show from becoming generic.
    modelContextWindows: { "glm-5.3": 1_048_576, "glm-5.3-flash": 1_048_576 },
    noVisionModels: [
      // glm-5.3-flash is absent on purpose: native VLM
      // (docs.z.ai/guides/vlm/glm-5.3-flash), so its images skip the sidecar.
      "glm-5.3", "glm-5.2", "glm-5.1", "glm-5", "glm-4.7",
      "minimax-m2.7", "minimax-m2.5", "minimax-m2.1",
      "nemotron-3-ultra", "nemotron-3-super",
      "deepseek-v4-flash",
      "gpt-oss", "qwen3-coder:480b",
    ],
    // Ollama's native chat API has no `text.verbosity` equivalent and the ollama-native adapter
    // never emits one, so a routed row must not inherit the Codex template's verbosity picker.
    // Provider-wide rather than per-model: this catalog is discovery-authoritative, so ids that
    // arrive later from live discovery must opt out too (the live-discovery gap closed by #2578).
    supportsVerbosity: false,
    // Live model discovery: Ollama serves the standard OpenAI-style data[] envelope at /v1/models,
    // so the generic discovery pipeline needs no special-casing. The path is spelled against the
    // ORIGIN (model-discovery resolves a leading-slash path against base.origin). A discovery
    // spec is REQUIRED here: without one the pipeline probes https://ollama.com/models, which
    // 307-redirects to /search and discovery falls back to the configured list.
    modelDiscovery: {
      path: "/v1/models",
    },
  },
  // FREEZE 2026-07-10: codestral-latest is unconfirmed behind auth. Evidence: devlog/_plan/260710_provider_hardening/003_research_aggregators.md.
  {
    id: "mistral", label: "Mistral", baseUrl: "https://api.mistral.ai/v1", adapter: "openai-chat", authKind: "key",
    dashboardUrl: "https://console.mistral.ai/api-keys", defaultModel: "codestral-latest", promptCacheKey: true,
    foldDeveloperRoleToSystem: true,
    // Native text-only input enrolls this model in the existing vision sidecar.
    // Images per request above the documented 8, measured on api.mistral.ai on 2026-11-04 as the
    // largest count accepted before a refusal (Flash answers HTTP 503, code 3800, at 21; Large 4
    // answers HTTP 400 at 101). GLM 5.3 Flash accepted every count tried, up to 256.
    modelCapabilities: {
      "deepseek-v4-1-flash-1017": { mistralMaxImages: 20 },
      "mistral-large-4": { mistralMaxImages: 100 },
      "mistral-large-4-0": { mistralMaxImages: 100 },
      "zai-glm-5-3-flash": { mistralMaxImages: 256 },
    },
    // Effort rungs Mistral accepts per model (#8254); without them exports offer low..ultra and
    // Mistral refuses medium/xhigh (400) and ultra (422). GLM 5.3/5.3 Flash/5.4 and Large 4
    // follow docs.mistral.ai/capabilities/reasoning; DeepSeek V4.1 Flash 1017 is the measured
    // HTTP 200 set (2026-11). An operator modelReasoningEfforts entry replaces any row here.
    modelContextWindows: {
      "mistral-5-flash": 1_000_000,
      "mistral-5-0-flash": 1_000_000,
      "mistral-5-nano": 1_000_000,
      "mistral-5-0-nano": 1_000_000,
    },
    modelMaxOutputTokens: {
      "mistral-5-flash": 256_000,
      "mistral-5-0-flash": 256_000,
      "mistral-5-nano": 256_000,
      "mistral-5-0-nano": 256_000,
    },
    modelInputModalities: {
      "zai-glm-5-3": ["text"],
      "mistral-5-flash": ["text", "image"],
      "mistral-5-0-flash": ["text", "image"],
      "mistral-5-nano": ["text", "image"],
      "mistral-5-0-nano": ["text", "image"],
    },
    modelReasoningEfforts: {
      "zai-glm-5-3": ["low", "high", "max"],
      "zai-glm-5-3-flash": ["low", "high", "max"],
      "zai-glm-5-4": ["low", "high", "max"],
      "mistral-large-4": ["low", "medium", "high"],
      "mistral-large-4-0": ["low", "medium", "high"],
      "mistral-5-flash": ["low", "medium", "high"],
      "mistral-5-0-flash": ["low", "medium", "high"],
      "mistral-5-nano": ["low", "medium", "high"],
      "mistral-5-0-nano": ["low", "medium", "high"],
      "deepseek-v4-1-flash-1017": ["low", "high", "xhigh", "max"],
    },
  },
  {
    // Mistral Vibe over the Agent Client Protocol (`vibe-acp`), separate from the Mistral API row
    // above (#9569). Keyless like antigravity-acp: traffic reaches Mistral through Vibe's own sign-in,
    // the child never receives a Mistral API key, and a Vibe failure never falls back to the API.
    id: "mistral-vibe-acp",
    label: "Mistral Vibe (ACP, local)",
    adapter: "vibe-acp",
    // Identity only: the transport is stdio and this URL is never fetched.
    baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
    authKind: "key",
    keyOptional: true,
    dashboardUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
    // One selectable model: the agent model configured in Vibe itself. v1 does not switch models.
    defaultModel: "vibe",
    models: ["vibe"],
    liveModels: false,
    inputModalities: ["text"],
    note: "Drives Mistral Vibe's local ACP agent (`vibe-acp`, installed with `uv tool install mistral-vibe`) for local, interactive, user-directed turns; subagent, memory, automatic compaction, combo, routing-profile and fallback requests are refused. Vibe owns its sign-in (run `vibe` once); OpenCodex stores no credential, never passes a Mistral API key to the agent, and this row accepts no key. Each turn uses the model configured in Vibe and runs in an empty private workspace. OpenCodex declines every tool permission request Vibe sends, but that is not a sandbox: Vibe runs as your user, so tools your Vibe approval policy runs without asking (file edits by default, everything under auto-approve) and MCP servers configured in Vibe still act. A missing `vibe-acp`, a signed-out Vibe or an exhausted allowance ends the turn with that reason; it is never retried on the Mistral API. Which Mistral allowance a turn consumes follows Vibe's own sign-in. Set OPENCODEX_VIBE_ACP_BIN to an absolute path if `vibe-acp` is not on the proxy's PATH.",
  },
  {
    id: "minimax", label: "MiniMax — Coding Plan", baseUrl: "https://api.minimax.io/v1", adapter: "openai-chat", authKind: "key",
    dashboardUrl: "https://platform.minimax.io", defaultModel: MINIMAX_M31_FLASH, models: MINIMAX_MODELS,
    modelContextWindows: MINIMAX_MODEL_CONTEXT_WINDOWS, modelMaxOutputTokens: MINIMAX_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: MINIMAX_MODEL_INPUT_MODALITIES,
    modelReasoningEfforts: MINIMAX_MODEL_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS,
    modelReasoningEffortMap: { "MiniMax-M3": MINIMAX_M3_REASONING_EFFORT_MAP },
    preserveReasoningContentModels: MINIMAX_MODELS,
    // MiniMax-M3 low effort maps to thinking disabled, so a legitimate tool
    // round can carry no reasoning at all; only replay real recorded text,
    // never a fabricated placeholder (chatgpt-codex-connector P2 on #1205).
    requiresReasoningPlaceholderModels: [],
    // M3.1-Flash ignores reasoning_split and always answers with reasoning_content,
    // so it stays off the split/details lists and replays as a reasoning_content string.
    reasoningSplitModels: MINIMAX_REASONING_SPLIT_MODELS,
    // With reasoning_split the upstream returns thinking as a structured
    // reasoning_details array (cumulative text snapshots per stream chunk) and
    // requires that array back verbatim on the next turn — a reasoning_content
    // string replay is the native-format pass-back the docs say is unsupported.
    // Evidence: platform.minimax.io/docs/guides/text-m3-function-call and
    // /docs/api-reference/text-openai-api (verified 2026-09-01).
    reasoningDetailsModels: MINIMAX_REASONING_SPLIT_MODELS,
    thinkingToggleModels: ["MiniMax-M3"],
    jawcodeBundle: "minimax", metadataModelIdNormalize: "case-insensitive", note: "Subscription Key or API Key",
  },
  {
    id: "minimax-cn", label: "MiniMax — Coding Plan (CN)", baseUrl: "https://api.minimaxi.com/v1", adapter: "openai-chat", authKind: "key",
    dashboardUrl: "https://platform.minimaxi.com", defaultModel: MINIMAX_M31_FLASH, models: MINIMAX_MODELS,
    modelContextWindows: MINIMAX_MODEL_CONTEXT_WINDOWS, modelMaxOutputTokens: MINIMAX_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: MINIMAX_MODEL_INPUT_MODALITIES,
    modelReasoningEfforts: MINIMAX_MODEL_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS,
    modelReasoningEffortMap: { "MiniMax-M3": MINIMAX_M3_REASONING_EFFORT_MAP },
    preserveReasoningContentModels: MINIMAX_MODELS,
    requiresReasoningPlaceholderModels: [],
    reasoningSplitModels: MINIMAX_REASONING_SPLIT_MODELS,
    reasoningDetailsModels: MINIMAX_REASONING_SPLIT_MODELS,
    thinkingToggleModels: ["MiniMax-M3"],
    jawcodeBundle: "minimax", metadataModelIdNormalize: "case-insensitive", note: "中国区 Subscription Key",
  },
  {
    id: "kimi-code", label: "Kimi (coding)", baseUrl: "https://api.kimi.com/coding/v1", adapter: "openai-chat", authKind: "key",
    // 260921: kimi-k2.7-code was retired from the coding endpoint; the kimi-for-coding alias
    // is the stable ID and currently routes to K2.8 Preview (same as the OAuth preset).
    dashboardUrl: "https://platform.moonshot.cn/console/api-keys", defaultModel: "kimi-for-coding",
    modelSuffixBracketStrip: true,
    // API-key form of the same Kimi Code Plan transport; keep cache affinity identical to OAuth.
    promptCacheKey: true,
    // Keep Responses tool-result adjacency aligned with the OAuth preset (#4726).
    requiresAdjacentResponsesToolResults: true,
    // 260921: same live-id picker as the OAuth preset — the retired k2.x ids are repaired
    // in saved configs by MODEL_RENAMES, not offered on fresh installs.
    models: KIMI_CODING_LIVE_MODELS,
    modelContextWindows: KIMI_CODING_MODEL_CONTEXT_WINDOWS,
    modelInputModalities: KIMI_CODING_MODEL_INPUT_MODALITIES,
    noReasoningModels: KIMI_CODING_NO_REASONING_MODELS,
    modelReasoningEfforts: KIMI_CODING_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: KIMI_CODING_DEFAULT_REASONING_EFFORTS,
    modelReasoningEffortMap: KIMI_CODING_REASONING_EFFORT_MAPS,
    noTemperatureModels: KIMI_LOCKED_PARAMETER_MODELS,
    noTopPModels: KIMI_LOCKED_PARAMETER_MODELS,
    noPenaltyModels: KIMI_LOCKED_PARAMETER_MODELS,
    autoToolChoiceOnlyModels: KIMI_AUTO_TOOL_CHOICE_ONLY_MODELS,
    preserveReasoningContentModels: KIMI_THINKING_MODELS,
  },
  {
    id: "opencode-zen", label: "opencode zen", baseUrl: "https://opencode.ai/zen/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://opencode.ai/auth",
    // Keyed opencode.ai/zen/v1 gateway: DeepSeek thinking mode
    // requires the assistant's original reasoning_content to be replayed on tool-call
    // continuations, or the gateway answers HTTP 400 (issues #950/#994). Mirror the DeepSeek
    // reasoning + thinking metadata so `opencode-zen/deepseek-v4-flash-free` — and the other
    // Zen DeepSeek thinking models — never serialize a bare tool-call turn.
    note: "Keyed OpenCode Zen gateway. Free models on this tier are often short-window rate-limited at roughly 15-20 requests/minute (community-measured; OpenCode does not publish RPM). Zen may return generic 429s without Retry-After / X-RateLimit headers; when Retry-After is omitted, opencodex adds a synthetic backoff hint (upstream Retry-After still wins). Docs: https://opencode.ai/docs/zen/. Free-model prompts may be retained for training — do not send confidential material.",
    modelReasoningEfforts: Object.fromEntries(
      [...DEEPSEEK_GATEWAY_THINKING_MODELS, ...OPENCODE_ZEN_FREE_DEEPSEEK_MODELS].map(id => [id, deepseekThinkingEffortsFor(id)]),
    ),
    modelReasoningEffortMap: Object.fromEntries(
      [...DEEPSEEK_GATEWAY_THINKING_MODELS, ...OPENCODE_ZEN_FREE_DEEPSEEK_MODELS].map(id => [id, deepseekReasoningMapFor(id)]),
    ),
    preserveReasoningContentModels: [...DEEPSEEK_GATEWAY_THINKING_MODELS, ...OPENCODE_ZEN_FREE_DEEPSEEK_MODELS],
    // The DeepSeek vision preview id
    // (merges into deepseek-v4-flash later).
    modelContextWindows: {
      [DEEPSEEK_VISION_PREVIEW_MODEL]: 1_048_576,
    },
    modelInputModalities: {
      [DEEPSEEK_VISION_PREVIEW_MODEL]: ["text", "image"],
      ...Object.fromEntries(OPENCODE_ZEN_IMAGE_MODELS.map(id => [id, ["text", "image"] as string[]])),
    },
    noVisionModels: [...OPENCODE_ZEN_TEXT_ONLY_MODELS, ...DEEPSEEK_GATEWAY_THINKING_MODELS],
    // Same DeepSeek routes as the Go preset above, behind the same vendor, so they carry
    // the same json_schema rejection (#1338 / #1415).
    noJsonSchemaModels: [...DEEPSEEK_GATEWAY_THINKING_MODELS, ...OPENCODE_ZEN_FREE_DEEPSEEK_MODELS],
    // Muse Spark on Zen can sit silent during prolonged reasoning and close without a protocol terminal.
    modelResponsesTerminalRepair: {
      "muse-spark-1.2-contributor-free": { graceMs: 5_000 },
      "muse-spark-1.3-contributor-free": { graceMs: 5_000 },
    },
  },
  { id: "vercel-ai-gateway", label: "Vercel AI Gateway", baseUrl: "https://ai-gateway.vercel.sh/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://vercel.com/dashboard" },
  {
    // Opper: EU-hosted AI gateway (Opper AI AB, Stockholm). One OpenAI-compatible endpoint and one
    // key in front of 30+ upstream providers. Seeded ids are Opper *pools* (bare names such as
    // `claude-sonnet-4-6`): the gateway chooses the provider/region per request, and a
    // `vendor/model` id (`anthropic/claude-sonnet-4-6`, `aws/claude-sonnet-4-6-eu`) pins one route.
    // The original provider author reported on 2026-09-08 that GET /v3/compat/models answers 401
    // without a key, so the default discovery URL doubles as key validation. Windows, output caps
    // and modalities live in model-seeds.ts (smallest value / shared modality across each pool's
    // members); live discovery owns which models exist.
    id: "opper",
    label: "Opper",
    adapter: "openai-chat",
    baseUrl: "https://api.opper.ai/v3/compat",
    authKind: "key",
    dashboardUrl: "https://platform.opper.ai",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "claude-sonnet-4-6",
    models: OPPER_MODELS,
    modelContextWindows: OPPER_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: OPPER_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: OPPER_MODEL_INPUT_MODALITIES,
    note: "EU-hosted AI gateway: one OpenAI-compatible endpoint and one key in front of 30+ providers. Bare model ids are pools (claude-sonnet-4-6, gpt-5.5) and Opper picks the route per request; vendor/model ids (anthropic/claude-sonnet-4-6) pin one provider. The catalogue is discovered live from /v3/compat/models with your key; the public list is at opper.ai/models. Token rates are the model providers' rates with no markup; Opper charges a 3% fee when you buy credits.",
  },
  {
    // Sionic AI public contract and live streams/tools/images checked 2026-10-02:
    // https://opengateway.ai/docs/reference/endpoints/models
    // https://opengateway.ai/docs/reference/endpoints/responses
    id: "opengateway",
    label: "OpenGateway",
    adapter: "openai-chat",
    baseUrl: "https://apis.opengateway.ai/v1",
    authKind: "key",
    dashboardUrl: "https://opengateway.ai/api-keys",
    liveModels: true,
    // GET /v1/models is public and answers 200 for any Bearer value, so it cannot verify a key.
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    // Both cold-start seeds are active Sionic-served vision models with 1M context.
    // GLM is the default, not a quality ranking: a verified, large-output coding seed.
    defaultModel: "z-ai/glm-5.3-flash-ultrafast",
    models: ["z-ai/glm-5.3-flash-ultrafast", "deepseek/deepseek-v4.1-flash-ultrafast", "openai/o3-pro"],
    modelContextWindows: {
      "z-ai/glm-5.3-flash-ultrafast": 1_000_000,
      "deepseek/deepseek-v4.1-flash-ultrafast": 1_000_000,
      "openai/o3-pro": 200_000,
    },
    modelMaxOutputTokens: { "z-ai/glm-5.3-flash-ultrafast": 131_072 },
    modelInputModalities: {
      "z-ai/glm-5.3-flash-ultrafast": ["text", "image"],
      "deepseek/deepseek-v4.1-flash-ultrafast": ["text", "image"],
      "openai/o3-pro": ["text"],
    },
    noVisionModels: ["openai/o3-pro"],
    // #6877: on the Responses wire OpenGateway answers 400 once history replays native
    // custom_tool_call/custom_tool_call_output items (Codex code-mode exec), and accepts the
    // same request after the custom tool is lowered to a function. Same contract as xAI.
    supportsResponsesCustomTools: false,
    // Chat is the broad wire (77/80 active rows). o3-pro is Responses-only, on all
    // inbounds. Only the two live-verified Sionic models bypass translation for Codex.
    // Other OpenAI/Anthropic/Gemini rows stay on Chat until their Responses tool replay
    // is independently verified; endpoint availability alone is not conformance evidence.
    modelWireDefaults: {
      "openai/o3-pro": "openai-responses",
      "z-ai/glm-5.3-flash-ultrafast": { wire: "openai-responses", inbound: ["responses"] },
      "deepseek/deepseek-v4.1-flash-ultrafast": { wire: "openai-responses", inbound: ["responses"] },
    },
    modelDiscovery: {
      path: "models", // Public GET; lower-case ?status=active returns 400, so filter locally.
      // Admit a row only on a wire it is served on: the Chat default needs chat_completions,
      // and Responses-only rows are admitted only when pinned to Responses above. A future
      // Responses-only row stays hidden until it is pinned, rather than 404ing on Chat.
      filter: {
        allOf: [{ path: ["status"], equalsAny: ["active"] }],
        anyOf: [
          { path: ["endpoints"], containsAny: ["chat_completions"] },
          { path: ["id"], equalsAny: ["openai/o3-pro"] },
        ],
      },
      preferFirst: [{ path: ["providers", "*", "id"], containsAny: ["sionic-ai"] }],
    },
    note: "Sionic AI's OpenAI-compatible gateway. Public live discovery lists active models served on Chat Completions (plus pinned Responses-only rows), with Sionic-served ultrafast models first. The public catalog cannot validate keys.",
  },
  {
    // RunAPI asked on 2026-11-29 for https://runapi.host/v1 as the preset base URL and for live
    // /v1/models discovery instead of a pinned list. Checked 2026-11-30 without a key:
    // https://runapi.host/v1/models answers 401, as does the older https://runapi.co/v1/models,
    // which stays usable as an alternate domain. Supported formats vary by model: OpenAI Chat
    // Completions, OpenAI Responses and Anthropic Messages. Chat is the broad default wire (the
    // 2026-11-26 public pricing catalog listed Chat Completions on 200 of 208 models).
    // Standard sponsor under SPONSORS.md (agreement dated 2026-11-25). Pins the row in the picker
    // and adds the chip; nothing about routing, discovery or defaults changes. The sponsor and
    // dashboard links carry RunAPI's referral parameter, like TokenLab's.
    id: "runapi",
    label: "RunAPI",
    adapter: "openai-chat",
    baseUrl: "https://runapi.host/v1",
    // Providers saved against the preset's first base URL keep this row's metadata.
    destinationAliases: [{ baseUrl: "https://runapi.co/v1", adapter: "openai-chat" }],
    authKind: "key",
    dashboardUrl: "https://runapi.host/register?aff=5RJC",
    sponsor: { tier: "standard", url: "https://runapi.host/register?aff=5RJC" },
    liveModels: true,
    preserveCustomDestination: true,
    note: "Unified AI API gateway with a 200+ model catalog. RunAPI supports OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, varying by model; this preset uses OpenAI Chat Completions, which most catalog models support. Use a RunAPI key; live discovery lists the models that key can use.",
  },
  {
    // CometAPI. Live contract checked 2026-12-21: GET https://api.cometapi.com/v1/models answers
    // 401 without a key and with an invalid key, so default discovery doubles as key validation.
    // Authenticated /v1/models returns 482 rows; every row declares supported_endpoint_types, so
    // live discovery keeps rows listing "openai" and drops image, video, speech, embedding and
    // rerank entries. Standard sponsor under SPONSORS.md (agreement dated 2026-12-21). Pins the
    // row in the picker and adds the chip; nothing about routing, discovery or defaults changes.
    // On 2026-12-21, GPT-6.x models rejected function tools on /v1/chat/completions unless
    // reasoning_effort="none", while every seeded GPT model succeeded with streamed tool calls on
    // /v1/responses; non-GPT chat models (DeepSeek, Gemini, Grok) succeeded on /v1/chat/completions.
    // The provider therefore uses openai-chat broadly and defaults the verified GPT models to
    // openai-responses so Codex and tool-calling workflows work out of the box.
    // The env reference derived from the id is ${COMETAPI_API_KEY}.
    id: "cometapi",
    label: "CometAPI",
    adapter: "openai-chat",
    baseUrl: "https://api.cometapi.com/v1",
    authKind: "key",
    dashboardUrl: "https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main",
    sponsor: {
      tier: "standard",
      url: "https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main",
    },
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "gpt-6.2-sol",
    models: [
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.3-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.4",
      "deepseek-v4.1-flash",
      "gemini-4-hydrogen",
      "grok-4.7",
    ],
    modelWireDefaults: Object.fromEntries([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.4",
    ].map(id => [id, "openai-responses"])),
    modelDiscovery: {
      path: "models",
      filter: {
        allOf: [{ path: ["supported_endpoint_types"], containsAny: ["openai"] }],
        noneOf: [
          {
            path: ["supported_endpoint_types"],
            containsAny: [
              "embedding",
              "rerank",
              "image-generation",
              "image_generation",
              "image-editing",
              "image_editing",
              "openai-image",
              "openai-image-edit",
              "openai-video",
              "openai-video-result",
              "openai-video-content",
              "minimax-h3-max-video",
              "minimax-h3-max-video-result",
              "minimax-h3-max-video-content",
              "seedacne",
              "text_to_speech",
              "nano banana",
              "primary",
            ],
          },
          {
            path: ["id"],
            caseInsensitive: true,
            containsAny: [
              "-image",
              "-tts",
              "-video",
              "embedding",
              "rerank",
              "whisper",
              "eleven_",
              "seedream",
              "seedance",
              "dall-e",
              "sora",
              "veo",
              "kling",
              "midjourney",
              "suno",
              "udio",
              "chirp-",
            ],
          },
        ],
      },
    },
    note: "Pay-as-you-go multi-model API gateway with one key for 480+ models including GPT, Claude, Gemini, Grok and DeepSeek. Create an API key at cometapi.com. Live /v1/models discovery validates the key and lists chat models available to your key (filtering out image, video, speech, embedding and rerank entries). Verified GPT models default to OpenAI Responses for Codex and tool-calling compatibility; other models use OpenAI Chat Completions. gpt-6.2-sol is the default.",
  },
  {
    // Public contract checked 2026-09-29: https://docs.tokenlab.sh/api-reference/models/list-models
    // A supplied key is validated and scopes the catalog; anonymous discovery is also public.
    id: "tokenlab",
    label: "TokenLab",
    adapter: "openai-chat",
    baseUrl: "https://api.tokenlab.sh/v1",
    authKind: "key",
    dashboardUrl: "https://tokenlab.sh/dashboard/api?tab=keys",
    // Standard sponsor under SPONSORS.md (agreement dated 2026-09-29). Pins the row in the
    // picker and adds the chip; nothing about routing, discovery or defaults changes.
    sponsor: { tier: "standard", url: "https://tokenlab.sh/r/OPENCODEX" },
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "gpt-6.2-sol",
    // 261027 preemptive: GPT-6.1 Terra (OpenAI API limits; TokenLab listing unverified).
    // GPT-6.2 Sol is listed at https://api.tokenlab.sh/v1/models; Astra and GPT-6.3 remain preemptive.
    models: ["gpt-5.6-terra", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"],
    modelContextWindows: { "gpt-5.6-terra": 1_050_000, "gpt-6.1-terra": 1_050_000, "gpt-6.2-sol": 1_050_000, "gpt-6.2-astra": 1_050_000, "gpt-6.3-astra": 1_050_000 },
    modelMaxOutputTokens: { "gpt-5.6-terra": 128_000, "gpt-6.1-terra": 128_000, "gpt-6.2-sol": 128_000, "gpt-6.2-astra": 128_000, "gpt-6.3-astra": 128_000 },
    modelInputModalities: { "gpt-5.6-terra": ["text", "image"], "gpt-6.1-terra": ["text", "image"], "gpt-6.2-sol": ["text", "image"], "gpt-6.2-astra": ["text", "image"], "gpt-6.3-astra": ["text", "image"] },
    // Per-model wires from `tokenlab.accepted_request_formats` (GET /v1/models/{id}, 2026-09-30).
    // The provider stays on Chat, the released and end-to-end verified path, and every model
    // accepts it. Models that also declare Responses use it for Codex (Responses inbound) only,
    // so Chat and Anthropic clients skip a translation hop; an explicit modelAdapters entry wins.
    // Claude ids ride Anthropic Messages through the endpoint-bound pin in src/types/wire.ts.
    // gemini-3.8-flash declares Chat + Gemini native and stays on Chat. No delivery-policy
    // header is sent: the API key's own policy stays authoritative.
    modelWireDefaults: Object.fromEntries([
      // 261027 preemptive: GPT-6.1 Terra (mirrors TokenLab's GPT-6.1 Sol wire); 261118: GPT-6.2, 261212: GPT-6.3 Astra likewise.
      "gpt-6-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna", "grok-4.7",
      "deepseek-v4.1-flash", "deepseek-v4-pro", "kimi-k3", "glm-5.3",
    ].map(id => [id, { wire: "openai-responses", inbound: ["responses"] }])),
    modelDiscovery: {
      path: "models",
      query: { category: "chat" },
      filter: {
        allOf: [
          { path: ["tokenlab", "category"], equalsAny: ["chat"] },
          { path: ["tokenlab", "capabilities"], containsAny: ["tool-use"] },
        ],
      },
    },
    note: "OpenAI-compatible API gateway. Create a workspace API key at tokenlab.sh. Live discovery lists tool-capable chat models available to your key and delivery policy.",
  },
  {
    // Modelflare: OpenAI-compatible relay at https://modelflare.dev/v1 (an Anthropic Messages
    // surface also answers at https://modelflare.dev/v1/messages). Live-checked 2026-10-13 through
    // the proxy: chat, streaming and tool calls succeed on Chat for all four seeded models, and a
    // real `codex exec` turn completed on glm-5.3-flash. GET /v1/models lists ~77 rows mixing chat,
    // image and video models, and includes deepseek-v4.1-flash, which answers 503 on every call,
    // so the preset seeds the verified chat models statically instead of trusting live discovery.
    // The conventional env reference derived from the id is ${MODELFLARE_API_KEY}.
    id: "modelflare",
    label: "Modelflare",
    adapter: "openai-chat",
    baseUrl: "https://modelflare.dev/v1",
    authKind: "key",
    dashboardUrl: "https://modelflare.dev",
    preserveCustomDestination: true,
    defaultModel: "glm-5.3-flash",
    // 261027 preemptive: GPT-6.1 Terra (mirrors Modelflare's GPT-6.1 Sol seed; provider listing unverified).
    // 261118 preemptive: GPT-6.2 Sol and Astra, same basis; 261212 preemptive: GPT-6.3 Astra.
    // 261222 preemptive: Claude Sonnet 5.6 (mirrors the Sonnet 5.5 seed; provider listing unverified).
    models: ["glm-5.3-flash", "claude-sonnet-5-5", "claude-sonnet-5-6", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "deepseek-v4-flash"],
    note: "OpenAI-compatible relay for Claude, GPT, GLM and DeepSeek chat models. The original four seeded models were verified with chat, streaming and tool calls; Claude Sonnet 5.6, GPT-6.1 Terra, GPT-6.2 Sol, GPT-6.2 Astra and GPT-6.3 Astra are preemptive seeds pending provider verification. deepseek-v4.1-flash is listed upstream but currently answers 503 and is left out. An ordinary key only reaches its own routing group's models; a Smart key reaches the verified seeded models. Image and video models are not served through this Chat preset. Upstream latency varies widely (a few seconds to about 30 s) with occasional transient 503s.",
  },
  {
    // AI Stupid Level Smart Router, operated by S.C. Studio Platforms S.R.L. Contract checked
    // 2026-10-26: https://aistupidlevel.info/router/docs and https://aistupidlevel.info/terms#router.
    // The router calls the model it picks with the provider keys saved on the user's own ASL
    // account, so each provider bills the user directly; ASL resells no model access. GET /v1/models
    // answers 401 without a valid key, so the default discovery URL doubles as key validation. The
    // router's /v1/messages is a plain Anthropic passthrough with no routing, so every inbound,
    // Claude Code included, stays on Chat. The env reference derived from the id is
    // ${AISTUPIDLEVEL_API_KEY}.
    id: "aistupidlevel",
    label: "AI Stupid Level",
    adapter: "openai-chat",
    baseUrl: "https://aistupidlevel.info/v1",
    authKind: "key",
    dashboardUrl: "https://aistupidlevel.info/router/keys",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "auto-coding",
    models: AISTUPIDLEVEL_ROUTING_MODES,
    modelContextWindows: AISTUPIDLEVEL_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: AISTUPIDLEVEL_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: AISTUPIDLEVEL_MODEL_INPUT_MODALITIES,
    // Text only for every id, including the pinned models live discovery adds: the router
    // answers an image, audio or file part with 400 `unsupported_content`.
    inputModalities: ["text"],
    note: "Smart Router that sends each request to a model chosen from AI Stupid Level's benchmarks, using the provider keys saved on your AI Stupid Level account (OpenAI, Anthropic, Google, DeepSeek, Kimi, GLM), so each provider bills you directly with no markup. Routing modes: auto-coding (the default), auto-tooling, auto-reasoning, auto-best, plus value and speed modes. A real model id from the live list, such as claude-opus-5-5, pins one model. The X-AISM-Model response header names the model that answered. Text only.",
  },
  {
    // AI/ML API: OpenAI-compatible gateway at https://api.aimlapi.com/v1. Contract checked
    // 2026-10-27: https://docs.aimlapi.com/api-references/model-database. GET /v1/models is
    // public and answers 200 for any Bearer value, so it cannot validate a key. It lists ~950
    // rows, and only the row `type` separates chat models from image, video, audio, embedding
    // and Anthropic-batch rows; one id can appear in several rows. Discovery admits only
    // `openai/chat-completions` rows. The seven seeds answered chat, streaming and tool calls
    // through the proxy on 2026-10-27; context and output limits are the /v1/models `info`
    // values. The env reference derived from the id is ${AIMLAPI_API_KEY}.
    id: "aimlapi",
    label: "AI/ML API",
    adapter: "openai-chat",
    baseUrl: "https://api.aimlapi.com/v1",
    authKind: "key",
    dashboardUrl: "https://aimlapi.com/app/keys",
    // Client attribution requested by AI/ML API. Registry static headers reach the upstream only
    // while the row still targets this host (withoutRegistryStaticHeaderCopies). The partner id
    // AI/ML API asked for is deliberately absent: a default third-party partner identifier in an
    // MIT client needs a commercial arrangement behind it, and there is none (owner decision,
    // 2026-11-19).
    staticHeaders: {
      "X-AIMLAPI-Source": "agent/opencodex",
    },
    liveModels: true,
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    defaultModel: "openai/gpt-6.2-sol",
    models: [
      "openai/gpt-6.2-sol", "openai/gpt-5.6-terra", "openai/gpt-6.1-terra", "anthropic/claude-sonnet-5-6", "anthropic/claude-sonnet-5-5", "google/gemini-3.5-flash",
      "deepseek/deepseek-v4-flash", "z-ai/glm-5.3-flash", "moonshot/kimi-k3",
    ],
    modelContextWindows: {
      "openai/gpt-6.2-sol": 1_050_000,
      "openai/gpt-5.6-terra": 1_050_000,
      "openai/gpt-6.1-terra": 1_050_000,
      "anthropic/claude-sonnet-5-6": 1_000_000,
      "anthropic/claude-sonnet-5-5": 1_000_000,
      "google/gemini-3.5-flash": 1_048_576,
      "deepseek/deepseek-v4-flash": 1_000_000,
      "z-ai/glm-5.3-flash": 1_048_576,
      "moonshot/kimi-k3": 1_048_576,
    },
    // moonshot/kimi-k3 has no output cap here: /v1/models gives it no `outputMax` and its
    // docs-json sets no maximum for max_tokens, so there is no published value to seed.
    modelMaxOutputTokens: {
      "openai/gpt-6.2-sol": 128_000,
      "openai/gpt-5.6-terra": 128_000,
      "openai/gpt-6.1-terra": 128_000,
      "anthropic/claude-sonnet-5-6": 128_000,
      "anthropic/claude-sonnet-5-5": 128_000,
      "google/gemini-3.5-flash": 65_536,
      "deepseek/deepseek-v4-flash": 384_000,
      "z-ai/glm-5.3-flash": 131_072,
    },
    modelInputModalities: {
      "openai/gpt-6.2-sol": ["text", "image"],
      "openai/gpt-5.6-terra": ["text", "image"],
      "openai/gpt-6.1-terra": ["text", "image"],
      "anthropic/claude-sonnet-5-6": ["text", "image"],
      "anthropic/claude-sonnet-5-5": ["text", "image"],
      "google/gemini-3.5-flash": ["text", "image"],
      "deepseek/deepseek-v4-flash": ["text"],
      "z-ai/glm-5.3-flash": ["text", "image"],
      "moonshot/kimi-k3": ["text", "image"],
    },
    modelDiscovery: {
      path: "models",
      filter: { allOf: [{ path: ["type"], equalsAny: ["openai/chat-completions"] }] },
    },
    note: "OpenAI-compatible gateway with one key for OpenAI, Anthropic, Google, DeepSeek, GLM, Kimi and other chat models. Model ids carry the vendor prefix (openai/gpt-5.6-terra). Live discovery lists only the Chat Completions models from the public catalog; image, video, audio and embedding models are left out. The public catalog cannot validate keys. Requests to api.aimlapi.com carry an X-AIMLAPI-Source attribution header.",
  },
  {
    // cheapaimodel, operated by LINKOVA PTE. LTD. (Singapore). Contract checked 2026-10-28:
    // https://cheapaimodel.ai/docs/api/create-chat-completion and
    // https://cheapaimodel.ai/docs/api/list-models. GET /v1/models answers 401 without a valid key,
    // so the default discovery URL doubles as key validation. Chat Completions is the one interface
    // every catalog model supports, so every inbound stays on Chat and the preset does not use the
    // gateway's Responses or Anthropic Messages endpoints. Context windows and
    // input modalities are from the live catalog at https://cheapaimodel.ai/models. kimi-k3 rejects
    // any temperature other than 0.6 or 1 and rejects top_p 0.9 and 1.0, so both are dropped for it.
    // deepseek-v4-1-flash takes reasoning_effort none, low, high and max, and an omitted effort runs
    // at high (https://cheapaimodel.ai/blog/deepseek-v4-1-flash-reasoning-effort), so it keeps the
    // DeepSeek Flash ladder and sends an explicit none instead of dropping it.
    // The env reference derived from the id is ${CHEAPAIMODEL_API_KEY}.
    id: "cheapaimodel",
    label: "cheapaimodel",
    adapter: "openai-chat",
    baseUrl: "https://api.cheapaimodel.ai/v1",
    authKind: "key",
    dashboardUrl: "https://console.cheapaimodel.ai/keys",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "deepseek-v4-1-flash",
    models: ["deepseek-v4-1-flash", "glm-5.3", "glm-5.3-flash", "kimi-k3", "grok-4.7"],
    modelContextWindows: {
      "deepseek-v4-1-flash": 1_000_000, "glm-5.3": 1_000_000, "glm-5.3-flash": 1_000_000, "kimi-k3": 1_000_000, "grok-4.7": 500_000,
    },
    modelInputModalities: {
      "deepseek-v4-1-flash": ["text", "image"], "glm-5.3": ["text"], "glm-5.3-flash": ["text", "image"],
      "kimi-k3": ["text", "image"], "grok-4.7": ["text", "image"],
    },
    noTemperatureModels: ["kimi-k3"],
    noTopPModels: ["kimi-k3"],
    modelReasoningEfforts: { "deepseek-v4-1-flash": deepseekThinkingEffortsFor("deepseek-v4-1-flash") },
    modelReasoningEffortMap: { "deepseek-v4-1-flash": { ...deepseekReasoningMapFor("deepseek-v4-1-flash"), none: "none" } },
    note: "Pay-per-token API gateway for open-weight models (DeepSeek, GLM, Kimi) and Grok, billed from a prepaid USD balance. Create an API key at console.cheapaimodel.ai. Live discovery lists the models your key can call; deepseek-v4-1-flash is the default. Chat Completions only.",
  },
  {
    // AbliteratedLLM. Contract checked 2026-11-14: https://abliteratedllm.dev/docs/chat-completions
    // and https://abliteratedllm.dev/docs/models. GET /v1/models is public and answers 200 for any
    // Bearer value, so discovery needs no key but cannot verify one (GET /v1/balance is the
    // key-gated route). Chat Completions serves every catalog model, so every inbound stays on Chat;
    // the stateless Responses and the Anthropic Messages endpoints are not used. reasoning_effort is
    // documented as low, medium or high for every model, so higher Codex levels clamp to high.
    // glm-5.3-flash-abliterated lists 131,072 output tokens; every other row's output limit equals
    // its window. The env reference derived from the id is ${ABLITERATEDLLM_API_KEY}.
    // Routing checked 2026-11-15: GET /v1/models listed 15 models, glm-5.3-flash-abliterated
    // (variant "abliterated") and 14 with provider_label "Stock model". None carried "Official
    // DeepSeek API", the label https://abliteratedllm.dev/privacy uses for requests forwarded to
    // DeepSeek's own API; the listed models, the DeepSeek ones included, run on Fireworks AI with
    // zero data retention. The note states only that observation, not a retention promise for any
    // model the service lists later.
    id: "abliteratedllm",
    label: "AbliteratedLLM",
    adapter: "openai-chat",
    baseUrl: "https://api.abliteratedllm.dev/v1",
    authKind: "key",
    dashboardUrl: "https://abliteratedllm.dev/dashboard/keys",
    liveModels: false,
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    defaultModel: "glm-5.3-flash-abliterated",
    models: ABLITERATEDLLM_MODELS,
    modelContextWindows: ABLITERATEDLLM_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: { "glm-5.3-flash-abliterated": 131_072 },
    modelInputModalities: ABLITERATEDLLM_MODEL_INPUT_MODALITIES,
    reasoningEfforts: ["low", "medium", "high"],
    note: "Pay-per-token API for abliterated (refusal-removed) and stock open-weight models, prepaid in USD by card or crypto. Create an API key at abliteratedllm.dev/dashboard/keys. glm-5.3-flash-abliterated is the default. On 2026-11-15 the public model list showed 15 models: glm-5.3-flash-abliterated, the only abliterated one, and 14 labelled Stock model, the vendors' original weights. None was labelled Official DeepSeek API, the privacy policy's label for requests forwarded to DeepSeek's own API; the listed models, the DeepSeek ones included, run on Fireworks AI with zero data retention. The preset uses this seeded model list: the public model list answers without a key and cannot validate one, so live discovery is off. The preset sends every client through Chat Completions.",
  },
  {
    // NotHoly. Contract checked 2026-12-16: https://docs.notholy.com/en/api/chat-completions and
    // https://docs.notholy.com/en/api/models. GET /v1/models is public and needs no key, so discovery
    // cannot verify one (GET /v1/credits is the key-gated route: https://docs.notholy.com/en/api/credits).
    // Chat Completions serves every catalog model, so every inbound stays on Chat. reasoning_effort takes
    // any standard level and runs the nearest one the model lists (https://docs.notholy.com/en/guides/reasoning).
    // The env reference derived from the id is ${NOTHOLY_API_KEY}.
    id: "notholy",
    label: "NotHoly",
    adapter: "openai-chat",
    baseUrl: "https://api.notholy.com/v1",
    authKind: "key",
    dashboardUrl: "https://notholy.com/console/api-keys",
    liveModels: false,
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    defaultModel: "notholy-vector",
    models: NOTHOLY_MODELS,
    modelContextWindows: NOTHOLY_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: NOTHOLY_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: NOTHOLY_MODEL_INPUT_MODALITIES,
    reasoningEfforts: ["low", "high", "max"],
    note: "Pay-per-token API for abliterated open-weight models, for offensive security work, prepaid in USD. Create an API key at notholy.com/console/api-keys. notholy-vector is the default. The preset uses this seeded model list: the public model list answers without a key and cannot validate one, so live discovery is off. The preset sends every client through Chat Completions.",
  },
  {
    // ModAPI. Contract checked 2026-12-15: https://modapi.ai/docs/. GET /v1/models answers 401 with no
    // key and with an invalid key, so the default discovery URL doubles as key validation. The list
    // also carries image, video, speech, embedding and rerank models; every row has
    // supported_endpoint_types, so discovery keeps rows that list "openai" and drops embedding,
    // rerank and image-generation rows plus the image and speech variants of chat model ids.
    // Chat Completions serves every chat model in the list, so every inbound stays on Chat. Each
    // seeded model answered a Chat Completions request on 2026-12-15. No context windows,
    // modalities or reasoning ladders are declared: live discovery replaces the seed, and those
    // values are left to the provider editor until they are checked per model.
    // The env reference derived from the id is ${MODAPI_API_KEY}.
    id: "modapi",
    label: "ModAPI",
    adapter: "openai-chat",
    baseUrl: "https://modapi.ai/v1",
    authKind: "key",
    dashboardUrl: "https://modapi.ai/keys",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "claude-sonnet-5-5",
    // 261222 preemptive: Claude 5.6 (public catalog did not list it yet); the default stays on the listed 5.5.
    models: [
      "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "claude-sonnet-5-5", "claude-opus-5-5",
      "claude-sonnet-5-6", "claude-opus-5-6",
      "claude-haiku-5-5", "gemini-4-hydrogen", "deepseek-v4.1-flash", "glm-5.3", "kimi-k3", "grok-4.7",
    ],
    modelDiscovery: {
      path: "models",
      filter: {
        allOf: [{ path: ["supported_endpoint_types"], containsAny: ["openai"] }],
        noneOf: [
          { path: ["supported_endpoint_types"], containsAny: ["embedding", "rerank", "image-generation"] },
          { path: ["id"], containsAny: ["-image", "-tts"] },
        ],
      },
    },
    note: "Pay-as-you-go API gateway with one key for OpenAI, Anthropic, Google, DeepSeek, GLM, Kimi, Grok and other chat models, billed at a discount on each model's official rate. Create an API key at modapi.ai/keys. Live discovery lists the chat models your key can call; image, video, speech, embedding and rerank models are left out. claude-sonnet-5-5 is the default. Chat Completions only.",
  },
  {
    // Nodecode (Foresight Labs, Netherlands, KvK 97182214; https://nodecode.ai/terms and
    // https://nodecode.ai/privacy), checked 2026-12-10 against https://nodecode.ai/docs/cyber and
    // https://nodecode.ai/openapi.json. First-party host for its abliterated open-weights model
    // nodecode-cyber-v1 (not an aggregator/reseller). GET /v1/models answers 200 without a key for
    // catalog browsing, returns 401 invalid_api_key for an empty or invalid Bearer token, and
    // returns 200 for a valid sk-nc- key, so key validation works through the standard Bearer probe.
    // Live discovery is off (liveModels: false) because /v1/models also lists nodecode-decide-v1
    // (classifier) and nodecode-image-v1 (kind: "image"). Every client routes over Chat Completions.
    // The env reference derived from the id is ${NODECODE_API_KEY}.
    id: "nodecode",
    label: "Nodecode",
    adapter: "openai-chat",
    baseUrl: "https://api.nodecode.ai/v1",
    authKind: "key",
    dashboardUrl: "https://nodecode.ai/account/keys",
    liveModels: false,
    preserveCustomDestination: true,
    defaultModel: "nodecode-cyber-v1",
    models: NODECODE_MODELS,
    modelContextWindows: NODECODE_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: NODECODE_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: NODECODE_MODEL_INPUT_MODALITIES,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    reasoningEffortMap: { none: "none", minimal: "minimal" },
    note: "Pay-per-token API for Cyber v1 (nodecode-cyber-v1), an abliterated open-weight coding and security model operated by Foresight Labs (EU, Dutch KvK 97182214) with memory-only zero data retention. Create an API key at nodecode.ai/account/keys. GET /v1/models validates Bearer keys (401 on invalid keys); live discovery is off because /v1/models also lists classifier and image models. Sends every client through Chat Completions.",
  },
  {
    // NodeHelix (PT Trifidia Cipta Korpora; https://nodehelix.io/terms and
    // https://nodehelix.io/privacy), checked 2026-12-19 against https://nodehelix.io/docs,
    // https://nodehelix.io/api/v1/openapi.json, and https://nodehelix.io/pricing.json.
    // GET /api/v1/models is public (security: [], answers 200 without a key and with an invalid
    // Bearer token) and also lists image (seedream-*) and video (seedance-*) models, so live
    // discovery is off (liveModels: false) and key validation reports unknown
    // (apiKeyValidation: "unknown"). Chat Completions serves every seeded chat model, so every
    // inbound routes through Chat rather than the service's Anthropic Messages endpoint.
    // Output tokens are capped at 32,768 across the gateway per openapi.json.
    // The env reference derived from the id is ${NODEHELIX_API_KEY}.
    id: "nodehelix",
    label: "NodeHelix",
    adapter: "openai-chat",
    baseUrl: "https://nodehelix.io/api/v1",
    authKind: "key",
    dashboardUrl: "https://nodehelix.io/dashboard/ai",
    liveModels: false,
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    defaultModel: "deepseek-v4.1-flash",
    models: NODEHELIX_MODELS,
    modelContextWindows: NODEHELIX_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: NODEHELIX_MODEL_MAX_OUTPUT_TOKENS,
    defaultMaxOutputTokens: 32_768,
    modelInputModalities: NODEHELIX_MODEL_INPUT_MODALITIES,
    note: "Pay-as-you-go AI inference gateway operated by PT Trifidia Cipta Korpora with prepaid IDR billing (QRIS and Virtual Account). Create an API key at nodehelix.io/dashboard/ai. Seeds the 12 DeepSeek, GLM, and Seed chat models with deepseek-v4.1-flash as the default; live discovery is off and key validation reports unknown because GET /api/v1/models is public and also lists image and video models. Sends every client through Chat Completions.",
  },
  {
    // OpenLux, operated by COGNIS AI PTE. LTD. (Singapore; https://www.openlux.ai/policies/imprint,
    // https://www.openlux.ai/policies/terms, https://www.openlux.ai/policies/compliance). Contract
    // checked 2026-12-23 against https://doc.openlux.ai/en/reference/v1/chat/completions and
    // https://doc.openlux.ai/en/reference/v1/models. GET /v1/models answers 401 without a key and
    // with an invalid key, so default discovery doubles as key validation. The authenticated
    // catalog mixes chat, image, video, speech, embedding and rerank rows; every row declares
    // supported_endpoint_types and a comma-separated tags string, and discovery keeps rows served
    // on "openai" (Chat Completions) that carry the tool-calling tag "工具" (89 of 285 rows on
    // 2026-12-23). All eight seeds streamed a function tool call on Chat Completions on 2026-12-23,
    // with and without reasoning_effort, so every inbound stays on Chat.
    // The env reference derived from the id is ${OPENLUX_API_KEY}.
    id: "openlux",
    label: "OpenLux",
    adapter: "openai-chat",
    baseUrl: "https://api.openlux.ai/v1",
    authKind: "key",
    dashboardUrl: "https://www.openlux.ai/console/token",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "deepseek-v4.1-flash",
    models: [
      "deepseek-v4.1-flash",
      "claude-sonnet-5-6",
      "claude-opus-5-6",
      "gpt-6.2-sol",
      "gemini-3.5-flash",
      "glm-5.3",
      "qwen3.8-max",
      "kimi-k3",
    ],
    modelDiscovery: {
      path: "models",
      filter: {
        allOf: [
          { path: ["supported_endpoint_types"], containsAny: ["openai"] },
          { path: ["tags"], containsAny: ["工具"] },
        ],
      },
    },
    note: "Pay-as-you-go AI API gateway operated by COGNIS AI PTE. LTD. (Singapore): one OpenAI-compatible key for Claude, GPT, Gemini, DeepSeek, GLM, Qwen, Kimi and more. Create an API key at openlux.ai/console/token. Live /v1/models discovery validates the key and lists the tool-capable chat models it can use (image, video, speech, embedding and rerank rows are filtered out). Sends every client through Chat Completions; deepseek-v4.1-flash is the default.",
  },
  {
    // AIGROW (PeakCore LLC; https://aigrow.gg/terms), checked 2026-12-24 and 2026-12-26 against
    // https://aigrow.gg/ai-api/guide and GET https://aigrow.gg/v1/models, which answers 200 without a
    // key and 401 to an invalid Bearer token, so key validation works. The list also carries an image
    // model; every row has architecture.output_modalities, so discovery keeps the rows that answer
    // with text. Every inbound stays on Chat Completions: the gateway's /v1/responses serves some GPT
    // models only and answers 400 to hosted tools, and Codex declares web_search on its turns. On
    // Chat, Claude models answer 400 to a JSON response_format, and Claude Opus 5.6 and Sonnet 5.6 also
    // to temperature, top_p and a forced tool_choice. Per-model restricted reasoning ladders mirror
    // each row's published `reasoning.supported_efforts` in GET /v1/models so discovered models such
    // as gemini-4-carbon clamp `xhigh`/`max` instead of forwarding unsupported levels.
    // The env reference derived from the id is ${AIGROW_API_KEY}.
    id: "aigrow",
    label: "AIGROW",
    adapter: "openai-chat",
    baseUrl: "https://aigrow.gg/v1",
    authKind: "key",
    dashboardUrl: "https://aigrow.gg/dashboard",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "claude-sonnet-5.5",
    models: [
      "claude-sonnet-5.5", "claude-opus-5.5", "claude-haiku-5.5", "claude-sonnet-5.6", "claude-opus-5.6",
      "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gemini-4-hydrogen", "grok-4.7",
    ],
    modelReasoningEfforts: {
      "gemini-4-hydrogen": ["low", "medium", "high"],
      "gemini-4-carbon": ["low", "medium", "high"],
      "gemini-4-argon": ["low", "medium", "high"],
      "gemini-3.8-flash": ["low", "medium", "high"],
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "gemini-helium": ["minimal", "low", "medium", "high", "xhigh"],
      "grok-4.7": ["low", "medium", "high", "xhigh"],
      "qwen3.8-max": ["low", "medium", "xhigh"],
      "qwen4-max": ["none", "low", "high", "xhigh"],
      "kimi-k3.1-pro": ["low", "high", "max"],
      "glm-5.4": ["low", "high", "max"],
    },
    noTemperatureModels: ["claude-sonnet-5.6", "claude-opus-5.6"],
    noTopPModels: ["claude-sonnet-5.6", "claude-opus-5.6"],
    autoToolChoiceOnlyModels: ["claude-sonnet-5.6", "claude-opus-5.6"],
    noStructuredOutputModels: [
      "claude-sonnet-5.5", "claude-opus-5.5", "claude-haiku-5.5", "claude-sonnet-5.6", "claude-opus-5.6",
      "claude-fable-5.1", "claude-fable-5.2",
    ],
    modelDiscovery: {
      path: "models",
      filter: { allOf: [{ path: ["architecture", "output_modalities"], containsAny: ["text"] }] },
    },
    note: "Prepaid API gateway with one key for Claude, GPT, Gemini, Grok and other chat models. Create an API key at aigrow.gg/dashboard. Live discovery lists the chat models with their context windows; image models are left out. claude-sonnet-5.5 is the default. Chat Completions only.",
  },
  {
    // Ainestra Cloud (https://ainestracloud.com; terms at https://ainestracloud.com/terms/ and
    // privacy policy at https://ainestracloud.com/privacy/), checked 2026-12-27 against
    // https://docs.ainestracloud.com/en/getting-started/overview/ and
    // GET https://api.ainestracloud.com/api/v1/pricing/public.
    // GET https://api.ainestracloud.com/v1/models requires a valid Bearer key (answers 401 without
    // a key or with an invalid one), so key validation works directly against /v1/models.
    // Seeded models are restricted strictly to live-verified platform=openai models from
    // /api/v1/pricing/public so every seed works on Chat Completions; multi-group keys return
    // <route_slug>/<model> ids from /v1/models, and discovery filters out non-chat media/embedding
    // model ids (image, video, music, 3D, embedding, rerank, speech).
    // The env reference derived from the id is ${AINESTRA_API_KEY}.
    id: "ainestra",
    label: "Ainestra Cloud",
    adapter: "openai-chat",
    baseUrl: "https://api.ainestracloud.com/v1",
    authKind: "key",
    dashboardUrl: "https://ainestracloud.com",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "deepseek-v4-pro",
    models: [
      "deepseek-v4-pro",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "glm-5.2",
      "kimi-k3",
    ],
    modelDiscovery: {
      path: "models",
      filter: {
        noneOf: [
          {
            path: ["id"],
            containsAny: [
              "gpt-image",
              "seedream",
              "imagen",
              "flux",
              "dall-e",
              "seedance",
              "kling",
              "sora",
              "suno",
              "flowmusic",
              "mureka",
              "tripo",
              "hunyuan3d",
              "hitem3d",
              "meshy",
              "miora",
              "trellis",
              "embedding",
              "rerank",
              "whisper",
              "-tts",
              "tts-",
            ],
            caseInsensitive: true,
          },
        ],
      },
    },
    note: "Pay-as-you-go multi-model AI API gateway at api.ainestracloud.com/v1. Create an API key at ainestracloud.com. GET /v1/models validates Bearer keys (401 on invalid keys) and lists the chat models enabled on your single-group or multi-group key (including <route_slug>/<model> prefixes), filtering out non-chat image, video, music, 3D, embedding and speech rows. Sends every client through Chat Completions; deepseek-v4-pro is the default.",
  },
  // Xiaomi retires mimo-v2.5 and mimo-v2.5-pro on 2026-10-21 with no redirect
  // (https://mimo.mi.com/docs/en-US/updates/deprecate), so the first-party presets default to V2.6.
  // Saved defaults are not rewritten; V2.5 stays listed until it stops answering.
  // Both first-party presets read the xiaomi metadata bundle for window, output, modalities and price.
  { id: "xiaomi", label: "Xiaomi MiMo", baseUrl: "https://api.xiaomimimo.com/anthropic", adapter: "anthropic", authKind: "key", dashboardUrl: "https://xiaomimimo.com", defaultModel: "mimo-v2.6-pro", models: ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed", "mimo-v2.5-pro", "mimo-v2.5"], jawcodeBundle: "xiaomi", modelCapabilities: MIMO_THINKING_CAPABILITIES, thinkingToggleModels: [...MIMO_THINKING_MODELS] },
  // Xiaomi's public OpenAI-compatible endpoint is a distinct transport from both the Anthropic
  // preset above and the paid token-plan host below. Keep a separate fixed-destination contract
  // so existing custom providers are never retargeted. V2.6 uses the documented thinking
  // toggle; older models retain the reasoning ladder validated in #1483.
  {
    id: "xiaomi-mimo",
    label: "Xiaomi MiMo (OpenAI Chat)",
    baseUrl: "https://api.xiaomimimo.com/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://platform.xiaomimimo.com/console/balance",
    defaultModel: "mimo-v2.6-flash",
    models: ["mimo-v2.6-flash", "mimo-v2.6-pro", "mimo-v2.6-pro-ultraspeed", "mimo-v2.5"],
    modelCapabilities: MIMO_THINKING_CAPABILITIES,
    thinkingToggleModels: [...MIMO_THINKING_MODELS],
    jawcodeBundle: "xiaomi",
    reasoningEfforts: ["low", "medium", "high"],
    reasoningEffortMap: { xhigh: "high", max: "high", ultra: "high" },
    preserveCustomDestination: true,
    note: "Official Xiaomi MiMo OpenAI-compatible Chat endpoint. V2.6 thinking is on/off: none disables it; high is the client-compatible on value, not a distinct reasoning strength. Older models retain their existing effort contract.",
  },
  { id: "kilo", label: "Kilo", baseUrl: "https://api.kilo.ai/api/gateway", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://kilo.ai" },
  {
    id: "mimo-free",
    label: "MiMo Free",
    adapter: "mimo-free",
    baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat",
    authKind: "key",
    keyOptional: true,
    featured: false,
    deprecated: "Deprecated: requests through this entry fail. Bootstrap may still return a JWT, but /api/free-ai/openai/chat rejects the configured model \"mimo-auto\" with 400 \"Unsupported model\". Kept only so existing saved providers keep resolving; new setups should use the keyed xiaomi provider.",
    liveModels: true,
    dashboardUrl: "https://xiaomimimo.com",
    defaultModel: "mimo-auto",
    models: ["mimo-auto"],
    reasoningEfforts: ["low", "medium", "high"],
    reasoningEffortMap: { xhigh: "high", max: "high", ultra: "high" },
    note: "Deprecated: the anonymous MiMo free lane stopped completing requests for this entry in 2026. Bootstrap may still issue a JWT, but /api/free-ai/openai/chat rejects the configured model \"mimo-auto\" with 400 \"Unsupported model\", so turns cannot finish. This entry remains only so existing saved providers keep resolving; add the keyed Xiaomi provider at https://platform.xiaomimimo.com instead. Xiaomi may resume or change the service at any time.",
  },
  // Xiaomi MiMo paid token plan. Separate host and wire from both `xiaomi` (Anthropic) and
  // `mimo-free` (free tier, bespoke adapter), so it needs its own entry rather than a variant.
  //
  // Pinned to openai-chat deliberately (#1158). The endpoint answers the Responses wire for
  // plain turns, which is why users configuring it by hand pick `openai-responses` — MiMo
  // documents Responses support. But its gateway rejects `type: "custom"` tools with
  // `400 responses_feature_not_supported`, and `apply_patch` is a custom tool, so every agentic
  // turn fails while chat turns succeed. The Chat path lowers custom tools to `{input: string}`
  // functions and restores them as `custom_tool_call`, so the capability survives intact.
  // Stripping the tools instead would stop the 400 and disable the agent loop.
  {
    id: "mimo",
    label: "Xiaomi MiMo (token plan)",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://xiaomimimo.com",
    // Token-plan roster per Xiaomi's token-plan model list (V2.6 Pro and Flash). Model-level facts
    // come from Xiaomi's model pages (mimo.mi.com/models/en-US/<id>, fetched 2026-09-24): 1M context,
    // 128K max output; V2.6 Pro/Flash and V2.5 take text/image/video/audio, V2.5 Pro text only. The
    // catalog vocabulary has no video or audio, so only text/image are claimed. The token plan speaks
    // the same API format as pay-as-you-go, so these are model facts rather than plan facts. No
    // jawcodeBundle: pricing and entitlement stay unclaimed, and usage estimates still come from the
    // model-level vendor price fallback, exactly as they did for V2.5.
    defaultModel: "mimo-v2.6-pro",
    models: ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5-pro", "mimo-v2.5"],
    modelContextWindows: { "mimo-v2.6-pro": 1_048_576, "mimo-v2.6-flash": 1_048_576, "mimo-v2.5-pro": 1_048_576, "mimo-v2.5": 1_048_576 },
    modelMaxOutputTokens: { "mimo-v2.6-pro": 131_072, "mimo-v2.6-flash": 131_072, "mimo-v2.5-pro": 131_072, "mimo-v2.5": 131_072 },
    modelInputModalities: {
      "mimo-v2.6-pro": ["text", "image"],
      "mimo-v2.6-flash": ["text", "image"],
      "mimo-v2.5": ["text", "image"],
      "mimo-v2.5-pro": ["text"],
    },
    // The gateway validates the ladder strictly and rejects anything above `high`.
    reasoningEfforts: ["low", "medium", "high"],
    reasoningEffortMap: { xhigh: "high", max: "high", ultra: "high" },
    // Live token-plan verification (#1927): the Pro route rejects image input while
    // mimo-v2.5 accepts it natively. Keep this provider-scoped so a hand-rolled
    // provider with the same id but another destination does not inherit the claim.
    noVisionModels: ["mimo-v2.5-pro"],
    // A user may already have hand-rolled a provider under this id against a different host;
    // without this, routedProviderConfig() would canonicalize their base URL onto ours and send
    // their key somewhere they did not choose.
    preserveCustomDestination: true,
    note: "Xiaomi MiMo paid token plan. Pinned to the Chat wire: the Responses endpoint rejects freeform (custom) tools such as apply_patch with 400 responses_feature_not_supported, so agentic turns fail there while plain turns succeed. Reasoning tiers above high are clamped.",
  },
  { id: "cloudflare-ai-gateway", label: "Cloudflare AI Gateway", baseUrl: "https://gateway.ai.cloudflare.com/v1/{account-id}/{gateway}/anthropic", adapter: "anthropic", authKind: "key", dashboardUrl: "https://dash.cloudflare.com/?to=/:account/ai/ai-gateway" },
  {
    // Cloudflare Workers AI: OpenAI-compatible endpoint. The base URL contains {account_id}
    // which must be resolved by the user at setup time. Model IDs use the @cf/ prefix.
    // Live-verified 2026-07-21 against https://developers.cloudflare.com/workers-ai/models/
    // Official search is sibling to /ai/v1 (GET .../ai/models/search?format=openrouter).
    id: "cloudflare-workers-ai", label: "Cloudflare Workers AI",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
    adapter: "openai-chat", authKind: "key", freeTier: true,
    dashboardUrl: "https://dash.cloudflare.com/?to=/:account/ai/workers-ai",
    defaultModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    models: [
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/qwen/qwq-32b",
      "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
      "@cf/moonshotai/kimi-k2.7-code",
      "@cf/zai-org/glm-5.3",
      "@cf/zai-org/glm-5.3-flash",
      "@cf/zai-org/glm-5.2",
      "@cf/mistralai/mistral-small-3.1-24b-instruct",
    ],
    liveModels: true,
    modelDiscovery: {
      path: "../models/search",
      query: { format: "openrouter", per_page: "1000" },
      stripIdPrefix: "workers-ai/",
      maxModels: 256,
    },
    note: "Workers AI · Free tier included · Account ID required in base URL",
  },
  // FREEZE 2026-07-10: /models was auth-gated under key login. OAuth device-flow + copilot_internal
  // exchange (issue #151) unlocks live discovery; static seed is a cold-start fallback only.
  {
    id: "github-copilot",
    label: "GitHub Copilot",
    baseUrl: "https://api.githubcopilot.com",
    adapter: "openai-chat",
    authKind: "oauth",
    allowKeyAuthOverride: true,
    featured: false,
    dashboardUrl: "https://github.com/settings/copilot",
    liveModels: true,
    // 2026-11-26 (docs.github.com/en/copilot/reference/ai-models/supported-models): retired ids
    // leave the cold-start seed (gpt-4.1 06-01, claude-sonnet-4 05-01, gemini-2.5-pro 07-31,
    // gpt-5-mini/5.4/5.4-mini/5.5 10-19, gpt-5.6-terra 11-16; gpt-4o and gpt-4.1-mini are not on
    // the supported list). The default is GPT-5.3-Codex, which GitHub names its long-term support
    // model and the fallback when no other model is available. Wire defaults below are untouched.
    models: ["gpt-5.3-codex", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"],
    defaultModel: "gpt-5.3-codex",
    // Copilot fronts a mixed-wire catalog: these models reject /chat/completions for
    // real Codex-agent traffic (function tools + reasoning), so every inbound wire
    // rides Responses. Evidence: issue #748 field runs, pi.dev/models/github-copilot/*
    // wire declarations, BerriAI/litellm#23332 (gpt-5.4), JetBrains LLM-29711
    // (gpt-5.6-sol). gpt-5.4-nano is deliberately absent — it has no field report; a
    // user can opt it in with an explicit modelAdapters entry, which always wins.
    modelWireDefaults: {
      "gpt-5.3-codex": "openai-responses",
      "gpt-5.4": "openai-responses",
      "gpt-5.4-mini": "openai-responses",
      "gpt-5.5": "openai-responses",
      "gpt-5.6-luna": "openai-responses",
      "gpt-5.6-sol": "openai-responses",
      "gpt-5.6-terra": "openai-responses",
      "gpt-6-astra": "openai-responses",
      // 260923 preemptive: GPT-6 Sol/Luna ride Responses like every GPT-5.6/6 row above.
      "gpt-6-sol": "openai-responses",
      "gpt-6-luna": "openai-responses",
      // GPT-6.1 Sol: GA in Copilot 2026-09-29 (github.blog changelog); rides Responses like GPT-6 Sol.
      "gpt-6.1-sol": "openai-responses",
      // GPT-6.1 Terra: GA in Copilot 2026-10-26; rides Responses like GPT-6.1 Sol.
      "gpt-6.1-terra": "openai-responses",
      // 261118 preemptive: GPT-6.2 Sol and Astra ride Responses like GPT-6.1 Sol (Copilot listing unverified).
      "gpt-6.2-sol": "openai-responses",
      "gpt-6.2-astra": "openai-responses",
      // 261212 preemptive: GPT-6.3 Astra rides Responses like GPT-6.1 Sol (Copilot listing unverified).
      "gpt-6.3-astra": "openai-responses",
      "grok-4.5": "openai-responses",
      "grok-4.6": "openai-responses",
      "mai-code-1.1-flash": "openai-responses",
      "mai-code-1-flash-picker": "openai-responses",
    },
    note: "Experimental unofficial Copilot bridge. Logs in via GitHub device flow using the public VS Code OAuth client id, then exchanges for a short-lived Copilot API token (copilot_internal). Requires an active Copilot subscription. GitHub may tighten or revoke this path; do not send confidential material you would not paste into Copilot Chat.",
  },
  // FREEZE 2026-07-10: no public OpenAI-compatible endpoint is documented. Evidence: devlog/_plan/260710_provider_hardening/003_research_aggregators.md.
  { id: "gitlab-duo", label: "GitLab Duo", baseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://gitlab.com/-/user_settings/personal_access_tokens" },
  {
    // Official Qoder Global CLI automation surface. The canonical URL is an identity boundary;
    // inference and model discovery are performed only by the installed vendor CLI. Authentication
    // uses the documented PAT environment variable and never imports desktop/session credentials.
    id: "qoder",
    label: "Qoder (Global)",
    adapter: "qoder",
    baseUrl: "https://qoder.com",
    authKind: "key",
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    dashboardUrl: "https://qoder.com/account/integrations",
    defaultModel: "Qwen3.8-Max",
    models: [...QODER_GLOBAL_MODELS],
    liveModels: true,
    reasoningEfforts: [...QODER_REASONING_EFFORTS],
    note: "Official Qoder Global CLI using QODER_PERSONAL_ACCESS_TOKEN. Models are discovered per account with `qoder --list-models`; the documented roster is a degraded fallback. The CLI runs single-turn with tools, MCP, settings hooks, and session persistence disabled. Requires `npm install -g @qoder-ai/qodercli`.",
  },
  {
    // Qoder CN is a separate credential, executable, destination, entitlement cache, and health
    // domain. It deliberately does not reuse the OAuth/private-protocol design from #3010.
    id: "qoder-cn",
    label: "Qoder CN",
    adapter: "qoder",
    baseUrl: "https://qoder.cn",
    authKind: "key",
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    dashboardUrl: "https://qoder.cn/account/integrations",
    defaultModel: "Qwen3.8-Max",
    models: [...QODER_CN_MODELS],
    liveModels: true,
    reasoningEfforts: [...QODER_REASONING_EFFORTS],
    noVisionModels: [...QODER_CN_MODELS],
    note: "Official Qoder CN CLI using QODERCN_PERSONAL_ACCESS_TOKEN. Models are discovered per account with `qodercn --list-models`; the verified roster is a degraded fallback. The CLI runs single-turn with tools, MCP, settings hooks, and session persistence disabled. Requires `npm install -g @qodercn-ai/qoderclicn`.",
  },
  {
    // Official CodeBuddy Code CLI provider (Tencent Cloud), GLOBAL / `public` environment.
    // Transport is the vendor-documented headless CLI automation surface
    // (`codebuddy -p --output-format stream-json --tools ""`) authenticated with the official
    // `CODEBUDDY_API_KEY` (https://www.codebuddy.ai/profile/keys). It does NOT read desktop
    // session files, import desktop bearer tokens, impersonate the desktop client, or call the
    // private console endpoint — the approach closed in #687 and left in draft in #2244.
    // baseUrl is the canonical region identity: the adapter fails closed if it is overridden, so a
    // global key is never sent to the CN environment (that is the separate `codebuddy-cn` entry).
    // The CLI always runs tools-disabled; a capture-only MCP bridge advertises the request's
    // Codex tool catalog, so approval, sandboxing, and execution stay with the client.
    // Free/trial/promotional/subscription credits draw from the same official API-key pool.
    // Requires the CLI: `npm i -g @tencent-ai/codebuddy-code`.
    // GOVERNANCE: whether routing this vendor automation surface behind a proxy for a third-party
    // agent satisfies CodeBuddy's AUP is an open question flagged for maintainer security review.
    id: "codebuddy",
    label: "CodeBuddy (Global)",
    adapter: "codebuddy",
    baseUrl: "https://www.codebuddy.ai",
    authKind: "key",
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    dashboardUrl: "https://www.codebuddy.ai/profile/keys",
    defaultModel: "default-model",
    models: CODEBUDDY_GLOBAL_MODELS,
    liveModels: true,
    modelContextWindows: CODEBUDDY_GLOBAL_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: CODEBUDDY_GLOBAL_MODEL_MAX_OUTPUT_TOKENS,
    defaultMaxOutputTokens: 32_000,
    reasoningEfforts: CODEBUDDY_REASONING_EFFORTS,
    modelReasoningEfforts: CODEBUDDY_GLOBAL_MODEL_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: CODEBUDDY_GLOBAL_MODEL_DEFAULT_REASONING_EFFORTS,
    note: "Official CodeBuddy Code CLI (Tencent Cloud), global/public environment. Uses the documented CODEBUDDY_API_KEY + headless CLI surface; never reads desktop sessions or private console endpoints. Region-isolated from codebuddy-cn. The CLI always runs tools-disabled (--tools \"\"); a capture-only MCP bridge surfaces the request's Codex tool catalog as capturable calls, with approval and execution kept by the client. Requires `npm i -g @tencent-ai/codebuddy-code`. AUP/routing authorization flagged for maintainer security review.",
  },
  {
    // Official CodeBuddy Code CLI provider, CHINA / `internal` environment. Identical adapter and
    // binary as `codebuddy`; the region is fixed by the profile's CODEBUDDY_INTERNET_ENVIRONMENT
    // and this canonical baseUrl. CN key: https://copilot.tencent.com/profile/keys. The CN model
    // roster differs from Global and is discovered live from the key-authenticated product
    // configuration roster; the seeded list in codebuddy-models.ts is only the degraded
    // fallback (§八).
    id: "codebuddy-cn",
    label: "CodeBuddy (CN)",
    adapter: "codebuddy",
    baseUrl: "https://www.codebuddy.cn",
    authKind: "key",
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    dashboardUrl: "https://copilot.tencent.com/profile/keys",
    defaultModel: "default",
    models: CODEBUDDY_CN_MODELS,
    liveModels: true,
    modelContextWindows: CODEBUDDY_CN_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: CODEBUDDY_CN_MODEL_MAX_OUTPUT_TOKENS,
    defaultMaxOutputTokens: 32_000,
    reasoningEfforts: CODEBUDDY_REASONING_EFFORTS,
    modelReasoningEfforts: CODEBUDDY_CN_MODEL_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: CODEBUDDY_CN_MODEL_DEFAULT_REASONING_EFFORTS,
    noVisionModels: CODEBUDDY_CN_NO_VISION_MODELS,
    note: "Official CodeBuddy Code CLI (Tencent Cloud), China/internal environment. Uses the documented CODEBUDDY_API_KEY + headless CLI surface; never reads desktop sessions or private console endpoints. Region-isolated from codebuddy (Global); credentials are never exchanged across regions. The CLI always runs tools-disabled (--tools \"\"); a capture-only MCP bridge surfaces the request's Codex tool catalog as capturable calls, with approval and execution kept by the client. Requires `npm i -g @tencent-ai/codebuddy-code`. AUP/routing authorization flagged for maintainer security review.",
  },
  {
    id: "stepfun",
    label: "StepFun",
    baseUrl: "https://api.stepfun.com/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://platform.stepfun.com",
    defaultModel: "step-5-preview",
    models: STEPFUN_MODELS,
    liveModels: true,
    preserveCustomDestination: true,
    modelContextWindows: STEPFUN_MODEL_CONTEXT_WINDOWS,
    modelInputModalities: STEPFUN_MODEL_INPUT_MODALITIES,
    noVisionModels: STEPFUN_NO_VISION_MODELS,
    reasoningEfforts: STEPFUN_REASONING_EFFORTS,
    note: "StepFun (阶跃星辰) official OpenAI-compatible API.",
  },
  {
    // StepCode (阶跃星辰) CLI as the transport for a Step Plan subscription (§三十一). The CLI owns the
    // account: this row stores no Step token, reads none and injects none, so the only credential in
    // play is the operator's own `step login`, which the CLI resolves itself.
    //
    // GOVERNANCE: routing a Step Plan subscription through a third-party agent harness is Step
    // 星辰's call, not OpenCodex's — flagged for maintainer review alongside the CodeBuddy and Claude
    // Code rows above. The Step Plan terms document `step_plan` endpoints for third-party coding
    // tools, and `--sdk-stdio` is StepCode's own published, MIT-licensed external-client surface; that
    // is the strongest authorization evidence available without a written permission, and it is not
    // the same thing as one.
    id: "step-cli",
    label: "StepCode CLI (subscription)",
    adapter: "step-cli",
    // The destination the subscription's traffic reaches. OpenCodex never sends this host: the CLI
    // performs every request, so the value exists so the adapter can fail closed when a row is
    // repointed somewhere this route cannot speak to.
    baseUrl: "https://api.stepfun.com/step_plan",
    // `key` + `keyOptional` for the same reason as `claude-cli`: the traffic leaves the machine, so
    // `local` would misreport the row, but the route is keyless, which is what `keyOptional` states.
    authKind: "key",
    keyOptional: true,
    dashboardUrl: "https://platform.stepfun.com/docs/zh/step-plan/quick-start",
    defaultModel: "step-5-preview",
    models: [...STEP_CLI_MODELS],
    // Static roster, exactly like the Claude Code and CodeBuddy rows. The CLI serves its catalog over
    // the SDK stdio protocol rather than at an HTTP path the adapter polls, and a live-discovery
    // attempt against this row would 404 and then fall back to these ids anyway.
    liveModels: false,
    modelContextWindows: { ...STEP_CLI_MODEL_CONTEXT_WINDOWS },
    noVisionModels: [...STEP_CLI_NO_VISION_MODELS],
    reasoningEfforts: [...STEP_CLI_REASONING_EFFORTS],
    note: "Runs Step Plan subscription traffic through StepCode's own harness: the official `step` CLI over its length-prefixed SDK stdio protocol, one long-lived process per conversation. OpenCodex stores no Step token, reads none and injects none — the CLI signs in with `step login` and bills the Step Plan account itself. The sign-in is the one of the user this proxy runs as, so every request served through this row spends that same account. Tool ownership stays with the client: the adapter declares the request's tools as StepCode SDK tools and lets the CLI call back over stdio, so no tool ever executes inside Step and approval never leaves the client. Requires the StepCode CLI (`~/.stepcode/bin/step`) and a signed-in Step Plan session. This route shares the CLI family's 128-tool / 2 MiB catalog ceiling, which a real Codex client can exceed because it flattens every MCP server's tools into the function catalog (measured on Codex 0.162.0: 1749 tools, 2.5 MB); the refusal names both counts so the cause is visible, and the fix is to disable or narrow MCP servers for this provider. LIMITATIONS: StepCode carries conversation history only inside its own process, so one conversation needs one process and a process that dies cannot be reconstructed; a tool that takes longer than two minutes to come back exceeds the CLI's own tool-result window; and the CLI's session system prompt cannot be replaced, so a client instruction is prepended to the turn rather than installed as the system prompt. Routing authorization flagged for maintainer security review.",
  },
  {
    // Official Claude Code CLI as the transport for a Claude subscription (§三十一). The CLI owns
    // the account: this row stores no token and the adapter reads and injects none, so the request
    // path is Anthropic's own harness rather than a replayed Claude Code identity against the
    // Messages API. `baseUrl` is the destination the subscription's traffic reaches; OpenCodex
    // never sends it. Fails closed if the row's base URL is overridden.
    // v1 runs tools-disabled (`--tools ""`, no `--mcp-config`) so the client keeps tool ownership:
    // text/reasoning only until the shared capture-only tool bridge lands. Requires the CLI:
    // `npm i -g @anthropic-ai/claude-code`, plus a signed-in session (`claude` -> /login).
    // GOVERNANCE: whether a subscription login may be driven through a proxy for a third-party
    // agent is Anthropic's call rather than OpenCodex's — flagged for maintainer review, as with
    // the CodeBuddy rows above.
    id: "claude-cli",
    label: "Claude Code CLI (subscription)",
    adapter: "claude-cli",
    baseUrl: "https://api.anthropic.com",
    // `key` + `keyOptional`, deliberately not `local`. "local" (Ollama, vLLM, LM Studio) means the
    // traffic never leaves the machine and there is no credential to classify; this row reaches
    // api.anthropic.com, so `local` misreported it wherever auth is classified — the account
    // surface answered "local provider ... has no credentials" (`classifyAccount`,
    // src/cli/account-api.ts) and the dashboard filed the row as a local runtime. What IS true is
    // keyless: the CLI reads the operator's own sign-in, so `keyOptional` is the existing flag that
    // exempts a row from key enforcement without claiming a key exists. Key rows are also what
    // `deriveProviderPresets` lists, so this entry needs no `dashboardPreset` flag to stay
    // reachable from the Providers page.
    authKind: "key",
    keyOptional: true,
    // There is no key console for a keyless row: the link that helps an operator is the one that
    // documents the install and sign-in this provider requires.
    dashboardUrl: "https://docs.claude.com/en/docs/claude-code/setup",
    defaultModel: "claude-sonnet-5",
    models: [...ANTHROPIC_MODELS],
    // Static roster, exactly like the CodeBuddy rows. Without this the catalog treats the row as a
    // live-discovery candidate and requests a model list the CLI route never serves: a real start
    // logged `Provider model discovery for "claude-cli" failed with HTTP 404` and then fell back to
    // these ids anyway. `liveModels: false` makes the configured roster authoritative and skips the
    // request entirely (src/codex/catalog/provider-models.ts).
    liveModels: false,
    modelContextWindows: { ...ANTHROPIC_MODEL_CONTEXT_WINDOWS },
    // The CLI receives native image blocks through Claude's stable conversation replay.
    modelInputModalities: { ...ANTHROPIC_MODEL_INPUT_MODALITIES },
    reasoningEfforts: ANTHROPIC_REASONING_EFFORTS,
    modelReasoningEfforts: { ...ANTHROPIC_MODEL_REASONING_EFFORTS },
    defaultMaxOutputTokens: ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS,
    note: "Runs Claude subscription traffic through Anthropic's own harness: the official Claude Code CLI headlessly (`claude -p`), one turn per request. OpenCodex stores no Claude token and injects none into CLI requests (quota admission only reads it in memory) — the CLI signs in and bills the account itself, which is why this row is keyless and an API key saved here never reaches the harness (use `anthropic-apikey` for key billing). The sign-in is the one of the user this proxy runs as, so every request served through this row — by any client of this proxy — spends that same account; OpenCodex neither pools nor multiplexes Claude sign-ins. Requires the CLI (`npm i -g @anthropic-ai/claude-code`) and a signed-in session (`claude` -> /login). v1 disables CLI tools (--tools \"\", --strict-mcp-config) so the client retains tool ownership; text, reasoning and native image input are supported. Subscription routing authorization flagged for maintainer review.",
  },
  {
    // The official Antigravity CLI over ACP (`agy acp`), the owner-approved alternative to credential
    // replay (#8480, plan 080). Keyless like claude-cli, not `local`: traffic reaches Google through the
    // CLI's own sign-in, one account, no rotation. The adapter allows only local, interactive turns by
    // default and config keeps it out of combos and automatic selectors. google-antigravity is unchanged.
    id: "antigravity-acp",
    label: "Antigravity CLI (ACP, local)",
    adapter: "agy-acp",
    // Identity only: the transport is stdio and this URL is never fetched.
    baseUrl: "https://antigravity.google/docs/cli/acp",
    authKind: "key",
    keyOptional: true,
    dashboardUrl: "https://antigravity.google/docs/cli/acp",
    defaultModel: AGY_ACP_DEFAULT_MODEL,
    // Static seed; the ACP model options the CLI advertises at turn time decide what is accepted.
    models: [...AGY_ACP_SEED_MODELS],
    liveModels: true,
    modelContextWindows: {
      "gemini-3.8-flash": 1_048_576,
      "gemini-4-neon": 1_048_576,
      "gemini-4-carbon": 1_048_576,
      "gemini-4-argon": 1_048_576,
      "gemini-4-hydrogen": 1_048_576,
      "gemini-helium": 1_048_576,
      "gemini-3.7-flash": 1_048_576,
      "gemini-pro-orchestrator-neon": 1_048_576,
      "gemini-pro-orchestrator": 1_048_576,
      "gemini-pro-orchestrator-argon": 1_048_576,
      "claude-opus-5-5": 1_000_000,
      "claude-sonnet-5-5": 1_000_000,
    },
    // ACP prompts carry inline image blocks when the session advertises promptCapabilities.image.
    inputModalities: ["text", "image"],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    note: "Drives the official Antigravity CLI (`agy acp`, 1.5.3 or newer) as a local child process over the Agent Client Protocol. The CLI owns its Google sign-in (`agy acp --login`); OpenCodex never reads or stores it, so no key or account belongs on this row. Google permits the unmodified CLI through supported interfaces, including ACP clients and calls to the CLI as a tool or subagent. By default, this OpenCodex preset limits use to local, interactive, user-directed turns and refuses subagent, spawned-thread and Codex memory turns, combo members and decision calls, subagent-fallback routing and requests classified as remote from the observed connection. An undeclared loopback relay that forwards no recognized forwarding headers can appear local. On the public listener, declare a reverse proxy in dashboardTrustedProxy or keep this port out of the relay. Starting the proxy with OCX_AGY_ACP_DELEGATION=1 lifts these request refusals, and every client the proxy admits can then spend this account's quota. Config validation still refuses it as a direct combo member, combo decision model, subagent fallback or other automatic selector, though an existing redirect can resolve to it, and every new or resumed session disables agy's local built-in tools. OpenCodex serves Gemini and Claude models only. Use a Gemini API key or Gemini Enterprise Agent Platform for programmatic or shared workloads. Each session runs with `--sandbox` in a private workspace that starts empty and can be reused by a matching follow-up turn, and refuses every CLI permission request; host client tools are relayed through the capture-only MCP helper, inline image attachments require ACP image capability, and allow rules in your own agy settings still apply.",
  },
  CURSOR_ACP_REGISTRY_ENTRY,
];
