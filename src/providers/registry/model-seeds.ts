// Shared between the OAuth (Claude account) and API-key Anthropic entries so both expose the same static
// model seed.
export const ANTHROPIC_MODELS = ["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5"];
export const ANTHROPIC_MODEL_CONTEXT_WINDOWS: Record<string, number> = { "claude-fable-5-2": 1_000_000, "claude-fable-5-1": 1_000_000, "claude-sonnet-5-6": 1_000_000, "claude-sonnet-5-5": 1_000_000, "claude-sonnet-5": 1_000_000, "claude-fable-5": 1_000_000, "claude-opus-5-6": 1_000_000, "claude-opus-5-5": 1_000_000, "claude-opus-5": 1_000_000, "claude-opus-4-8": 1_000_000, "claude-opus-4-7": 1_000_000, "claude-opus-4-6": 1_000_000, "claude-sonnet-4-6": 1_000_000, "claude-haiku-5-5": 1_000_000, "claude-haiku-4-5": 200_000 };
// All seeded Claude models support vision: https://platform.claude.com/docs/en/models/overview
export const ANTHROPIC_MODEL_INPUT_MODALITIES: Record<string, string[]> = Object.fromEntries(
  ANTHROPIC_MODELS.map(id => [id, ["text", "image"]]),
);
// Every current Claude family accepts at least 64k output tokens (Haiku 4.5 / Sonnet 4.x
// through Opus 5 and Fable 5), so this stays the floor for a model id not listed in
// ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS below.
export const ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
/**
 * Per-model synchronous Messages API output maxima, each read from that model's own overview page on
 * platform.claude.com (`/docs/en/models/<slug>/overview`), which states the number in its header line
 * and again in the Capabilities table.
 */
export const ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS: Record<string, number> = {
  "claude-haiku-5-5": 128_000,
  "claude-fable-5-2": 128_000,
  "claude-fable-5-1": 128_000,
  "claude-fable-5": 128_000,
  "claude-sonnet-5-6": 128_000,
  "claude-sonnet-5-5": 128_000,
  "claude-sonnet-5": 128_000,
  "claude-opus-5-6": 128_000,
  "claude-opus-5-5": 128_000,
  "claude-opus-5": 128_000,
  "claude-opus-4-8": 128_000,
  "claude-opus-4-7": 128_000,
  "claude-opus-4-6": 128_000,
  "claude-sonnet-4-6": 128_000,
};
/** The effort rungs opencodex exposes for native Anthropic models. */
export const ANTHROPIC_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const ANTHROPIC_MODEL_REASONING_EFFORTS: Record<string, string[]> = Object.fromEntries(
  ANTHROPIC_MODELS.map(id => [id, [...ANTHROPIC_REASONING_EFFORTS]]),
);
// 261126 GLM-5.4: on every GLM Coding Plan tier (docs.z.ai/devpack/latest-model.md,
// docs.bigmodel.cn/cn/coding-plan/latest-model.md); the pay-as-you-go Model API is still pending.
// docs.z.ai/guides/llm/glm-5.4.md: 1M context, 128K output, video/image/text/file input, and the
// same low/high/max effort fold (default max) as GLM-5.3.
export const ZAI_GLM_54_MODELS = ["glm-5.4", "glm-5.4[1m]"];
/** Static roster of the Z.ai and BigModel Chat Coding Plan rows (one list, two hosts). */
export const ZAI_CODING_PLAN_MODELS = [...ZAI_GLM_54_MODELS, "glm-5.3", "glm-5.3[1m]", "glm-5.3-flash", "glm-5.2", "glm-5.2[1m]", "glm-5.1", "glm-5", "glm-4.6"];
/** Static roster of the BigModel Coding Plan Responses row. */
export const BIGMODEL_RESPONSES_MODELS = ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5-turbo"];
/** Static Gemini API (AI Studio) roster; Argon is retained in metadata for saved-request compatibility. */
export const GOOGLE_GEMINI_API_MODELS = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-helium", "gemini-4-carbon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"];
// 260710 MiniMax models and context windowsmd. The live /v1/models roster may omit it.
export const MINIMAX_M4 = "MiniMax-M4";
export const MINIMAX_M31_FLASH = "MiniMax-M3.1-Flash";
/** The preview id MiniMax retired when M3.1-Flash went GA (2026-10-19); see MODEL_RENAMES. */
export const MINIMAX_M31_FLASH_PREVIEW_RETIRED = "MiniMax-M3.1-Flash-Preview";
/** MiniMax's published M3.1-Flash output ceiling (512K). */
export const MINIMAX_M31_FLASH_MAX_OUTPUT_TOKENS = 524_288;
export const MINIMAX_MODELS_BEFORE_M31 = [
  "MiniMax-M3",
  "MiniMax-M2.7", "MiniMax-M2.7-highspeed",
  "MiniMax-M2.5", "MiniMax-M2.5-highspeed",
  "MiniMax-M2.1", "MiniMax-M2.1-highspeed",
  "MiniMax-M2",
];
export const MINIMAX_MODELS_BEFORE_M4 = [MINIMAX_M31_FLASH, ...MINIMAX_MODELS_BEFORE_M31];
/** DeepSeek-Flash, served by MiniMax on the Token Plan / Coding Plan (M Plan). */
export const MINIMAX_DEEPSEEK_FLASH = "DeepSeek-Flash";
/** The MiniMax roster before DeepSeek-Flash was added. */
export const MINIMAX_MODELS_BEFORE_DEEPSEEK_FLASH = [MINIMAX_M31_FLASH, MINIMAX_M4, ...MINIMAX_MODELS_BEFORE_M31];
export const MINIMAX_MODELS = [MINIMAX_M31_FLASH, MINIMAX_DEEPSEEK_FLASH, MINIMAX_M4, ...MINIMAX_MODELS_BEFORE_M31];
export const MINIMAX_MODEL_CONTEXT_WINDOWS: Record<string, number> = Object.fromEntries(
  MINIMAX_MODELS.map(id => [id, id === "MiniMax-M3" || id === MINIMAX_M31_FLASH || id === MINIMAX_M4 || id === MINIMAX_DEEPSEEK_FLASH ? 1_000_000 : 204_800]),
);
export const MINIMAX_M31_DEFAULT_REASONING_EFFORT = "max";
export const MINIMAX_MODEL_MAX_OUTPUT_TOKENS = { [MINIMAX_M31_FLASH]: MINIMAX_M31_FLASH_MAX_OUTPUT_TOKENS, [MINIMAX_M4]: 262_144 };
export const MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS = {
  "MiniMax-M3": "medium", [MINIMAX_M31_FLASH]: MINIMAX_M31_DEFAULT_REASONING_EFFORT, [MINIMAX_M4]: "max",
};
/** Muse Ember 1.1 publishes a 1,048,576-token window and a 524,288-token output cap (dev.meta.ai/docs/muse-ember). */
export const META_MUSE_CONTEXT_WINDOW = 1_048_576;
export const META_MUSE_EMBER_MODEL = "muse-ember-1.1";
export const META_MUSE_EMBER_MAX_OUTPUT_TOKENS = 524_288;
export const META_MUSE_MODELS_BEFORE_EMBER = ["muse-spark-1.3", "muse-spark-1.3-contributor"];
export const META_MUSE_MODELS = [...META_MUSE_MODELS_BEFORE_EMBER, META_MUSE_EMBER_MODEL];
/** Muse Wonder (preview), announced 2026-10-12 (research.meta.ai/blog/muse-wonder). */
export const META_MUSE_WONDER_MODEL = "muse-wonder-1.0";
export const META_MODEL_API_MODELS_BEFORE_EMBER = [...META_MUSE_MODELS_BEFORE_EMBER, META_MUSE_WONDER_MODEL];
/** Roster both direct Meta providers serve: the Spark 1.3 tiers, Muse Ember and Muse Wonder. */
export const META_MODEL_API_MODELS = [...META_MUSE_MODELS, META_MUSE_WONDER_MODEL];
export const XAI_MODELS = [
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
  "grok-4.3",
  "grok-4.20-multi-agent-0309",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
  "grok-build-0.1",
  "grok-composer-2.5-fast",
];
export const OPENCODE_GO_THINKING_TOGGLE_MODELS = [
  "mimo-v2.5", "mimo-v2.5-pro", "glm-5", "glm-5.1",
  // V2.6 keeps the vendor's thinking toggle; listed ahead of a Go probe (preemptive, 2026-09-23).
  "mimo-v2.6-pro", "mimo-v2.6-flash",
];
export const THINKING_BUDGET_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// Qwen4-Max takes direct `reasoning_effort` low/high/xhigh (default high; minimal->low,
// medium->high, max->xhigh) on Chat Completions, Responses and Anthropic Messages.
// Evidence: https://www.alibabacloud.com/help/en/model-studio/qwen4-max (2026-11-26).
export const QWEN4_MAX = "qwen4-max";
export const THINKING_BUDGET_MODELS = [
  "qwen3.5-397b", "qwen3.6-35b",
  "qwen3.5-plus", "qwen3.6-plus", "qwen3.7-max", "qwen3.7-plus",
];
export const DEEPSEEK_PRO_REASONING_MAP: Record<string, string> = {
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "max",
};
export const DEEPSEEK_FLASH_REASONING_MAP: Record<string, string> = {
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "max",
};
/**
 * Flash-versus-Pro classification for DeepSeek V4 model ids, including prefixed
 * (`deepseek/deepseek-v4.1-flash`) and suffixed (`deepseek-v4-flash-free`) forms.
 */
export const isDeepseekFlashModel = (modelId: string): boolean =>
  modelId.toLowerCase().includes("flash");
export const deepseekReasoningMapFor = (modelId: string): Record<string, string> =>
  isDeepseekFlashModel(modelId) ? DEEPSEEK_FLASH_REASONING_MAP : DEEPSEEK_PRO_REASONING_MAP;
// 260719 Alibaba Token Plan Personal Edition (China/Beijing).
export const ALIBABA_TOKEN_PLAN_MODELS_BEFORE_QWEN4 = [
  "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash",
  "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "glm-5.2", "glm-5.3",
];
// 261126: qwen4-max is on the Personal Edition supported list
// (https://help.aliyun.com/en/model-studio/token-plan-personal-quick-start).
export const ALIBABA_TOKEN_PLAN_MODELS = [QWEN4_MAX, ...ALIBABA_TOKEN_PLAN_MODELS_BEFORE_QWEN4];

// 260721 Alibaba Token Plan International (ap-southeast-1 / Singapore, hardened 260721).
export const ALIBABA_INTL_TOKEN_PLAN_MODELS = [
  "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus", "qwen3.6-flash",
  "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017",
  "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5",
  "glm-5.2", "glm-5.3", "glm-5.1", "glm-5",
  "MiniMax-M2.5",
];
export const VOLCENGINE_CODING_PLAN_MODELS = [
  "ark-code-latest",
  "doubao-seed-2.0-code",
  "deepseek-v4-flash",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.2",
  "kimi-k2.6",
  "minimax-m3",
];
export const VOLCENGINE_AGENT_PLAN_MODELS = [
  "deepseek-v4-flash",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.2",
  "kimi-k2.6",
  "minimax-m3",
  "doubao-seed-2.0-pro",
];
export const ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS: Record<string, number> = {
  "qwen3.8-max": 1_000_000, "qwen3.8-flash": 1_000_000, "qwen3.7-max": 1_000_000, "qwen3.7-plus": 1_000_000,
  "qwen3.6-plus": 1_000_000, "qwen3.6-flash": 1_000_000,
  "deepseek-v4-pro": 1_000_000, "deepseek-v4-pro-0813": 1_000_000,
  "deepseek-v4-flash-0731": 1_000_000, "deepseek-v4.1-flash": 1_000_000, "deepseek-v4.1-flash-1017": 1_000_000,
  "kimi-k2.7-code": 262_144, "kimi-k2.6": 262_144, "kimi-k2.5": 262_144,
  "glm-5.2": 1_000_000, "glm-5.3": 1_000_000, "glm-5.1": 202_752, "glm-5": 202_752,
  "MiniMax-M2.5": 196_608,
};
export const ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS: Record<string, number> = {
  "qwen3.8-max": 131_072, "qwen3.8-flash": 131_072, "qwen3.7-max": 131_072, "qwen3.7-plus": 131_072,
  "qwen3.6-plus": 65_536, "qwen3.6-flash": 65_536,
  "deepseek-v4-pro": 393_216, "deepseek-v4-pro-0813": 393_216,
  "deepseek-v4-flash-0731": 393_216, "deepseek-v4.1-flash": 393_216, "deepseek-v4.1-flash-1017": 393_216,
  "kimi-k2.7-code": 262_144, "kimi-k2.6": 262_144, "kimi-k2.5": 98_304,
  "glm-5.2": 131_072, "glm-5.3": 131_072, "glm-5.1": 128_000, "glm-5": 16_384,
  "MiniMax-M2.5": 32_768,
};
export const ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS: Record<string, number> = { ...ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS, [QWEN4_MAX]: 1_000_000 };
export const ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS: Record<string, number> = { ...ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS, [QWEN4_MAX]: 131_072 };
export const ALIBABA_TOKEN_PLAN_PRESERVE_REASONING = [
  "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus", "qwen3.6-flash",
  "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731",
  "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "glm-5.2", "glm-5.3",
];
export const KIMI_K3_1M_CONTEXT_WINDOW = 1_048_576;
// 2026-10-28: models.md recommends K3.1 Pro; K2.5 ended 2026-08-31. Other K2 ids retire in December.
export const KIMI_LEGACY_API_MODELS = ["kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6"];
// 261025 Kimi K3.1 Pro on the Moonshot API: the platform model list names kimi-k3.1-pro and
// kimi-k3.1-pro-highspeed (same model, 2-3x speed) on both the International and China platforms.
export const KIMI_API_K31_MODELS = ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"];
export const KIMI_API_K3_SERIES_MODELS = ["kimi-k3", ...KIMI_API_K31_MODELS];
export const KIMI_API_MODELS = [...KIMI_API_K3_SERIES_MODELS, ...KIMI_LEGACY_API_MODELS];
// The moonshot roster saved by installs between the K3 seed (260717) and K3.1 Pro. A literal on
// purpose: stale-model-roster-migration refreshes only rows still identical to it, and a later
// K2 retirement must not change what that refresh matches.
export const KIMI_API_MODELS_BEFORE_K31 = ["kimi-k3", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6", "kimi-k2.5"];
export const KIMI_CODING_K3_REASONING_EFFORT_MAP: Record<string, string> = {
  none: "none",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
};
export const KIMI_API_DEFAULT_REASONING_EFFORTS = Object.fromEntries(KIMI_API_K31_MODELS.map(id => [id, "max"]));
// K3.1 Pro cannot disable thinking and documents only low/high/max, so an explicit "none" omits
// reasoning_effort (upstream default max) rather than sending an undocumented value.
export const KIMI_API_K31_REASONING_EFFORT_MAP: Record<string, string> = {
  ...KIMI_CODING_K3_REASONING_EFFORT_MAP,
  none: "__omit__",
};
export const KIMI_API_MODEL_CONTEXT_WINDOWS: Record<string, number> = Object.fromEntries(
  KIMI_API_MODELS.map(id => [id, KIMI_API_K3_SERIES_MODELS.includes(id) ? KIMI_K3_1M_CONTEXT_WINDOW : 262_144]),
);
// 2026-11-20 live /v1/models: offline fallback for Neuralwatt's chat models. mammoth-1 is a decision
// model, not a chat completion model, and is excluded.
const NEURALWATT_FAMILIES: {
  models: string[]; context: number; output?: number; efforts: string[];
  defaultEffort?: string; textOnly?: boolean; replay?: boolean; fixedSampling?: boolean;
}[] = [
  { models: ["glm-5.3", "glm-5.3-flex"], context: 1_048_560, efforts: ["low", "high", "max"],
    defaultEffort: "max", textOnly: true, replay: true },
  { models: ["glm-5.3-flash", "glm-5.3-flash-flex"], context: 1_048_560, efforts: ["low", "high", "max"],
    defaultEffort: "max", replay: true },
  { models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-flex", "deepseek-v4.1-flash-speed", "nw-flash", "nw-flash-flex"],
    context: 1_048_560, output: 393_216, efforts: ["none", "low", "high", "xhigh", "max"], defaultEffort: "high", replay: true },
  // Moonshot fixes Kimi K3.1 sampling: https://platform.kimi.ai/docs/guide/use-kimi-k2-thinking-model
  { models: ["kimi-k3.1-pro", "kimi-k3.1-pro-flex", "nw-large", "nw-large-flex"],
    context: 1_048_560, efforts: ["none", "low", "medium", "high", "max"], defaultEffort: "max", replay: true, fixedSampling: true },
  { models: ["mimo-v2.6-pro", "mimo-v2.6-pro-flex"], context: 1_048_560, output: 393_216,
    efforts: ["none", "high"], defaultEffort: "high", replay: true },
  { models: ["qwen-3.8-27b", "qwen-3.8-27b-flex", "nw-small", "nw-small-flex"],
    context: 262_128, output: 131_072, efforts: ["none", "low", "medium", "xhigh"], defaultEffort: "xhigh", replay: true },
  // qwen3.6-35b keeps the thinking_budget ladder from the earlier seed (THINKING_BUDGET_MODELS).
  { models: ["qwen3.6-35b"], context: 262_128, efforts: THINKING_BUDGET_EFFORTS, replay: true },
  { models: ["qwen3.6-35b-flex"], context: 262_128, efforts: ["none", "high"], defaultEffort: "high", replay: true },
  { models: ["qwen3.6-35b-fast"], context: 262_128, efforts: [], defaultEffort: "none" },
  { models: ["gemma-4-31b"], context: 262_128, output: 16_384, efforts: ["none", "max"], defaultEffort: "none" },
];

// kimi-k2.7-code keeps its earlier rules; Neuralwatt now serves it with Kimi K3.1 Pro.
const NEURALWATT_FIXED_SAMPLING_MODELS = [
  ...NEURALWATT_FAMILIES.filter(family => family.fixedSampling).flatMap(family => family.models), "kimi-k2.7-code",
];

function neuralwattModelMap<T>(value: (family: typeof NEURALWATT_FAMILIES[number]) => T | undefined): Record<string, T> {
  return Object.fromEntries(NEURALWATT_FAMILIES.flatMap(family => {
    const hint = value(family);
    return hint === undefined ? [] : family.models.map(id => [id, hint] as const);
  }));
}

export const NEURALWATT_MODEL_HINTS = {
  models: NEURALWATT_FAMILIES.flatMap(family => family.models),
  modelContextWindows: neuralwattModelMap(family => family.context),
  modelMaxOutputTokens: neuralwattModelMap(family => family.output),
  modelInputModalities: neuralwattModelMap(family => family.textOnly ? ["text"] : ["text", "image"]),
  modelReasoningEfforts: {
    ...neuralwattModelMap(family => family.efforts),
    "qwen3.5-397b": THINKING_BUDGET_EFFORTS, // Legacy explicit routes, not part of the seed roster.
  },
  modelDefaultReasoningEfforts: neuralwattModelMap(family => family.defaultEffort),
  noReasoningModels: NEURALWATT_FAMILIES.filter(family => !family.efforts.length).flatMap(family => family.models),
  noTemperatureModels: NEURALWATT_FIXED_SAMPLING_MODELS,
  noTopPModels: NEURALWATT_FIXED_SAMPLING_MODELS,
  noPenaltyModels: NEURALWATT_FIXED_SAMPLING_MODELS,
  autoToolChoiceOnlyModels: ["kimi-k2.7-code"],
  // https://docs.neuralwatt.com/api/chat-completions#preserving-reasoning-across-turns
  // Keep replay for unlisted legacy ids still used by existing Chat clients.
  preserveReasoningContentModels: [
    ...NEURALWATT_FAMILIES.filter(family => family.replay).flatMap(family => family.models),
    "glm-5.3-short", "glm-5.2", "glm-5.2-short", "kimi-k2.6", "kimi-k2.7-code", "qwen3.5-397b",
  ],
};

// 260801 DigitalOcean and Scaleway expose OpenAI-shaped `/v1/models` rows with only
// id/object/created/owned_by, while their shared serverless catalogs also contain non-chat and
// endpoint-specific models. Fail closed by intersecting live discovery with ids that the providers'
// current first-party model tables establish for Chat Completions.
export const DIGITALOCEAN_CHAT_COMPLETION_MODELS = [
  "arcee-trinity-large-thinking",
  "openai-gpt-5.6-sol",
  "openai-gpt-5.6-terra",
  // 261027 preemptive: GPT-6.1 Terra (mirrors the GPT-6 Sol seed; provider listing unverified).
  "openai-gpt-6.1-terra",
  "openai-gpt-5.6-luna",
  // 260923 preemptive: GPT-6 Sol/Luna ahead of DigitalOcean's model list.
  "openai-gpt-6-sol",
  "openai-gpt-6-luna",
  "qwen3-coder-flash",
  "qwen3.5-397b-a17b",
  "deepseek-4-flash",
  "deepseek-3.2",
  "gemma-4-31B-it",
  "minimax-m2.5",
  "kimi-k3",
  "kimi-k2.6",
  "kimi-k2.5",
  "llama3.3-70b-instruct",
  "llama-4-maverick",
  "mistral-3-14B",
  "nemotron-3-ultra-550b",
  "nvidia-nemotron-3-super-120b",
  "nemotron-3-nano-omni",
  "nemotron-nano-12b-v2-vl",
  "mimo-v2.5-pro",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.2",
  "glm-5.1",
  "glm-5",
  // The API reference uses this native slash id in its Chat Completions example.
  "meta-llama/Meta-Llama-3.1-8B-Instruct",
] as const;
export const CLINE_PASS_MODELS = [
  "cline-pass/glm-5.3",
  "cline-pass/glm-5.3-flash",
  "cline-pass/glm-5.2",
  "cline-pass/kimi-k3",
  "cline-pass/kimi-k2.7-code",
  "cline-pass/kimi-k2.6",
  "cline-pass/deepseek-v4-flash",
  "cline-pass/mimo-v2.6-pro",
  "cline-pass/mimo-v2.6-flash",
  "cline-pass/mimo-v2.5",
  "cline-pass/mimo-v2.5-pro",
  "cline-pass/minimax-m3",
  "cline-pass/qwen3.8-max",
  "cline-pass/qwen3.7-max",
  "cline-pass/qwen3.7-plus",
];
export const CLINE_PASS_MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "cline-pass/glm-5.3": 1_048_576,
  "cline-pass/glm-5.3-flash": 1_048_576,
  "cline-pass/glm-5.2": 1_048_576,
  "cline-pass/kimi-k3": 1_048_576,
  "cline-pass/kimi-k2.7-code": 262_144,
  "cline-pass/kimi-k2.6": 262_144,
  "cline-pass/deepseek-v4-flash": 1_048_576,
  "cline-pass/mimo-v2.6-pro": 1_048_576,
  "cline-pass/mimo-v2.6-flash": 1_048_576,
  "cline-pass/mimo-v2.5": 1_050_000,
  "cline-pass/mimo-v2.5-pro": 1_050_000,
  "cline-pass/minimax-m3": 1_048_576,
  "cline-pass/qwen3.7-max": 1_000_000,
  "cline-pass/qwen3.7-plus": 1_000_000,
};
export const CLINE_PASS_IMAGE_MODELS = new Set([
  "cline-pass/kimi-k3",
  "cline-pass/kimi-k2.7-code",
  "cline-pass/kimi-k2.6",
  "cline-pass/mimo-v2.5",
  "cline-pass/minimax-m3",
  "cline-pass/qwen3.7-plus",
  // Native VLM (docs.z.ai/guides/vlm/), so its images do not go through the proxy's sidecar.
  "cline-pass/glm-5.3-flash",
]);
export const CLINE_PASS_MODALITY_KNOWN_MODELS = CLINE_PASS_MODELS.filter(id => id !== "cline-pass/qwen3.8-max");
export const CLINE_PASS_TEXT_ONLY_MODELS = CLINE_PASS_MODALITY_KNOWN_MODELS.filter(id => !CLINE_PASS_IMAGE_MODELS.has(id));

/** Step Plan catalog as the StepCode CLI serves it (`GET {step_plan}/v1/models`, 2026-10-17). */
export const STEP_CLI_MODELS = [
  "step-5-preview",
  "step-3.7-flash",
  "step-3.5-flash",
  "step-3.5-flash-2603",
  "step-router-v1",
];

export const STEP_CLI_MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "step-5-preview": 1_024_000,
  "step-3.7-flash": 262_144,
  "step-3.5-flash": 262_144,
  "step-3.5-flash-2603": 262_144,
  "step-router-v1": 262_144,
};

/** Every published model is text-only for this route. */
export const STEP_CLI_NO_VISION_MODELS = [...STEP_CLI_MODELS];

/** The three档 Step advertises. */
export const STEP_CLI_REASONING_EFFORTS = ["low", "medium", "high"];
