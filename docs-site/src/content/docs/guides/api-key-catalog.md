---
title: API-key catalog
description: Built-in API-key provider presets, their base URLs, and provider-specific notes for key-based and subscription CLI providers.
---

This page holds section 3 of the [Providers](/guides/providers/) guide: the built-in API-key presets
and the provider-specific notes that go with them. Auth modes, account logins, and local providers
stay on that page.

For subscription account rotation, see [`reset-near-weighted`](/reference/configuration/providers/#reset-near-weighted) for the Codex and Anthropic OAuth pools. API-key pools use their own [key selection settings](/reference/configuration/providers/).

opencodex ships 133 built-in presets: 108 key-based, 19 OAuth, five local, and one default
ChatGPT-forward preset. The dashboard's **Add provider** picker opens a key provider's dashboard,
validates the key where the provider can check one, and stores it. Notable entries:

**[OpenDesign Router](https://go.open-design.ai/?utm_source=affiliate&utm_medium=creator&utm_campaign=affiliate_evergreen&utm_content=aff_091&ref=82ff13c263dc4eb5a2c393be795966e1) (affiliate)** provides subscription model access through a workspace
API key. To use it:

1. Choose a Go plan on the provider website, then create an API key in the workspace that has
   access to that plan. See the [official API setup guide](https://open-design.ai/help/cloud-api/).
2. In the opencodex dashboard, open **Add provider**, find **OpenDesign Router**, and enter that
   workspace key. The preset uses the `openai-chat` adapter and
   `https://amr-link.open-design.ai/v1`.
3. Load the models available to the key and select a discovered model, for example
   `deepseek-v4.1-flash` when included in your workspace. The routed model name is
   `opendesign-go/deepseek-v4.1-flash`; opencodex sends the bare model id upstream.
4. Connect your client using the [client support guide](/reference/client-support/) and send a short
   request to the selected model.

The catalog is fetched from `/models` with your workspace key; availability and usage limits
follow your plan. This preset uses Chat Completions through the existing adapter. It does not
sign in to an OpenDesign account or display subscription allowance windows.

OpenDesign publishes these monthly credit limits on its [pricing page](https://open-design.ai/pricing/)
and in its [billing guide](https://open-design.ai/help/billing/) (checked 2026-12-23). Credits are model
usage value in USD, and API calls and the OpenDesign app draw from the same workspace pool.

| Plan | All model credits per month | DeepSeek V4.1 Flash per month | DeepSeek V4.1 Flash per 7 days |
| --- | --- | --- | --- |
| Go | up to $220 | up to $140 | up to $30 |
| Go Plus | up to $310 | up to $190 | up to $40 |
| Go Pro | up to $780 | up to $425 | up to $90 |
| Go Max | up to $1,410 | up to $710 | up to $150 |

The DeepSeek V4.1 Flash columns are caps within the plan's Coding Plan credits, not extra credits. Go also
limits this model to $10 per 5 hours. Your remaining balance and reset time are shown only in the OpenDesign
Cloud console.

**ClinePass** uses a Cline API key with the [official subscription catalog](https://docs.cline.bot/getting-started/clinepass)
and [Chat Completions endpoint](https://docs.cline.bot/api/chat-completions), operated by Cline Bot Inc. under
[Cline's terms](https://cline.bot/tos). A routed id such as `cline-pass/cline-pass/kimi-k3` is
intentional: the first segment selects the opencodex provider, while `cline-pass/kimi-k3` is the
full model slug sent upstream. ClinePass quota is shared by the account across rolling 5-hour,
weekly, and monthly limits. A 2026-08-13 live probe verified that every static ClinePass model
accepts `low`, `medium`, `high`, `xhigh`, and `max` at the gateway input boundary. opencodex
preserves those requested tiers; any backend-specific normalization remains ClinePass's responsibility.

**Cline** is the same API key and endpoint on pay-as-you-go usage billing across 100+ models
(OpenRouter-style ids like `anthropic/claude-sonnet-4-6`). Cline's promotional free models are only
available in the Cline IDE/CLI, not through the API; `minimax/minimax-m2.5` is the documented API
free-experimentation model.

**OrcaRouter** ([sponsor](https://github.com/lidge-jun/opencodex/blob/dev/SPONSORS.md)) is an
OpenAI-compatible gateway at `https://api.orcarouter.ai/v1` with vendor-namespaced model ids
(`openai/gpt-5.5`, `anthropic/claude-opus-4.8`, `deepseek/deepseek-v4-flash`, ...) and an adaptive
router, `orcarouter/auto`, that grades each prompt and picks the model. Create a key in the
[OrcaRouter console](https://www.orcarouter.ai/console); the preset pins the row near the top of the
Add provider picker and marks it as a sponsor, and nothing else about routing or defaults changes.

**PackyCode** is an API
relay for Claude Code, Codex, Gemini and more. The preset targets their OpenAI-compatible Chat
Completions endpoint, `https://cf.api.fan/v1`, with live model discovery narrowed to what your
token group allows (`gpt-5.5` and `gpt-5.1-codex` are seeded). Register at
[packyapi.com](https://www.packyapi.com) and create a Codex-group token.

**Opper** is the EU-hosted AI gateway from Opper AI (Stockholm): one key (created at
[platform.opper.ai](https://platform.opper.ai)) and one OpenAI-compatible endpoint in front of 700+
models from 30+ providers. Bare model ids such as `claude-sonnet-4-6` or `gpt-5.5` are *pools*: Opper
picks the provider and region per request, so the seeded ids stay valid as routes come and go. A
`vendor/model` id (`anthropic/claude-sonnet-4-6`, `aws/claude-sonnet-4-6-eu`) pins one route instead.
The catalogue is discovered live from `/v3/compat/models` with your key; the public list, including
region-pinned EU routes, is at [opper.ai/models](https://opper.ai/models). Opper is also a
[models.dev](https://models.dev) provider (`opper`), which uses the same bare pool ids.

| Provider | Base URL |
| --- | --- |
| **OpenAI (API key)** | `https://api.openai.com/v1` |
| **Anthropic (API key)** | `https://api.anthropic.com` |
| OpenDesign Router | `https://amr-link.open-design.ai/v1` |
| **OpenRouter** | `https://openrouter.ai/api/v1` |
| **Cline** | `https://api.cline.bot/api/v1` |
| **ClinePass** | `https://api.cline.bot/api/v1` |
| **Ollama Cloud** | `https://ollama.com/v1` |
| Google Gemini · Google Vertex AI | `https://generativelanguage.googleapis.com` · `https://aiplatform.googleapis.com` |
| Azure OpenAI | `https://{resource}.openai.azure.com/openai` |
| Umans AI · Neuralwatt | `https://api.code.umans.ai` · `https://api.neuralwatt.com/v1` |
| Mistral | `https://api.mistral.ai/v1` |
| MiniMax · MiniMax (CN) | `https://api.minimax.io/v1` · `https://api.minimaxi.com/v1` |
| DeepSeek | `https://api.deepseek.com` |
| Cerebras | `https://api.cerebras.ai/v1` |
| Chutes | `https://llm.chutes.ai/v1` |
| DeepInfra | `https://api.deepinfra.com/v1/openai` |
| Hyperbolic | `https://api.hyperbolic.xyz/v1` |
| Nscale Serverless Inference | `https://inference.api.nscale.com/v1` |
| Vultr Serverless Inference | `https://api.vultrinference.com/v1` |
| Baseten Model APIs | `https://inference.baseten.co/v1` |
| Command Code | `https://api.commandcode.ai/provider/v1` |
| OrcaRouter | `https://api.orcarouter.ai/v1` |
| PackyCode | `https://cf.api.fan/v1` |
| Meta Model API | `https://api.meta.ai/v1` |
| Meta Muse Code (CLI credential) | `https://api.meta.ai/v1` |
| SambaNova Cloud | `https://api.sambanova.ai/v1` |
| Nebius Token Factory | `https://api.tokenfactory.nebius.com/v1` |
| Crusoe | `https://api.inference.crusoecloud.com/v1` |
| DigitalOcean Serverless Inference | `https://inference.do-ai.run/v1` |
| Scaleway Generative APIs | `https://api.scaleway.ai/v1` |
| Featherless AI | `https://api.featherless.ai/v1` |
| Novita AI | `https://api.novita.ai/openai/v1` |
| Telnyx | `https://api.telnyx.com/v2/ai/openai` |
| Together | `https://api.together.xyz/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| Moonshot (Kimi API) · Kimi (coding) | `https://api.moonshot.ai/v1` · `https://api.kimi.com/coding/v1` |
| Morph (Ultra plan) | `https://api.morphllm.com/v1` |
| SubQ (Subquadratic) | `https://api.subq.ai/v1` |
| Hugging Face | `https://router.huggingface.co/v1` |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` |
| Z.AI (GLM Coding) | `https://api.z.ai` — Responses at `/api/v1/responses` by default; Chat Completions at `/api/coding/paas/v4/chat/completions` per model through `modelAdapters` |
| Zhipu AI (BigModel) | `https://open.bigmodel.cn/api/paas/v4` |
| BigModel Coding Plan (Responses, static roster) | `https://open.bigmodel.cn/api/v1` |
| Qwen Cloud | Token plan (default): `https://token-plan.maas.qwencloudapi.com/compatible-mode/v1` · Pay as you go: `https://dashscope.aliyuncs.com/compatible-mode/v1` · or Custom |
| Tencent Cloud Coding Plan | `https://api.lkeap.cloud.tencent.com/coding/v3` |
| SiliconFlow | `https://api.siliconflow.cn/v1` |
| Volcengine Ark · Coding Plan · Agent Plan | `https://ark.cn-beijing.volces.com/api/v3` · `https://ark.cn-beijing.volces.com/api/coding/v3` · `https://ark.cn-beijing.volces.com/api/plan/v3` |
| Xiaomi MiMo | `https://api.xiaomimimo.com/anthropic` |
| Xiaomi MiMo (OpenAI Chat) | `https://api.xiaomimimo.com/v1` |
| Kilo | `https://api.kilo.ai/api/gateway` |
| Opper | `https://api.opper.ai/v3/compat` |
| TokenLab | `https://api.tokenlab.sh/v1` |
| Modelflare | `https://modelflare.dev/v1` |
| AI Stupid Level | `https://aistupidlevel.info/v1` |
| AI/ML API | `https://api.aimlapi.com/v1` |
| cheapaimodel | `https://api.cheapaimodel.ai/v1` |
| AbliteratedLLM | `https://api.abliteratedllm.dev/v1` |
| Atlara | `https://api.atlara.ai/v1` |
| ModAPI | `https://modapi.ai/v1` |
| Nodecode | `https://api.nodecode.ai/v1` |
| CometAPI | `https://api.cometapi.com/v1` |
| NodeHelix | `https://nodehelix.io/api/v1` |
| OpenLux | `https://api.openlux.ai/v1` |
| NotHoly | `https://api.notholy.com/v1` |
| AIGROW | `https://aigrow.gg/v1` |
| Hopscotch | `https://api.hopscotchlabs.ai/v1` |
| OpenGateway | `https://apis.opengateway.ai/v1` |
| GitLab Duo | `https://cloud.gitlab.com/ai/v1/proxy/openai/v1` |
| Cloudflare AI Gateway | `https://gateway.ai.cloudflare.com/v1/{account-id}/{gateway}/anthropic` |
| …and more | opencode zen, Vercel AI Gateway, Venice, NanoGPT, Synthetic, Qianfan, Alibaba, Parallel, ZenMux, LiteLLM |

**Neuralwatt Cloud** discovers models from Neuralwatt’s public `/v1/models` catalog and skips
non-chat decision models; an offline roster covers the chat models when discovery is unavailable.
On Chat Completions, OpenCodex replays prior reasoning for the reasoning models Neuralwatt documents,
including DeepSeek V4.1 Flash and its `nw-flash` tracking alias. Requests to Kimi K3.1 Pro omit
`temperature`, `top_p` and penalties, which Moonshot fixes for that model.
Usage cost estimates use the token list prices Neuralwatt publishes per model; Neuralwatt itself bills
subscriptions and pay-as-you-go by GPU energy, so the estimate is not the amount charged.

**Alibaba Token Plan** provides Beijing Personal Edition and International Team Edition
presets. Both regions offer both subscription tiers. The presets keep static chat-model
lists because upstream discovery also includes non-chat models. Existing selections and
explicit International endpoint overrides are preserved.

The Beijing preset also lists `qwen4-max`, Alibaba's newest flagship, which the Personal
Edition model list includes
([quick start](https://help.aliyun.com/en/model-studio/token-plan-personal-quick-start), checked
2026-11-26). It accepts text and image input, has a 1,000,000-token context and a 131,072-token
output ceiling, and takes `low`, `high` or `xhigh` reasoning (default `high`). The
International preset does not list it because the Team Edition overview does not.

Both presets include `deepseek-v4.1-flash-1017` with text/image input, text output,
1,000,000 context and `low`/`high`/`max` reasoning (default `high`). Its 393,216 output
budget follows the existing published-budget normalization, not a measured boundary;
the lab lists 384,000. Strict schemas reject and `json_object` is unverified for this
exact ID, so Chat requests omit `response_format`. This is best-effort text, not
guaranteed JSON. The bare model's verified JSON downgrade and existing Responses
pins are unchanged. Beijing also includes now-listed `deepseek-v4-pro-0813`;
International omits retired `deepseek-v3.2` and bare `deepseek-v4-flash` but retains
`deepseek-v4-flash-0731`. Both presets keep the hosts their official quick starts
document: Beijing `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` and
International `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`.
The Qwen Cloud preset uses the separate Token Plan host that Qwen Cloud documents above.
See the [1017 model card](https://www.qianwenai.com/models/deepseek-v4.1-flash-1017),
[Chat reference](https://docs.qwencloud.com/api-reference/chat/openai-chat) and
[Personal overview](https://help.aliyun.com/en/model-studio/token-plan-personal-overview).
**Morph (Ultra plan)** serves `https://api.morphllm.com/v1` and seeds only the Ultra-covered models, `morph-kimik31` (Kimi K3.1) and `morph-dsv41flash-1017` (DeepSeek V4.1 Flash, October 17 snapshot): every other Morph model bills per token, and `morph-dsv41flash-abliterated` is Ultra-covered only for accounts approved for privileged access.
Both publish a 1,048,576-token window, accept text and images, and support tools, streaming and reasoning; Kimi takes `none`..`max` and DeepSeek Flash `none`/`low`/`high`/`xhigh`/`max` with `medium` folded onto `high`.
Ultra removes the token meter but not the per-minute limits, so a `429` means retry after `Retry-After`. Create a key in the [Morph dashboard](https://www.morphllm.com/dashboard/api-keys), then run `ocx provider add morph`; live discovery stays off because `GET /v1/models` also lists per-token models the plan excludes.
**OpenGateway** is an OpenAI-compatible gateway operated by Sionic AI at
`https://apis.opengateway.ai/v1`. Its public catalog contains about 80 active models
(as verified on 2026-10-02); the preset automatically refreshes the live model list from
public `GET /v1/models` and keeps active Chat Completions models (plus the Responses-only `openai/o3-pro`, which is pinned to Responses). Sionic-served
`deepseek/deepseek-v4.1-flash-ultrafast` and `z-ai/glm-5.3-flash-ultrafast` are listed first.
Create a key in the [OpenGateway dashboard](https://opengateway.ai/api-keys), then run
`ocx provider add opengateway` or select **OpenGateway** in the dashboard. Chat requests
use the configured Bearer key; the public model list does not validate that key.
On the Responses wire OpenGateway rejects replayed native custom tool calls, so the preset
lowers Codex custom tools such as code-mode `exec` to function tools before sending them.
Tool-result content arrays are sent as text, with images preserved after the paired tool-result group. Unsupported result parts, including refusals and opaque content, are rejected explicitly with a client input error before sending.
Image detail `original` maps to `high`, which the gateway accepts; image bytes remain unchanged.
The native Responses route also checks text-only empty completions before exposing them as success.
Exhausted output budgets produce `incomplete` with `max_output_tokens`; the proxy does not increase
the requested budget. A replay-safe empty completion with budget remaining may retry once, within
the existing send limit. Explicit `emptyCompletionRetry: false` or `OCX_EMPTY_COMPLETION_RETRY=0`
disables that retry. Text, refusals, tool activity, and unknown stream events prevent replay and
retain the original stream, as does a response snapshot that already carries aggregate `output_text`
(an absent, `null` or empty `output_text` still allows the retry).
The protection does not change other providers or their retry defaults.
Replay requires explicit `store: false`, complete input, and client-executed tools only; a hosted
tool such as `web_search` prevents automatic replay even if no tool event was observed.

**TokenLab** ([sponsor](https://github.com/lidge-jun/opencodex/blob/dev/SPONSORS.md)) is an
OpenAI-compatible API gateway at [tokenlab.sh](https://tokenlab.sh/r/OPENCODEX),
operated by TOKENLAB AI INC.
Create a workspace [API key](https://tokenlab.sh/dashboard/api?tab=keys), then run
`ocx provider add tokenlab` or select **TokenLab** in the dashboard's **Add provider** picker.
TokenLab maintains a step-by-step [OpenCodex integration guide](https://tokenlab.sh/docs/en/integrations/opencodex)
([한국어](https://tokenlab.sh/docs/ko/integrations/opencodex)) covering setup and per-model routing.
The preset uses [Chat Completions](https://tokenlab.sh/docs/en/quickstart) and discovers models at
`GET /v1/models?category=chat`, keeping only entries that declare `tool-use` capability.
Image, video, audio, embedding and decision models are excluded from this chat preset.

Each model then uses the request format TokenLab declares for it
(`tokenlab.accepted_request_formats` on `GET /v1/models/{model}`):

| Models | Codex (Responses clients) | Chat clients | Claude Code (Anthropic clients) |
| --- | --- | --- | --- |
| `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `grok-4.7`, `deepseek-v4.1-flash`, `deepseek-v4-pro`, `kimi-k3`, `glm-5.3` | [Responses](https://tokenlab.sh/docs/en/api-reference/responses/create-response) | Chat Completions | Chat Completions |
| `claude-*` | [Messages](https://tokenlab.sh/docs/en/api-reference/messages/create-message) | Messages | Messages |
| Every other model, including `gemini-3.8-flash` | Chat Completions | Chat Completions | Chat Completions |

To keep a model on Chat Completions, add it to the provider's `modelAdapters`, for example
`"modelAdapters": { "gpt-6.1-sol": "openai-chat" }`. The Claude routing applies only while the
provider points at `https://api.tokenlab.sh/v1`. OpenCodex sends no delivery-policy header, so
your API key's own delivery policy decides how TokenLab serves each request.

The [model catalog](https://tokenlab.sh/docs/en/api-reference/models/list-models) is public without
a key, but a supplied key is validated and scopes results to its model permissions and delivery
policy. Use a valid key with a funded workspace for inference. `gpt-6.2-sol` is the seeded
default; choose another discovered model if your key does not allow it. The provider and model
prefixes remain separate: `tokenlab/gpt-5.6-terra` sends `gpt-5.6-terra` upstream.
TokenLab's [terms](https://tokenlab.sh/tos) and [privacy policy](https://tokenlab.sh/privacy-policy)
apply to requests sent to this service. The preset pins the row near the top of the Add provider
picker and marks it as a sponsor, and nothing else about routing or defaults changes.

**Modelflare** is an OpenAI-compatible relay at `https://modelflare.dev/v1`. Select **Modelflare**
in `ocx init` or the dashboard's **Add provider** picker, or run `ocx provider add modelflare`, and
give it your key directly or as the reference `${MODELFLARE_API_KEY}` so the key stays in your
environment. The preset uses Chat Completions. The following existing models
were verified with chat, streaming and tool calls: `glm-5.3-flash` (the default),
`claude-sonnet-5-5`, `gpt-6.1-sol` and `deepseek-v4-flash`.
`gpt-6.1-terra` is a preemptive seed mirroring Sol, and `claude-sonnet-5-6` one mirroring Sonnet 5.5;
neither has been inference-verified here.
You can add other Chat-compatible
Modelflare models as custom models. Image and video models use separate Modelflare endpoints and
do not work through this Chat preset. An ordinary Modelflare key is bound to one routing group and
can call only that group's models, so use a Smart key for the full seeded set, or pass
`--default-model` with a model your key's group serves.
`deepseek-v4.1-flash` is listed upstream but currently answers 503, so the preset leaves it out.
Upstream latency varies from a few seconds to about 30 seconds, with occasional transient 503s.

**AI Stupid Level** is a Smart Router at `https://aistupidlevel.info/v1`, operated by S.C. Studio
Platforms S.R.L. Create a router key at [aistupidlevel.info/router/keys](https://aistupidlevel.info/router/keys)
and add your own OpenAI, Anthropic, Google, DeepSeek, Kimi or GLM keys to the same account. Then select
**AI Stupid Level** in `ocx init` or the dashboard's **Add provider** picker, or run
`ocx provider add aistupidlevel`, and give it the router key directly or as the reference
`${AISTUPIDLEVEL_API_KEY}`. The router calls each model with your own provider key, so the provider
bills you directly and AI Stupid Level adds no markup ([terms](https://aistupidlevel.info/terms#router)).
The preset uses Chat Completions for every client, Claude Code included, and discovers models from the
authenticated `GET /v1/models`. Its seeded models are the
[routing modes](https://aistupidlevel.info/router/docs#strategies): `auto-coding` (the default) sends
each request to the model with the best measured score on AI Stupid Level's coding benchmark,
`auto-tooling` and `auto-reasoning` do the same for tool use and reasoning, and `auto-value-coding` or
`auto-fastest-quality` pick the best-value or fastest model within 5 points of the best. A real model id
from the live list, such as `aistupidlevel/claude-opus-5-5`, pins one model, and the `X-AISM-Model`
response header names the model that answered. Routing modes declare a 262,144-token window and 64,000
output tokens, which hold for any model the router picks. The router accepts text only, so for a
routing mode or pinned model at the preset destination the proxy hands images to the vision sidecar instead of sending them. Its Anthropic
Messages endpoint is a passthrough to Anthropic without routing, so the preset does not use it.

**AI/ML API**, operated by Boiler Labs FZ-LLC under its [Terms of Service](https://aimlapi.com/terms-and-conditions),
is an OpenAI-compatible gateway at `https://api.aimlapi.com/v1`. Create an [API key](https://aimlapi.com/app/keys),
then select **AI/ML API** in `ocx init` or the dashboard's **Add provider** picker, or run
`ocx provider add aimlapi`. Provide the key directly or as `${AIMLAPI_API_KEY}`.
The preset uses Chat Completions and preserves vendor-prefixed model IDs, such as
`openai/gpt-6.2-sol` (the default). Live discovery filters the public `GET /v1/models` catalog
to Chat Completions entries. The public catalog cannot validate API keys.
Requests to the preset destination carry the `X-AIMLAPI-Source` attribution header. It is removed
when the preset is configured with another origin.

**SubQ (Subquadratic)**, operated by Subquadratic Inc. under its [Terms](https://subq.ai/terms) and
[Privacy Policy](https://subq.ai/privacy-policy), is an OpenAI-compatible API at
`https://api.subq.ai/v1`. Create an [API key](https://console.subq.ai/api-keys), then select
**SubQ (Subquadratic)** in `ocx init` or the dashboard's **Add provider** picker, or run
`ocx provider add subq`. Provide the key directly or as `${SUBQ_API_KEY}`.
The preset uses the `openai-responses` adapter by default and seeds `subq-savant-1.4` and its
`subq-savant-latest` alias with a 4,000,000-token context window, text and image input, and
`low`, `high`, and `max` reasoning efforts (default `high`). Savant always reasons and fixes
`temperature` at `1`; the preset maps `none` and `minimal` to `low`, `medium` to `high`, and
`xhigh` and `ultra` to `max`, and never sends `reasoning_effort: "none"` (the Chat wire also omits
`temperature`; documented `top_p` and penalties remain forwarded). Live discovery reads
authenticated `GET /v1/models` and hides decision-only `subq-snap` rows, which are served only at
`POST /v1/systemone` and are not chat models. See the
[model reference](https://docs.subq.ai/using-the-api/models/),
[Responses API](https://docs.subq.ai/endpoints/responses-api/), and
[Chat Completions API](https://docs.subq.ai/endpoints/chat-completions-api/).

**cheapaimodel** is a pay-per-token API gateway for open-weight models (DeepSeek, GLM, Kimi) and
Grok, operated by LINKOVA PTE. LTD. Create an [API key](https://console.cheapaimodel.ai/keys) on a
prepaid USD balance, then select **cheapaimodel** in `ocx init` or the dashboard's **Add provider**
picker, or run `ocx provider add cheapaimodel`, and give it the key directly or as the reference
`${CHEAPAIMODEL_API_KEY}`. The preset uses [Chat Completions](https://cheapaimodel.ai/docs/api/create-chat-completion)
for every client and discovers models from the authenticated
[`GET /v1/models`](https://cheapaimodel.ai/docs/api/list-models), which answers 401 without a valid
key. The seeded models are `deepseek-v4-1-flash` (the default), `glm-5.3`, `glm-5.3-flash`, `kimi-k3`
and `grok-4.7`; `glm-5.3` is text only, so images for it go to the vision sidecar. `kimi-k3` accepts
only its own sampling values, so the preset does not forward `temperature` or `top_p` to it. The
preset sends every request through Chat Completions, the one interface every catalog model supports;
it does not use the gateway's Responses or Anthropic Messages endpoints. cheapaimodel's
[terms](https://cheapaimodel.ai/terms) and [privacy policy](https://cheapaimodel.ai/privacy) apply to
requests sent to this service.

**AbliteratedLLM** is a pay-per-token API for abliterated (refusal-removed) and stock open-weight
models, prepaid in USD by card or crypto. Create an [API key](https://abliteratedllm.dev/dashboard/keys),
then select **AbliteratedLLM** in `ocx init` or the dashboard's **Add provider** picker, or run
`ocx provider add abliteratedllm`, and give it the key directly or as the reference
`${ABLITERATEDLLM_API_KEY}`. The preset sends every client through [Chat Completions](https://abliteratedllm.dev/docs/chat-completions)
at `https://api.abliteratedllm.dev/v1`, not the service's stateless Responses or Anthropic Messages
endpoints, and uses a seeded model list: the public [`GET /v1/models`](https://abliteratedllm.dev/docs/models)
answers without a key and cannot validate one, so live discovery is off. `glm-5.3-flash-abliterated` is the default.
On 2026-11-15 `GET /v1/models` listed 15 models: `glm-5.3-flash-abliterated`, the only abliterated
model (marked `variant: "abliterated"`), and 14 with `provider_label: "Stock model"`, the vendors'
original weights. None was labelled "Official DeepSeek API", the privacy policy's label for requests
forwarded to DeepSeek's own API; the listed models, the DeepSeek ones included, run on Fireworks AI
with zero data retention. `glm-5.3` and `glm-5.3-fast` are text only, so images for them go to the
vision sidecar. `reasoning_effort` is sent as `low`, `medium` or `high`; higher levels are sent as
`high`. AbliteratedLLM's [terms](https://abliteratedllm.dev/terms) and
[privacy policy](https://abliteratedllm.dev/privacy) apply to requests sent to this service.

**Atlara** is a local-first, OpenAI-compatible API for open models, operated by Saara Inc., doing
business as Atlara: the [Atlara](https://atlara.ai) desktop app runs open models on your own computer,
and `https://api.atlara.ai/v1` serves them in the cloud. Create an API key at
[cloud.atlara.ai](https://cloud.atlara.ai), then select **Atlara** in `ocx init` or the dashboard's
**Add provider** picker, or run `ocx provider add atlara --api-key '${ATLARA_API_KEY}'` (single
quotes keep the shell from expanding it, so the config stores the reference, not the key). The preset sends every client through
[Chat Completions](https://cloud.atlara.ai/docs); `DeepSeek-V4.1-Flash` is the default. Live discovery
reads `GET /v1/models?type=chat` with the key (401 without a valid one) and lists the rows whose
`model_type` is `chat` and whose `supported_parameters` include `tools`; embedding, image and
transcription rows are excluded. Context windows and image input come from each row's
`context_length` and `architecture.input_modalities`.
Atlara's [terms](https://atlara.ai/terms) and [privacy policy](https://atlara.ai/privacy) apply to
requests sent to this service.

**ModAPI** is a pay-as-you-go API gateway with one key for OpenAI, Anthropic, Google, DeepSeek, GLM,
Kimi, Grok and other chat models, billed at a discount on each model's official rate. Create an
[API key](https://modapi.ai/keys), then select **ModAPI** in `ocx init` or the dashboard's **Add provider**
picker, or run `ocx provider add modapi`, and give it the key directly or as the reference
`${MODAPI_API_KEY}`. The preset sends every client through Chat Completions at `https://modapi.ai/v1`.
Live discovery reads the key-gated `GET /v1/models`, which answers 401 without a valid key, so it also
validates the key. Discovery keeps the rows whose `supported_endpoint_types` include `openai` and leaves
out image, video, speech, embedding and rerank models. `claude-sonnet-5-5` is the default.
The seeded `claude-opus-5-6` and `claude-sonnet-5-6` are preemptive: ModAPI did not list them on 2026-12-22. The preset
declares no context windows, input modalities or reasoning levels; set them in the provider editor
if you need them. See the [ModAPI docs](https://modapi.ai/docs/) and [pricing](https://modapi.ai/pricing).

**[Nodecode](https://nodecode.ai/abliterated)** is a pay-per-token API for Cyber v1
(`nodecode-cyber-v1`), an abliterated open-weight coding and security model operated by Foresight
Labs (based in the EU, Dutch KvK 97182214) with memory-only zero data retention. Create an
[API key](https://nodecode.ai/account/keys) (`sk-nc-` prefix), then select **Nodecode** in
`ocx init` or the dashboard's **Add provider** picker, or run `ocx provider add nodecode` and
supply the key directly or as `${NODECODE_API_KEY}`. The preset sends every client through Chat
Completions at `https://api.nodecode.ai/v1` (documented in the
[Cyber v1 docs](https://nodecode.ai/docs/cyber) and [OpenAPI spec](https://nodecode.ai/openapi.json)),
rather than the service's Responses or Anthropic Messages endpoints. `GET /v1/models` rejects an
invalid Bearer key with `401`, so key validation works during login; live discovery is off
(`liveModels: false`) because `/v1/models` also lists a classifier model (`nodecode-decide-v1`) and
an image model (`nodecode-image-v1`). `nodecode-cyber-v1` is seeded with a 1,048,576-token context
window, 131,072 max output tokens, text and image input, tool calling, and `reasoning_effort`
across `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Nodecode's
[terms](https://nodecode.ai/terms) and [privacy policy](https://nodecode.ai/privacy) apply to
requests sent to this service.

**[CometAPI](https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main)**
([sponsor](https://github.com/lidge-jun/opencodex/blob/dev/SPONSORS.md)) is a pay-as-you-go
multi-model API gateway with one key for 480+ models including GPT, Claude, Gemini, Grok and
DeepSeek. Create an API key via the
[CometAPI quickstart](https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main),
then select **CometAPI** in `ocx init` or the dashboard's **Add provider** picker, or run
`ocx provider add cometapi` and supply the key directly or as `${COMETAPI_API_KEY}`. The preset
targets `https://api.cometapi.com/v1` with `gpt-6.2-sol` as the default model. `GET /v1/models`
rejects missing or invalid keys with `401` for login validation, and live discovery keeps chat
models while filtering out image, video, speech, embedding and rerank entries. Verified GPT models
default to OpenAI Responses for Codex and tool-calling compatibility; other models route through
OpenAI Chat Completions, and explicit per-model `modelAdapters` entries still override the default.

On upgrade, a saved OpenAI API row on the canonical destination with the previous `gpt-5.5` default moves to `gpt-6.2-sol` when its saved model list includes the new default, and the old `gpt-5.6-terra` TokenLab default moves the same way. This happens once: if you later choose the old model again, it stays. OrcaRouter (API and OAuth), AI/ML API and BizRouter similarly upgrade their old defaults to `openai/gpt-6.2-sol` when that model is in the saved list; an untouched previous seed gains it automatically. BizRouter uses Responses for this model on its canonical destination and now preserves a custom destination instead of retargeting it to BizRouter. Other defaults and custom destinations are not migrated.

**[NodeHelix](https://nodehelix.io)** is a pay-as-you-go AI inference gateway operated by PT
Trifidia Cipta Korpora with prepaid IDR billing via QRIS and Virtual Account. Create an
[API key](https://nodehelix.io/dashboard/ai) (`nh_sk_` prefix), then select **NodeHelix** in
`ocx init` or the dashboard's **Add provider** picker, or run `ocx provider add nodehelix` and
supply the key directly or as `${NODEHELIX_API_KEY}`. The preset sends every client through Chat
Completions at `https://nodehelix.io/api/v1` (documented in the
[NodeHelix docs](https://nodehelix.io/docs), [OpenAPI spec](https://nodehelix.io/api/v1/openapi.json),
and [pricing feed](https://nodehelix.io/pricing.json)), rather than the service's Anthropic
Messages endpoint. `GET /api/v1/models` is public and answers `200` without validating a key, and
also lists image (`seedream-*`) and video (`seedance-*`) models, so live discovery is off
(`liveModels: false`) and key validation reports unknown (`apiKeyValidation: "unknown"`). The
preset seeds the 12 DeepSeek, GLM, and Seed chat models with `deepseek-v4.1-flash` as the default
and a 32,768-token output limit; `deepseek-v4-pro`, `glm-5.2`, and `deepseek-v4-flash` are text
only, so images for them go to the vision sidecar when one is enabled and available. NodeHelix's [terms](https://nodehelix.io/terms)
and [privacy policy](https://nodehelix.io/privacy) apply to requests sent to this service.

**[OpenLux](https://www.openlux.ai)** is a pay-as-you-go AI API gateway
operated by COGNIS AI PTE. LTD. (Singapore): one OpenAI-compatible key for Claude, GPT, Gemini,
DeepSeek, GLM, Qwen, Kimi and more. Create an
[API key](https://www.openlux.ai/console/token), then select **OpenLux** in
`ocx init` or the dashboard's **Add provider** picker, or run `ocx provider add openlux` and
supply the key directly or as `${OPENLUX_API_KEY}`. The preset sends every client through Chat
Completions at `https://api.openlux.ai/v1` (documented in the
[OpenLux API reference](https://doc.openlux.ai/en/reference/v1/chat/completions)).
`GET /v1/models` answers `401` without a valid key, so live discovery doubles as key validation;
the catalog also lists image, video, speech, embedding and rerank models, so discovery keeps only
rows served on Chat Completions (`supported_endpoint_types` contains `openai`) that carry the
tool-calling tag (`工具`). The preset seeds eight chat models with `deepseek-v4.1-flash` as the
default. OpenLux's [terms](https://www.openlux.ai/policies/terms) and
[privacy policy](https://www.openlux.ai/policies/privacy) apply to requests sent to this service.

**NotHoly** is a pay-per-token API for abliterated open-weight models, for reverse engineering,
pentest, bug bounty, red team and malware analysis work, prepaid in USD. Create an API key in the
[NotHoly console](https://notholy.com/console/api-keys), then select **NotHoly** in `ocx init` or the dashboard's
**Add provider** picker, or run `ocx provider add notholy`, and give it the key directly or as the
reference `${NOTHOLY_API_KEY}`. The preset sends every client through
[Chat Completions](https://docs.notholy.com/en/api/chat-completions) at `https://api.notholy.com/v1`
and uses a seeded model list: the public [`GET /v1/models`](https://docs.notholy.com/en/api/models)
answers without a key and cannot validate one, so live discovery is off. `notholy-vector` is the default.
`notholy-specter` is text only, so images for it go to the vision sidecar when one is enabled and available. `reasoning_effort` is sent
as `low`, `high` or `max`; the API runs any standard level at the nearest one the model lists
([Reasoning](https://docs.notholy.com/en/guides/reasoning)). NotHoly's
[terms](https://notholy.com/en/terms) apply to requests sent to this service.

**AIGROW** is a prepaid API gateway with one key for Claude, GPT, Gemini, Grok and other chat models,
operated by PeakCore LLC. Create an [API key](https://aigrow.gg/dashboard), then select **AIGROW** in
`ocx init` or the dashboard's **Add provider** picker, or run `ocx provider add aigrow`, and give it
the key directly or as the reference `${AIGROW_API_KEY}`. The preset sends every client through Chat
Completions at `https://aigrow.gg/v1`, because the service's Responses endpoint serves some GPT models
only and refuses hosted tools. Live discovery reads `GET /v1/models`, which rejects an invalid key
with `401`, and keeps the rows whose `architecture.output_modalities` include `text`; context windows
come from each row's `context_length`. `claude-sonnet-5.5` is the default. Claude models are sent
without a JSON `response_format`, and `claude-opus-5.6` and `claude-sonnet-5.6` also without
`temperature`, `top_p` and a forced `tool_choice`, which the service refuses for them. See the
[AIGROW guide](https://aigrow.gg/ai-api/guide); its [terms](https://aigrow.gg/terms) and
[privacy policy](https://aigrow.gg/privacy) apply to requests sent to this service.

**Hopscotch** is an OpenAI-compatible LLM router with 500+ models at provider rate-card prices.
Create an [API key](https://platform.hopscotchlabs.ai/keys), then select **Hopscotch** in `ocx init`
or the dashboard's **Add provider** picker, or run `ocx provider add hopscotch`, and give it the key
directly or as the reference `${HOPSCOTCH_API_KEY}`. The preset sends every client through Chat
Completions at `https://api.hopscotchlabs.ai/v1`. Model ids are pinned as `provider/model` (a bare
id is rejected), so a routed model reads `hopscotch/z-ai/glm-5.3`; `z-ai/glm-5.3` is the default.
Live discovery reads the key-gated `GET /v1/models`, which answers 401 without a valid key, so it
also validates the key. Discovery keeps the rows whose `uniblock.endpoint_families` include
`chat_completions`, so embedding, image, speech and video models stay out of the picker. To use
Hopscotch embeddings through [`POST /v1/embeddings`](/reference/proxy-formats/), list the embedding
ids in the provider's `embeddingModels`, for example
`"embeddingModels": ["cohere/embed-english-v3.0", "deepinfra/bge-m3"]` (both 1024 dimensions), and
request `hopscotch/cohere/embed-english-v3.0`. `cohere/embed-english-v3.0` takes up to 96 inputs per
request.
`z-ai/glm-5.3` takes `reasoning_effort` `low`, `high` or `max`, and `anthropic/claude-sonnet-5-5`
is sent without `temperature`. See the [Hopscotch docs](https://docs.hopscotchlabs.ai/integrations/overview).

The provider editor also accepts an optional `inputModalities` fallback: a nonempty array containing
`text`, `image`, `audio`, or `video`. Exact per-model declarations take precedence. Invalid values
are rejected on save; a malformed value in a hand-edited config loads as `["text"]` with a warning.
The preset's text-only fallback is applied at runtime, including when saved under another provider
name at the same URL and Chat adapter. It does not follow a custom URL or another adapter.

The MiniMax and MiniMax (CN) provider cards can also show Coding Plan quota when the configured
key has an active plan. The dashboard reads the plan's 5-hour window and, when present, weekly
window; these are display observations and do not change model routing.

Ollama Cloud provider cards read quota from `/api/balance` first, with `/api/usage` as a
fallback for older deployments. A parsed fallback report supersedes an earlier failure;
otherwise hard 4xx responses (except 404/408/429) clear the last good quota even if another
attempt fails, while transient failures keep it. An unreadable or oversized body stops
further attempts. Dollar credits show the included allowance only, excluding purchased credits,
so an exhausted allowance stops routing to Ollama Cloud only when no purchased credit remains.

`MiniMax-M3.1-Flash` (1M context, up to 524,288 output tokens) is the default model on both MiniMax
presets. MiniMax released it on 2026-10-19 and retired the `MiniMax-M3.1-Flash-Preview` id, so a
saved configuration that still names the preview is renamed to `MiniMax-M3.1-Flash` on the next
start. Thinking is always on: the effort picker offers `low` through `max` and defaults to `max`,
and there is no way to turn thinking off. MiniMax's `/models` endpoint does not list Flash, so
OpenCodex keeps it in the catalog from the preset. An install whose saved MiniMax model list is
still the previous default receives it on the next start; a list you edited is left as it is;
register it by hand with
`ocx models add minimax MiniMax-M3.1-Flash --context-window 1000000`.
The seed refresh applies only to official MiniMax endpoints; Custom URLs keep their model list.

**OpenCode Go** routes `gemini-4-argon-contributor` through its Gemini API, including
streaming and tool-result continuations. The existing `opencode-go` preset keeps its
historical URL pinning: saved custom URLs, including `https://opencode.ai/inference/go/v1`,
route through the canonical `https://opencode.ai/zen/go/v1` endpoint and inherit Go defaults.
Gemini then uses Go's native model endpoint with key authentication. A differently named
custom provider keeps its configured URL and does not receive this Gemini pin.
Codex model discovery on OpenCode Go reads the advertised input formats and
token limits. A model such as `minimax-m4` that lists raster image inputs can be
selected for native image input without a vision sidecar. A lower configured
context limit still applies.
Live discovery also exposes `opencode-go/deepseek-v4-pro` on the Chat Completions wire
with its published 1,000,000-token context window, native text-only input (covered by
the vision sidecar when enabled), `high`/`max` reasoning effort ladder (`low`, `medium`,
and `xhigh` requests map to `high`), reasoning summaries, `reasoning_content` replay on
tool-call continuations, and `json_schema` downgraded to `json_object`. Other unverified
third-party gateway `deepseek-v4-pro` routes remain excluded from the routed catalog.

Go selects protocols by exact model ID: GPT 6 Luna, GPT 5.6 Luna, Grok 4.6/4.7 and
Muse Spark Contributor use Responses; Claude Haiku 5.5, MiniMax M2.7/M3 and
Qwen3.7 Plus/3.8 Max/3.8 Flash use Anthropic Messages. Legacy MiniMax M2.5 and
Union Alpha also retain Messages. Models without a listed wire retain Chat.
New native pins apply to the pinned Go destination with key authentication.
Responses models still accept an explicit `modelAdapters` override.
When reading an older saved configuration, OpenCodex ignores obsolete Chat/Responses overrides for the newly pinned Gemini and Qwen models, along with their formerly valid Responses-only hosted-tool preferences. Other providers, accounts and routing remain available. Reads leave the file unchanged; a later explicit configuration edit saves the upgraded values. New overrides for these native models are still rejected.
Gemini uses `low`, `medium` and `high` thinking levels; higher requested efforts clamp to `high`.

OpenCode Go requires a stable session identifier for routing. OpenCodex sends
`claude-haiku-5-5`, like the MiniMax models, over the Anthropic Messages wire, matching
[OpenCode Go's endpoint table](https://opencode.ai/docs/go/#endpoints). OpenCodex derives
its Go session header from Codex thread/session headers, or from a client's
`x-opencode-session` header when Codex headers are absent. This applies to direct
Chat Completions requests and requests bridged to Responses. Even an `ocx_`-prefixed
inbound value is treated as client input and
hashed into Go affinity; the internal bridge carries the original value, so native
Chat, bridged Chat, and Responses derive the same result. Explicit provider-config
session headers are operator overrides and are sent unchanged. Clients must keep the
identifier stable within a conversation and distinct across conversations. A request
without any session identifier is not given an inferred cross-request identity; it is
instead sent under a session allocated for that request alone, isolated from every
other request (see the provider reference for how that value is carried).
For Claude Messages, configured OpenCode Go session headers remain authoritative.
Otherwise, valid explicit session or thread headers take precedence, and valid
conversation identity in `metadata.user_id` supplies the fallback. This fallback is
applied to the final Go destination, including random combo selections and fallback
attempts, rather than the preliminary route. Shared system-prompt cache keys do
not identify conversations, and Go-specific identity is not sent to non-Go targets.
Generated Pi provider configurations enable `compat.sendSessionAffinityHeaders`
so Pi sends its per-session identity to the proxy. Existing manually managed Pi
configurations can set this option on their `opencodex` provider as well.
Pi can omit session affinity when `cacheRetention` is `none`; enable cache retention
when a stable upstream session is required.

**MiMo tool-call echoes.** On OpenCode Go and other Chat Completions routes, a bare
`<tool_call>` block is hidden when it duplicates one structured call to the same tool
with the same effective input. This includes MiMo wrappers such as
`<tool_call_deadbeef>` with matching closing IDs, including echoes appended to ordinary prose.
Code examples remain visible. If the input differs or several calls could explain
the block, the markup remains visible. For `mimo-v2` and dotted MiMo V2 model IDs such as
`mimo-v2.6-pro`, if the gateway instead sends exactly one empty `{}` call for a declared
freeform tool and puts its input in a standalone bare or identified block, opencodex restores that
input to the call and hides the block. Hyphenated IDs such as `mimo-v2-pro` and
`mimo-v2-omni` are outside this recovery rule. Prose, quoted
examples, ordinary functions, and ambiguous responses remain unchanged. This also handles
MiMo's malformed `<parameter=` opener at the start of that standalone block.

**OpenCode Zen** (`opencode-zen`) uses `https://opencode.ai/zen/v1` with an API key from [opencode.ai/auth](https://opencode.ai/auth). Free-model traffic can hit short-window rate limits around 15–20 requests/minute (community-measured; OpenCode does not publish RPM). When a rate-limit 429 omits `Retry-After`, opencodex adds guidance and a synthetic `Retry-After`; valid upstream headers take precedence. Same-key retries remain opt-in via [`retryOn429`](/reference/configuration/).

Gemini models on `opencode-zen` use Google's native API automatically when the provider uses an API key, the default `googleMode` (`ai-studio`), and either `https://opencode.ai/zen/v1` or `https://opencode.ai/inference/v1`. Use the model IDs listed by Zen; OpenCodex preserves them, including Flash IDs without a `-tiered` suffix. Claude models on these API-key routes use Anthropic Messages automatically, regardless of `googleMode`. When loading saved configurations, OpenCodex ignores eligible older Gemini and Claude Chat/Responses overrides only for native models in the canonical keyed `opencode-zen` provider on these official Zen routes. It also ignores eligible Responses-only `image_generation` hosted-tool preferences; custom providers, non-key routes, and other preferences remain unchanged.

**`opencode-free` has been removed** because every model now returns `403 permission_denied` under OpenCode's upstream free-tier gate ([#7255](https://github.com/lidge-jun/opencodex/issues/7255)). Loading an existing configuration disables its entries and dependent model references in memory, warns once per process, and leaves the file unchanged on load. The next configuration save removes them from config.json. Before that save, the original file is automatically preserved as `config.json.pre-opencode-free-removal.bak` beside config.json, or a unique sibling if that name is occupied. An existing byte-identical, independent copy is reused only when its owner-only protection can be verified; otherwise a new protected copy is written beside it. Existing files are never overwritten. Overlapping first loads may leave multiple identical protected copies. The warning names this recovery copy. Restore it by copying it back over config.json, for example after downgrading. If the copy fails, the warning asks you to copy config.json immediately. If it was the default provider, the standard OpenAI OAuth route becomes the default. Use `opencode-go`, keyed `opencode-zen`, or another provider. [OpenCode Zen terms](https://opencode.ai/docs/zen/). Passive reads keep the in-memory projection without creating a copy or emitting the notice.

Healthy Claude Desktop assignments and defaults are preserved. Rules whose source-model allowlist becomes empty are disabled, along with native subagent sync when its injection model is removed. Later config saves keep removed references out of the file while preserving healthy concurrent edits.

Most use the `openai-chat` adapter with a bearer key; Anthropic-compatible presets such as
**Xiaomi MiMo** (`xiaomi`) use the `anthropic` adapter (`x-api-key`). Xiaomi also has an OpenAI Chat
preset, `xiaomi-mimo`, and a token-plan preset, `mimo`. All three default to MiMo V2.6 (`mimo-v2.6-pro`,
or `mimo-v2.6-flash` on `xiaomi-mimo`). Xiaomi retires `mimo-v2.5` and `mimo-v2.5-pro` on 2026-10-21
with no redirect, so switch a saved V2.5 default before then; opencodex does not rewrite it for you.

**Reasoning capabilities.** Model metadata describes three independent capabilities: `supportsReasoning`, `supportsThinkingToggle`, and `supportsReasoningEffort`. An omitted value is unknown; `false` is an explicit declaration. `defaultThinkingEnabled` records the default switch state, while `reasoningEfforts` lists actual strength choices. Per-model declarations live in the provider's `modelCapabilities` map; reasoning axes merge over registry defaults using case-insensitive model IDs, with operator values taking precedence. `/v1/models` exposes the corresponding `supports_reasoning`, `supports_thinking_toggle`, `supports_reasoning_effort`, and `default_thinking_enabled` fields under `capabilities`, without inventing an effort list for fixed-strength models.

**Bedrock Responses compatibility.** Some Responses endpoints reject `output.encrypted_content` in `include` or `search_content_types` in hosted web-search declarations. For a model that rejects either field, add its exact model entry to `modelCapabilities`:

```json
{
  "modelCapabilities": {
    "global.amazon.ergo-1.0": {
      "responsesOutputEncryptedContent": false,
      "responsesWebSearchContentTypes": false
    }
  }
}
```

These two settings match the model ID with exact spelling and case. Use `PATCH /api/providers?name=<provider>` to change either boolean; set one to `null` to clear just that override. A false value removes only its corresponding field from the final Responses request. Other search options and encrypted reasoning items stay intact. The catalog declares hosted search as `text` for the restricted native Responses model, while sidecar routes keep `text_and_image`; `supports_search_tool` remains enabled for deferred tool discovery.
For custom catalog rows, the exact model entry also sets the Codex `web_search_tool_type`, whether the row
stands alone or replaces a discovered provider model.

Trusted OpenAI API entries keep this restriction. A combo advertises text-only hosted search if any eligible member requires it.

Before downgrading, back up your configuration. Older versions may discard `responsesOutputEncryptedContent` and `responsesWebSearchContentTypes` when they save it.

Legacy configurations with an explicit empty effort list and no reasoning capability declarations retain `capabilities.supports_reasoning: false` in `/v1/models` discovery. An explicit `supportsReasoning: true` or `supportsThinkingToggle: true` still advertises thinking when the effort list is empty.

Public MiMo V2.6 is one instance: its three models support reasoning and an on/off switch, but no adjustable intensity; thinking defaults to enabled. The wire adapter sends `thinking.type: enabled/disabled`. OCX's Responses ingress also accepts `reasoning.enabled` independently of `reasoning.effort`. For clients that only offer effort enums, Codex catalogs and OpenCode/Kilo exports represent this switch as `none/high`; those values are client compatibility aliases, not MiMo strength levels. Client-owned labels may still say “High.” Fixed reasoning models without a switch get no fabricated control. Xiaomi's [deep-thinking guide](https://mimo.mi.com/docs/en-US/quick-start/usage-guide/other/deep-thinking) describes the public MiMo switch; free, token-plan, third-party routes and older MiMo models keep their existing declarations.

Volcengine Coding Plan and Agent Plan use their native Responses endpoints through `openai-responses`.
During validated Ark Coding Plan tool continuations, replaying the returned Responses `reasoning` item
answered `400 InvalidParameter`, so the Coding Plan preset drops replayed reasoning items before
forwarding continuation input; that is lossy, and `dropResponsesReasoningItems: false` turns it off.
An install that already saved the Coding Plan provider on `openai-chat` keeps that wire — nothing
rewrites a stored row — so switching is a deliberate edit: set `adapter` to `openai-responses` and
`responsesPath` to `/responses`, or delete and re-add the preset. Explicit per-model `openai-chat`
overrides remain available either way. The built-in DeepSeek preset also routes `deepseek-v4-flash` over its native Responses endpoint and
keeps upstream SSE streaming enabled. If that model finishes every output item but omits the final
Responses event, opencodex applies a five-second model-scoped grace repair; malformed or partial
streams close as incomplete rather than being reported as successful.
The first-party `deepseek-flash` model advertises native `text` and `image` input, so image requests
are sent directly to DeepSeek by default instead of through the vision sidecar. Explicit
`noVisionModels` or text-only declarations remain authoritative. First-party `deepseek-chat`,
`deepseek-reasoner`, and `deepseek-v4-flash` remain sidecar-backed by default. Zen routes are
unchanged and were not probed in this update.
The DeepSeek preset lists `deepseek-flash` (the default), `deepseek-v4-flash`, `deepseek-v4-pro`
and `deepseek-v4-flash-vision-exp`. DeepSeek discontinued `deepseek-chat` and `deepseek-reasoner`
on July 24, 2026, and its [API reference](https://api-docs.deepseek.com/api/create-chat-completion)
accepts only `deepseek-flash` and `deepseek-v4-pro` (checked 2026-11-26), so new installs no
longer list them. A saved model list keeps whatever it already holds.

> **Three Volcengine billing routes:** `volcengine` is the pay-as-you-go Ark API,
> `volcengine-coding-plan` consumes Coding Plan quota, and `volcengine-agent-plan` consumes Agent
> Plan quota. Use the key and endpoint issued for the same product; the ordinary `/api/v3` endpoint
> can incur pay-as-you-go charges even when a Plan subscription exists.
> The presets use curated static model catalogs because Ark's `/models` response also includes
> embedding, image, video, and 3D resources, the Coding gateway returns that same broad catalog,
> and the Agent Plan gateway has no `/models` resource. Pay-as-you-go defaults to
> `doubao-seed-2-1-pro-260628`; its curated catalog also includes current DeepSeek and GLM text
> models. Coding Plan defaults to `ark-code-latest`, while Agent Plan defaults to
> `deepseek-v4-flash`.

On the pay-as-you-go Ark route, Kimi K3.1 Pro (`kimi-k3-1-pro`, including dated versions)
replays tool-only assistant turns with an empty string. Its endpoint rejects the legacy
empty-text array with HTTP 400; other Ark models keep their existing continuation format.

**Volcengine Ark plan quota probes (opt-in).** Custom Ark Coding Plan (`/api/coding*`) and Agent
Plan (`/api/plan*`) provider URLs inherit their respective curated plan catalogs automatically.
Quota probing for those plan routes queries Volcengine's OpenAPI control plane
(`https://open.volcengineapi.com`, signed with Volcengine V4 HMAC-SHA256) and therefore requires a
Volcengine IAM AccessKey/SecretKey pair in the proxy environment — your Ark inference API key is
separate and is never sent to the control plane:

- Primary credential pair: `VOLCENGINE_ACCESS_KEY_ID` and `VOLCENGINE_SECRET_ACCESS_KEY`
- Fallback credential pair: `ARK_ACCESS_KEY_ID` and `ARK_SECRET_ACCESS_KEY`

The primary pair is evaluated as a unit: if either `VOLCENGINE_*` variable is non-empty, opencodex
uses that pair exclusively and will not mix it with `ARK_*` variables; only when both
`VOLCENGINE_*` variables are unset or blank does it read the `ARK_*` pair. When no complete
AccessKey/SecretKey pair is configured, quota reports unavailable rather than falling back to the
inference key. Endpoint selection stays strictly scoped to the configured base URL (`/api/plan*`
queries `GetAFPUsage`, `/api/coding*` queries `GetCodingPlanUsage`, with no cross-plan fallback).
Reported usage is display-only at the Volcengine account scope and does not drive inference key
selection.

> **Volcengine Plan usage restriction:** Volcengine documents Coding Plan and Agent Plan quota as
> valid only inside supported AI coding tools, and warns that using a plan key for general API
> calls may suspend the subscription or ban the account. Routing Codex or Claude Code through
> opencodex is the documented use; pointing other automation at a plan key is not. The
> pay-as-you-go `volcengine` route carries no such restriction.

**Chutes discovery.** The `chutes` preset uses Chutes' fixed shared OpenAI-compatible LLM gateway.
It reads the public `/v1/models` catalog, keeps only rows whose `supported_features` advertise
`tools`, preserves slash-containing model ids and safe live metadata, and caps discovery at 256 KiB
and 128 raw rows. Because that catalog is public, it cannot prove a supplied key is valid; chat
requests still use the configured Bearer key. User-deployed custom Chute hosts and Chutes' non-LLM
APIs remain custom-provider territory. Create a key from the [Chutes dashboard](https://chutes.ai/auth/start).

**DeepInfra discovery.** The key-based `deepinfra` OpenAI Chat Completions provider uses the
`openai-chat` adapter with a Bearer API key. Its registry-owned model-list URL keeps only rows tagged
`chat`, preserves slash-containing native model ids, and caps live discovery at 512 KiB and 512 raw
rows. Create keys in [DeepInfra's dashboard](https://deepinfra.com/dash/api_keys).

**Hyperbolic discovery.** The preset reads `/v1/models` with the configured bearer key, preserves
slash-containing native model ids, and caps live discovery at 256 KiB and 256 raw rows. It covers
serverless text and vision-language chat only; Hyperbolic's separate image, audio, and GPU endpoints
are out of scope. Create keys at [Hyperbolic](https://app.hyperbolic.ai).

**Nscale and Vultr discovery.** Both presets read the provider's authenticated `/v1/models` catalog,
preserve native ids, and cap discovery at 256 KiB and 256 raw rows. Nscale's catalog mixes chat,
image, and embedding models without a modality field, so the preset admits only
`meta-llama/Llama-3.1-8B-Instruct`, the model used by Nscale's official tool-calling API example.
Vultr currently documents tool calling only for `kimi-k2-instruct`, so its preset exposes only that
model. Other rows remain hidden until the provider publishes equivalent agent-tool evidence. Create
an Nscale service token in the [Nscale Console](https://console.nscale.com); copy Vultr's inference
key from the subscription overview in the [Vultr Console](https://my.vultr.com).

**Command Code discovery.** The preset reads Command Code's `/provider/v1/models` list from
the fixed Provider API host, preserves provider-native ids, and caps discovery at 256 KiB and 256 raw
rows. `ocx login command-code` supports OAuth via browser sign-in (with optional local CLI credential
import from `~/.commandcode/auth.json` for existing Command Code CLI users); the model catalog is
account-scoped and comes from the authenticated discovery endpoint after login. The Provider-API
preset (`commandcode`) sends the active configured key: most model ids use Chat Completions with a
Bearer header, while `claude-*` ids use Anthropic Messages with `x-api-key`, because Command Code
serves them only on `/provider/v1/messages`. A provider that reuses the `commandcode` name for a
different endpoint keeps its own wire. The OAuth preset (`command-code`) uses the stored account bearer for
authenticated discovery and streams generation from `/v1/generate` as NDJSON. MiMo tool-call
markup echoed by the gateway as text is removed when it duplicates a real call. On MiMo models, a
complete declared-tool call with no native counterpart is restored only after a clean finish;
interrupted or filtered turns leave the markup as text. Create Provider-API keys at
[Command Code Studio](https://commandcode.ai/studio/).

For a provider using the native `command-code` adapter, `projectContext: "on"` opts into
sending local project files in the `/v1/generate` `memory`, `taste`, and `skills` fields.
With `projectContext` unset or `"off"`, no project files (`AGENTS.md`, taste, or skills)
are read or sent; the existing `config` metadata payload is unchanged.
The roots are resolved from the **opencodex proxy process working directory**, not from a
caller's remote workspace. The loader reads `AGENTS.md`, `.commandcode/taste/taste.md`,
and `SKILL.md` files in immediate child directories of `.commandcode/skills`,
`.agents/skills`, and `.pi/skills` under that working directory. Enabling the option sends
the collected contents upstream to the configured Command Code endpoint. It is rejected
for other adapters. Asynchronous path checks keep reads inside the resolved working
directory, including when that directory is a filesystem root; only regular-file
content is read. Skill-directory symlinks resolving inside that directory are allowed;
those resolving outside are rejected. Every visited entry counts toward the scan budget; at
most 16 skills are selected. File bytes, total skill bytes, and loading time are bounded;
unreadable or missing files produce empty fields. Stable results are cached for 30 seconds;
timeouts and filesystem-admission refusals are not cached, so a later request can retry.

**OrcaRouter authentication and discovery.** Choose either `ocx login orcarouter-oauth` for
one-click browser authorization or `ocx login orcarouter` to paste an existing API key. The PKCE
flow starts a loopback listener first, sends a fresh S256 challenge and state to
`https://www.orcarouter.ai/auth`, exchanges the single-use code at
`https://www.orcarouter.ai/api/v1/auth/keys`, and stores the returned user-owned key in
`~/.opencodex/auth.json`. The manual-key preset continues to use the normal provider key store.
Both modes route to `https://api.orcarouter.ai/v1` and discover the public live catalog with
`capability=chat`; non-chat media/rerank rows are excluded, and reported input modalities control
whether Codex offers image attachments. Because the catalog itself is public, manual key setup
reports validation as unknown instead of accepting that response as proof that the key works.

During OrcaRouter browser sign-in (`ocx login orcarouter-oauth`), a successful key-exchange
response body must be valid UTF-8 JSON no larger than 64 KiB. The request's existing 30-second
budget covers both the response headers and the full body; oversized or malformed bodies are
rejected before the key is saved. These limits apply only to the login key exchange, not inference
request payloads. Scope validation is unchanged: an omitted `scope` is allowed, while an explicitly
invalid `scope` is rejected.

For a one-origin self-hosted deployment, set the shared origin before the first PKCE login; the saved
inference URL is derived from the same origin:

```bash
ORCAROUTER_BASE_URL=https://router.example ocx login orcarouter-oauth
```

For a split self-hosted deployment, set `ORCAROUTER_API_BASE_URL` and
`ORCAROUTER_AUTH_BASE_URL` separately.

The value must be an HTTPS origin (or HTTP loopback for local development) with no credentials,
query, or fragment. Before the first login to a loopback/private self-hosted endpoint, explicitly
allow that destination in your `~/.opencodex/config.json` provider row. For example, merge this
entry into the existing `providers` object for a local development server:

```json
{
  "orcarouter-oauth": {
    "adapter": "openai-chat",
    "baseUrl": "http://127.0.0.1:9999/v1",
    "authMode": "oauth",
    "allowPrivateNetwork": true
  }
}
```

Then run `ORCAROUTER_BASE_URL=http://127.0.0.1:9999 ocx login orcarouter-oauth`.
Login preserves this explicit consent; setting the URL alone never enables private-network access.
Without the opt-in, destination validation rejects inference and model discovery for that endpoint.
This requirement concerns the provider endpoint; the browser callback listener needs no such opt-in.
Re-run the login after a relay `401`; OrcaRouter keys are durable and do not have a refresh-token grant.

**Meta Model API (`meta-model`).** Muse Spark on Meta's own OpenAI-compatible endpoint,
served over `/v1/responses`. Create a key in
[the Meta developer console](https://dev.meta.ai/docs/authentication) — Meta calls this
variable `MODEL_API_KEY`, but opencodex derives the env var from the provider id, so
export it as **`META_MODEL_API_KEY`** (or paste it during `ocx init`). The account needs a
payment method before it will serve requests, and every call is metered per token. Four
models are seeded: `meta-model/muse-spark-1.3` and `meta-model/muse-spark-1.3-contributor` with
the vendor's `minimal`/`low`/`medium`/`high`/`xhigh` ladder; `meta-model/muse-ember-1.1` with
a 1M context window, 524,288-token output cap, `minimal` through `max` and `max` as its default;
and `meta-model/muse-wonder-1.0` (Muse Wonder, preview) with `minimal` through `max`.
Muse Wonder is Standard mode only on the Model API: it has no Contributor tier and costs
$4 per 1M input and $20 per 1M output tokens. Muse Wonder Full is available only inside Muse
Code subscriptions, so it is not seeded.
On startup, an untouched saved Spark model list gains Muse Ember and Muse Wonder when `meta-model` uses
`https://api.meta.ai/v1` or has no saved endpoint override. Custom gateway destinations and
hand-edited model lists stay unchanged. Existing per-model context-window overrides and output
limits are preserved; Wonder's context window is filled only into an existing window map.
Discovery stays off until an authenticated roster is verified, because Meta serves image and
voice models on the same host.

Two things worth knowing before you pick it. **A Muse Code subscription does not apply
here:** Meta scopes that credential to the Muse Code CLI and bills any other key
pay-as-you-go. And the Contributor tier is cheap because Meta trains on your prompts —
roughly 93% off input, 96% off output, and 99% off cached input — so keep confidential
material off it. Muse Spark is also reachable through resellers, with a narrower roster:
`command-code` carries both tiers, while `opencode-go` serves only
`muse-spark-1.3-contributor`.

**Meta Muse Code (`meta-muse`).** A plain macOS login first tries the API key already
stored by `muse login`. With no local credential, or on another platform, it starts the
browser device-approval flow. Add-account and reauthentication skip local import to avoid
reusing the account being replaced. The login flow never launches the Muse CLI. If device login
fails without cancellation, an available manual-input surface can accept a pasted key;
that key faces the same format and Model API validation as an imported key. On macOS,
approve the Keychain prompt on the proxy host within 120 seconds. Import refusals
show the failure reason and offer an existing-key paste field without starting another
login. Add account on an already configured provider bypasses local import. See
[Platform support](/reference/platform-support/) for the full per-platform picture.

An explicit unified quota refresh can run the local `muse` CLI to list models and read usage without
sending a prompt. Its quota appears under **Muse CLI**, even without a stored OAuth account.
Clearing an OAuth account’s cooldown lets routing try it again until a new limit is reported.

Starting any Meta Muse login through the management API requires a dashboard session,
including add-account and reauthentication. A raw admin token or forged GUI headers receive
`403 oauth_consent_required` before a credential is read or a grant starts. This gate uses
the server-resolved session principal, not a separately recorded warning-checkbox receipt.
Direct `ocx login meta-muse` and other OAuth providers keep their existing login policies.
The management OAuth provider list therefore omits Meta Muse for raw-admin-token dashboards;
open a session-authenticated dashboard to use that login flow. This changes discovery only,
not the admission checks on login start or manual continuation.

All four seeded `meta-muse` models (Muse Spark 1.3, its Contributor tier, Muse Ember 1.1 and Muse Wonder)
expose `minimal`/`low`/`medium`/`high`/`xhigh`/`max` to
routed clients, including Grok's effort picker. Requests use
`User-Agent: muse-build/1.3.0 (opencodex compatibility)` so Meta accepts the Muse Code
effort contract. An explicit provider User-Agent overrides this default and may cause
`max` to be rejected. On `meta-model`, Muse Ember and Muse Wonder accept `max`; its Spark rows and
OpenCode Go keep the `xhigh` ceiling. Advertising `max` is the model's contract and does not
prove your Muse Code plan covers Muse Wonder.

**Read this before enabling it.** Meta scopes that credential to the Muse Code CLI, so
using it here is an *unsupported* path. Meta does not authorize subscription coverage
outside its own client, how these calls settle is not observable from the API, and you
should treat every call as billable against your account. Meta can also refuse the request
outright with HTTP 403 and *"This API key is billed to a Muse Code subscription. Muse Code
subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a
pay-as-you-go API key for other clients."* OpenCodex reports that as a
plan restriction on a valid credential, not a rejected or expired one, because no re-login
can lift it: a Muse Code subscription key cannot serve any request outside the Muse Code
client, and a pay-as-you-go Meta API key with the `meta-model` provider is the supported
path. The key, imported or pasted, is copied into
OpenCodex's auth store (`~/.opencodex/auth.json`, mode 0600) like every other OAuth
credential. The dashboard shows a Terms-of-Service warning before the first login and
before any reauthentication — the same treatment Anthropic and Google Antigravity get.

Meta reports subscription window usage inside streaming responses, and OpenCodex reads it
from there. The account row shows the last observed 5-hour and weekly windows with how old
that reading is — Meta publishes no endpoint to query them on demand, so a value is only
refreshed by another streaming turn through this provider, and a turn that goes through
request translation rather than passthrough reports none. An account that has not yet
served a streaming turn simply shows no quota, which is not an error. Rate limits apply
per team, not per key.

When the current Muse account's latest-started retained request explicitly reports subscription exhaustion
with a future reset time, the dashboard quota strip can show that observed limit even if
Meta omitted the normal usage frame. The Muse chip includes a reset countdown. This reads
local request-log evidence and never sends a model request. It does not classify an unnamed
window as five-hour or weekly, and a newer successful request or an elapsed reset removes
this fallback. The fallback selects by request start time across the server-bounded matching
log history, so an older request that finishes later cannot hide a newer success.

For a supported setup, use `meta-model` above with your own key.

**Command Code quota.** The dashboard and `ocx account refresh` probe Command Code's
`/v1/billing/credits` windows (5-hour and weekly) on the canonical
`https://api.commandcode.ai` host. The OAuth preset (`command-code`) uses the stored
account bearer; the Provider-API key preset (`commandcode`) uses the active configured
key. A user-edited lookalike base URL is never probed. Remaining monthly, purchased, and
free credits are shown as a USD window when Command Code also reports period spend.

**SambaNova Cloud discovery.** The preset reads SambaNova Cloud's public `/v1/models` list from the fixed API
host, preserves provider-native ids, and caps discovery at 128 KiB and 128 raw rows. Because the
catalog is unauthenticated, the CLI login flow reports the key as unverifiable instead of treating
the public response as proof. Chat requests still use the configured Bearer key and disable parallel
function calls, which SambaNova does not yet support. Private SambaStudio deployment endpoints are
out of scope. Create keys in
[SambaNova Cloud](https://cloud.sambanova.ai/apis).

**Nebius Token Factory discovery.** The preset requests the authenticated verbose model catalog and
keeps only rows whose architecture produces text, excluding embedding and image-generation models.
It preserves slash-containing native ids plus reported context and input-modality metadata, and caps
discovery at 512 KiB and 512 raw rows. Dedicated deployment hosts are out of scope. Create keys in
[Nebius Token Factory](https://tokenfactory.nebius.com).

**Crusoe discovery.** The key-based preset uses the `openai-chat` adapter and sends its Bearer key
only to Crusoe's fixed Serverless Inference host. `/v1/models` rejects unauthenticated requests with
401, so a successful list response counts as key validation. Discovery preserves slash-delimited
native ids such as `zai-org/GLM-5.3` and `moonshotai/Kimi-K2.6` exactly as Crusoe returns them and is
capped at 256 KiB and 256 raw rows. Rows are kept only when they report `is_public: true` and a text or multimodal `architecture.modality`, which excludes account-private deployments and any embedding or media rows. Reasoning models return their thinking in the Chat Completions
`reasoning` field, which the adapter reads. Only `openai/gpt-oss-120b` accepts a `reasoning_effort`
ladder (`low`, `medium`, `high`); the other reasoning models treat the field as an on/off toggle, so
the preset declares no provider-wide effort ladder and no provider-wide parallel tool calls. Rate
limits apply per project and per model (429 when exceeded, 503 while a shared deployment scales), and
new accounts start with $5 of free credits. Create a key in the
[Crusoe Cloud console](https://console.crusoecloud.com) under Intelligence Foundry, Inference.

**DigitalOcean discovery.** The preset uses a model access key against the fixed shared Serverless
Inference host and intersects the authenticated `/v1/models` response with DigitalOcean's
docs-backed Chat Completions allowlist. Unknown, Responses-only, embedding, and media-generation
ids fail closed. Discovery is capped at 256 KiB and 256 raw rows; agent-specific and dedicated
hosts are out of scope. Create a key in the [DigitalOcean Control Panel](https://cloud.digitalocean.com/model-studio/manage-keys).

**Scaleway discovery.** The preset intersects the authenticated model list with Scaleway's
documented Serverless Chat Completions allowlist. Unknown, Responses-only, embedding,
transcription, and other media-model ids fail closed; discovery is capped at 128 KiB and 128 raw
rows. It uses the default Project's shared endpoint; project-qualified URLs and dedicated
deployments require a custom provider. Create an API key in the
[Scaleway console](https://console.scaleway.com/generative-api).

**Featherless discovery.** The preset authenticates against the fixed OpenAI-compatible host and
requests only the first 100 popular models filtered upstream to chat and the current plan. Registry
rules then fail closed unless each row independently reports plan availability, no Hugging Face
gate, and `features.tool_use: true`. Discovery is capped at 128 KiB and 100 raw rows, so the service's
tens-of-thousands-model catalog is never downloaded or cached in full. Because `/v1/models` is documented as callable with or without authentication, it cannot prove a supplied key is valid; chat requests still use the configured Bearer key. Featherless terms reserve
individual plans for interactive/prototyping use; arbitrary applications require a Scale plan.
Create a key in the [Featherless dashboard](https://featherless.ai/account/api-keys).

**Novita discovery.** The key-based preset uses the `openai-chat` adapter and sends its Bearer key
only to Novita's fixed OpenAI-compatible host. Its public model list is filtered to rows that report
both `model_type: chat` and the `chat/completions` endpoint, with discovery capped at 512 KiB and 256
raw rows. Model ids must be preserved exactly as Novita returns them, including slash-delimited ids,
and must not be normalized or rewritten before routing. Because the catalog is public, login reports
the key as unverifiable instead of treating a successful list response as proof. Model capabilities
vary, so the preset does not advertise provider-wide parallel tool calls or OpenAI `reasoning_effort`.
Create a key in [Novita's key manager](https://novita.ai/settings/key-management).

**Telnyx discovery.** The key-based preset uses the `openai-chat` adapter against
`https://api.telnyx.com/v2/ai/openai`. Discovery reads `/models` and keeps only rows that report
`owned_by: Telnyx` and a text generation task, so proxied third-party models, fine-tunes, speech and
embedding rows are left out. `google/gemma-4-31B-it` is also left out because it rejects the default
service tier. The preset sends the `developer` role as `system`, and limits the effort ladder for the
models that reject some levels. Create a key in the
[Mission Control Portal](https://portal.telnyx.com/#/app/api-keys).

> **Baseten scope:** The preset covers Baseten's shared [Model APIs](https://docs.baseten.co/inference/model-apis/overview)
> only. Use a personal [API key](https://docs.baseten.co/organization/api-keys) for local use, or a team key
> with **Call Model APIs** access for shared/production use. Dedicated Truss `predict` endpoints use different
> hosts and schemas and are not routed by this preset.
> Live discovery for this preset is capped at a 1 MiB response and 256 raw model rows.

## WorkBuddy AI subscription

`workbuddy-ai` connects your international WorkBuddy AI subscription as a model provider.
Choose **WorkBuddy AI** in Providers and log in, or run:

```bash
ocx login workbuddy-ai
```

Complete the browser sign-in; OpenCodex polls for authorization for up to five minutes.
Tokens are stored in OpenCodex and refreshed on demand. Adding accounts uses the existing
OAuth account list; team identity stays attached to its own token. No WorkBuddy desktop
installation or credential-file import is required.

Models and capabilities come from your account's live product catalog. Select a
`workbuddy-ai/<model-id>` model after login; `workbuddy-ai/default-model` is the fallback
selector when discovery is unavailable. Streaming, tool calls and buffered responses use
WorkBuddy's Chat endpoint. The Overview and Accounts tabs show remaining credits, used/total credits, base and gift
balances, and the next expiring non-daily credits when available. Refresh reads the signed-in
account's billing summary; an unavailable read is not a zero balance. These credits are
informational and do not disable free models when paid credits run out.
When the reported total is positive, the header quota summary shows the unavailable percentage,
including frozen credits, rounded to the nearest whole percent. It gives no exhaustion warning:
free models may still work. An individual
credit expiry is not shown as a reset of the entire balance.

This uses an unofficial subscription protocol based on
[Magpie's WorkBuddy plugin](https://github.com/magpie-community/plugins/tree/e7f65641df820dfd715c0d2241f99f2092e4efb1/packages/workbuddy).
Upstream client-channel or account restrictions are returned to the caller. OpenCodex does
not rewrite agent identity prompts to bypass them. Availability depends on your account,
region, model entitlement and WorkBuddy's current API. This is separate from the CodeBuddy
CLI API-key providers and does not connect the WorkBuddy desktop client to OpenCodex.

## Official CodeBuddy Code CLI (Global & CN)

OpenCodex provides official adapter support for Tencent Cloud's CodeBuddy Code CLI via the `codebuddy` (Global) and `codebuddy-cn` (China) presets.

```json
{
  "providers": {
    "codebuddy": {
      "adapter": "codebuddy",
      "baseUrl": "https://www.codebuddy.ai",
      "apiKey": "${CODEBUDDY_API_KEY}"
    },
    "codebuddy-cn": {
      "adapter": "codebuddy",
      "baseUrl": "https://www.codebuddy.cn",
      "apiKey": "${CODEBUDDY_CN_API_KEY}"
    }
  }
}
```

- **Prerequisites:** Install the official CodeBuddy CLI globally:
  ```bash
  npm install -g @tencent-ai/codebuddy-code
  ```
- **Authentication:** Obtain your official API key from the vendor console:
  - Global: [CodeBuddy Global API Keys](https://www.codebuddy.ai/profile/keys)
  - CN: [CodeBuddy CN API Keys](https://copilot.tencent.com/profile/keys)
- **Region Isolation:** `codebuddy` and `codebuddy-cn` use separate canonical endpoints (`https://www.codebuddy.ai` and `https://www.codebuddy.cn`) and isolated child environments (`CODEBUDDY_INTERNET_ENVIRONMENT=public` vs `internal`). Credentials are strictly region-scoped and never exchanged across environments. Overriding the canonical base URL fails closed.
- **Model Discovery:** the proxy requests the CodeBuddy product configuration (`GET {baseUrl}/v3/config`) with the configured key as the `X-API-Key` header, and the roster in that answer is the authoritative roster of discovered models: it is the key's own account configuration, so it is proven to belong to the key — a different or wrong key answers the anonymous envelope with no roster instead of another account's models. The authenticated roster is the same list the CLI prints for `--model` (the "Currently supported" line of a signed-in CLI), can differ from the static manifest bundled with the CLI, and the vendor default selectors (`default` for CN, `default-model` for Global) never appear in it but remain callable: the catalog retains them during live discovery and on every fallback path. On start/sync the proxy binds the cached roster to an irreversible fingerprint of the configured key, so a key switch never observes a roster cached for the previous key, and degrades to the stale provider/key-fingerprint-scoped cache, then to the static seed in `data/providers/registry.v1.json`, when the key does not authenticate or the request fails. Discovery failure logs contain only a category and HTTP status, without the gateway's message or a raw transport exception.
  The credentialed discovery request does not follow redirects; a 3xx response degrades the roster without forwarding the key to another origin.
- **Tool Ownership and the Tool Bridge:** The CLI is always spawned with `--tools ""` and `--strict-mcp-config`, so it has no built-in or user-configured tools of its own. When a request carries a Codex tool catalog, the provider arms a capture-only MCP bridge: the validated catalog and MCP config are written to a private temp dir, the CLI is launched with `--mcp-config` and an exact `--allowedTools` list, and the `system/init` frame must report exactly that bridge server as connected or the turn fails closed. The bridge advertises the Codex tools and captures proposed calls but never executes anything: a completed tool-call batch is returned as `function_call` items (names mapped back to the request's wire names, at most 16 calls per assistant message), the process tree is terminated at `message_stop`, and the external Codex client alone performs approval, sandboxing, and execution. Parallel tool-use blocks are buffered and returned as complete calls even when their fragments interleave or CodeBuddy reuses a content-block index. A block left open at turn end, a same-index replacement before complete JSON arguments, or an argument fragment that cannot be attributed to an open block fails the turn instead of forwarding a partial or empty call. Tool results come back as the next request's input, and the conversation continues. Requests without tools keep the plain text-and-reasoning shape. If the CLI writes an unquoted `calls` control line followed by a named invoke control line into text or reasoning, in either DSML (`<｜｜DSML｜｜ calls>` / `<｜｜DSML｜｜ invoke name="…">`) or DeepSeek's native markup (`<｜tool▁calls｜>` / `<｜tool▁invoke name="…">`), OpenCodex refuses the turn instead of forwarding the scaffold or interpreting it as an executable call. Printed markup never reaches the tool bridge. Only markers that start at column zero outside a fenced code block match, so an example of either grammar stays ordinary answer text when it is written inline, quoted, indented, or placed in a fenced code block (the fence itself may be indented up to three spaces). An unindented, unfenced example of the two lines is refused even when prose introduces it.
- **Tool Choice Enforcement:** When a request specifies `tool_choice: "required"` or selects a specific named tool, the bridge expects a tool call from the model. If the CLI completes the turn with plain text instead of capturing a tool call, OpenCodex fails closed with a 502 `tool_call_required` error rather than returning an invalid text completion.
- **Governance Status:** Whether routing this vendor automation surface behind a proxy for a third-party agent satisfies CodeBuddy's acceptable-use terms is an open question flagged for maintainer security review (see the governance note in the provider registry entry). Treat this provider as pending that review, and keep the tool bridge's ownership boundary in mind: the nested CLI advertises tools but never executes them, and approval, sandboxing, and execution remain with the external Codex client.
- **Entitlements and Billing:** The provider uses the same vendor-documented CodeBuddy account/CLI authentication surface. Availability and billing of free, promotional, trial, or subscription credits remain determined by the user's CodeBuddy account entitlement.

## Official Qoder CLI (Global & CN)

OpenCodex provides official adapter support for Qoder through the `qoder` (Global) and `qoder-cn` (China) presets. Both use a user-supplied Personal Access Token and the vendor's headless CLI; OpenCodex never reads Qoder Desktop sessions, browser cookies, refresh tokens, or private console APIs.

```json
{
  "providers": {
    "qoder": {
      "adapter": "qoder",
      "baseUrl": "https://qoder.com",
      "apiKey": "${QODER_PERSONAL_ACCESS_TOKEN}"
    },
    "qoder-cn": {
      "adapter": "qoder",
      "baseUrl": "https://qoder.cn",
      "apiKey": "${QODERCN_PERSONAL_ACCESS_TOKEN}"
    }
  }
}
```

- **Prerequisites:** Install the official CLI for the region you use:
  ```bash
  npm install -g @qoder-ai/qodercli        # Global: qoder / qodercli
  npm install -g @qodercn-ai/qoderclicn    # CN: qodercn / qoderclicn
  ```
- **Authentication:** Create a PAT in the account integrations page
  ([Global](https://qoder.com/account/integrations), [CN](https://qoder.cn/account/integrations)) and paste it as the provider's API key. The stored key reaches the CLI only as `QODER_PERSONAL_ACCESS_TOKEN` (Global) or `QODERCN_PERSONAL_ACCESS_TOKEN` (CN) in a scoped child environment.
- **Region Isolation:** Each preset accepts only its canonical destination (`https://qoder.com` or `https://qoder.cn`) and resolves its own executable. Credentials, model cache, usage, and health are independent; neither region falls back to the other. An older custom provider named `qoder` with a different destination keeps its existing adapter and URL.
- **Windows executables:** Each preset launches its CLI's native executable (`qoder.exe` or `qodercli.exe` for Global, `qodercn.exe` or `qoderclicn.exe` for CN) when one is on PATH. Within one PATH folder the `.exe` wins over a same-name `.cmd`, and a later candidate name such as `qoderclicn.exe` anywhere on PATH wins over `qodercn.cmd`; an earlier PATH folder that holds only `qodercn.cmd` still shadows a later folder's `qodercn.exe`. Qoder turns pass empty `--tools` and `--setting-sources` values to keep the CLI's built-in tools and local settings out, and a dispatcher that forwards through PowerShell drops those empty values. When only such a dispatcher is found, the turn fails before the CLI starts with `cli_dispatcher_drops_empty_args`; add the folder holding the native executable to PATH (the official CN installer places it in `%USERPROFILE%\.qoder-cn\bin\qoderclicn`) and retry. A dispatcher that passes arguments straight through, such as an npm shim, keeps working.
- **Model Discovery:** `qoder --list-models` is the authoritative entitlement roster for the current PAT. The cache is bound to an irreversible fingerprint of the token, so switching accounts never reuses another account's roster. If discovery fails, the provider degrades to a stale cache and then the documented static seed. The CLI starts a full agent runtime first, so background catalog discovery allows each run up to 30 seconds, and concurrent callers of the same provider share one run per token. The dashboard connection test waits at most 8 seconds: past that it reports the provider as still discovering rather than failed, and when the run succeeds the catalog is re-synced without a proxy restart. Codex sessions that are already running keep their previous model list until they restart: restart Codex, or run `ocx system codex-restart --yes`, which restarts Codex app-servers (the CLI reference describes what it keeps and what it relaunches).
- **Token usage:** Qoder CLI reports zero token counts unless its usage switch is on, so each preset turns it on in its scoped CLI child environment: `QODER_EXPOSE_TOKEN_USAGE=true` for Global and `QODERCN_EXPOSE_TOKEN_USAGE=true` for CN, which reads only its own prefix.
- **Tool Ownership:** The CLI runs single-turn `stream-json` with `--tools ""`, `--strict-mcp-config`, setting sources disabled, and session persistence disabled, so Codex keeps exclusive tool ownership. Client-declared tools are exposed through an isolated request-scoped MCP server.
- **Tool names:** Qoder Global and Qoder CN accept each selected tool's exact client name or its advertised MCP name. Repeating the same call ID and arguments under either spelling returns the tool call only once. Unknown or unselected names are rejected. If one selected tool's client name equals another selected tool's MCP name, the request fails with `tool_catalog_invalid` before the CLI starts. Select one of those tools or rename it to remove the ambiguity. Tool execution remains with the client.
- **Output guard:** If the CLI echoes OpenCodex tool-call/result replay envelopes into assistant text, the turn fails with `vendor_scaffold_detected` (502) instead of returning the envelope as a successful answer, and neither reasoning nor tool calls following the envelope are forwarded. Reasoning starts a fresh replay-text block, so earlier prose or code fences cannot hide an envelope in later text. If the CLI's turn already ended with its own error, that error is reported instead, still without the envelope. The proxy does not retry that failure automatically. Ordinary prose and closed fenced examples follow the shared envelope recognizer; an unverified overflowing fenced example is refused. Assistant text preserves Unicode characters split across CLI frames; unpaired surrogates are replaced with U+FFFD.
- **Image Input:** Global continues forwarding supported images through the shared projection without a per-model vision allowlist. CN retains its vision-sidecar defaults. Its raw-image route admits only one canonical base64 PNG of at most 1 MiB decoded, 8192 pixels per edge, and 16 million total pixels in a single user turn with `DeepSeek-Flash` or `Qwen3.8-Flash`. Use `qoderclicn 1.1.70`: [issue #7516](https://github.com/lidge-jun/opencodex/issues/7516) reports Windows 11 x64 live success for those models on both `--attachment` and inline `--input-format stream-json --output-format stream-json` stdin; OpenCodex uses only stdin. The adapter validates base64 length/padding, decoded PNG signature and basic IHDR fields before CLI discovery; it does not decompress pixels or validate every PNG chunk/CRC. These ceilings are OpenCodex resource policy, not verified vendor maxima: the reported live evidence covers a 96×96 PNG, whose RGBA raster is only 36 KiB. Larger inputs require separate verification. Other CLI versions have not been verified, and the adapter does not probe the installed version. CN refuses raw URL images, other image formats/models, multiple images, tool-result images and image-bearing history/multi-turn replay before starting the CLI with `unsupported_input_modality`; use the vision sidecar for those inputs. Injected CLI tests cover serialization and cancellation without claiming live upstream support. Qoder's supported projection keeps image blocks in conversation order and marks unsupported references as `[image omitted: unsupported reference]`. Global stateless replay can still associate historical images unreliably with their original text; CN does not enable that unverified replay surface.
- **PAT recovery:** For both Qoder presets, a multi-key API-key pool can switch to another PAT on a supported authentication rejection or account-level quota exhaustion, but only before response content or an event that makes replay unsafe. Recovery requires Qoder-specific classification and respects credential-hop and send budgets; an HTTP 401/429 or quota message alone is not permission to replay. Single-key configurations do not rotate. Sharing the CLI runner does not enable this API-key recovery for CodeBuddy or self-authenticated Claude CLI.
- **Quota:** No public quota API is used, so totals and reset times are unavailable. Codes 110 (account daily limit) and 118 (personal Credits exhaustion)—whether reported as numbers or pure-numeric strings—report `insufficient_quota` and permit consideration of PAT recovery. Other supported quota codes also report `insufficient_quota` but do not authorize it. On `qoder-cn`, when `error_code` is absent, outer HTTP `403`/`"403"`, or `112`/`"112"` (with no non-403 error code on the response JSON object or its top-level `error`/`data` object, and no top-level field other than `pricingUrl` and 403 codes, so explanatory text such as a lock or permission message keeps the original error), the verified `inference.remoteChat.stream failed (403)` response whose JSON body carries `pricingUrl` at `https://qoder.com.cn/pricing` also reports `insufficient_quota` and permits PAT recovery; Global and unrelated 403s do not. Other explicit vendor error codes take precedence: any other numeric or non-numeric `error_code` (such as `115`, `130`, `PERMISSION_DENIED`, or `112` without that verified CN pricing-URL response) does not fall back to quota, pricing-URL, or authentication text. Without an explicit `error_code`, only the supported account-daily messages beginning “You've reached your daily usage limit for Chat” or “You have reached the daily usage limit”, with no team/model/shared qualifier, grant quota recovery; generic credit-limit text does not. Only quota failures eligible for PAT recovery enter key cooldown handling. When such a failure has no reset time, the failed key uses the existing default cooldown; nonrecoverable quota classifications do not create a cooldown through this path, and no next-day reset is inferred.
- **Operators:** Qoder Global is operated by BRIGHT ZENITH PRIVATE LIMITED under the [product service terms](https://qoder.com/product-service); Qoder CN by 通义云启（杭州）信息技术有限公司 with Alibaba Cloud. Verify `ocx provider test qoder` (or `qoder-cn`) after configuring.

## Claude Code CLI (subscription)

OpenCodex can spend a Claude subscription through Anthropic's own harness instead of replaying a
Claude Code identity against the Messages API. The `claude-cli` preset drives the official Claude
Code CLI headlessly over `stream-json` (stateless `claude -p --no-session-persistence` for turns
without an active conversation owner, and persistent/resumable sessions with `--session-id` /
`--resume` for verified owned conversations):

```json
{
  "providers": {
    "claude-cli": {
      "adapter": "claude-cli",
      "baseUrl": "https://api.anthropic.com"
    }
  }
}
```

- **Prerequisites:** `npm install -g @anthropic-ai/claude-code`, then sign in once with `claude`
  (or `claude setup-token`). The CLI uses the machine's own Claude Code sign-in (the macOS Keychain
  entry, or `~/.claude/.credentials.json` elsewhere).
- **No credential stored:** this row holds no API key. Quota preflight reads the CLI sign-in token
  in memory and sends it only to Anthropic's usage endpoint. OpenCodex does not store that token or
  inject it into CLI inference requests. The CLI owns the login and bills the account itself. A CLI that is not signed in
  fails the turn with a sign-in error naming the command, instead of a generic `401`.
  Classification follows the same fact: the preset is a keyless key row (`keyOptional`), so it needs
  no API key and no key field is offered for it. An API key saved on this row by other means is never
  handed to the harness — key billing belongs to the `anthropic-apikey` preset.
- **In the dashboard:** the Add provider picker lists this preset under **ACP / SDK**,
  and marks it with a **Subscription CLI** badge instead of **Free** — keyless here means the CLI
  owns the account, not that the traffic is free. Selecting it shows a warning in place of the key
  field: this is not an API-key path, it drives the signed-in CLI (`claude -p`) and bills that
  subscription, and a key entered for it is never used. The Providers workspace counts and filters
  it as paid and shows **Subscription CLI** as its auth mode. Any provider with
  `"adapter": "claude-cli"` is treated the same way, including a renamed or hand-written row: the
  dashboard lists it as ready without a key and never prompts for one.
- **Accounts are shared by the whole proxy:** by default the harness reads the Claude Code sign-in of
  the user OpenCodex runs as, and every request routed through this row, from any client of the proxy,
  spends that account. You can add more accounts to form a pool
  ([Several Claude accounts](#several-claude-accounts)). Every client draws from the same pool. No
  client gets an account of its own, so giving several people their own Claude usage still needs one
  proxy user per person.
- **Subscription usage:** the Providers workspace shows the plan's 5-hour, weekly and model-scoped
  windows from the last usage check OpenCodex recorded before a turn, for the account Claude Code is
  signed in to now. Opening the page never probes or launches the CLI, and **Refresh all quotas**
  re-reads the local sign-in and that recorded observation rather than Anthropic's endpoint. After a
  sign-out or account switch the previous account's row disappears on **Refresh all quotas**, and
  within a minute otherwise; a newly signed-in account shows nothing until its first Claude turn.
- **Input media:** the row advertises text and image input. The stable replay sends native image
  blocks directly through the official CLI, following the labelled message they belong to. This
  includes multiple attachments, retained historical images and images returned by client tools. Text and images retain their order within each message.
  Unsupported image references fail explicitly, including Responses image `file_id` references in messages
  and tool results; supply a supported image URL instead. Images in system or developer instructions are refused
  before vision preprocessing or helper calls. Omitted history also omits its images. A vision
  sidecar is not needed. An untouched v2.94.0 text-only roster is migrated; edited lists and explicit
  per-model capability overrides remain authoritative. Live verification used Claude Code 2.1.312
  and Fable 5.1; other model/CLI combinations still depend on their upstream image support.
- **Isolation & session persistence:** every turn runs in a scoped child environment with no inherited `ANTHROPIC_*`
  variable (a `claude` already pointed at this proxy therefore cannot loop back into it), telemetry,
  feedback and the auto-updater disabled, and `--tools ""`, `--strict-mcp-config` plus
  `--setting-sources ""`. The harness loads no CLAUDE.md, skill, hook, plugin or MCP server from the
  machine and can neither read, write, exec nor browse. Turns without an active conversation resume
  owner run statelessly (`--no-session-persistence`) so no session is persisted between turns.
  Verified owned conversations — including authenticated or admitted keyless loopback WebSocket
  threads carrying a `thread-id` — can start without `--no-session-persistence` (`--session-id` /
  `--resume`) so follow-up turns can reuse a live CLI child (up to 15 minutes idle, capped at 8 live
  processes) or cold-resume by `session_id` (up to 30 minutes, capped at 64 entries). On those owned
  turns, Claude Code persists session transcripts on the host under `<CLAUDE_CONFIG_DIR>/projects/`
  (default `~/.claude/projects/`); operators can inspect or delete those transcripts there directly.
  OpenCodex's pool retention, eviction, and proxy shutdown terminate retained CLI processes and
  delete OpenCodex's temporary `0600` prompt/MCP staging directories, but do not delete Claude CLI's
  own transcript files. The official CLI is found on `PATH`, or at the native install location
  (`~/.local/bin/claude`) when a service starts OpenCodex with an older `PATH`.
- **Transcript storage:** at 256 MiB of JSONL or 512 entries in the current project's transcript
  directory, OpenCodex switches to stateless replay for subsequent turns. Replay can use more
  input tokens. The same fallback applies if the directory cannot be checked safely, including
  [long project names that Claude Code hashes](https://code.claude.com/docs/en/sessions).
  The check times out after 1.5 seconds. If replay would omit history from a matching session,
  OpenCodex refuses the turn and leaves any retained session intact. This also applies if
  the session expires or is evicted during the check or if resuming fails. For conversations
  with a verified owner, each successful stateless turn protects the history for 30 minutes
  (up to 64 conversations), starting with the first turn. When stateless turns overlap on
  the same thread, only the last successfully completed branch stays protected. Use a
  separate `thread-id` for each independent branch. If the session expires during the
  check, the protection covers only the current request; compact the conversation before retrying the refused turn. Revoking resume access during the storage check
  cancels the turn. For HTTP 413, restore storage access if the session is still available
  or compact the conversation. If all four checks are busy, retry after HTTP 503
  (`claude_transcript_check_busy`). Direct streaming requests can open with HTTP 200 and
  report the failure in the event stream. Check the error code before retrying.
  Existing transcripts stay in place. Active turns can still write past the threshold.
- **System prompt:** the caller's system and developer prompts replace the Claude Code preset
  (`--system-prompt-file`), so the turn answers the client's contract rather than the harness
  persona. The folded prompt is staged in a private per-turn file (mode `0600`) and passed by path,
  because process arguments are world-readable through process listing; a request that carries
  neither a system nor a developer prompt gets only the fixed conversation-replay instructions.
- **Conversation caching:** on owned persistent sessions, follow-up turns validate the full canonical
  history prefix (including tool-call order, IDs, arguments, and tool-result `isError`), model,
  effort, thinking settings, system prompt, and canonical MCP tool catalog, then send only the new
  delta turn over the live process or `--resume` so Anthropic's prompt-cache prefix stays intact;
  any history edit, compaction, or configuration change retires the old session and starts fresh. On
  stateless turns, each message is replayed as a separate stable text block, with the current
  message formatted identically to its later history representation, long history cut only at
  whole-message checkpoints, and deterministic tool catalog serialization. Claude Code controls
  cache breakpoints, so stable replay makes prompt-cache reuse possible without guaranteeing it.
- **Tool ownership:** when the request carries tools, an isolated capture-only MCP catalog exposes
  only the client's selected tools (the same bridge CodeBuddy uses). The CLI captures the call and
  the turn ends there; approval, sandboxing, execution and the returned result stay with Codex,
  Pi, or another client. Built-in tools and every other MCP server remain disabled.
- **Structured output:** Responses `text.format` (`json_schema` and `json_object`) and Messages
  `output_config.format` are enforced by OpenCodex around the existing Claude CLI route. The
  supported `json_schema` subset is a root object using `string`, `number`, `boolean`, `integer`,
  `object`, `array`, `null`, `properties`, `required`, `additionalProperties: false`, `items`,
  `enum`, `const`, `type`, `title`, `description`; references, composition, unions, bounds,
  patterns, formats and unsupported keywords are refused before any usage check or CLI launch with
  `structured_output_schema_invalid`, as are missing schemas (including malformed Messages
  `output_config.format` objects) and `strict: true` schemas outside the certifiable strict
  subset. Chat Completions and Anthropic Messages return HTTP 400 for that refusal; Responses
  returns HTTP 200 with `status: "failed"` and the same error code. `json_object` requires only a
  plain JSON object. The original schema is staged as guidance in the private system prompt
  (never in arguments, replay input or logs), while final JSON is buffered and validated against
  the original caller schema (1 MiB, 64 levels, 100,000 values) before release; tool-call events
  still stream immediately and a tool-use turn is not treated as the final structured answer.
  Invalid, truncated, oversized, deep or cancelled output is never delivered as success; a
  completed turn whose final output fails validation ends as `structured_output_not_conforming`.
  Streaming Responses promotes that refusal to `response.failed` with the terminal-refusal
  `invalid_prompt` error code and the structured-output message so Codex does not resend it;
  buffered Responses keeps the reason on `response.incomplete`. Chat Completions and Anthropic
  Messages return an explicit 502 error with code `structured_output_not_conforming` rather than a
  finish frame or a retryable overload. Live Claude CLI schema enforcement is not assumed;
  OpenCodex validates the returned JSON itself.
- **Subscription limits and paid usage:** OpenCodex checks Anthropic's usage endpoint using
  the CLI's own sign-in. Measured 5-hour, weekly and model-specific exhaustion is cached for at
  most a minute, so a top-up or subscription reset can be detected before the old reset date.
  When extra usage is explicitly enabled without an exhausted reported cap, the official CLI
  decides whether the wallet and spending limit permit the request. OpenCodex does not infer a
  funded balance or enable paid usage. Explicitly disabled/exhausted extra usage does not open
  that path. OpenCodex treats the extra-usage cap as exhausted at 100% reported utilization,
  when used credits reach a positive monthly cap, or when the monthly cap is explicitly zero.
  A genuine limit returned by the CLI remains enforced until its recorded reset.
  Otherwise an exhausted plan returns HTTP 429 `claude_subscription_cooldown` with `Retry-After`.
  The private cache stores percentages, reset times, the closed extra-usage state and a hashed
  account key, never credentials or wallet amounts. An unavailable check lets the CLI decide.
- **Destination:** the canonical row names `https://api.anthropic.com` because that is where the
  subscription's traffic lands. OpenCodex never sends that request itself, and overriding the base
  URL fails closed rather than handing the turn to another environment.

> **Terms:** this preset spends your Claude subscription through Anthropic's own CLI. Whether
> driving that harness headlessly from a proxy fits your plan's terms is a question between you and
> Anthropic. OpenCodex does not convert the login into an API key and does not reproduce the CLI's
> HTTP identity.

### Several Claude accounts

Each additional account is a profile with its own Claude Code directory under
`~/.opencodex/claude-cli-profiles/`. The existing sign-in is the `default` profile and OpenCodex never
changes it. Manage profiles with [`ocx account claude-cli`](/reference/cli/providers-accounts/#accounts-of-cli-backed-providers)
or the [management API](/reference/management-api/#claude-code-accounts) on the machine that runs OpenCodex.
There is no dashboard page for them yet.

1. Run `ocx account claude-cli add`. You may add a name or `--label`. Without them the profile is called
   `account-2`, `account-3` and so on.
2. Run the sign-in command it prints. It is written for PowerShell on Windows and for a POSIX shell elsewhere.
3. Run `ocx account claude-cli refresh-quota account-2` to read the account's email, plan and quota. This
   sends no model request.

The pool strategy decides which account serves a request. Set it with
`ocx account claude-cli settings --strategy <name>`:

| Strategy | Behavior |
| --- | --- |
| `sticky-cache` (default) | Stays on the last account that worked, which keeps Anthropic's prompt cache useful. It starts with the selected account and moves when that account is unavailable. |
| `round-robin` | Takes the available accounts in turn. |
| `least-used` | Prefers the account with the lowest recorded usage for the requested model. Accounts without a reading come last. |
| `pinned` | Uses only the selected account. If it is missing, requests fail with `claude_cli_account_unavailable`. |

Select an account with `ocx account claude-cli use account-2`.

- **Switching accounts during a request:** when an account reports a usage limit or a sign-in error
  before any output, OpenCodex can repeat the request on the next available account. Once output has
  started, the error goes to the client. A limit for one model family leaves the account available for
  other models.
- **Tool calls:** the result of a tool call goes back to the profile that issued the call. OpenCodex
  remembers the profile of the last 1,024 calls for up to 24 hours. If you have more than one profile, it
  remembers them across restarts too. If the profile has been removed since then, the request fails with
  HTTP 409 `claude_cli_account_unavailable` and you need to start a new conversation. A call without a
  known profile, for example one from another provider, is served by the pool. If you sign a profile in to
  another account, its open tool calls continue there.
- **Subagents, combos and remote devices:** they may use this provider by default. To allow only local
  interactive requests, run `ocx account claude-cli settings --delegation-mode local-interactive-only` or start OpenCodex with
  `OCX_CLAUDE_CLI_DELEGATION=0`. The environment variable overrides the saved setting, and `1` allows
  every request.
- **Removing an account:** run `ocx account claude-cli remove account-2 --yes`. OpenCodex waits up to 10
  seconds for running requests and answers HTTP 409 `profile_in_use` if they are still going. The selected
  account of a `pinned` pool cannot be removed (HTTP 409 `profile_pinned`), so select another one first. While a
  removal runs, pinning the pool to that account answers HTTP 409 `profile_in_use`. Removal
  deletes the profile directory, including its Claude Code transcripts, and on macOS its Keychain item. If
  the Keychain item cannot be deleted, the profile stays and the answer is HTTP 409
  `keychain_cleanup_failed`.

Turn automatic usage checks off with `ocx account claude-cli settings --auto-quota-probe off`. Limits that the CLI reports itself
still apply.

## Antigravity CLI (ACP, local)

OpenCodex can use a Google Antigravity subscription through Google's own CLI instead of replaying an
Antigravity credential. The `antigravity-acp` preset starts the official Antigravity CLI as `agy acp --sandbox`
for a new session and talks to it over the Agent Client Protocol on stdin and stdout. Eligible follow-up
turns on the same live WebSocket can reuse the retained CLI process:

```json
{
  "providers": {
    "antigravity-acp": {
      "adapter": "agy-acp",
      "baseUrl": "https://antigravity.google/docs/cli/acp"
    }
  }
}
```

In an interactive Codex chat, Gemini can request tools advertised by that chat, including project tools and connected apps. Codex executes the call with its usual approvals and returns the result in the same chat. Inline attachments and images returned by tools such as `view_image` require image input in both the selected Codex model entry and the ACP session.

The quota dashboard shows the 5-hour and weekly quota left on the selected Antigravity CLI account, and **Accounts** shows it for each account. OpenCodex reads it with the CLI's own `agy usage --json` command, which sends no model turn. This requires `agy` 1.5.20 or later; update an older CLI with `agy update`. A reading is renewed at most once a minute while the dashboard needs it. To read it only when you choose **Refresh**, turn off **Check account quota automatically** in the provider settings, or set `"quotaPolling": false` on the provider row.

Each tool call accepts arguments up to 2 MiB of serialized UTF-8, 64 levels deep and 10,000 JSON values. A call that exceeds a limit ends the current turn with `agy_acp_protocol`.

- **Prerequisites:** Antigravity CLI 1.5.3 or newer on `PATH` (or `OPENCODEX_AGY_BIN` set to its absolute path),
  signed in once on the proxy host with `agy acp --login` or an interactive `agy` session. When `PATH` has no `agy`,
  as with the Desktop app opened from the macOS Finder or Dock, OpenCodex on macOS and Linux also looks for an
  executable `~/.local/bin/agy` (where the official installer puts it), `/usr/local/bin/agy` and `/opt/homebrew/bin/agy`.
  Automatic lookup outside `PATH` requires the proxy user or root to own the executable, every directory and any symlink along the way. Directories and the executable must deny group and other writes. For a trusted shared install, set `OPENCODEX_AGY_BIN` explicitly.
  A sign-in failure returns
  HTTP 401 with code `agy_login_required` before the response starts. If the response is already streaming,
  it carries `agy_login_required` in the event stream.
- **No credential stored:** the CLI owns its Google sign-in. OpenCodex never reads, stores or forwards it, and the row
  refuses an API key, a key pool, account failover or an OAuth setting. New turns use the host CLI login unless you manually select a named login.
  Selecting this preset in `ocx init` skips the API key prompt. Running `ocx login antigravity-acp` prints the host sign-in command.
- **Refresh models:** In the provider settings, enable **Discover models from provider** and click
  **Discover now**, or run `ocx provider edit antigravity-acp --live-models on` followed by
  `ocx models discover antigravity-acp`. OpenCodex opens a sandboxed ACP session using the selected
  login and selects each advertised Gemini or Claude model to read its thinking levels, without sending a prompt.
  The refresh saves those choices and the CLI's selected level for each visible model in the Codex catalog.
  Models without a thinking-level selector have no effort choices and run with CLI-managed thinking even if Codex sends a global effort. An unsuccessful discovery falls back to the last successful list for
  that login or the configured seed. The model selection and new-model visibility settings still apply.
- **Manual account selection (macOS and Linux, agy 1.5.18+):** On the machine that runs the proxy, use
  `ocx account agy add personal` and `ocx account agy add work`. Complete Google's terminal sign-in
  for each label. In the local dashboard, open **Providers → Antigravity ACP → Accounts** to select a login.
  On macOS, choose **Add account** to start Google sign-in in Terminal, then return to the list and select the new account.
  The nickname is optional there and in `ocx account agy add`. Without one, OpenCodex uses the next free name, such as `account-2`.
  When a login expires, choose **Re-login** on that account, or run `ocx account agy login work`. This also works for a healthy
  account and for `default`. The account keeps its name, its place in the pool and its CLI data, and a named account's old login
  stays in use until the new one is complete. Where the dashboard cannot open Terminal, the card shows the command to run.
  Choose **Delete** beside a named account and confirm to remove its local login and CLI data, or run
  `ocx account agy remove work`. Removing the selected account restores the default CLI account for new requests.
  List them with `ocx account agy list` and select one with `ocx account agy use work`.
  An in-flight turn keeps its original login. Use `ocx account agy use default` to return to the host CLI sign-in.
  Each named login has a private, separate agy settings and file-token directory under
  `~/.gemini/opencodex-acp-profiles/`. OpenCodex stores only the selected label in its own home.
- **Several accounts:** with more than one signed-in account, `accountPoolStrategy` on the provider row, or **Account
  strategy** under **Accounts**, decides which one serves a turn:
  - `sticky-cache` (default) starts on the selected account and stays there until its quota runs out, which keeps the
    prompt cache.
  - `round-robin` gives each new conversation the next account.
  - `least-used` gives each new conversation the account with the most quota left.
  - `pinned` uses the selected account only.

  Accounts without quota for the requested model, signed out or not eligible are skipped. Gemini models and Claude and GPT
  models have separate quotas. If an account runs out before any output reached you, OpenCodex repeats the turn on the next
  account. Once output has started, the turn ends with the quota error. The saved selection never changes by itself.
  Before output starts, a transient transport error or a 503 overload from the CLI can retry on the same
  account, up to three sends including the first, subject to the request budget. OpenCodex stops
  retrying if the CLI's credential file changes or its identity cannot be verified. A routine credential
  refresh preserves the account's quota history.
- **Default login storage:** The CLI normally chooses its own storage and may use the system keychain.
  In this mode every request starts fresh, without automatic same-account retry or CLI session reuse.
  Round-robin and least-used routing still prefer the default account for a matching follow-up while
  it remains eligible. The new CLI session receives the full conversation history.
  To use file storage, set `OPENCODEX_AGY_DEFAULT_FILE_STORAGE=1` for both the proxy and
  `ocx account agy login default`. Restart the proxy and sign in using that setting. A keychain-only
  login is unavailable in file mode. If sign-in was interrupted while saving the new login, sign in again.
  A failed default sign-in also clears prior quota history because the CLI may already have changed logins.
  To keep every turn on one account, choose `pinned`. Use only accounts that belong to you: Google's terms prohibit
  sharing, pooling or reselling an individual entitlement across users.
- **Google account use:** Google's terms permit running the unmodified Antigravity CLI through its supported interfaces, including wrapping it in an ACP client, calling it as a tool or subagent from another harness, and headless mode. They prohibit using Antigravity entitlements or credentials outside the official Antigravity runtime, modifying or bypassing that runtime, repurposing the harness as a raw model proxy for an external agent loop or inference backend, and sharing, pooling or reselling an individual entitlement across users. To connect a third-party coding agent directly to Gemini models outside Antigravity, Google's FAQ points to a Gemini API key from Google AI Studio or Gemini Enterprise Agent Platform. [Antigravity terms, section 6](https://antigravity.google/terms/) · [Google FAQ](https://antigravity.google/docs/faq/).
- **Who can use it:** by default, every request that the proxy's authentication and admission accept can use this
  provider. That includes Codex subagent and spawned-thread turns, memory turns, automatic compaction, combo members
  and a combo's `decisionModel`, subagent fallback, the `shadowCallIntercept` target, and requests from a hub link or
  another remote connection. Authentication, admission and quotas are unchanged.
  **Warning:** every client the proxy admits, including hub links and holders of a proxy API key, can spend the quota on
  your Google account. This setting does not change Google's terms. Keep the provider to one person's own clients, and do
  not use it to share, pool or resell an entitlement across users.
- **Restrict it to local, interactive turns:** turn on **Allow only local, interactive requests** in the provider settings, or
  set `restrictToLocalInteractive` on the provider row:

  ```json
  {
    "providers": {
      "antigravity-acp": {
        "adapter": "agy-acp",
        "baseUrl": "https://antigravity.google/docs/cli/acp",
        "restrictToLocalInteractive": true
      }
    }
  }
  ```

  A restricted provider refuses a subagent turn (`x-codex-parent-thread-id`), a turn Codex labels as a spawned thread,
  its memory pipeline or automatic compaction, a combo member, a combo's internal decision call and a route chosen by
  subagent fallback with HTTP 403 `agy_acp_interactive_only`. Manual compaction still runs. It refuses LAN connections,
  hub links and the hub management listener with HTTP 403 `agy_acp_local_only`. Recognized forwarding headers such as
  `Forwarded`, `X-Forwarded-For`, `X-Real-IP`, `Via`, `CF-Connecting-IP` and `Tailscale-User-Login` also cause refusal,
  and so do connections to the public listener from addresses in `dashboardTrustedProxy.proxyAddresses`. An undeclared
  loopback relay or SSH port forward that passes no recognized header can still appear local, so declare the reverse
  proxy or keep the port out of the relay.
  Configuration then also refuses the provider as a combo target, a combo's `decisionModel`, a subagent fallback, a
  managed subagent default, an automatic compaction target, a `memoryModels` phase or the `shadowCallIntercept` target.
  The dashboard refuses to turn the restriction on while one of these still names the provider. If you edit the file by
  hand instead, the next load ignores those selectors and drops a combo that names the provider, with a warning.
- **Environment override:** `OCX_AGY_ACP_DELEGATION=0` at proxy startup restricts requests the same way without changing
  saved configuration, and `OCX_AGY_ACP_DELEGATION=1` allows them even when the row is restricted. Any other value leaves
  the decision to the row. Set the variable in the environment of the process that starts the proxy. A project `.env` file
  can restrict the provider, but a `1` there is ignored. The proxy reads the variable once at startup, and `ocx restart`
  can carry the earlier environment forward, so stop and start the proxy to change it. An OpenCodex version that
  predates this default set the variable to `0` for itself, so stop and start the proxy once after updating.
- **Built-in CLI tools:** every new and resumed session disables the built-in `agy` file, command and subagent tools, even
  when the request carries no client tools. No setting turns them back on for model routing.
- **Outbound proxy and CA trust:** Offline `agy --version` probes run on the minimal scoped environment allowlist.
  Networked `agy acp --sandbox` subprocesses (inference turns and live model discovery) always inherit custom CA trust
  variables (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `AGY_CA_CERT`, `NODE_EXTRA_CA_CERTS`) while excluding OpenCodex credentials and unrelated host
  environment variables. When the provider row omits `proxy`, networked subprocesses inherit explicit host proxy
  variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, and lowercase variants, forwarded without
  provider-egress validation) and merge provider `noProxy` entries plus loopback bypass when a host proxy is set. When
  the provider row sets `proxy` (`"direct"`, `null`, `http(s)://`, `socks5(h)://`), it takes precedence over host proxy
  variables: `"direct"` or `null` suppresses inherited host proxy variables, while a proxy URL replaces `HTTP_PROXY`
  and `HTTPS_PROXY` (and lowercase variants, plus `ALL_PROXY`/`all_proxy` for SOCKS5) and builds `NO_PROXY`/`no_proxy`
  solely from provider `noProxy` entries and loopback. Per-provider `proxy` and `noProxy` settings (see
  [provider proxy settings](/reference/configuration/providers/)) are validated before launching the networked ACP
  subprocess (though the offline `agy --version` probe may already have run): invalid provider proxy settings prevent
  the networked launch, returning HTTP `400 agy_acp_invalid_proxy` on inference turns without echoing URLs or embedded
  credentials, while live model discovery reports a provider failure so the catalog records `provider` and falls
  back to the stale or configured catalog.
- **Gemini and Claude models only:** the static roster is `gemini-3.8-flash`, `gemini-4-neon`, `gemini-4-carbon`,
  `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-3.7-flash`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`,
  `gemini-pro-orchestrator-argon`, `claude-opus-5-5` and `claude-sonnet-5-5`. At each turn the model must also be a
  Gemini or Claude model the CLI offers, confirmed before the prompt is sent; other model families are refused. Codex reasoning effort selects the CLI's thinking level (`xhigh` selects Extra). OpenCodex masks
  recognized credentials in answer and reasoning text from the CLI.
- **Workspace and permissions:** a new session starts in an empty private directory outside the OpenCodex home.
  A resumed session reuses its directory, including any tool catalog staged for an earlier turn. The CLI can remain active after `end_turn`. The CLI's
  permission engine asks before every command and before file access outside that directory, and OpenCodex refuses
  every such request. `--sandbox` asks the CLI to run its terminal commands in its OS sandbox; Google documents that it
  has no effect where that sandbox is unavailable (for example Windows 10 or some Linux containers), so it is extra
  hardening, not a guarantee. Allow rules you set in your own agy settings still apply without asking.
  On Windows, OpenCodex requires a private directory ACL before launching the CLI. The version probe uses
  its own workspace under the system temporary directory. When a session is retired, OpenCodex waits
  for its leader and process group on POSIX, or for tree termination and leader closure on Windows, before
  removing the workspace. If OpenCodex cannot confirm that the process has stopped, it logs a warning
  and keeps the workspace. If a follow-up encounters that failure before choosing its workspace,
  it tries a fresh session in a new workspace. Once a workspace has been chosen, cleanup failure
  can end the turn. For example, if a change of CLI profile or proxy requires stopping the previous
  process and that stop fails, the follow-up returns an error. Repeated failures can leave multiple workspaces.
- **Quota errors and CLI conversation history:** When Antigravity CLI reports an upstream quota-exhausted error as a
  standalone `⚠` warning banner on `end_turn`, OpenCodex returns HTTP 429 `agy_acp_quota_exhausted` (`rate_limit_error`)
  with fixed text rather than streaming the warning as a normal assistant reply. With several accounts it first tries another
  one, as described above.
  A follow-up can reuse a CLI session while the same WebSocket connection and conversation remain active, or, over HTTP,
  when the request carries the same current OpenCodex API key and nonblank `thread-id` header as the earlier turn.
  When the CLI requests several tools, send all their results together. In a retained session, OpenCodex
  ignores identical duplicate results in that batch and tries the same login first even if another request
  has hit its quota. Without a retained session, OpenCodex forwards every result as supplied.
  A new quota refusal before output can move the complete history, including results, to another account.
  OpenCodex keeps the child live for up to 150 seconds after a tool handoff. Set
  `OPENCODEX_AGY_TOOL_WAIT_MS` on the proxy to shorten this wait (whole milliseconds from 1 to 150000).
  A later result can still resume the session in a new child. Ordinary completed turns retain their 15-minute idle limit.
  Keyless HTTP requests, reconnects, and explicit branches start a fresh session with the history supplied in the request,
  subject to the text limit. `agy` stores session databases under its own CLI data
  directory (`~/.gemini/antigravity-cli/conversations/` for the default login or
  `~/.gemini/opencodex-acp-profiles/<name>/antigravity-cli/conversations/` for a named profile). OpenCodex does not
  automatically prune the CLI's conversation databases; preview candidates with
  `agy conversations clean --older-than 7d --dry-run`, then review the list and rerun
  `agy conversations clean --older-than 7d` without `--dry-run` and confirm to delete them (prefix
  `GEMINI_HOME=~/.gemini/opencodex-acp-profiles/<name>` for a named account).
- **Explicit task delegation:** To delegate whole local tasks from Codex to Antigravity in an authorized workspace (separate from `antigravity-acp` model routing), see [Antigravity Task Delegation](/guides/antigravity-task-delegation/).

## Mistral Vibe (ACP, local)

The `mistral-vibe-acp` preset runs your local Mistral Vibe agent (`vibe-acp`) on the proxy host. It is separate from
the `mistral` API preset: Vibe owns its sign-in, and OpenCodex never gives the agent a Mistral API key.

```json
{
  "providers": {
    "mistral-vibe-acp": {
      "adapter": "vibe-acp",
      "baseUrl": "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides"
    }
  }
}
```

- **Prerequisites:** install Mistral Vibe (`uv tool install mistral-vibe`) and sign in once by running `vibe` on the
  proxy host. OpenCodex looks for `vibe-acp` on `PATH`, then on macOS and Linux in `~/.local/bin`, `/usr/local/bin` and
  `/opt/homebrew/bin`. Set `OPENCODEX_VIBE_ACP_BIN` to an absolute path to use another location.
- **No key:** the row refuses an API key, key pool or account setting. `ocx init` asks no key question, and
  `ocx login mistral-vibe-acp` prints the sign-in instruction. `MISTRAL_API_KEY` in the proxy's environment is never
  passed to the agent, so a Vibe turn cannot switch to API billing.
- **Model:** the only model is `vibe`; each turn uses the model configured in Vibe itself.
- **Delegation is open by default.** After an upgrade, admitted remote and Hub callers, subagents, combos,
  routing profiles, memory tasks and automatic compaction can use your Vibe sign-in. To allow only local
  interactive turns, set `restrictToLocalInteractive` to `true` on the provider row or run
  `ocx account vibe-acp settings --restrict-to-local-interactive on` for all Vibe profiles.
  Start the proxy with `OCX_VIBE_ACP_DELEGATION=0` to force the restriction or
  `OCX_VIBE_ACP_DELEGATION=1` to allow delegation. Unset it to use saved settings.
  Restricted turns receive HTTP 403 with `vibe_acp_interactive_only` or `vibe_acp_local_only`.
- **Profiles.** On the proxy host, run `ocx account vibe-acp add` and then the sign-in command it prints.
  An optional `--label` names the profile. Without one the names start at `account-2`.
  The default `sticky-cache` strategy keeps using the selected profile while available. A rate limit can switch
  the turn once to another signed-in profile before output or tool activity. A pinned profile stays fixed.
  OpenCodex never retries the turn on the Mistral API.
- **Tools.** OpenCodex requests that Vibe disable built-in tools, connectors and MCP servers, declines permission
  requests and uses a private workspace. Vibe still runs as your OS user without a sandbox.

## A6API credit quota

A custom `openai-chat` provider using `authMode: "key"` and the canonical
`https://api.a6api.com` or `https://api.a6api.com/v1` base URL receives an A6API credit meter in
the dashboard and from `ocx account refresh <provider>`. The provider name is arbitrary; detection
uses the canonical HTTPS endpoint. The meter converts A6API token units into USD using the account's
hard credit limit and displays the percentage consumed plus remaining credit. Token expiration is
not shown as a quota reset because expiration does not imply that credit replenishes.

```json
{
  "providers": {
    "my-a6": {
      "adapter": "openai-chat",
      "authMode": "key",
      "baseUrl": "https://api.a6api.com/v1",
      "apiKey": "${A6API_API_KEY}"
    }
  }
}
```

Quota probes send only the active key to the canonical A6API host and reject redirects. Malformed,
negative, or internally inconsistent billing totals produce no report rather than a misleading bar.

> **Tencent Cloud Coding Plan usage restriction:** Tencent documents this subscription for
> interactive coding tools only. General API automation, custom application backends, and
> non-interactive batch use are prohibited and may cause the plan key to be suspended.

> **GLM billing routes:** `zai` is the Z.AI international coding-plan subscription; `zhipu-bigmodel`
> is Zhipu's domestic BigModel pay-as-you-go endpoint. Different hosts, different keys, different
> billing — a key issued for one will not authenticate against the other.

## BigModel Coding Plan over Responses

Select **Zhipu AI — BigModel Coding Plan (Responses)** (`zhipu-bigmodel-responses`)
for the `openai-responses` endpoint `https://open.bigmodel.cn/api/v1`. This is separate
from `zhipu-bigmodel-coding`, which uses Chat Completions at `/api/coding/paas/v4`.

The preset uses a **static roster** (`liveModels: false`) taken from the published
[GLM Coding Plan documentation](https://docs.bigmodel.cn/cn/coding-plan/tool/codex.md):

| Model | Context tokens | Upstream selectable effort | Default effort | Reasoning summaries |
| --- | ---: | --- | --- | --- |
| `glm-5.4` | 1,048,576 | `low`, `high`, `max` | `max` | Supported |
| `glm-5.3` | 1,048,576 | `low`, `high`, `max` | `max` | Supported |
| `glm-5.3-flash` | 1,048,576 | `low`, `high`, `max` | `max` | Supported |
| `glm-5-turbo` | 204,800 | None (empty list) | `max` | Supported |

`glm-5.3` and `glm-5-turbo` declare upstream text-only input. The Codex catalog
advertises text and image for them because opencodex's existing vision sidecar can
describe images for text-only models; that path requires an available, enabled vision
sidecar and does not claim native BigModel image support.

`glm-5.3-flash` is the exception: it declares native `text` and `image` input, because
upstream documents it as a natively multimodal model. It therefore reads pictures
directly instead of being routed through the describe-it-first sidecar detour.

`glm-5.4` also reads images natively: upstream lists video, image, text and file input for it. The
GLM Coding Plan offers it on every tier
([how to switch models](https://docs.bigmodel.cn/cn/coding-plan/latest-model.md), checked 2026-11-26);
the `zai` and `zhipu-bigmodel-coding` presets list it too, with the local `glm-5.4[1m]` alias.

The default model is `glm-5.3`; Responses reasoning content is preserved on replay.
The existing Codex export adds its compatibility
`ultra` tier to GLM-5.3 and omits Turbo's default-effort field because Turbo has no
selectable ladder; the provider metadata still records `max` for both models.
For Turbo, outgoing Responses requests omit `reasoning.effort`, including a caller's
`max` or `ultra`, while preserving requested reasoning summaries. This leaves effort
selection to the upstream default; opencodex does not inject a selectable or wire `max`.

The example's `models.json` is a local catalog file, not a documented HTTP model-list
response, and not the set of models the endpoint serves — the Coding Plan pages state
that every plan tier reaches GLM-5.3 and GLM-5.3-Flash, and that GLM-5-Turbo calls are
auto-switched to Flash, so this endpoint was already serving Flash under the Turbo id.
This preset still does not perform live model discovery. An existing custom provider
with the same name keeps its configured destination and metadata.
CLI key login also skips the undocumented `/models` probe and reports validation as
unknown; successful key authentication is established by a subsequent inference request.

## Multiple API keys

Key-based providers can also keep multiple keys. Adding a key through the Providers page stores it
under `provider.apiKeyPool`, makes it active, and mirrors it to `provider.apiKey` so routing and
adapters continue to read the same field as before. The same dropdown can switch or remove keys; the
management API is `/api/providers/keys` and returns masked keys only.

Each configured key row in the dashboard provides dedicated Pause and Resume controls (along with
`ocx account pause` and `ocx account resume` in the CLI). A paused key is excluded from automatic
request routing, failover, and cooldown recovery (a media call the Responses xAI image/video bridge has
already planned keeps the key it was planned with). If another enabled row shares the same key reference, it remains usable. When the last enabled row for the active reference is paused, OpenCodex
automatically selects the next usable unpaused key in the pool in ring order. If all keys in the pool
are paused, requests that need that provider return HTTP 403 `permission_error` until a key is
resumed. The built-in Images route can still use another eligible upstream. Selecting a paused
key row resumes and activates it. Resume clears the pause while preserving a healthy active key;
the resumed key becomes active when no usable key is currently selected.

## Switching accounts from the terminal

Use `ocx account list`, `ocx account current`, and `ocx account use` to inspect or switch the same
Codex, OAuth, and API-key pools without opening the dashboard. See the
[CLI reference](/reference/cli/providers-accounts/#ocx-account-subcommand) for commands, JSON output, and
new-session behavior.

### Subscription tier in account listings

`ocx account list <provider> --json` and `GET /api/oauth/accounts` report a `plan` field on every
OAuth account, using the same name and placement as the OpenAI/Codex provider so a consumer can
read one shape across providers.

The field is always present. It is `null` when the tier is unknown, which is deliberate: an
**absent** key means the proxy predates this field, while `null` means this version looked and the
provider did not report a tier. Collapsing the two would let a consumer quietly assume a tier.

For Anthropic accounts (both pools) the value comes from the authenticated account profile that
OpenCodex already reads: the organization's rate-limit tier, reported as labels such as `max_20x`,
`max_5x` or `pro`. It is recorded at sign-in, local Claude Code import and token refresh. For
Google Antigravity the value is the paid tier from `loadCodeAssist` (for example `g1-pro-tier`),
falling back to the current tier. A failed read keeps the last recorded label; a read that answers
without a tier reports `null`. The tier is never derived from quota percentages, because those are
normalized per account: a Max ×5 seat at 50% is indistinguishable from a Max ×20 seat at 50%.

## GPT-5.6 preview paths

GPT-5.6 Sol/Terra/Luna are seeded in provider fallback lists so `ocx sync` can keep the models
visible even while live catalogs lag:

| Codex route | Seeded model ids | Codex-visible context |
| --- | --- | --- |
| Codex login (Pool or Direct) | `gpt-5.6-*` | 272,000 / 872,000 |
| OpenAI (API key) | `openai-apikey/gpt-5.6-*` plus `*-pro` | 922,000 (922,000 max input) |
| OpenRouter | `openrouter/openai/gpt-5.6-sol`, `openrouter/openai/gpt-5.6-terra`, `openrouter/openai/gpt-5.6-luna` | 922,000 |
| Codex | `gpt-6.1-terra` | 500,000 / 872,000 |
| OpenAI API | `openai-apikey/gpt-6.1-terra` | 1,050,000 (128,000 max output) |
| OpenRouter | `openrouter/openai/gpt-6.1-terra` | 1,050,000 |
| Cursor | `cursor/gpt-5.6-sol`, `cursor/gpt-5.6-terra`, `cursor/gpt-5.6-luna` | 1,000,000 |

The native GPT-5.6 entries preserve the pinned upstream reasoning ladders (for example, Luna has
`max` but no `ultra`). Routed entries use their provider metadata and reasoning mappings. All four
paths remain upstream-gated; Cursor's live discovery additionally filters its static seed to models
the logged-in account can use.

:::note[Gateways & subscription proxies]
A provider is included when opencodex has a matching wire adapter, **not** based on whether it is an
"agent" product. The current adapter ids are `openai-chat`, `openai-responses`, `anthropic`, `google`
(AI Studio, Vertex, and Antigravity/Cloud Code Assist modes), `azure` / `azure-openai`, `kiro`, and
`cursor`. A proprietary API without one of these implementations, such as native Amazon Bedrock,
is not supported directly.

Provider configuration selects the adapter; upstream transport selection is separate. Eligible
Responses traffic can use WSS with [explicit proxy routing](/reference/proxy-formats/#json-and-sse-output).
Invalid or unsupported WebSocket proxy settings fall back to HTTP/SSE, which uses the
[server's configured outbound fetch](/reference/configuration/server/). A server SOCKS5 proxy from
`config.proxy` or an inherited SOCKS5 `ALL_PROXY` uses the built-in tunnel when `NO_PROXY` does
not exempt the target. Scheme-specific HTTP(S) proxy variables retain their separate native handling; non-SOCKS
`ALL_PROXY` is not a native HTTP fetch route.

**GitHub Copilot** is an OAuth provider (`ocx login github-copilot`) that exchanges a GitHub
device-flow login for a short-lived Copilot API token — not a pasted API key. For a GitHub
Enterprise Cloud data-residency account, set `providers.github-copilot.githubCopilotHost` to its
`<tenant>.ghe.com` hostname before logging in; sign-in, account lookup, model discovery and
inference stay on that tenant. **GitLab Duo** remains
a key/subscription-token gateway on its OpenAI-compatible endpoint. **Cloudflare AI
Gateway** needs your account + gateway ids filled into the URL.

Copilot's model list comes from your account's live catalog. Before the first successful fetch the
preset offers a fallback list of current GPT models and defaults to `gpt-5.3-codex`, which GitHub
names its long-term support model. Models GitHub has retired, such as `gpt-4o`, `gpt-4.1` and
`gpt-5.5`, are no longer in that fallback
([supported models](https://docs.github.com/en/copilot/reference/ai-models/supported-models),
checked 2026-11-26).

Copilot automatically uses Auto when every valid row in a nonempty account catalog explicitly
reports that manual selection is unavailable. Missing or malformed permissions retain named routes;
the picker removes only explicitly denied rows. Auto-only discovery supplies `github-copilot/auto`,
and GitHub selects the actual model per request. This does not change subscription permissions.
Ordinary model allowlists, pending/disabled state and new-model policy also apply to Auto visibility.
If saved selections or policy hide Auto, select or enable the Auto row before using it. Existing
manual preferences remain saved. A model named `auto` alone does not override account evidence.

Auto follows the session and intent protocol in the public
[VS Code Copilot Chat implementation](https://github.com/microsoft/vscode-copilot-chat/blob/7b70532a4cbdfa61c2b30fe4ccffda3d89336a4d/src/platform/endpoint/node/automodeService.ts).
This is an experimental client integration, not a documented third-party API contract;
GitHub may change the protocol or account permissions. Auto uses the selected model’s
advertised endpoint for each request. Intent routing sends only the latest user text, capped locally
at 32,768 UTF-16 code units; the actual inference keeps the full input. Negotiation has local
defensive budgets of 512 catalog/pool/candidate entries, 1 MiB per successful response and eight
seconds per call, including pacing and body reads. These are OpenCodex safeguards, not documented
GitHub limits; oversized catalogs, slow negotiation or a truncated intent excerpt can affect compatibility.

For named selections, Copilot fronts a mixed-wire catalog: the following models (`gpt-5.3-codex`, `gpt-5.4`,
`gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`) reject
`/chat/completions` for agent traffic, so opencodex routes those models over the
Responses API by built-in default while every other Copilot model stays on chat
completions. `gpt-6-sol`, `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra` also default to Responses as a preemptive built-in default; no rejection was observed for them and the Copilot listing of the GPT-6.2/6.3 models is unverified. The precedence is: hard wire pin → your explicit
[`modelAdapters`](/reference/configuration/providers/) entry → registry default →
provider-wide adapter. To opt a model without a built-in default (for example
`gpt-5.4-nano`) into Responses, set `"modelAdapters": { "gpt-5.4-nano": "openai-responses" }`.

Cursor is tracked separately as an experimental adapter. `adapter: "cursor"` appears in `ocx init`
and the dashboard Add Provider picker as an experimental local config entry with Cursor's static
fallback model catalog metadata. When a Cursor access token is configured, opencodex uses Cursor's
live HTTP/2 transport. Set `upstreamHttpVersion: "http1.1"` when a proxy requires Cursor's HTTP/1.1
compatibility path; the setting covers both inference and live model discovery and is exposed at
**Providers → Cursor → Settings → Cursor transport**. Its bundled fallback seed includes `gpt-5.6-sol` / `terra` / `luna` (1M context),
regular/Fast rows for Grok 4.5, 4.6, and 4.7 (500K), and `kimi-k3` (262K); live discovery decides which
remain visible for the account. Grok 4.6 and 4.7 expose `low` / `medium` / `high` / `xhigh` in both forms,
while 4.5 stops at `high`. Grok 4.5 and 4.6 Fast requests send the matching base model with separate
`effort` and `fast=true` `requested_model` parameters; their flattened
`cursor-grok-{version}-{effort}-fast` ids are discovery and picker identities only. Grok 4.7 is listed
without the `cursor-` prefix and sends `grok-4.7-{effort}-fast` directly. Cursor serves Kimi K3 only as
effort-suffixed wire ids, so
`cursor/kimi-k3` exposes a `low` / `high` / `max` ladder and defaults to `max`, matching the
model's documented API default. Cursor server-driven native read/write/delete/ls/grep/shell/fetch execution
is disabled by default because it bypasses Codex's approval and sandbox path; set
`unsafeAllowNativeLocalExec: true` on the `providers.cursor` object in `~/.opencodex/config.json`
only for trusted local experiments (or via **Providers → Cursor → Edit JSON** in the dashboard).
Foreground native shell requests (`shellArgs` and `shellStreamArgs`) remain unavailable on
Windows, macOS, and Linux even with this opt-in: opencodex rejects them before starting a process
until it has a kernel-backed descendant owner. Use the client's shell tool instead. No command
output is collected; background shells and separately configured MCP/desktop executors are unchanged.
See the [Configuration reference](/reference/configuration/providers/#cursor-provider-adapter-cursor)
for a full example. MCP, screen recording, and computer-use are available as executor hooks; without a
configured local executor, opencodex returns typed no-executor results instead of policy-blocking
the request. Cursor OAuth and live model discovery are enabled for this experimental adapter;
Cursor is still not shown in key-login lists.
:::

## Ollama Cloud

Ollama Cloud is a hosted (not local) Ollama. Configure it at `https://ollama.com/v1` with a key
from [ollama.com/settings/keys](https://ollama.com/settings/keys). opencodex reaches it over
Ollama's own REST API (`POST /api/chat`) rather than the OpenAI-compatible surface, and discovers
the live model roster from the provider, so new Ollama Cloud models appear without a config
change. opencodex classifies its cloud
lineup by vision capability so the [vision sidecar](/guides/sidecars/) only kicks in for
text-only models. Text-only models (e.g. `glm-5.2`, `deepseek-v4-flash`, `gpt-oss`, `qwen3-coder`,
`minimax-m2.x`, `nemotron-3-*`) are listed in `noVisionModels`; vision-native models (e.g.
`kimi-k2.6`, `minimax-m3`, `gemma4`, `qwen3.5`, `gemini-3-flash-preview`) are not. Matching is
tolerant of Ollama's `:size` tags, so `gpt-oss` covers `gpt-oss:120b` and `gpt-oss:20b`.

Ollama currently documents structured outputs as unsupported on Ollama Cloud. For canonical
`ollama-cloud`, opencodex therefore refuses structured-output requests (`text.format`) with a clear
error instead of silently returning unconstrained prose; local and custom `ollama-native`
endpoints keep Ollama's native `format` behavior.
