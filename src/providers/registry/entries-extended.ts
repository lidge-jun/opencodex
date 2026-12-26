import { NANOGPT_REGISTRY_ENTRY } from "./nanogpt-discovery";
import {
  QWEN_CLOUD_BASE_URL_CHOICES,
  QWEN_CLOUD_TOKEN_PLAN_BASE_URL,
  ALIBABA_INTL_BASE_URL_CHOICES,
  ALIBABA_INTL_TOKEN_PLAN_BASE_URL,
  ALIBABA_CODING_BASE_URL_CHOICES,
  ALIBABA_CODING_INTL_BASE_URL,
  MOONSHOT_BASE_URL_CHOICES,
  MOONSHOT_INTL_BASE_URL,
} from "../base-url-choices";
import { COMMAND_CODE_MODEL_REASONING_EFFORTS } from "../command-code-efforts";
import { COMMAND_CODE_DECISION_MODEL_DISCOVERY_FILTER } from "../command-code-decision-models";
import type { ProviderRegistryEntry } from "./types";
import {
  ZAI_GLM_53_CONTRACT_MODELS,
  ZAI_GLM_54_MODELS,
  ZAI_CODING_PLAN_MODELS,
  BIGMODEL_RESPONSES_MODELS,
  ZAI_GLM_5X_MODELS,
  ZAI_GLM_5X_SIDECAR_VISION_MODELS,
  ZAI_GLM_5X_INPUT_MODALITIES,
  ZAI_GLM_52_REASONING_EFFORTS,
  ZAI_GLM_53_REASONING_EFFORTS,
  ZAI_GLM_5X_REASONING_EFFORTS,
  THINKING_TOGGLE_EFFORTS,
  THINKING_TOGGLE_MAP,
  ZHIPU_BIGMODEL_MODELS,
  ZHIPU_BIGMODEL_INPUT_MODALITIES,
  ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS,
  THINKING_BUDGET_EFFORTS,
  QWEN38_REASONING_EFFORTS,
  QWEN4_MAX,
  QWEN4_MAX_REASONING_EFFORTS,
  DEEPSEEK_V4_LEGACY_MODELS,
  DEEPSEEK_VISION_PREVIEW_MODEL,
  COMMAND_CODE_MIMO_CONTEXT_WINDOWS,
  COMMAND_CODE_MODEL_INPUT_MODALITIES,
  deepseekThinkingEffortsFor,
  deepseekReasoningMapFor,
  ALIBABA_TOKEN_PLAN_MODELS,
  ALIBABA_TOKEN_PLAN_QWEN_MODELS,
  ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS,
  ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS,
  ALIBABA_TOKEN_PLAN_BEIJING_INPUT_MODALITIES,
  ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS,
  ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS,
  ALIBABA_TOKEN_PLAN_NO_VISION,
  ALIBABA_TOKEN_PLAN_PRESERVE_REASONING,
  QWEN38_FAMILY,
  ALIBABA_INTL_TOKEN_PLAN_MODELS,
  ALIBABA_INTL_TOKEN_PLAN_QWEN_MODELS,
  TENCENT_CODING_PLAN_MODELS,
  VOLCENGINE_ARK_MODELS,
  VOLCENGINE_DOUBAO_THINKING_MODELS,
  VOLCENGINE_CODING_PLAN_MODELS,
  VOLCENGINE_AGENT_PLAN_MODELS,
  VOLCENGINE_PLAN_INPUT_MODALITIES,
  VOLCENGINE_PLAN_TEXT_ONLY_MODELS,
  ALIBABA_INTL_TOKEN_PLAN_INPUT_MODALITIES,
  KIMI_API_MODELS,
  KIMI_API_NO_REASONING_MODELS,
  KIMI_API_REASONING_EFFORTS,
  KIMI_API_DEFAULT_REASONING_EFFORTS,
  KIMI_API_REASONING_EFFORT_MAPS,
  KIMI_API_MODEL_CONTEXT_WINDOWS,
  KIMI_API_MODEL_INPUT_MODALITIES,
  NVIDIA_NIM_KIMI_THINKING_MODELS,
  NVIDIA_NIM_KIMI_MODELS,
  NVIDIA_NIM_VISION_MODELS,
  NVIDIA_NIM_VISION_INPUT_MODALITIES,
  NVIDIA_NIM_NO_VISION_MODELS,
  BASETEN_MODEL_REASONING_EFFORTS,
  BASETEN_MODEL_REASONING_EFFORT_MAP,
  BASETEN_MODEL_DEFAULT_REASONING_EFFORTS,
  BASETEN_MODEL_INPUT_MODALITIES,
  DIGITALOCEAN_CHAT_COMPLETION_MODELS,
  SCALEWAY_SERVERLESS_CHAT_MODELS,
  SCALEWAY_MODEL_INPUT_MODALITIES,
  MORPH_ULTRA_MODELS,
  MORPH_ULTRA_MODEL_CONTEXT_WINDOWS,
  MORPH_ULTRA_MODEL_INPUT_MODALITIES,
  MORPH_ULTRA_REASONING_EFFORTS,
  MORPH_ULTRA_REASONING_EFFORT_MAPS,
  TELNYX_MODELS,
  TELNYX_MODEL_CONTEXT_WINDOWS,
  TELNYX_MODEL_MAX_OUTPUT_TOKENS,
  TELNYX_MODEL_INPUT_MODALITIES,
  TELNYX_TEXT_ONLY_MODELS,
  TELNYX_MODEL_REASONING_EFFORTS,
  TELNYX_REASONING_REPLAY_MODELS,
} from "./model-seeds";
import { PROVIDER_REGISTRY_GATEWAYS } from "./entries-gateways";

export const PROVIDER_REGISTRY_EXTENDED: readonly ProviderRegistryEntry[] = [
  {
    id: "opendesign-go",
    label: "OpenDesign Router",
    adapter: "openai-chat",
    baseUrl: "https://amr-link.open-design.ai/v1",
    authKind: "key",
    dashboardUrl: "https://go.open-design.ai/?utm_source=affiliate&utm_medium=creator&utm_campaign=affiliate_evergreen&utm_content=aff_091&ref=82ff13c263dc4eb5a2c393be795966e1",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "deepseek-v4.1-flash",
    // Catalog access is workspace-scoped; do not seed models absent from the supplied key.
    // No provider-wide reasoning effort contract is assumed from model names alone.
    reasoningEfforts: [],
    modelDiscovery: { path: "models", maxResponseBytes: 256 * 1024, maxModels: 256 },
    note: "OpenDesign Router subscription with a workspace API key. Published monthly model credits by plan (checked 2026-12-23): Go up to $220, Go Plus $310, Go Pro $780, Go Max $1,410, shared by the whole workspace. How far they go depends on the model. Current plans: https://open-design.ai/pricing/. Setup: https://open-design.ai/help/cloud-api/.",
  },
  {
    // Verified 2026-09-21: docs.typesafe.ai/introduction/quickstart and /api document the fixed
    // endpoint, Bearer auth, jev-latest, and TYPESAFE_API_KEY; typesafe.ai/legal/mca permits API integration.
    id: "jev",
    label: "TypeSafe JEV",
    baseUrl: "https://api.typesafe.ai/v1/systemone",
    adapter: "jev-decision",
    authKind: "key",
    credentialOnly: true,
    dashboardUrl: "https://console.typesafe.ai",
    liveModels: false,
    apiKeyValidation: "unknown",
    preserveCustomDestination: true,
    note: "TypeSafe JEV decision service for the optional JEV Combo strategy. This credential-only preset does not publish a directly routable model.",
  },
  {
    id: "baseten",
    label: "Baseten Model APIs",
    baseUrl: "https://inference.baseten.co/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://app.baseten.co/settings/api_keys",
    liveModels: true,
    preserveCustomDestination: true,
    // Baseten's Chat Completions contract documents parallel_tool_calls as default-on.
    parallelToolCalls: true,
    // Baseten says models outside its reasoning table do not support reasoning. Keep
    // unknown/new live slugs conservative until an official-docs registry refresh proves it.
    reasoningEfforts: [],
    // `text.verbosity` is an OpenAI Responses parameter. Baseten documents its Model
    // APIs as Chat Completions compatible, so there is nothing on that wire for it to
    // become, and a routed row must not inherit the Codex template's verbosity picker
    // (#4630: Codex sent `text: { verbosity: "low" }` and the turn 400'd before any
    // model output). Provider-wide rather than per-model because this catalog is live-
    // discovered: a slug that arrives tomorrow supports it no more than the seeded ones.
    supportsVerbosity: false,
    modelReasoningEfforts: BASETEN_MODEL_REASONING_EFFORTS,
    modelReasoningEffortMap: BASETEN_MODEL_REASONING_EFFORT_MAP,
    modelDefaultReasoningEfforts: BASETEN_MODEL_DEFAULT_REASONING_EFFORTS,
    modelInputModalities: BASETEN_MODEL_INPUT_MODALITIES,
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 1_048_576,
      maxModels: 256,
    },
    note: "Shared Model APIs only (personal API key, or team key with Call Model APIs access); dedicated Truss predict endpoints are outside this preset.",
  },
  {
    id: "commandcode",
    label: "Command Code - API",
    adapter: "openai-chat",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    authKind: "key",
    dashboardUrl: "https://commandcode.ai/studio/",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "deepseek/deepseek-v4-flash",
    promptCacheKey: true,
    // The default is also the cold-start seed: live discovery failure must not empty the catalog
    // for a freshly configured provider with no stale cache (issue #308 pattern).
    models: ["deepseek/deepseek-v4-flash"],
    // The public model catalog is unauthenticated, so a Bearer probe cannot prove key validity.
    apiKeyValidation: "unknown",
    // The public catalog reports ids/context windows only; no trustworthy reasoning contract.
    reasoningEfforts: [],
    // Official Command Code model-profile reasoning facts (shared with the OAuth
    // `command-code` entry). Without them the API-key preset never advertises a
    // reasoning picker, and the router's known-ids decode source misses the native
    // slash ids — so a Codex-facing slug like `commandcode/deepseek-deepseek-v4-flash`
    // is sent upstream verbatim and rejected with `unsupported_model`.
    modelReasoningEfforts: COMMAND_CODE_MODEL_REASONING_EFFORTS,
    // The DeepSeek vision preview id is preemptive for when the catalog serves it
    // (merges into v4-flash later).
    modelContextWindows: {
      [`deepseek/${DEEPSEEK_VISION_PREVIEW_MODEL}`]: 1_048_576,
      ...COMMAND_CODE_MIMO_CONTEXT_WINDOWS,
    },
    modelInputModalities: COMMAND_CODE_MODEL_INPUT_MODALITIES,
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 256 * 1024,
      maxModels: 256,
      // Decision models are not chat rows (#8997); see command-code-decision-models.ts.
      filter: COMMAND_CODE_DECISION_MODEL_DISCOVERY_FILTER,
    },
    // Verified 2026-08-03: public /provider/v1/models returns 51 rows; /chat/completions returns
    // 401 UNAUTHORIZED without a Bearer key. Primary source: https://commandcode.ai/docs/provider.
    note: "Command Code Provider API (OpenAI-compatible); API access requires the Provider plan. Use `ocx login command-code` for OAuth account login (imports an existing local Command Code CLI credential when present). Docs: https://commandcode.ai/docs/provider.",
  },
  {
    id: "sambanova",
    label: "SambaNova Cloud",
    baseUrl: "https://api.sambanova.ai/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://cloud.sambanova.ai/apis",
    liveModels: true,
    preserveCustomDestination: true,
    apiKeyValidation: "unknown",
    // SambaNova documents this request field but does not yet support parallel function calls.
    parallelToolCalls: false,
    // The public catalog does not report a trustworthy per-model reasoning contract.
    reasoningEfforts: [],
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 128 * 1024,
      maxModels: 128,
    },
    note: "SambaNova Cloud text-generation models only; private SambaStudio deployment endpoints are outside this preset.",
  },
  {
    id: "nebius",
    label: "Nebius Token Factory",
    baseUrl: "https://api.tokenfactory.nebius.com/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://tokenfactory.nebius.com",
    liveModels: true,
    preserveCustomDestination: true,
    // The public tools guide documents single function selection, not parallel tool calls.
    parallelToolCalls: false,
    // Missing reasoning metadata must not promote a model to Codex's full fallback ladder.
    reasoningEfforts: [],
    modelDiscovery: {
      path: "models",
      query: { verbose: "true" },
      maxResponseBytes: 512 * 1024,
      maxModels: 512,
      filter: {
        // Keep rows whose reported architecture output includes text (for example,
        // text->text or text+image->text); embedding and image-generation rows are excluded.
        allOf: [{ path: ["architecture", "modality"], containsAny: ["->text"] }],
      },
    },
    note: "Shared Token Factory text-output inference only; live discovery excludes embedding and image-generation rows.",
  },
  {
    // Primary sources checked 2026-09-11:
    // - https://docs.crusoecloud.com/quickstart/getting-started-with-serverless-inference documents
    //   the fixed OpenAI-compatible host https://api.inference.crusoecloud.com/v1, Bearer API keys
    //   created in the Cloud console (Intelligence Foundry > Inference > Create API Key), and an
    //   OpenAI SDK chat.completions example against meta-llama/Llama-3.3-70B-Instruct.
    // - https://docs.crusoecloud.com/serverless-inference/available-models lists the served models
    //   with slash-delimited ids; https://docs.crusoecloud.com/serverless-inference/rate-limits
    //   documents per-project, per-model TPM/RPM limits (429 when exceeded, 503 under shared load).
    // - GET /v1/models rejects unauthenticated requests with 401 {"errors":["Authentication failed"]},
    //   so a successful authenticated list response is evidence that the supplied key is valid.
    //   An authenticated capture on 2026-09-12 returned 18 rows shaped like OpenRouter's catalog
    //   (`is_public`, `type`, `context_length`, `architecture.modality` of "text" or "multimodal",
    //   `tags`, `pricing`, `supported_parameters`); 17 were public serverless models and one was an
    //   account-private dedicated deployment with empty `type`/`modality`. `type` is blank on one
    //   public model, so the filter keys on `is_public` plus `architecture.modality` instead.
    // - https://legal.crusoe.ai/ hosts the Crusoe Cloud Platform Terms of Service v1.10 (effective
    //   2026-08-10), which name Crusoe Technologies LLC as the contracting entity, and the Service
    //   Specific Terms v5.0 (effective 2026-07-14), whose Crusoe Intelligence Foundry Terms cover the
    //   Managed Inference Service reached through the Crusoe API.
    // - https://models.dev/api.json (provider "crusoe") records openai/gpt-oss-120b as the one served
    //   model with a low/medium/high reasoning_effort ladder; the other reasoning models expose an
    //   on/off toggle only.
    // Maintainer: @acheamponge, who works at Crusoe (affiliation disclosed) and also maintains the
    // models.dev crusoe entry.
    id: "crusoe",
    label: "Crusoe",
    baseUrl: "https://api.inference.crusoecloud.com/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://console.crusoecloud.com",
    liveModels: true,
    preserveCustomDestination: true,
    // The getting-started guide documents tools through the OpenAI SDK but no provider-wide
    // parallel tool-call contract.
    parallelToolCalls: false,
    // Only gpt-oss-120b has a real effort ladder; toggle-style reasoning models must not be promoted
    // to Codex's full fallback ladder.
    reasoningEfforts: [],
    modelReasoningEfforts: { "openai/gpt-oss-120b": ["low", "medium", "high"] },
    directReasoningEffortModels: ["openai/gpt-oss-120b"],
    // The catalog reports `architecture.modality: "multimodal"` without an input list. Four rows
    // also carry the explicit "image text to text" tag; yutori/n2 instead reports multimodal
    // type/modality plus browser/computer-use tags. Those five captured rows are classified here.
    modelInputModalities: {
      "google/gemma-4-31b-it": ["text", "image"],
      "moonshotai/Kimi-K2.6": ["text", "image"],
      "nvidia/Nemotron-3-Nano-Omni-Reasoning-30B-A3B": ["text", "image"],
      "yutori/n2": ["text", "image"],
      "zai-org/GLM-5.3-Flash": ["text", "image"],
    },
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 256 * 1024,
      maxModels: 256,
      filter: {
        // Keep public serverless rows whose architecture produces text; account-private
        // deployments (blank modality) and any embedding or media rows fail closed.
        allOf: [
          { path: ["is_public"], equalsAny: [true] },
          { path: ["architecture", "modality"], equalsAny: ["text", "multimodal"] },
        ],
      },
    },
    note: "Public Serverless Inference chat models on the shared OpenAI-compatible host; account-private and self-serve dedicated deployments are excluded from discovery and out of scope.",
  },
  {
    id: "digitalocean",
    label: "DigitalOcean Serverless Inference",
    baseUrl: "https://inference.do-ai.run/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://cloud.digitalocean.com/model-studio/manage-keys",
    liveModels: true,
    preserveCustomDestination: true,
    // The Chat Completions contract documents function calls but not universal parallel support.
    parallelToolCalls: false,
    // Unknown catalog rows must not inherit Codex's full fallback reasoning ladder.
    reasoningEfforts: [],
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 256 * 1024,
      maxModels: 256,
      filter: {
        allOf: [{ path: ["id"], equalsAny: DIGITALOCEAN_CHAT_COMPLETION_MODELS }],
      },
    },
    note: "Shared Serverless Inference Chat Completions only; agent-specific, dedicated, Responses-only, embedding, and media-generation models are outside this preset.",
  },
  {
    id: "scaleway",
    label: "Scaleway Generative APIs",
    baseUrl: "https://api.scaleway.ai/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://console.scaleway.com/generative-api",
    liveModels: true,
    freeTier: true,
    preserveCustomDestination: true,
    // Parallel support varies by model; avoid advertising it as a provider-wide capability.
    parallelToolCalls: false,
    // The generic `/models` rows carry no trustworthy reasoning metadata.
    reasoningEfforts: [],
    modelInputModalities: SCALEWAY_MODEL_INPUT_MODALITIES,
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 128 * 1024,
      maxModels: 128,
      filter: {
        allOf: [{ path: ["id"], equalsAny: SCALEWAY_SERVERLESS_CHAT_MODELS }],
      },
    },
    note: "Shared Generative APIs Serverless Chat Completions only; project-qualified and dedicated deployment hosts require a custom provider.",
  },
  {
    // Primary sources checked 2026-08-08:
    // - https://featherless.ai/docs/api-overview-and-common-options documents the fixed
    //   OpenAI-compatible base URL, Bearer keys, and Chat Completions.
    // - https://featherless.ai/docs/api-reference-models documents authenticated plan filtering,
    //   chat capability filtering, popularity sorting, pagination, and per-row tool metadata.
    // - https://featherless.ai/legal/terms-of-service identifies Featherless as a Delaware LLC,
    //   covers developers building on its APIs, and reserves arbitrary applications for Scale
    //   plans. Maintainer: @olddonkey; no affiliation with Featherless.
    id: "featherless",
    label: "Featherless AI",
    baseUrl: "https://api.featherless.ai/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://featherless.ai/account/api-keys",
    liveModels: true,
    preserveCustomDestination: true,
    // /v1/models is documented as callable authenticated or unauthenticated, so a 2xx catalog
    // response cannot prove that the supplied Bearer key is valid.
    apiKeyValidation: "unknown",
    // Featherless documents tool calling, but not a provider-wide parallel tool-call contract.
    parallelToolCalls: false,
    // Reasoning controls use model-specific chat_template_kwargs, not OpenAI reasoning_effort.
    reasoningEfforts: [],
    modelDiscovery: {
      path: "models",
      query: {
        available_on_current_plan: "true",
        capabilities: "chat",
        page: "1",
        per_page: "100",
        sort: "-popularity",
      },
      maxResponseBytes: 128 * 1024,
      maxModels: 100,
      filter: {
        // Treat server-side filters as a size optimization, not an authority boundary. A row must
        // independently prove plan availability, no separate Hugging Face gate, and tool support.
        allOf: [
          { path: ["available_on_current_plan"], equalsAny: [true] },
          { path: ["is_gated"], equalsAny: [false] },
          { path: ["features", "tool_use"], equalsAny: [true] },
        ],
      },
    },
    note: "Authenticated first page of popular chat models only; live discovery admits at most 100 plan-available, ungated rows whose metadata explicitly reports tool use.",
  },
  {
    // Primary sources checked 2026-08-08:
    // - https://novita.ai/docs/api-reference/model-apis-llm-create-chat-completion and
    //   https://novita.ai/docs/api-reference/model-apis-llm-list-models document the fixed
    //   OpenAI-compatible Chat Completions and model-list endpoints.
    // - https://novita.ai/docs/api-reference/basic-authentication documents Bearer API keys.
    // - https://novita.ai/legal/terms-of-service (updated 2026-08-05) expressly covers AI
    //   inference APIs, third-party Model Providers, and customer Input/Output processing.
    // - https://huggingface.co/docs/inference-providers/main/providers/novita lists Novita as an
    //   Inference Providers partner for chat/VLM traffic, independently supporting routing use.
    // - https://tsdr.uspto.gov/statusview/sn99255805 is the official use-in-commerce record
    //   connecting the NOVITA AI mark to Hivemind Labs, Inc., a Delaware corporation. The mark
    //   application is now abandoned; it is cited only as the public operator-identity record.
    // Maintainer: @olddonkey; no affiliation with Novita AI or Hivemind Labs, Inc.
    id: "novita",
    label: "Novita AI",
    baseUrl: "https://api.novita.ai/openai/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://novita.ai/settings/key-management",
    liveModels: true,
    preserveCustomDestination: true,
    // The live catalog is public even though the reference shows an Authorization header, so a
    // successful model fetch cannot prove that a supplied key is valid.
    apiKeyValidation: "unknown",
    // The request reference documents tools but not a provider-wide parallel-tool contract.
    parallelToolCalls: false,
    // Novita exposes model-specific thinking flags, not an OpenAI reasoning_effort contract.
    reasoningEfforts: [],
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 512 * 1024,
      maxModels: 256,
      filter: {
        // Require both Novita's chat classification and the exact configured wire endpoint.
        allOf: [
          { path: ["model_type"], equalsAny: ["chat"] },
          { path: ["endpoints"], containsAny: ["chat/completions"] },
        ],
      },
    },
    note: "Public live catalog filtered to rows that explicitly report chat type and Chat Completions support; key validity remains unknown until an authenticated inference request.",
  },
  {
    // Telnyx (Telnyx LLC, https://telnyx.com/terms-and-conditions-of-service), checked 2026-12-24:
    // - https://developers.telnyx.com/api-reference/openai-chat/create-a-chat-completion-openai-compatible
    //   documents the base URL https://api.telnyx.com/v2/ai/openai and Bearer API keys.
    // - https://developers.telnyx.com/api-reference/openai-chat/get-available-models-openai-compatible
    //   documents GET /models and `owned_by`: `Telnyx` marks Telnyx-hosted open-source models, any
    //   other value is a proxied upstream or a fine-tune. The discovery filter keeps Telnyx-hosted
    //   chat rows only. GET /models answers 401 without a valid key.
    // - google/gemma-4-31B-it is left out: chat/completions answers 400 for the default service tier.
    // - Kimi-K3, Kimi-K3.1-Pro and Qwen3.8-27B answer 422 to the `developer` role.
    id: "telnyx",
    label: "Telnyx",
    baseUrl: "https://api.telnyx.com/v2/ai/openai",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://portal.telnyx.com/#/app/api-keys",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "zai-org/GLM-5.3",
    models: TELNYX_MODELS,
    modelContextWindows: TELNYX_MODEL_CONTEXT_WINDOWS,
    modelMaxOutputTokens: TELNYX_MODEL_MAX_OUTPUT_TOKENS,
    modelInputModalities: TELNYX_MODEL_INPUT_MODALITIES,
    noVisionModels: TELNYX_TEXT_ONLY_MODELS,
    modelReasoningEfforts: TELNYX_MODEL_REASONING_EFFORTS,
    preserveReasoningContentModels: TELNYX_REASONING_REPLAY_MODELS,
    // A tool-result turn without reasoning_content answers 200, so a cache miss needs no placeholder.
    requiresReasoningPlaceholderModels: [],
    foldDeveloperRoleToSystem: true,
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 512 * 1024,
      maxModels: 256,
      filter: {
        allOf: [
          { path: ["owned_by"], equalsAny: ["Telnyx"] },
          { path: ["task"], equalsAny: ["text-generation", "text-to-text"] },
        ],
        noneOf: [{ path: ["id"], equalsAny: ["google/gemma-4-31B-it"] }],
      },
    },
    note: "Telnyx-hosted open-weight models over Chat Completions. Live discovery lists the Telnyx-hosted chat models; proxied third-party, fine-tuned, speech and embedding rows are left out. Create an API key at portal.telnyx.com.",
  },
  // FREEZE 2026-07-10: exact serverless ids remain auth-gated/unverified. Evidence: devlog/_plan/260710_provider_hardening/003_research_aggregators.md.
  { id: "together", label: "Together", baseUrl: "https://api.together.xyz/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://api.together.xyz/settings/api-keys" },
  { id: "fireworks", label: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://fireworks.ai/account/api-keys" },
  {
    id: "firepass", label: "Fire Pass (Fireworks Kimi)", baseUrl: "https://api.fireworks.ai/inference/v1", adapter: "openai-chat", authKind: "key",
    dashboardUrl: "https://fireworks.ai/account/api-keys",
    note: "Model data frozen pending Tier-2 entitlement proof",
  },
  {
    id: "moonshot", label: "Moonshot (Kimi API)", baseUrl: MOONSHOT_INTL_BASE_URL, adapter: "openai-chat", authKind: "key",
    allowBaseUrlOverride: true,
    baseUrlChoices: MOONSHOT_BASE_URL_CHOICES,
    dashboardUrl: "https://platform.moonshot.ai/console/api-keys", defaultModel: "kimi-k3.1-pro", jawcodeBundle: "moonshot",
    models: KIMI_API_MODELS,
    modelContextWindows: KIMI_API_MODEL_CONTEXT_WINDOWS,
    modelInputModalities: KIMI_API_MODEL_INPUT_MODALITIES,
    noReasoningModels: KIMI_API_NO_REASONING_MODELS,
    modelReasoningEfforts: KIMI_API_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: KIMI_API_DEFAULT_REASONING_EFFORTS,
    modelReasoningEffortMap: KIMI_API_REASONING_EFFORT_MAPS,
    noTemperatureModels: KIMI_API_MODELS,
    noTopPModels: KIMI_API_MODELS,
    noPenaltyModels: KIMI_API_MODELS,
    autoToolChoiceOnlyModels: ["kimi-k2.7-code", "kimi-k2.7-code-highspeed"],
    preserveReasoningContentModels: KIMI_API_MODELS,
    // api.moonshot.ai answers `400 Invalid request: role 'developer' is not allowed`. The
    // translated route already folds when nothing is recorded, but the native
    // /v1/chat/completions passthrough only folds on an explicit record, so record it here.
    foldDeveloperRoleToSystem: true,
    note: "International default (api.moonshot.ai). China accounts: choose China (.cn) or Custom for api.moonshot.cn.",
  },
  {
    // Morph Ultra plan (https://www.morphllm.com/products/ultra, verified 2026-11-13): one
    // subscription with no token meter on Kimi K3.1 and DeepSeek V4.1 Flash. Only the covered rows
    // are seeded — every other Morph model bills per token, and the abliterated variant needs
    // privileged-access approval. Discovery stays off for the same reason: GET /v1/models lists
    // per-token rows too, and a live roster would re-add models this plan does not include.
    id: "morph", label: "Morph (Ultra plan)", baseUrl: "https://api.morphllm.com/v1",
    adapter: "openai-chat", authKind: "key",
    // A user who already configured a custom provider named "morph" keeps that destination: the
    // registry only claims rows that still point at Morph's own endpoint.
    preserveCustomDestination: true,
    dashboardUrl: "https://www.morphllm.com/dashboard/api-keys",
    defaultModel: "morph-dsv41flash-1017",
    models: MORPH_ULTRA_MODELS,
    liveModels: false,
    modelContextWindows: MORPH_ULTRA_MODEL_CONTEXT_WINDOWS,
    modelInputModalities: MORPH_ULTRA_MODEL_INPUT_MODALITIES,
    modelReasoningEfforts: MORPH_ULTRA_REASONING_EFFORTS,
    modelReasoningEffortMap: MORPH_ULTRA_REASONING_EFFORT_MAPS,
    // Both families require the complete assistant message to be replayed, reasoning_content
    // included (https://www.morphllm.com/kimi-k3-1-api, "The Thinking-Replay Gotcha", read
    // 2026-11-13): a harness that keeps only `content` erases earlier turns' reasoning and the
    // model degrades after a few turns. Neither seeded id matches the DeepSeek/Reflection name
    // fallback, so the preservation has to be declared here.
    preserveReasoningContentModels: MORPH_ULTRA_MODELS,
    note: "Morph Ultra plan ($200/month, no token meter) on the OpenAI-compatible endpoint https://api.morphllm.com/v1. Seeded models are the Ultra-covered ones: morph-kimik31 (Kimi K3.1) and morph-dsv41flash-1017 (DeepSeek V4.1 Flash, Oct 17 snapshot). morph-dsv41flash is the same Flash pool under its undated id, and morph-dsv41flash-abliterated needs privileged-access approval, so neither is seeded. Every other Morph model (GLM-5.3, Fast Apply, WarpGrep, Router) bills per token and is not part of the plan. Ultra removes the token meter but not the per-minute rate limits, and a 429 means retry after Retry-After.",
  },
  { id: "huggingface", label: "Hugging Face", baseUrl: "https://router.huggingface.co/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://huggingface.co/settings/tokens" },
  // 260715 NIM hardening (issue #126, devlog/_plan/260715_issue126_nim_kimi):
  // - NIM kimi rejects `parallel_tool_calls: true` with 400 "This model only supports single
  //   tool-calls at once!" (openclaw#37048). NVIDIA's own function-calling docs default the
  //   Boolean to false, so provider-wide `false` is the documented-safe wire value.
  // - `reasoning_effort` is not portable on NIM (models use chat_template_kwargs); the kimi
  //   family is live-discovered with no capability metadata, so Codex would otherwise send
  //   reasoning_effort=medium. Exact-id lists per modelInList semantics; gpt-oss on NIM keeps
  //   its working reasoning_effort. Future kimi ids must be appended individually.
  {
    id: "nvidia", label: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://build.nvidia.com",
    // Free pricing, but an API key is still required (free key from build.nvidia.com).
    freeTier: true,
    parallelToolCalls: false,
    // 260804 issue #956: NIM exposes no input modalities, so vision capability is
    // classified here. Both lists are verified per-model; unlisted ids stay unclassified
    // by design (see the comment on NVIDIA_NIM_VISION_MODELS).
    noVisionModels: NVIDIA_NIM_NO_VISION_MODELS,
    modelInputModalities: NVIDIA_NIM_VISION_INPUT_MODALITIES,
    noReasoningModels: NVIDIA_NIM_KIMI_MODELS,
    modelReasoningEfforts: Object.fromEntries(NVIDIA_NIM_KIMI_MODELS.map(id => [id, []])),
    preserveReasoningContentModels: NVIDIA_NIM_KIMI_THINKING_MODELS,
    note: "Free tier on NVIDIA NIM — API key still required (get a free key at build.nvidia.com).",
  },
  // Venice returns 400 for any image under 64x64, which a wide screenshot hits after
  // the shared normalizer floors older images to a 320px long edge (320x25).
  { id: "venice", label: "Venice", baseUrl: "https://api.venice.ai/api/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://venice.ai/settings/api", minImageEdge: 64 },
  // 260710 GLM-5.2 context and path-specific ids: Tier-2 evidence in
  // devlog/_plan/260710_provider_hardening/002_research_cn.md.
  // 260814: glm-5.3 / glm-5.3[1m] added per docs.z.ai/devpack/latest-model, which lists them as
  // Coding Plan ids on this same endpoint.
  // 260815: docs.z.ai/guides/llm/glm-5.3 now publishes the capability table (thinking, streaming,
  // function calling, caching, structured output) and a 128K output budget, recorded here as the
  // exact 131_072 every other source in this repo uses for that model. Coding Plan pricing stays
  // unpublished, so no cost entry is asserted.
  {
    id: "zai", label: "Z.AI — GLM Coding Plan", baseUrl: "https://api.z.ai", adapter: "openai-responses", authKind: "key",
    // One subscription and one key, three protocols. docs.z.ai/guides/llm/glm-5.3 lists them:
    // Chat Completions at /api/coding/paas/v4, Responses at /api/v1, Anthropic Messages at
    // /api/anthropic. docs.z.ai/devpack/latest-model points Codex-family clients at /api/v1,
    // and the Chat path is the one that misbehaves in practice.
    //
    // Responses is the default and Chat stays reachable per model through `modelAdapters`.
    // The two wires sit under different prefixes, and a wire override swaps the adapter
    // without touching baseUrl, so each wire carries its own relative send path.
    //
    // Measured 2026-09-12 against a live key: every roster id answers 200 on
    // /api/v1/responses, and every one also answers 200 on the Chat prefix, so no model
    // needs a `modelWireDefaults` pin. /api/v1/chat/completions returns 403
    // model_access_denied, which is why the Chat path cannot simply hang off the new base.
    responsesPath: "/api/v1/responses",
    chatCompletionsPath: "/api/coding/paas/v4/chat/completions",
    modelDiscovery: { path: "/api/v1/models", envelopeKey: "models", idField: "slug" },
    // The address this row occupied before the move. A saved custom provider still pointing
    // at the Chat endpoint keeps receiving this row's metadata (#1100).
    destinationAliases: [{ baseUrl: "https://api.z.ai/api/coding/paas/v4", adapter: "openai-chat" }],
    dashboardUrl: "https://z.ai/manage-apikey/apikey-list", defaultModel: "glm-5.3",
    note: "GLM-5.3 coding subscription",
    models: ZAI_CODING_PLAN_MODELS,
    // The upstream catalog reports 1_048_576 for the 5.3 family, which is what the domestic
    // Responses row already carries. Both are documented as "1M"; this is that number. GLM-5.4 is
    // documented as "1M" too and follows the same convention.
    modelContextWindows: { "glm-5.4": 1_048_576, "glm-5.4[1m]": 1_048_576, "glm-5.3": 1_048_576, "glm-5.3[1m]": 1_048_576, "glm-5.3-flash": 1_048_576, "glm-5.2": 1_000_000, "glm-5.2[1m]": 1_000_000 },
    // Z.AI returns 400 for bracketed model ids on both wires; the aliases are local.
    modelSuffixBracketStrip: true,
    noVisionModels: ZAI_GLM_5X_SIDECAR_VISION_MODELS,
    modelInputModalities: ZAI_GLM_5X_INPUT_MODALITIES,
    modelReasoningEfforts: ZAI_GLM_5X_REASONING_EFFORTS,
    modelDefaultReasoningEfforts: Object.fromEntries(ZAI_GLM_53_CONTRACT_MODELS.map(id => [id, "max"])),
    modelMaxOutputTokens: Object.fromEntries(ZAI_GLM_53_CONTRACT_MODELS.map(id => [id, 131_072])),
    modelSupportsReasoningSummaries: Object.fromEntries(ZAI_GLM_5X_MODELS.map(id => [id, true])),
    preserveReasoningContentModels: ZAI_GLM_5X_MODELS,
    // Responses replay uses this provider-level flag; the model list above still covers a
    // caller who opts back into Chat.
    preserveResponsesReasoningContent: true,
  },
  // Zhipu's domestic BigModel platform: OpenAI-compatible pay-as-you-go on open.bigmodel.cn — a
  // different host and billing product from the `zai` coding-plan subscription above.
  // The id is deliberately NOT `glm` or `glm-cn`: both are already bound in FREE_PROVIDER_DIRECTORY
  // (to api.z.ai and to the BigModel *coding* path), and routedProviderConfig() canonicalizes a
  // saved provider onto the registry baseUrl — reusing either id would silently retarget an
  // existing config's endpoint and send its API key to another host.
  // Evidence: docs.bigmodel.cn/api-reference (OpenAI-compatible chat completions),
  // docs.bigmodel.cn/cn/guide/models/text/glm-4.6 (thinking: {type: enabled|disabled}).
  // Originally proposed in #536 by @Lucinegogo.
  {
    id: "zhipu-bigmodel",
    label: "Zhipu AI — BigModel",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://bigmodel.cn/console/usercenter/apikeys",
    defaultModel: "glm-4.6",
    models: ZHIPU_BIGMODEL_MODELS,
    // The GLM families here are the same ones the `zai` metadata bundle already describes, so the
    // bundle owns context windows and modalities for the whole list instead of a hand-copied table.
    jawcodeBundle: "zai",
    // Declared explicitly for the default model so its window survives a bundle-lookup miss:
    // without it, catalog normalization falls back to a generic 128k and compacts ~76,800 early.
    modelContextWindows: { "glm-4.6": 204_800 },
    modelInputModalities: ZHIPU_BIGMODEL_INPUT_MODALITIES,
    // GLM exposes a binary thinking knob, not an effort ladder: the adapter emits
    // `thinking: {type}` for these ids and would otherwise send a rejected reasoning_effort.
    thinkingToggleModels: ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS,
    modelReasoningEfforts: Object.fromEntries(
      ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS.map(id => [id, THINKING_TOGGLE_EFFORTS]),
    ),
    modelReasoningEffortMap: Object.fromEntries(
      ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS.map(id => [id, THINKING_TOGGLE_MAP]),
    ),
    modelSupportsReasoningSummaries: Object.fromEntries(
      ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS.map(id => [id, true]),
    ),
    preserveReasoningContentModels: ZHIPU_BIGMODEL_THINKING_TOGGLE_MODELS,
    // GLM thinking is a binary toggle (low maps to disabled), so a legitimate
    // tool round can carry no reasoning at all; never fabricate a placeholder
    // for it, only replay real recorded text (P2 on #1205).
    requiresReasoningPlaceholderModels: [],
    // No liveModels: GET /api/paas/v4/models has not been observed to answer on this host, and a
    // false live claim yields an empty picker at runtime. Flip it on once someone verifies it.
    note: "Domestic BigModel pay-as-you-go endpoint (open.bigmodel.cn)",
  },
  // BigModel's Coding Plan is a SEPARATE endpoint from the pay-as-you-go row above, and that is
  // the whole reason this one exists. #1100 was reported against
  // `https://open.bigmodel.cn/api/coding/paas/v4`; the row above covers only `/api/paas/v4`, so
  // destination enrichment matched nothing, `modelSupportsReasoningSummaries` stayed unset, and
  // Codex kept dropping the inbound reasoning object — effort displayed as `-`.
  //
  // A prefix or fuzzy endpoint match would have been the shortcut. It is also how a config
  // pointed at one vendor route silently inherits another route's metadata, so endpoints stay
  // exact and each one gets its own row.
  //
  // The id is NOT `glm-cn`, which the free-provider directory already binds to this same coding
  // path: registering it here would let routedProviderConfig() canonicalize a saved `glm-cn`
  // config onto this baseUrl. Same reasoning as `zhipu-bigmodel` above.
  //
  // Models follow Z.AI's coding-plan list rather than the pay-as-you-go one. This endpoint is
  // the subscription product, and the reporter's `glm-5.2` is only on that side.
  {
    id: "zhipu-bigmodel-coding",
    label: "Zhipu AI — BigModel Coding Plan",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://bigmodel.cn/console/usercenter/apikeys",
    defaultModel: "glm-5.3",
    models: ZAI_CODING_PLAN_MODELS,
    jawcodeBundle: "zai",
    modelContextWindows: { "glm-5.4": 1_000_000, "glm-5.4[1m]": 1_000_000, "glm-5.3": 1_000_000, "glm-5.3[1m]": 1_000_000, "glm-5.3-flash": 1_000_000, "glm-5.2": 1_000_000, "glm-5.2[1m]": 1_000_000 },
    // GLM-5.4: 128K output and default effort max (docs.z.ai/guides/llm/glm-5.4.md, devpack/latest-model.md).
    modelMaxOutputTokens: Object.fromEntries(ZAI_GLM_54_MODELS.map(id => [id, 131_072])),
    modelDefaultReasoningEfforts: Object.fromEntries(ZAI_GLM_54_MODELS.map(id => [id, "max"])),
    modelSuffixBracketStrip: true,
    noVisionModels: ZAI_GLM_5X_SIDECAR_VISION_MODELS,
    modelInputModalities: ZAI_GLM_5X_INPUT_MODALITIES,
    modelReasoningEfforts: ZAI_GLM_5X_REASONING_EFFORTS,
    modelSupportsReasoningSummaries: Object.fromEntries(ZAI_GLM_5X_MODELS.map(id => [id, true])),
    preserveReasoningContentModels: ZAI_GLM_5X_MODELS,
    // No liveModels: the same reasoning as the pay-as-you-go row — an unverified live claim
    // yields an empty picker at runtime.
    note: "Domestic BigModel Coding Plan endpoint (open.bigmodel.cn)",
  },
  // Narrowed carry of #3641: the official Codex example declares a local static catalog,
  // not an HTTP /models contract. Keep Responses separate from the Chat endpoint above.
  // Source: https://docs.bigmodel.cn/cn/coding-plan/tool/codex.md (checked 2026-09-07).
  //
  // #4201 completes the roster. The `models.json` example on that Codex page is a *starter
  // catalog*, not the set of models the endpoint serves, and reading it as the latter is what
  // left Flash off a subscription that sells it. Three upstream pages say so directly, all
  // checked 2026-09-11:
  //   - coding-plan/latest-model.md pins Codex to THIS baseUrl
  //     (`Codex：https://open.bigmodel.cn/api/v1`) and opens with GLM Coding Plan supporting
  //     GLM-5.3 and GLM-5.3-Flash for every tier (Max & Pro & Lite), then treats
  //     `glm-5.3-flash` as an already-callable id in that same tool.
  //   - coding-plan/overview.md: every plan supports GLM-5.3 and GLM-5.3-Flash, and calls to
  //     GLM-5-Turbo are auto-switched to GLM-5.3-Flash. Turbo below is therefore an alias of
  //     the very model this row omitted, which is the clearest statement that the endpoint
  //     serves Flash: it was already serving it under another name.
  //   - guide/models/vlm/glm-5.3-flash.md: native multimodal input, 1M context, and text
  //     parameters explicitly "consistent with GLM-5.3".
  // No authenticated /models probe is implied by any of this, so `liveModels` and
  // `apiKeyValidation` below are deliberately unchanged.
  {
    id: "zhipu-bigmodel-responses",
    label: "Zhipu AI — BigModel Coding Plan (Responses)",
    baseUrl: "https://open.bigmodel.cn/api/v1",
    adapter: "openai-responses",
    authKind: "key",
    dashboardUrl: "https://bigmodel.cn/console/usercenter/apikeys",
    defaultModel: "glm-5.3",
    // GLM-5.4 joined every Coding Plan tier on the same Codex base URL (2026-11-26,
    // docs.bigmodel.cn/cn/coding-plan/latest-model.md).
    models: BIGMODEL_RESPONSES_MODELS,
    liveModels: false,
    // The local Codex catalog does not establish an authenticated HTTP /models contract.
    apiKeyValidation: "unknown",
    jawcodeBundle: "zai",
    // A pre-existing same-named custom provider must retain its destination and key boundary.
    preserveCustomDestination: true,
    // Flash tracks its 5.3 sibling on this row rather than the Chat row's 1_000_000. Both
    // models are documented as "1M", and this preset expresses that family's 1M the way
    // BigModel's own Codex declaration does. Splitting the two would leave one preset
    // claiming two different sizes for one documented window.
    modelContextWindows: { "glm-5.4": 1_048_576, "glm-5.3": 1_048_576, "glm-5.3-flash": 1_048_576, "glm-5-turbo": 204_800 },
    // Flash is the only row here that can actually see an image. Its siblings are declared
    // text-only and get `image` back from the vision sidecar at catalog-build time; declaring
    // Flash text-only would route a native VLM's pictures through a describe-it-first detour
    // and hand the model prose about an image it could have read (same defect
    // ZAI_GLM_5X_SIDECAR_VISION_MODELS exists to prevent on the Chat rows).
    modelInputModalities: { "glm-5.4": ["text", "image"], "glm-5.3": ["text"], "glm-5.3-flash": ["text", "image"], "glm-5-turbo": ["text"] },
    modelReasoningEfforts: {
      // GLM-5.4 documents the same low/high/max fold as GLM-5.3 (docs.z.ai/devpack/latest-model.md).
      "glm-5.4": ZAI_GLM_53_REASONING_EFFORTS,
      "glm-5.3": ZAI_GLM_53_REASONING_EFFORTS,
      // Same three effective tiers: upstream documents Flash's text parameters as identical
      // to GLM-5.3, and the Codex effort table folds every inbound value into low/high/max.
      "glm-5.3-flash": ZAI_GLM_53_REASONING_EFFORTS,
      // Explicitly empty: Turbo must not inherit the generic selectable effort ladder.
      "glm-5-turbo": [],
    },
    modelDefaultReasoningEfforts: { "glm-5.4": "max", "glm-5.3": "max", "glm-5.3-flash": "max", "glm-5-turbo": "max" },
    modelMaxOutputTokens: { "glm-5.4": 131_072 },
    modelSupportsReasoningSummaries: { "glm-5.4": true, "glm-5.3": true, "glm-5.3-flash": true, "glm-5-turbo": true },
    // Responses replay uses this provider-level flag, not the Chat-path model list.
    preserveResponsesReasoningContent: true,
    note: "Domestic BigModel Coding Plan Responses endpoint; static model roster",
  },
  NANOGPT_REGISTRY_ENTRY,
  { id: "synthetic", label: "Synthetic", baseUrl: "https://api.synthetic.new/openai/v1", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://synthetic.new" },
  // SiliconFlow publishes an OpenAI-compatible chat endpoint and a dynamic model catalog. Do not
  // freeze reasoning controls here: enable_thinking/thinking_budget support and limits vary by
  // model, so live metadata or an explicit user override must own those capabilities.
  // Evidence: https://docs.siliconflow.cn/en/api-reference/chat-completions/chat-completions
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://cloud.siliconflow.cn/account/ak",
    liveModels: true,
    note: "OpenAI-compatible live model catalog; reasoning controls vary by model.",
  },
  // Qwen Cloud: token plan is the preset default; GUI offers pay-as-you-go + custom via baseUrlChoices.
  // Formerly `qwen-portal` / portal.qwen.ai — that host is outdated.
  {
    id: "qwen-cloud",
    label: "Qwen Cloud",
    baseUrl: QWEN_CLOUD_TOKEN_PLAN_BASE_URL,
    adapter: "openai-chat",
    authKind: "key",
    allowBaseUrlOverride: true,
    baseUrlChoices: QWEN_CLOUD_BASE_URL_CHOICES,
    dashboardUrl: "https://docs.qwencloud.com",
    note: "Pick token plan, pay as you go, or a custom compatible-mode base URL",
  },
  {
    id: "tencent-coding-plan",
    label: "Tencent Cloud Coding Plan",
    baseUrl: "https://api.lkeap.cloud.tencent.com/coding/v3",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://console.cloud.tencent.com/tokenhub/codingplan",
    defaultModel: "tc-code-latest",
    models: TENCENT_CODING_PLAN_MODELS,
    liveModels: true,
    modelInputModalities: Object.fromEntries(TENCENT_CODING_PLAN_MODELS.map(id => [id, ["text"]])),
    noVisionModels: TENCENT_CODING_PLAN_MODELS,
    note: "Coding tools only. Tencent forbids general API automation, custom backends, and non-interactive batch use.",
  },
  {
    id: "volcengine",
    label: "Volcengine Ark",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    adapter: "openai-chat",
    authKind: "key",
    preserveCustomDestination: true,
    dashboardUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apikey",
    defaultModel: "doubao-seed-2-1-pro-260628",
    models: VOLCENGINE_ARK_MODELS,
    liveModels: false,
    modelReasoningEfforts: Object.fromEntries(
      VOLCENGINE_DOUBAO_THINKING_MODELS.map(id => [id, THINKING_TOGGLE_EFFORTS]),
    ),
    modelReasoningEffortMap: Object.fromEntries(
      VOLCENGINE_DOUBAO_THINKING_MODELS.map(id => [id, THINKING_TOGGLE_MAP]),
    ),
    thinkingToggleModels: VOLCENGINE_DOUBAO_THINKING_MODELS,
    preserveReasoningContentModels: [
      "deepseek-v4-flash-260425",
      "glm-5-2-260617",
      "glm-4-7-251222",
    ],
    noVisionModels: [
      "deepseek-v4-flash-260425",
      "deepseek-v3-2-251201",
      "glm-5-2-260617",
      "glm-4-7-251222",
    ],
    note: "Pay-as-you-go Ark API with a curated text/agent catalog. Calls on this endpoint do not consume Coding Plan or Agent Plan quota.",
  },
  {
    id: "volcengine-coding-plan",
    label: "Volcengine Ark Coding Plan",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
    responsesPath: "/responses",
    adapter: "openai-responses",
    authKind: "key",
    supportsServiceTier: false,
    preserveCustomDestination: true,
    // A row already saved on Chat keeps Chat. This is a `preserveCustomDestination` key entry,
    // so `providerMatchesRegistryTransport` refuses the adapter mismatch and the request path
    // returns the stored row untouched; the alias below still hands it this entry's metadata.
    // Deliberately no startup config migration: the Z.AI one (`zai-responses-migration.ts`) is
    // safe only because it rewrites rows the router already canonicalizes, and it gates on
    // `providerMatchesRegistryTransport` to guarantee that. A Chat row here is NOT canonicalized,
    // so migrating it would change a wire the operator is actually using, and a marker added
    // now cannot tell the old default apart from a deliberate pre-upgrade Chat choice.
    destinationAliases: [{ baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3", adapter: "openai-chat" }],
    // Validated Ark Coding Plan continuations reject replayed reasoning items.
    dropResponsesReasoningItems: true,
    dashboardUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/overview",
    defaultModel: "ark-code-latest",
    models: VOLCENGINE_CODING_PLAN_MODELS,
    liveModels: false,
    modelInputModalities: VOLCENGINE_PLAN_INPUT_MODALITIES,
    noVisionModels: VOLCENGINE_PLAN_TEXT_ONLY_MODELS,
    modelReasoningEfforts: Object.fromEntries(
      DEEPSEEK_V4_LEGACY_MODELS.map(id => [id, deepseekThinkingEffortsFor(id)]),
    ),
    modelReasoningEffortMap: Object.fromEntries(
      DEEPSEEK_V4_LEGACY_MODELS.map(id => [id, deepseekReasoningMapFor(id)]),
    ),
    preserveReasoningContentModels: DEEPSEEK_V4_LEGACY_MODELS,
    note: "Coding tools only. Volcengine restricts Coding Plan quota to supported AI coding tools and warns that using this key for general API calls may suspend the subscription or ban the account. Use the plan key issued by the Ark console.",
  },
  {
    id: "volcengine-agent-plan",
    label: "Volcengine Ark Agent Plan",
    baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
    responsesPath: "/responses",
    adapter: "openai-responses",
    authKind: "key",
    // Ark's plan route does not document `service_tier`; fail closed like DeepSeek.
    supportsServiceTier: false,
    preserveCustomDestination: true, destinationAliases: [{ baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3", adapter: "openai-chat" }],
    dashboardUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/overview",
    // Was `deepseek-v4-pro` until DeepSeek retired it; the plan roster's other DeepSeek
    // entry takes over so a fresh install still lands on a working default.
    defaultModel: "deepseek-v4-flash",
    models: VOLCENGINE_AGENT_PLAN_MODELS,
    liveModels: false,
    modelInputModalities: VOLCENGINE_PLAN_INPUT_MODALITIES,
    noVisionModels: VOLCENGINE_PLAN_TEXT_ONLY_MODELS,
    note: "Coding tools only. Agent Plan is a subscription endpoint over the native Responses API with a static fallback catalog; Ark plan quota is intended for supported AI coding and agent tools, so avoid using this key as a general-purpose API key.",
  },
  // 2026-07-10: docs unverified; model data frozen. Evidence: devlog/_plan/260710_provider_hardening/002_research_cn.md.
  { id: "qianfan", label: "Qianfan (Baidu)", baseUrl: "https://qianfan.baidubce.com/v2", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://console.bce.baidu.com/iam/#/iam/apikey/list" },
  // 2026-07-10: docs unverified; model data frozen. Evidence: devlog/_plan/260710_provider_hardening/002_research_cn.md.
  { id: "alibaba", label: "Alibaba Coding Plan", baseUrl: ALIBABA_CODING_INTL_BASE_URL, adapter: "openai-chat", authKind: "key", allowBaseUrlOverride: true, baseUrlChoices: ALIBABA_CODING_BASE_URL_CHOICES, dashboardUrl: "https://dashscope.console.aliyun.com/apiKey" },
  {
    id: "alibaba-token-plan",
    label: "Alibaba Token Plan (Beijing)",
    // Official Personal quick start (2026-10-23) still documents this host:
    // https://help.aliyun.com/en/model-studio/token-plan-personal-quick-start
    baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    adapter: "openai-chat",
    authKind: "key",
    dashboardUrl: "https://bailian.console.aliyun.com/cn-beijing?tab=plan",
    defaultModel: "qwen3.8-max",
    models: ALIBABA_TOKEN_PLAN_MODELS,
    liveModels: false,
    // Alibaba documents an OpenAI-compatible Responses API on this same /compatible-mode/v1 base
    // and ships an official Codex integration guide on wire_api = "responses" (#5097). The
    // gateway serves the same models over both wires, and qwen3.8-flash, qwen3.7-plus and
    // glm-5.3 carry live end-to-end evidence there (custom tools, reasoning replay, streaming,
    // multi-turn continuation).
    //
    // That evidence is now expressed as a modelWireDefaults pin scoped to Responses inbound
    // only: Codex clients ride the native wire with zero translation hops, while chat and
    // anthropic inbound keep the provider-wide chat wire and its measured prefix-cache
    // behavior. The pin was held back until the one open delta was closed with its own live
    // evidence: the Responses serializer replays reasoning content through the separate
    // preserveResponsesReasoningContent flag, which the Chat-side preserveReasoningContentModels
    // list does not cover. Measured 260922 on this gateway (#5188): a two-turn replay that
    // round-trips a reasoning item WITH its plaintext content array is accepted (HTTP 200) and
    // the model continues from it, so the flag is set beside the pins — the same pairing Z.AI
    // and DeepSeek use. qwen3.7-plus is the one pinned model in thinkingBudgetModels, and its
    // full low/medium/high/xhigh/max effort ladder is accepted as reasoning.effort strings on
    // this wire (measured same day), so the Responses path does not need the numeric
    // thinking_budget translation the Chat wire applies. The rest of the family stays a
    // documented per-model modelAdapters opt-in; modelAdapters always wins over the pin in
    // both directions.
    // tests/providers/alibaba-token-plan-responses-optin.test.ts holds the opt-in half and the
    // flag guard; tests/providers/alibaba-token-plan-wire-defaults.test.ts holds the pins.
    // The intl sibling stays unpinned until the same four-axis verification runs against its
    // gateway (its /responses route is registered, #5097).
    modelWireDefaults: {
      "qwen3.8-flash": { wire: "openai-responses", inbound: ["responses"] },
      "qwen3.7-plus": { wire: "openai-responses", inbound: ["responses"] },
      "glm-5.3": { wire: "openai-responses", inbound: ["responses"] },
    },
    note: "Token Plan Personal Edition · China (Beijing)",
    modelInputModalities: ALIBABA_TOKEN_PLAN_BEIJING_INPUT_MODALITIES,
    modelContextWindows: ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS,
    modelMaxOutputTokens: ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS,
    modelReasoningEfforts: {
      ...Object.fromEntries(ALIBABA_TOKEN_PLAN_QWEN_MODELS.map(id => [id, THINKING_BUDGET_EFFORTS])),
      ...Object.fromEntries(QWEN38_FAMILY.map(id => [id, QWEN38_REASONING_EFFORTS])),
      [QWEN4_MAX]: QWEN4_MAX_REASONING_EFFORTS,
      "glm-5.2": ZAI_GLM_52_REASONING_EFFORTS,
      "glm-5.3": ZAI_GLM_53_REASONING_EFFORTS,
      "deepseek-v4-pro": deepseekThinkingEffortsFor("deepseek-v4-pro"),
      "deepseek-v4-pro-0813": deepseekThinkingEffortsFor("deepseek-v4-pro-0813"),
      "deepseek-v4-flash-0731": deepseekThinkingEffortsFor("deepseek-v4-flash-0731"),
      "deepseek-v4.1-flash": deepseekThinkingEffortsFor("deepseek-v4.1-flash"),
      "deepseek-v4.1-flash-1017": deepseekThinkingEffortsFor("deepseek-v4.1-flash-1017"),
    },
    modelReasoningEffortMap: {
      "deepseek-v4-pro": deepseekReasoningMapFor("deepseek-v4-pro"),
      "deepseek-v4-pro-0813": deepseekReasoningMapFor("deepseek-v4-pro-0813"),
      "deepseek-v4-flash-0731": deepseekReasoningMapFor("deepseek-v4-flash-0731"),
      "deepseek-v4.1-flash": deepseekReasoningMapFor("deepseek-v4.1-flash"),
      "deepseek-v4.1-flash-1017": deepseekReasoningMapFor("deepseek-v4.1-flash-1017"),
    },
    // Probed 260915 on the plan gateway: json_object returns valid JSON, strict
    // json_schema is rejected 400 ("This response_format type is unavailable now")
    // in both thinking modes, so requests downgrade to json_object rather than
    // sending a schema the gateway refuses.
    noJsonSchemaModels: ["deepseek-v4.1-flash"],
    // 261020 strict schema rejected; json_object unverified. Omit rather than invent a fallback.
    noStructuredOutputModels: ["deepseek-v4.1-flash-1017"],
    modelDefaultReasoningEfforts: { ...Object.fromEntries(QWEN38_FAMILY.map(id => [id, "xhigh"])), [QWEN4_MAX]: "high", "deepseek-v4.1-flash-1017": "high" },
    directReasoningEffortModels: [...QWEN38_FAMILY, QWEN4_MAX],
    thinkingBudgetModels: ALIBABA_TOKEN_PLAN_QWEN_MODELS.filter(id => !QWEN38_FAMILY.includes(id)),
    preserveReasoningContentModels: [...ALIBABA_TOKEN_PLAN_PRESERVE_REASONING, QWEN4_MAX],
    // Responses replay uses this provider-level flag, not the Chat-path model list above;
    // measured live on this gateway (see the pin comment). The model list still covers a
    // caller who opts back into Chat.
    preserveResponsesReasoningContent: true,
    noVisionModels: ALIBABA_TOKEN_PLAN_NO_VISION,
    // The gateway accepts prompt_cache_key on every Token Plan chat model (probed 260902).
    promptCacheKey: true,
    // DashScope compatible-mode answers `400 developer is not one of ['system','assistant','user','tool','function']`
    // (#5664, #8864). The native /v1/chat/completions passthrough folds only on an explicit record.
    foldDeveloperRoleToSystem: true,
  },
  {
    id: "alibaba-token-plan-intl",
    label: "Alibaba Token Plan (International)",
    baseUrl: ALIBABA_INTL_TOKEN_PLAN_BASE_URL,
    adapter: "openai-chat",
    authKind: "key",
    allowBaseUrlOverride: true,
    baseUrlChoices: ALIBABA_INTL_BASE_URL_CHOICES,
    dashboardUrl: "https://modelstudio.console.alibabacloud.com/?tab=api#/api",
    defaultModel: "qwen3.7-max",
    models: ALIBABA_INTL_TOKEN_PLAN_MODELS,
    liveModels: false,
   note: "Token Plan Team Edition · Singapore (ap-southeast-1)",
    metadataModelIdNormalize: "case-insensitive",
   modelInputModalities: ALIBABA_INTL_TOKEN_PLAN_INPUT_MODALITIES,
    modelContextWindows: ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS,
    modelMaxOutputTokens: ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS,
    modelReasoningEfforts: {
      ...Object.fromEntries(ALIBABA_INTL_TOKEN_PLAN_QWEN_MODELS.map(id => [id, THINKING_BUDGET_EFFORTS])),
      ...Object.fromEntries(QWEN38_FAMILY.map(id => [id, QWEN38_REASONING_EFFORTS])),
      "glm-5.2": ZAI_GLM_52_REASONING_EFFORTS,
      "glm-5.3": ZAI_GLM_53_REASONING_EFFORTS,
      "deepseek-v4-pro": deepseekThinkingEffortsFor("deepseek-v4-pro"),
      "deepseek-v4-pro-0813": deepseekThinkingEffortsFor("deepseek-v4-pro-0813"),
      "deepseek-v4-flash-0731": deepseekThinkingEffortsFor("deepseek-v4-flash-0731"),
      "deepseek-v4.1-flash": deepseekThinkingEffortsFor("deepseek-v4.1-flash"),
      "deepseek-v4.1-flash-1017": deepseekThinkingEffortsFor("deepseek-v4.1-flash-1017"),
    },
    modelReasoningEffortMap: {
      "deepseek-v4-pro": deepseekReasoningMapFor("deepseek-v4-pro"),
      "deepseek-v4-pro-0813": deepseekReasoningMapFor("deepseek-v4-pro-0813"),
      "deepseek-v4-flash-0731": deepseekReasoningMapFor("deepseek-v4-flash-0731"),
      "deepseek-v4.1-flash": deepseekReasoningMapFor("deepseek-v4.1-flash"),
      "deepseek-v4.1-flash-1017": deepseekReasoningMapFor("deepseek-v4.1-flash-1017"),
    },
    // Same 260915 json_schema rejection probe as the Beijing entry.
    noJsonSchemaModels: ["deepseek-v4.1-flash"],
    // 261020 strict schema rejected; json_object unverified. Omit rather than invent a fallback.
    noStructuredOutputModels: ["deepseek-v4.1-flash-1017"],
    directReasoningEffortModels: QWEN38_FAMILY,
    thinkingBudgetModels: ALIBABA_INTL_TOKEN_PLAN_QWEN_MODELS.filter(id => !QWEN38_FAMILY.includes(id)),
    preserveReasoningContentModels: ALIBABA_TOKEN_PLAN_PRESERVE_REASONING,
    noVisionModels: ALIBABA_TOKEN_PLAN_NO_VISION,
    noReasoningModels: ["kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5", "glm-5.1", "glm-5", "MiniMax-M2.5"],
    modelDefaultReasoningEfforts: { ...Object.fromEntries(QWEN38_FAMILY.map(id => [id, "xhigh"])), "deepseek-v4.1-flash-1017": "high" },
    promptCacheKey: true,
    // DashScope compatible-mode answers `400 developer is not one of ['system','assistant','user','tool','function']`
    // (#5664, #8864). The native /v1/chat/completions passthrough folds only on an explicit record.
    foldDeveloperRoleToSystem: true,
  },
  {
    // SubQ (Subquadratic) Savant, https://api.subq.ai/v1. Contract checked 2026-12-20:
    // https://docs.subq.ai/using-the-api/models/ (subq-savant-1.4, alias subq-savant-latest,
    // 4M-token shared context, text+image input, reasoning low/high/max with high default,
    // minimal/medium/xhigh normalized to low/high/max, reasoning cannot be disabled),
    // https://docs.subq.ai/endpoints/chat-completions-api/ (temperature fixed at 1; other
    // temperature values return unsupported_value; top_p and penalties remain supported),
    // https://docs.subq.ai/endpoints/responses-api/ (native OpenAI-compatible stateful wire),
    // and https://docs.subq.ai/endpoints/models-api/ (Bearer-authenticated GET /v1/models).
    // Responses is the default wire; modelAdapters can still select Chat for a caller that wants
    // the stateless OpenAI-compatible route. Savant has no reasoning-summary or verbosity
    // controls, and reasoning_effort "none" is rejected upstream, so the wire map turns none into
    // low (the documented least-reasoning setting) and maps the OpenAI compatibility aliases.
    // Saved custom providers named subq keep their own destination. The env reference derived
    // from the id is ${SUBQ_API_KEY}.
    id: "subq",
    label: "SubQ (Subquadratic)",
    adapter: "openai-responses",
    baseUrl: "https://api.subq.ai/v1",
    authKind: "key",
    dashboardUrl: "https://console.subq.ai/api-keys",
    liveModels: true,
    preserveCustomDestination: true,
    defaultModel: "subq-savant-1.4",
    models: ["subq-savant-1.4", "subq-savant-latest"],
    modelContextWindows: {
      "subq-savant-1.4": 4_000_000,
      "subq-savant-latest": 4_000_000,
    },
    modelInputModalities: {
      "subq-savant-1.4": ["text", "image"],
      "subq-savant-latest": ["text", "image"],
    },
    modelReasoningEfforts: {
      "subq-savant-1.4": ["low", "high", "max"],
      "subq-savant-latest": ["low", "high", "max"],
    },
    modelDefaultReasoningEfforts: {
      "subq-savant-1.4": "high",
      "subq-savant-latest": "high",
    },
    modelReasoningEffortMap: {
      "subq-savant-1.4": { none: "low", minimal: "low", medium: "high", xhigh: "max" },
      "subq-savant-latest": { none: "low", minimal: "low", medium: "high", xhigh: "max" },
    },
    modelSupportsReasoningSummaries: {
      "subq-savant-1.4": false,
      "subq-savant-latest": false,
    },
    supportsVerbosity: false,
    modelSupportsVerbosity: {
      "subq-savant-1.4": false,
      "subq-savant-latest": false,
    },
    noTemperatureModels: ["subq-savant-1.4", "subq-savant-latest"],
    promptCacheKey: true,
    modelDiscovery: {
      path: "models",
      maxResponseBytes: 256 * 1024,
      maxModels: 64,
      // Snap is decision-only at POST /v1/systemone, not a chat/Responses model.
      filter: {
        noneOf: [{ path: ["id"], containsAny: ["subq-snap"], caseInsensitive: true }],
      },
    },
    note: "SubQ (Subquadratic) Savant long-context models at https://api.subq.ai/v1. Savant reads up to 4M tokens, accepts text and images, always reasons, and offers low/high/max effort (default high). Create a key at https://console.subq.ai/api-keys. Live discovery omits decision-only subq-snap models; Snap is served only at POST /v1/systemone.",
  },
  // NEEDS_HUMAN 2026-07-10: kept for config compatibility, but this is a dashboard URL,
  // no /models endpoint is documented, and tools are silently ignored upstream per docs.parallel.ai.
  // Evidence: devlog/_plan/260710_provider_hardening/003_research_aggregators.md.
  { id: "parallel", label: "Parallel", baseUrl: "https://platform.parallel.ai", adapter: "openai-chat", authKind: "key", dashboardUrl: "https://platform.parallel.ai" },
  ...PROVIDER_REGISTRY_GATEWAYS,
];
