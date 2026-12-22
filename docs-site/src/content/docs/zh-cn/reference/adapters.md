---
title: Adapters
description: provider adapter 的目标、请求构建方式与各自特性。
---

**adapter** 负责在 opencodex 的内部请求/响应模型与某个 provider 的 wire 格式之间转换。每个
adapter 都实现 `ProviderAdapter` 接口（`src/adapters/base.ts`）：

```ts
interface ProviderAdapter {
  name: string;
  buildRequest(parsed, incoming?): AdapterRequest | Promise<AdapterRequest>;
  fetchResponse?(request, context): Promise<Response>;   // custom retry/transport
  parseStream(response): AsyncGenerator<AdapterEvent>;
  parseResponse?(response): Promise<AdapterEvent[]>;   // non-streaming
  runTurn?(parsed, incoming, emit): Promise<void>;      // bidirectional transport
}
```

`buildRequest` 把 `OcxParsedRequest` 转成上游 HTTP 请求；`parseStream` / `parseResponse` 把 provider
回复转回内部 `AdapterEvent`。`fetchResponse` 允许 adapter 自己负责重试和 timeout；`runTurn` 支持
无法表示成一次 HTTP fetch 加一条响应流的 transport。随后
[`bridge.ts`](/zh-cn/reference/architecture/#桥接器) 把 event 转成 Responses SSE。

## `openai-chat`

**目标：** OpenAI **Chat Completions**（`POST {baseUrl}/chat/completions`）以及所有兼容 provider，
包括 xAI、Kimi、DeepSeek、GLM、Groq、OpenRouter、Ollama（本地）等。
**认证：** `key`（Bearer）。

- 把内部消息转换成 OpenAI role；工具映射为 `{type:"function", function:{…}}` 和
  `tool_choice`（`auto`/`none`/`required` 或具名函数）。
- **工具结果中的图片**会在工具轮次结束后，作为后续 user vision 消息（`image_url` 部分）发送，
  因为 `role:"tool"` 的内容只能是文本；`[image]` 标记仍保留在工具消息中作为锚点。
- **重写 Codex 的 GPT-5 身份提示词**，改成与模型无关的介绍，避免路由模型自称 OpenAI。
- 精确层级不可用时，**把 `reasoning_effort` 限制到模型公布的子集**。除非 provider 显式配置
  alias，`xhigh` 与 `max` 保持为不同标签。对于 `provider.noReasoningModels` 中的 id，则**完全
  省略**该参数。
- 流式输出 `delta.content`（文本）、`delta.reasoning_content`（thinking）和
  `delta.tool_calls[]`，并收集 `usage`。
- ClinePass 使用经实时验证的网关格式 `reasoning: { enabled: true, effort }`；关闭 reasoning 时使用
  `{ enabled: false }`。其公开 API 文档目前没有说明这一请求格式。adapter 会保留请求的 `low`、
  `medium`、`high`、`xhigh` 或 `max` 档位，把 `delta.reasoning_content` 或 `delta.reasoning`
  作为 reasoning delta，通过 `stream_options.include_usage` 请求流式 usage，并从非流式响应 envelope 中读取 usage。

## `ollama-native`

**目标：** Ollama 自有的 **Chat API**（`POST /api/chat`），而不是其 OpenAI 兼容接口。内置的
`ollama-cloud` 提供方由 registry 选择到该 adapter；也可以在单独命名的自定义 / 自托管 Ollama
提供方上配置 `adapter: "ollama-native"`。
**认证：** cloud / 自定义端点使用 `key`（Bearer）；loopback 或 `authMode: "local"`
端点不会收到任何凭据。

- **registry 选择起决定作用。** 内置的 `ollama-cloud` 行保留 `https://ollama.com/v1` 作为
  `/v1/models` 动态发现的基础 URL，同时推理会规范化到 `POST https://ollama.com/api/chat`。
  对该提供方行，配置中的 `adapter` 会被丢弃。普通内置本地 Ollama 仍走 `openai-chat`；为本
  地或自托管端点选择 `ollama-native` 是显式的提供方配置决策，并按主机名判别，因此非 Ollama
  目标永远不会被悄悄改写。
- **模型元数据：** `/v1/models` 不携带任何模型级元数据，因此在正典 Ollama Cloud 上，提供方
  会通过 *有界限的* `POST /api/show`（每响应 256 KiB、每请求 8 秒、并发 4、48 个请求、整阶段
  12 秒期限）补全每个被发现 id 的真实 context window 与 vision 能力。show 请求同源且从不
  跟随重定向；失败只降级该模型，不会令发现本身失败。
- **流式：** Ollama 原生 NDJSON。文本与 `message.thinking` delta 到达即转发；回合仅在
  `done: true` 终止记录上完成，缓冲的 `done: false` 或缺失终记录会完全抑制部分文本与工具调用。
- **Reasoning：** 映射到 Ollama 原生 `think` 字段（`low`/`medium`/`high`/`max`，外加布尔值），
  按模型声明的档位收紧，并遵守上游配置的 `__omit__` sentinel 语义。
- **图像：** 在模型具备 vision 能力时原样放入消息的 `images` 数组发送；video 会被拒绝而非
  误发，远程图像 URL 不会被拉取。
- **工具：** 以 Ollama 原生形状声明；流式 tool call 是 `arguments` 为对象的整调用记录，
  tool result 回放按 call id 与工具名严格配对。`tool_choice: "none"` 与 `auto` 表现正常；
  **`required` 或精确命名选择会 fail closed**，因为 Ollama 的 `/api/chat` 没有可用来强制它的
  `tool_choice` 字段。
- **正典 Ollama Cloud 上拒绝结构化输出。** Ollama 目前在文档中说明其 Cloud 不支持结构化输出，
  且 Cloud 不会强制 `format` 字段，因此对按 schema 提出的请求，OpenCodex 会让其显式失败，而
  不是返回不受约束的自由文本。本地 / 自定义 `ollama-native` 端点保留 Ollama 原生的 `format`
  映射（`json_object` → `"json"`，`json_schema` → schema 对象本身）。

## `openai-responses`

**目标：** OpenAI **Responses API**。**`passthrough: true`** —— 通常原样转发请求与响应，仅对
路由网关应用范围有限的兼容性转换。
**认证：** 规范 OpenAI `forward` 只转发安全的调用方 header allowlist；非规范 `forward` 不会
转发调用方 authorization，只使用已配置的静态 header；`key` 使用已配置的 provider key。

对于非规范 Responses 网关，Codex 的客户端执行型 `tool_search` 声明会作为公共 function tool
以不与现有 function 名称冲突的方式发送；匹配的请求历史和 JSON/SSE function call 会恢复为
客户端私有的 `tool_search` 生命周期。规范 OpenAI forward 路径仍保持原生私有类型不变。

使用 `key` 认证时，[`retryOn429`](/zh-cn/reference/configuration/) 同样适用：流开始前的 429
会等待并先于其他处理或故障转移，在相同 key 上重放完全相同请求，与翻译后的
`openai-chat`/Anthropic 请求路径一致。自定义 `runTurn` 传输不在 HTTP 重试循环之内。

- DeepSeek 的 stateless Responses parser 会收到按 provider 范围的历史归一化：hook 注入的上下文会移动到
  明确的 tool-call/result 批次之后。并行调用保持在其对应输出之前分组，因此每个调用都留在承载
  推理的 assistant 回合中。宽容的 provider 和歧义的（重复、缺失或乱序的）call ID 保留原始输入顺序。

- `forward` URL → `{baseUrl}/responses`。`key` provider 默认保留原有的 `{baseUrl}/v1/responses` 构造。
- `key` provider 可设置经过验证的相对 `responsesPath`；adapter 会移除 `baseUrl` 末尾的一个 `/`，并向 `{trimmedBaseUrl}{responsesPath}` 发送请求。Ark Agent Plan 使用 `baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3"` 和 `responsesPath: "/responses"`。
- `forward` 模式只会转发安全的 header allowlist（`FORWARD_HEADERS`）：authorization、ChatGPT
  account id 和 OpenAI beta/originator/session header。这条 ChatGPT 登录路径也为
  [sidecar](/zh-cn/guides/sidecars/) 提供支持。

## `anthropic`

有关可选 OAuth 兼容设置及系统指令优先级的变化，请参阅[英文规范文档](/reference/adapters/#anthropic)。

**目标：** Anthropic **Messages**（`/v1/messages`）。
**认证：** `key`（默认 `x-api-key`，或设置 `apiKeyTransport: "bearer"` 后使用 `Authorization: Bearer`）或 `oauth`（Bearer + `anthropic-beta`，用于 Claude Pro/Max）。

- 把消息转换成 Anthropic content block（text、base64 image、`tool_use`、`thinking`）。
- **Extended thinking 计算：** Anthropic 要求 `max_tokens > thinking.budget_tokens`。adapter 把
  reasoning effort 映射成 budget（minimal 1024 … max 32000），再计算留有输出余量的安全
  `max_tokens`；启用 thinking 后会**移除 `temperature`/`top_p`**，因为 Anthropic 禁止此组合。
- **自适应 thinking 显示：** 自适应 thinking 模型（Opus 4.7+、Sonnet 5、Fable）会收到 `thinking.display: "summarized"`，因此长时间思考会以 reasoning 增量送达 Chat 和 Responses 客户端，而不是几分钟的 heartbeat。隐藏推理摘要的请求（`reasoning.summary: "none"`）保持提供方默认值。但 `api.anthropic.com` 上的 Opus 5.5 及更高版本默认使用 `display: "updates"`；显式设置 `reasoning.summary` 为 `"concise"` 或 `"detailed"` 时，使用 `"summarized"`，不添加 updates beta。详见 [Opus 5.5 进度更新](/guides/providers/#claude-opus-55-progress-updates)。
- 始终发送 `anthropic-version: 2023-06-01`。流式输出
  `content_block_delta`（`text_delta`、`thinking_delta`、`input_json_delta`）。

## `google`

**目标：** Google **Gemini**、**Vertex AI** 和 Antigravity **Cloud Code Assist**。AI Studio 使用
`/v1beta/models/{model}:streamGenerateContent`，其他模式使用各自的 Google 原生 endpoint。
**认证：** 根据 `googleMode` 选择 API key、Vertex ADC 或 Google Antigravity OAuth。

在仪表盘的 Google Vertex AI 预设中，项目 ID 和位置为可选输入。API key 留空且未设置
`GOOGLE_CLOUD_API_KEY` 时，代理使用 **代理主机**上的 ADC。ADC 还需要项目和位置，可在
表单中填写，或由代理主机上的 `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` 和
`GOOGLE_CLOUD_LOCATION` 提供。添加 provider 不代表凭据或权限已验证。API key 未指定
项目时使用 Vertex express 模式。
仪表盘预设使用以配置的默认模型为起点的静态目录。使用 ADC 时，连接测试会换取一次访问令牌，
能证明凭据可用，但不证明 Vertex 权限；代理用当前 ADC 来源换到过令牌后，provider 显示为已验证。
静态目录下的 API key 不做测试。
已有 Vertex 配置省略 `liveModels` 时会保留通过通用发现端点进行实时发现的原有行为。
设置 `liveModels: false` 使用静态目录，也可在设置页面切换这两种模式。

- 系统提示词 → `systemInstruction`；消息 → `contents[]`（assistant → `model`）；工具 →
  `functionDeclarations`；data URL 图像 → `inline_data`。
- Gemini 省略 tool-call id 时会合成 id。Vertex 与 Antigravity 会保留并重放不透明
  `thoughtSignature`，使 tool-result 后续 turn 保持 reasoning continuity。签名缓存会快照到配置
  目录，因此代理重启后后续 turn 仍可继续。

## `kiro`

**目标：** Kiro 使用的 Amazon CodeWhisperer Streaming `GenerateAssistantResponse` 服务
（`https://runtime.{region}.kiro.dev/`）。
**认证：** Kiro credential 中的 region/profile metadata，加上作为 Bearer 的 Kiro OAuth access
token。

- 构建 Kiro `conversationState`，映射 Codex 工具和工具结果，并发送 Kiro wire 支持的 image block。
- 每条消息最多保留 20 张内联图，整次请求最多 100 张；超限时先省略最早的历史图片，并在受影响的消息中留下文字标记，当前轮次的新图片继续保留。
- 内联图片的 data URL 缺少逗号或图片字节时，会省略该图片，并在对应用户消息或工具结果中留下文字标记；远端图片引用使用另一种标记，两者都不会回显 URL。
- 解码 `application/vnd.amazon.eventstream`，重建 text/thinking/tool event，检测被截断的工具
  JSON。上游不返回 token 数量，因此 usage 采用估算值。
- 经 `fetchResponse` 负责有界重试和分类/脱敏后的错误；非流式 parser 会排空同一 event stream，
  供 web-search loop 使用。
- 每次请求最多发送 48 个客户端工具、96 KB 的转换后工具 JSON，并把每个工具说明截断到 1,024 个字符
  （`gpt-5.6-sol` 为 9,216 个）。通过 tool search 加载的工具和 Codex code-mode 执行工具
  优先入选，被省略的工具会告知模型。在代理环境中设置 `OCX_KIRO_TOOL_BUDGET=off` 可发送完整的
  客户端目录，设置 `OCX_KIRO_TOOL_DESCRIPTION_LIMIT=off` 可发送完整说明。两者都在请求转换时读取，
  对所有 Kiro 模型生效，其他限制保持不变。关闭预算后限制本身消失，不再有需要排序或省略的对象：
  声明的全部工具按声明顺序上线，省略提示也随之消失，声明数量超过 Kiro 上限的客户端会收到上游
  `ValidationException`，而不是被裁剪的目录。请求大小也会随客户端目录增长。这些开关面向已实测
  能接受更大请求的账户，并不能让过大的目录变得安全。
- 移除 Kiro 校验器拒绝的 JSON Schema 关键字（`pattern`、`minLength`、`maximum`、
  `additionalProperties` 等 29 个），但保留探针在对应模型上实测通过的关键字。
  `claude-opus-4.5` 全部保留；`claude-opus-5.5` 保留 Claude Desktop 与 Claude Code 目录使用的 12 个
  （`$schema`、`additionalProperties`、`pattern`、`format`、`minLength`、`maxLength`、`minimum`、`maximum`、`exclusiveMinimum`、`minItems`、`maxItems`、`propertyNames`），已在生产流量中实测；
  `claude-sonnet-5.5` 只保留 `pattern`、`maximum`。其余仍然移除，
  因为没有请求向这两个模型发送过其他关键字。包括其余 Claude id 在内的其他 Kiro 模型全部移除。
  例外按模型和关键字划分，是因为这条 wire 在 reasoning effort 上已经区分 Claude 模型，而 Kiro
  拒绝的关键字不只是丢掉提示，还会让整个请求失败。
### 完成与原生 stop reason

Kiro 的 assistant 文本本身没有可靠的回合结束标记，但终止的 `metadataEvent` 可能带有原生 `stopReason`。
`END_TURN` 和 `STOP_SEQUENCE` 只能证明本次推理已停止；Kiro 也可能给进展文本加上该标记。因此在启用工具的
回合中，普通文本仍作为 commentary，并通过私有完成工具做一次校验。

`END_TURN`、`STOP_SEQUENCE` 或缺失 stop reason 时可以走一次完成兼容路径。其他显式原因已在上游终止本次推理，因此适配器直接报告而不是
再发一次请求：输出 token 上限表现为可继续的 incomplete，上下文窗口耗尽表现为不可重试的 context-length
错误，内容过滤或 guardrail 停止表现为 filtered incomplete。没有真实工具调用却出现的 `TOOL_USE` 被视为
矛盾而非进展。

启用工具时，opencodex 会添加私有 `codex_kiro_final_answer`。重试不会制造空的 assistant/user 回合，
而会保留原始 user/tool-result，并在发送前校验角色交替、非空结构消息以及 tool use/result 配对。
完成工具的回答即使与先前 commentary 完全相同，也会作为 `final_answer` 发出。
当缺少只有用户能提供的决定、信息或澄清而无法继续时，契约同样要求把该问题通过完成工具发出并停止；它也作为结束回合的 `final_answer` 到达，而不是 commentary。

### Reasoning effort

GPT-5.6 系列和 GPT-6 系列（`gpt-6-sol`、`gpt-6-luna`、`gpt-6.1-sol`、`gpt-6.1-terra`）使用
`additionalModelRequestFields.reasoning.effort`，下列 Claude 模型使用
`additionalModelRequestFields.output_config.effort`。`gpt-5.6-luna` 和 `gpt-5.6-terra`
仅通过原生字段发送已验证的 `low`、`medium`、`high` 和 `max`。
这两个模型的原生 `xhigh` 尚未验证，因此仍使用原有的有界 thinking 指令模拟。
`gpt-5.6-sol` 和 GPT-6 系列通过同一个 `reasoning.effort` 字段保留原生
`low`、`medium`、`high`、`xhigh`、`max`。

Kiro 对 `claude-opus-5`、`claude-opus-5.5`、`claude-opus-4.8`、`claude-opus-4.7`、
`claude-opus-4.6`、`claude-sonnet-5.5`、`claude-sonnet-5`、`claude-sonnet-4.6` 和
`claude-haiku-5.5` 在 `low`、`medium`、`high`、`xhigh` 和 `max` 上接受
`output_config.effort`。有一个例外：`claude-opus-4.6` 和 `claude-sonnet-4.6` 拒绝原生
`xhigh`，因此该档位保留模拟 thinking 块。

Kiro 没有 `minimal` 档位。除 `claude-opus-5` 和 `claude-opus-5.5` 外的上述九个模型在
`minimal` 时保留模拟块，而不是让启用原生 effort 之前可用的请求失败。这两个 Opus 5 模型以及使用
原生 effort 的 GPT 模型会在发送任何内容之前以 400 `invalid_request_error` 拒绝 `minimal`。

各接口表达这次拒绝的方式不同。Responses 请求把标明模型和被拒绝 effort 的句子放进
`error.message`。Messages 与 Chat Completions 路径在该位置放代理自己的固定文案
`The provider rejected the request.`，因为这两条路径不会转述适配器的细节，而是用自有文案替换。
只有 Responses 会标明模型和 effort。流式与非流式在所有接口上返回相同内容：拒绝发生在构建上游
请求体时，因此没有打开流，也没有发出上游调用。

调用方的 `ultra` 在解析时转换为 `max`。`pinnedReasoningEffort`、`modelPinnedReasoningEfforts`
和 `modelPinnedEfforts` 固定值在解析后应用；对于使用原生 Kiro effort 的模型，适配器也会将固定的
`ultra` 转为 `max`。对于模拟推理模型，该固定值会被丢弃，请求不带推理信号发送。

`claude-haiku-4.5`、`claude-opus-4.5`、`claude-sonnet-4.5` 以及上面未列出的 Kiro
模型在每个 effort 上都使用模拟推理；提供 effort 选项并不代表原生支持。

## `cursor`

**目标：** 默认使用 `api2.cursor.sh` 上采用 HTTP/2 Connect streaming 的
`agent.v1.AgentService/Run`。配置 `upstreamHttpVersion: "http1.1"`（或 `"h1"`）后，改用
Cursor 的 HTTP/1.1 兼容传输：通过 `agent.v1.AgentService/RunSSE` 接收 server output，并通过
`aiserver.v1.BidiService/BidiAppend` 发送 client message。
**认证：** `provider.apiKey` 或转发 authorization header 中的 Cursor OAuth/access token。

- 使用 `runTurn`，而不是常规 fetch/parse 路径。请求、server event、工具参数、usage checkpoint
  和 client reply 由 `cursor/gen/agent_pb.ts` 中的 `@bufbuild/protobuf` schema 编码，并 frame 成
  Connect message。
- 经 content-addressed blob 重放对话状态，把 server tool call 映射回 Codex，用 protobuf
  `GetUsableModels` RPC 发现实时 Cursor 模型，并且只在 run request 尚未 commit 到 wire 前重试。
- 对不含工具且正常完成的 turn，会在进程本地保存返回的 ConversationStateStructure，并在经过验证的
  线性 continuation 中复用 checkpoint。tool-result turn 会在已知覆盖消息边界时，复用最后一个已完成
  turn 的 checkpoint，并只追加尚未覆盖的 suffix。无 ref 的 prefix lookup 仅在存在已记忆的 Cursor
  conversation 或稳定 client thread（包括受限的 Desktop session/thread fallback），且唯一匹配的
  checkpoint 由同一 provider conversation 所有时才允许；否则执行 full replay。compaction、
  helper/shadow 隔离、account/model 不匹配、ref 缺失、decode 失败、forced-fresh recovery 以及
  invalid_argument 重试也会回退到 full replay。进程重启会丢弃内存 store 并执行 full replay。
  Cursor Connect 不提供权威的 cache_read_tokens，因此 OpenCodex usage 不是 cache hit 计数器。
  受限的 Desktop fallback 只保存进程本地由 HMAC 派生的 owner；原始 session/thread header 与
  OAuth/authorization 材料不会写入 checkpoint state。基于 OAuth 的 live transport 和按账号过滤的
  live model discovery 仍是实验功能；登录与 transport 设置参见[提供商指南](/zh-cn/guides/providers/)
  和 [Cursor 提供商配置](/zh-cn/reference/configuration/providers/#cursor-提供者adapter-cursor)。
  checkpoint 复用本身是自动的，没有用户设置。
- 模型实时发现和推理都会遵守 `upstreamHttpVersion`。`auto`、`http2` 与 `h2` 保持原有 HTTP/2
  transport；只有 `http1.1` 与 `h1` 会选择兼容模式。
- 保留 `cursor/grok-4.5-fast` 作为可选模型，但向 Cursor 发送规范的 `grok-4.5` 模型，并将独立的
  `effort` 和 `fast=true` 值放入 `requested_model.parameters`。
- Cursor 原生本地 filesystem/shell/network 执行默认被拒绝。显式 `mcpServers` 与
  `desktopExecutor` 集成分别需要 opt-in；`nativeLocalExec: "on"` 会启用更广泛的内置
  executor，并绕过 Codex 审批和 sandbox 语义；旧的 `unsafeAllowNativeLocalExec: true` 仅在
  `nativeLocalExec` 未设置时等同。

## `devin`

**目标：** Cognition 的 `exa.api_server_pb.ApiServerService/GetChatMessage`（`server.codeium.com`，Connect 流式）。
**认证：** 来自 `provider.apiKey` 或转发的 authorization 头的 Devin/Cognition API 密钥。登录会先尝试导入已安装 Devin CLI 已持有的凭据：`devin auth login` 会完成 CLI 自身的 PKCE 登录并把 `devin-session-token` 写入它自己的 `credentials.toml`，这与 `SeatManagementService.RegisterUser` 为浏览器登录签发的凭据相同。没有可用的 CLI 凭据时，登录回退到 Auth0 浏览器页面，再通过 `RegisterUser` 把粘贴的令牌换成长期密钥。`devin-cli` 仅作为已弃用的别名保留：`ocx login devin-cli` 仍会路由到 `devin`，以旧 id 保存的配置会在启动时被重写。

- 使用 `runTurn` 而非常规的 fetch/parse 路径。请求与服务端事件由 `devin/cloud-direct/wire.ts` 手写的 protobuf 分帧处理。
- 通过 `GetCascadeModelConfigs` 按账号获取模型；不在套餐内的模型在列表阶段就被过滤，而不是到请求时才失败。
- Cognition 对工具说明有长度上限和精确短语黑名单。适配器会改写已知短语并截断过长的说明。
- 密钥不会刷新。失效后请重新执行 `ocx login devin`。
- 即使走 CLI 导入路径，本地的也只有凭据，请求本身无论哪条路径都发往 Cognition。早期版本曾在 `devin-cli` id 下提供第二个适配器，把请求作为对本地 `devin acp` 子进程的 Agent Client Protocol 会话来执行，现已移除。仍引用该适配器的已保存配置会在启动时重写为 `devin`，包括 `"devin-acp"` 这类自定义名称的行。

## `azure-openai`（别名：`azure`）

**目标：** **Azure OpenAI**。封装 `openai-responses`，因此同样是 `passthrough: true`。
**认证：** 用 `api-key` header 进行 `key` 认证，而非 Bearer。

- 把请求构建交给 Responses passthrough，验证 `baseUrl` 不含未解析的 template placeholder，
  再用 `api-key` 替换 `Authorization`。配置的 URL 直接指向 Azure v1 Responses API，因此 adapter
  不会追加 `api-version`。
- 与 Responses 共用针对其他 provider 所生成推理状态的恢复：收到 `400 invalid_encrypted_content`
  后，去掉该状态（加密内容和推理项的 `rs_…` id）并只重发一次。

## 图像工具（`image.ts`）

支持视觉的 adapter 共用以下 helper：

- `parseDataUrl(url)` —— 把 `data:<type>;base64,<data>` URL 拆成 `{ mediaType, base64 }`，供
  Anthropic/Google image block 使用。
- `contentPartsToText(content)` —— 为纯文本工具消息把 content part 扁平化成文本。未描述的图像
  会变成简短的 `[image]` marker，而不是导致 token 暴涨的 base64 blob。
