---
title: "组合：故障切换与负载均衡"
description: 将一个虚拟模型路由到多个 provider，用于故障切换或加权负载均衡。
---

**combo** 是一个虚拟模型，它前置了一组按顺序排列的真实 provider/model 目标。你的客户端请求 `combo/<id>`；opencodex 会选择一个目标，将请求重写为那个具体的 `provider/model`，并且在第一个目标出现可重试失败时，可以改试另一个目标。

这在以下场景很有用：

- **故障切换：** 优先使用一个模型，同时保留备用模型。
- **负载均衡：** 以加权批次在多个模型或 provider 之间分散成功请求。

combo 位于正常 provider 路由之前。如果你还不熟悉 `provider/model` 选择器，请先阅读 [模型路由](/guides/model-routing/)。

## 查看实际出答模型

在 **模型 → 组合** 打开 **显示实际出答模型**。默认关闭，一个开关适用于新旧组合、路由策略和模型重定向。
例如，Codex 回复末尾的 `组合 · GPT-6.2 Sol · 路由档位 Low` 表示最后成功出答的是 Sol。
路由档位只说明路由请求。能核对发出值时会注明「已发，未确认」，无法确定时显示「档位未报告」。

开启时采用当前面板语言。主动切换语言会影响此 Hub 的新标签。另一个窗口打开页面时会显示实际生效的语言，可一键同步。
模型名和档位值保持原样。标签随正文复制和保存，关闭不会改写历史。通过支持的入口回传历史时，
会移除助手末尾符合格式的标签，手写完全相同的后缀也可能被移除。

支持本机回环入口的 Responses HTTP 流式和非流式响应。成功直连 WebSocket、直接选择固定型号、
工具调用、结构化输出、取消或无法确认出答模型时不加标签。

## 60 秒快速上手

这个示例创建 `combo/main`，Anthropic 在前，OpenAI 在后。两个 provider 都必须已经存在并启用。

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

默认策略是故障切换，所以正常请求会发往 `anthropic/claude-opus-4-8`。如果这次尝试出现可重试失败，opencodex 可以切换到 `openai/gpt-5.6-sol`。

在任何你通常会提供模型 id 的地方，都可以使用这个虚拟模型：

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

确认已保存的定义：

```bash
ocx combo show main
```

:::tip
先使用故障切换和相等权重。只有在你确实想要分散流量时，再切换到轮询；只有在相等分配不合适时，再添加权重。
:::

## combo 名称的工作方式

`ocx combo set <id>` 中的 combo id 必须以字母或数字开头。之后可以包含字母、数字、`.`、`_` 或 `-`，总长度最多 64 个字符。其规范模型 id 始终是 `combo/<id>`；例如，id `main` 会变成 `combo/main`。

在配置 combo 时，`combo/` 命名空间是保留的。名为 `combo` 的 provider 不能占用它，而 combo id 也不能与已配置的 provider 名称重复。

可选的别名会为 combo 提供不同的公开模型名。别名：

- 使用与 id 相同的字符集；
- 可以是无斜杠形式，例如 `daily-fast`，也可以包含一个 `/`，例如 `team/daily-fast`；
- 不能是 `combo` 或以 `combo/` 开头；
- 不能与其他 combo 别名重复；并且
- 通常不能是以 `gpt-`、`o1-`、`o3-`、`o4-` 或 `codex-` 开头的裸原生 OpenAI 系列名称；
  唯一例外是下方显式启用的 Desktop 兼容模式。

即使设置了别名，规范的 `combo/<id>` 形式仍然可以解析。规范查找会先于别名匹配，因此别名不能抢占另一个 combo 的规范 id。

:::note
别名只会改变客户端请求的公开名称，不会改变 combo 存储的 id，也不会改变其背后的具体 provider/model 选择器。
:::

## Codex Desktop 原生 allowlist 兼容模式

部分 Codex Desktop 版本会在 app-server 已经加载 `model_catalog_json` 后，再用远程
`available_models` allowlist 过滤选择器。这会让普通的 `Nova1/...` 路由模型在 CLI 中可用，
却不出现在 Desktop。可以显式让一个 combo 接管对应的裸原生 slug：

```bash
ocx combo set nova-sol \
  --targets Nova1/codex/gpt-5.6-sol \
  --alias gpt-5.6-sol \
  --native-alias \
  --display-name 'Nova1 - codex-gpt-5.6-sol'
```

该模式默认关闭，同时要求 `--native-alias` 和非空显示名称。alias 必须是当前 opencodex 版本
明确支持的原生 model id；只有原生系列前缀还不够，因为移除 alias 时必须能恢复权威 metadata。
如果路由目标的 discovery 只返回 model id，兼容行会从被接管的原生 id 补齐缺失的 context、
modality 和 reasoning metadata；目标显式声明的限制仍然优先，因此不会抬高 context cap 或覆盖
已经声明的能力。
`gpt-5.6-sol` 请求会先解析到
`combo/nova-sol`，catalog 中只保留一条带明确 Nova 标签的裸行。`combo/nova-sol` 用于禁用
这个 combo；`disabledModels` 中裸的 `gpt-5.6-sol` 仍只表示原生 OpenAI 行，不会误禁 combo。
配置任意 native alias 后，其他已禁用的裸原生行也会从有效 catalog 中移除，而不是仅标成
`visibility: "hide"`，从而防止 Desktop 无视隐藏标记后把它们重新显示出来。账户限定的
`main/gpt-5.6-sol` 仍是真实 OpenAI 路由。删除 combo 后，下次同步会恢复正常原生身份。

## Codex 账户命名空间目标

目标的 `provider` 可以填写 `codexAccountNamespaces` 中配置的选择器，而不是物理 provider 键。OpenCodex 通过直接 `<selector>/<model>` 路由相同的账户解析所有者解析它：目标使用规范的 `openai` provider，且只使用映射的已保存 Codex 账户，并将裸原生模型 ID 发往上流。只有裸原生 OpenAI 系列模型 ID 有效，并且规范的 `openai` provider 必须已配置并启用。

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

两个选择器可以把同一模型指向不同账户；重复校验会区分不同绑定，而普通重复的 `provider/model` 目标仍视为重复。若映射账户缺失、已删除、已暂停、额度耗尽、冷却中、需要重新认证或不可用，该目标会被视为不可用，只会故障切换到 combo 的其他目标，绝不会回退到默认账户或同一目标内的其他账户。解析出的账户在派发期间保持固定；修改映射从下一次请求生效；从已保存配置中移除选择器会使 combo 校验失败，加载器会像处理未配置的目标 provider 一样丢弃该 combo。物理 provider 目标保持原有行为。

## 选择策略

无法保留强制 `tool_choice` 的目标会在发送前跳过；如果所有目标都不兼容，则返回说明该限制的错误。判断会考虑仅支持 `auto` 选择的 Chat 模型，以及 OpenAI 虚拟模型实际发送到上游的模型策略。直接 hosted/MCP 选择、`tool_search` 和无效选择值的处理范围请参阅[英文基准说明](/guides/combos/#failover-ordered-primary-and-backups)。

### 故障切换：按顺序的主目标和备用目标

`failover` 会按配置顺序选择第一个合格目标。当 provider 存在、已启用、未处于冷却中，并且能够满足任何特殊请求约束时，该目标就是合格的。权重和 `stickyLimit` 不影响这种策略。

给定以下顺序：

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

每个请求都会先从 Anthropic 开始。Anthropic 的可重试失败会把该请求切换到 OpenAI；OpenAI 的可重试失败则可以切换到 Google。终止性错误会立即停止，而不会尝试剩余目标。

提供方的 HTTP 400 响应仍可能是针对特定目标的。OpenRouter 的不透明提供方包装（带有数字 `code: 400`、无 `type` 且 `metadata.raw: "ERROR"` 的 `Provider returned error`）会被视为目标特定的，允许 combo 尝试下一个目标而无需冷却失败的目标。带类型的未编码 400、已知的格式错误的 `response_format` 模式错误，以及根层自行声明终止代码的封装仍为终止性错误；根层自行声明跳转信号（`model_not_found`、`insufficient_quota`、`usage_limit_exceeded`、`free_rate_limited`、`input_admission_refused` 或 `unsupported_input_modality`）不会新增判定，空代码视为无代码。本指南后面描述的已识别目标不兼容情况仍会继续推进。

### 轮询：平滑的加权批次

`round-robin` 使用平滑加权轮询。更大的目标权重会让该目标在长期内获得更大的份额，但不会把它的全部份额一次性作为一个很长的连续块发送。`stickyLimit` 控制在下一次加权选择之前，有多少个成功请求会继续停留在当前选中的目标上。

创建一个 2:1 的 combo，并让每批包含两个成功请求：

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

把目标记为 **A**（权重 2）和 **B**（权重 1）时，前六次加权选择是 `A, B, A, A, B, A`。由于 `stickyLimit` 为 2，每次选择都会持续两个成功请求：

| 成功请求 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 目标 | A | A | B | B | A | A | A | A | B | B | A | A |

长期占比仍然是 2:1。一次可重试失败会结束当前 sticky 批次，使该目标进入冷却，并为同一个请求选择另一个合格目标。

:::caution
权重是相对值，不是百分比。权重 `2,1` 和 `200,100` 表达的是同样的比例。优先使用能清晰表达意图的小数值。
:::

### `random`：按请求进行加权抽取

`random` 会按与 `weight` 成比例的概率，为每个请求抽取一个合格目标。每个请求都是独立抽取，因此流量会分散到各个目标，而不会形成 `round-robin` 的确定性模式或粘性。`stickyLimit` 不影响此策略。

### `least-used`：优先成功次数最少的目标

`least-used` 会将每个请求路由到合格目标中，由当前 opencodex 进程记录的成功请求数最少者。进程重启后计数从零开始，计数相同时保持配置顺序。`weight` 和 `stickyLimit` 不影响此策略。

### `reset-window`：跟随最近的额度重置

`reset-window` 会将每个请求路由到合格目标中，其缓存的提供商额度快照显示下一个窗口最早重置者（五小时、每周、每月或自定义窗口）。这样会优先消耗最先刷新额度的提供商。没有最新额度数据的目标以及并列目标会保持配置顺序。`weight` 和 `stickyLimit` 不影响此策略。

此排序和发送前的提供商排除，需要适用于当前单个 API 密钥全部模型推理的最新限额信息。OAuth／当前账户摘要、转发调用方凭据的路由、多密钥以及凭据或目标地址已改变的快照，在这项提前判断中仅供显示。通过 `Authorization`、`x-api-key` 或 `x-goog-api-key` 请求头覆盖凭据时也适用相同规则；仅用于搜索或 MCP 的窗口不参与判断。如果所有符合条件的目标都没有适用的重置时间，则按配置顺序选择。实际账户选择和重试仍执行正常限制。

### JEV 订阅回退与额度节奏

两个独立的 JEV 专用选项默认关闭：

```bash
ocx combo set jev-auto --jev-subscription-fallback on --jev-quota-pacing on --json
```

- `jevSubscriptionFallback` 会在 `combo.targets` 中每个匹配的已启用、非计量订阅目标中，所有可通过该路由到达的可用账户都确认耗尽后，才向 JEV 提供付费 API 目标。启用回退的 Anthropic 路由可以包含可到达的普通池账户，而严格路由仅限其声明的路由账户。未包含在 `combo.targets` 中的匹配订阅池（例如未列入的 `anthropic2` 目标）不会阻止回退。支持同模型的标准 `openai` Codex 池与 `openai-apikey`，以及 `anthropic` OAuth 池与 `anthropic-apikey`；`anthropic2`（Pool 2）在作为已启用、非计量目标列入时也会作为 `anthropic` 订阅对等项匹配。会检查每个匹配的订阅对等项：即使主池已耗尽，只要 `anthropic2` 仍可用，付费回退就会保持阻止状态；`anthropic2` 使用其路由拒绝证据，而不是主池快照。缺少或过期额度、临时失败、参考分数和速度预测都不会解锁付费推理；已确认耗尽的订阅目标会跳过，重置恢复额度后重新回到 JEV。现有付费同意、回退策略和目标限制仍作用于实际发送。
- `jevQuotaPacing` 使用与自动速度相同的本地历史和默认 5% 余量，在每个适用重置前选择可维持的最快允许速度。手动速度不会覆盖它。缺少、过期或不足的证据、不支持的路线以及付费 API 回退保持 Standard，原生 Chat 与 Messages 路线同样使用 Standard。不会向决策后端发送账户标识、使用历史或预测。如果单独启用 `decisionQuotaSignals`，只会发送参考额度信息：层级、可用使用百分比、窗口和重置延迟。

省略字段会在无关的 JEV 保存中保留；`false` 或 API `null` 会清除开关，切换离开 JEV 会移除两项。

## 目标失败时会发生什么

combo 失败分为 **跳转** 失败和 **终止** 失败。

| 结果 | 行为 |
| --- | --- |
| HTTP 401、403、404、408、429，或任何 5xx | 使该目标进入冷却，并跳转到下一个合格目标。 |
| HTTP 410，并明确表明模型已到生命周期终点、retired、deprecated、sunset、decommissioned 或不再可用 | 仅冷却该目标并继续跳转。无关的 410 仍然是终止错误。 |
| 被分类为认证、订阅、配额、速率限制、过载或上游服务器错误 | 即使仅凭状态码不足以判断，也会使该目标进入冷却并跳转。 |
| 提供方或网关的 HTTP 400 或 422 审核判定（结构化的 `moderation_refusal` 或 `content_filter` 代码；只有审核文字而没有该代码时仍会停止） | 不冷却该目标，尝试下一个目标；其他提供方的过滤器可能接受该提示。若同一响应体中还带有终止性拒绝（cyber 或 bio 策略、`invalid_prompt`、`content_policy_violation`、安全系统文字），仍会停止。 |
| 客户端取消（499）、`origin_rejected`、cyber-policy 拒绝、或其他无效请求 | 停止并返回错误；换其他目标也无法让请求变得有效。 |
| 输出前确认的上下文超限（包括 HTTP 400） | 不冷却该目标，尝试下一个尚未尝试的合格目标；耗尽后返回第一个确认的 HTTP 400 上下文错误（其他状态码的上下文拒绝也会切换到下一个目标，但不会被保留）。 |
| HTTP 400 明确表示使用 ChatGPT 账户运行 Codex 时不支持该模型 | 在输出提交前尝试下一个已配置目标。完整拒绝句必须位于 `detail`、`error.message` 或纯文本中；同时包含 `detail` 与 `error` 的混合封装仍会终止请求。此原因本身不会将账户标为需要重新登录，也不会让供应商的所有模型进入冷却。 |
| 结构化 HTTP 400，明确拒绝 `user`、对 `reasoning.effort`/`reasoning_effort` 返回不支持值、返回模型特定图像输入拒绝（`param: input`），或拒绝该路由无法读取的输入媒体（`unsupported_input_modality`） | 对于 reasoning effort 拒绝，在发送预算允许的情况下先在同一目标上尝试下一个更低的已发布档位；若所有档位均未成功，在拒绝符合已识别的兼容形式时在提交输出前跳转且不记录冷却时间，否则保持终止。其他列出的不匹配直接跳转且不记录冷却时间；参见下方可选参数兼容性。 |
| 由进程内适配器（`runTurn`）执行的 Responses 回合中，当前请求未声明的第一个工具调用（在任何输出和不可重放的副作用之前） | 让该目标进入冷却，并以相同的工具目录跳转到下一个目标。出现可见输出或不可重放的副作用之后，拒绝即为最终结果。Chat Completions 和 Anthropic Messages 请求不受影响。 |
| 任何其他未分类错误 | 停止并返回错误。 |

未设置 `cooldownMs` 时，发生跳转的目标使用上游回退值：对于上游代码为 `1302` 或 `1305` 的请求速率限制 429，等待 5 秒；账户配额窗口已耗尽时，等待 10 分钟；其他情况等待 60 秒。配额窗口耗尽通过上游代码（`usage_limit_exceeded`、`usage_limit_reached`、`1308`）或文本 `usage limit reached` 识别，与 HTTP 状态码无关：ChatGPT Codex 后端会把已耗尽的窗口报告为 502，而不是文档所述的 429。已经会让整个提供方失效的凭据和计费失败（`invalid_api_key`、`insufficient_quota`、`payment_required` 等）也使用同样的 10 分钟冷却。设置后，只要不存在可用的上游 `Retry-After` 或 Codex 重置信号，就会应用 `cooldownMs`，包括这些请求速率限制 429。接受数字形式的 `Retry-After` 秒数和 HTTP-date 值，显式上游 `Retry-After` 最多 24 小时；重置推导、配置和回退冷却最多 10 分钟。优先级从强到弱依次为：显式 `Retry-After` → Codex 重置标头（`x-codex-primary-reset-at`、`x-codex-secondary-reset-at` 或 `x-codex-tertiary-reset-at`）→ combo 的 `cooldownMs`（已设置时）→ 配额窗口耗尽或凭据/计费失败时的 10 分钟冷却 → 上游速率限制代码 `1302`/`1305` 的 5 秒请求速率限制回退值 → 60 秒默认值。配额窗口会被优先判断，因此同时带有请求速率限制代码和用量上限文本的失败会冷却 10 分钟，而不是 5 秒。有效的即时指令 `Retry-After: 0` 会保留为上游即时指令，不会被配置的冷却替换。

当前请求不会再次重试同一个已经尝试过的目标——但有一个例外：设置了 `waitForCooldownMs` 的单目标 combo 由于没有可故障转移的替代目标，可以在同一请求内该目标的冷却结束后重试其唯一目标。请求本地的兼容性拒绝仍然直接返回而不重试。后续请求会跳过它，直到冷却结束。已过去的 HTTP-date `Retry-After` 同样会像 `Retry-After: 0` 一样保留为上游即时指令。设置 `waitForCooldownMs` 后，后续请求可以等待最早恢复资格的目标的冷却，单次选择尝试最多等待该上限，然后重新选择一次。因此，多次故障切换跳转的请求总共最多等待 `hops × waitForCooldownMs`。默认值为 `0`；当所有合格目标都处于冷却中时，请求会立即失败并返回 HTTP 503；该 `combo_unavailable` 503 会带有 `Retry-After` 标头，其值等于剩余冷却时间最短的目标，向上取整为整秒，最小值为 1 秒。等待不加入抖动，因此可能同时唤醒。请求中止会取消这次等待并返回正常的 `client_cancelled` 响应；取消后不会调度备用目标。combo 目标冷却是按 combo 区分的状态，与原生账户路由使用的账户级 Codex 配额冷却彼此独立。它会连同绝对到期时间保存到 opencodex 主目录下的 `combo-cooldowns.json`，因此重启后仍保持到该时间；共享同一主目录的代理不会缩短彼此的冷却。保存、重命名或删除 combo 会清除其冷却。

上述 HTTP 503 规则适用于尚未尝试任何目标时。确认 HTTP 400 上下文拒绝后，若合格目标或发送预算耗尽，会以 `context_length_exceeded` 返回第一个此类拒绝，优先于后续可重试错误（包括配额错误）。剩余目标无法重放推理或缺少计费使用同意时也适用。取消、后续致命拒绝和明确的回退策略拒绝仍会立即停止；不会向未经同意的计费目标发送请求。

:::note
故障切换是有边界的。它有助于处理特定目标的可用性、认证、配额和过载失败；它不会掩盖调用方错误或策略拒绝。
在非 combo 的 Responses 请求上，allowlist 中的 xAI 策略 403 会在 Codex 将其当作传输失败重试之前被改写为 HTTP 200 `incomplete/content_filter`；见 [xAI policy refusals](/reference/proxy-formats/#xai-policy-refusals)。combo 跳转仍把原始 HTTP 403 分类为跳转。
:::

对于流式请求，上游 HTTP 状态并不是最终决定。OpenCodex 只会缓冲所选子目标在开始输出前的一段有上限的 Responses SSE。若在任何文本、推理、工具调用或其他输出事件开始之前收到可重试的 `response.failed` 终止事件，该次尝试会被记为失败，combo 可以继续尝试下一个合格目标。一旦输出开始或预输出缓冲区达到上限，当前目标就会被提交；之后的流错误不会在其他提供商上重放，从而避免重复文本和重复执行工具。

## 默认推理力度

当 combo 配置了非 null 默认值且目标支持列表已知且非空时，`defaultEffort` 会填充省略的 `reasoning.effort`。目标支持配置值时保留该值，否则选择不高于配置值的最高支持档位；若不存在更低档位，则使用最低支持档位。未知或空列表不会注入默认值。

默认值注入保留已有 effort 和其他 reasoning 字段。下述能力归一化可单独移除不支持的 effort/thinking 控制。默认值支持 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`；省略字段或设为 `null` 可关闭注入。


## 混合 reasoning 能力

`reasoningEffortMode` 默认为 `"strict"`，发布所有目标 effort 列表的交集，包括显式空列表。`"adaptive"` 在计算交集时排除空列表，让混合 combo 保留选择器。未知列表在两种模式下都不限制目录交集。

发送时，显式空列表在两种模式下都会移除 effort 和 thinking 控制；未知列表仅在 adaptive 下移除这些控制。`reasoning.summary` 和其他非 effort 字段保持不变，已知非空目标继续按现有规则解析 effort。strict 的未知目标及普通 native Chat 的未知声明保留调用方控制。默认值填充不会覆盖现有 effort，但能力归一化可移除不支持的控制。

## 图片 / 多模态能力

默认情况下，combo 会发布其目标 **input modalities 的交集**（只有当每个目标都声明支持图片时，图片才会启用）。设置 `imageInput: "disabled"` 可在目标均支持图片时仍强制仅文本——目录会从 `inputModalities` 中去掉 `image`，带图请求会在分发前以 HTTP 400 拒绝。`"auto"`（或省略该字段）保持自动交集。

## 加密的 v2 子代理任务

对于 Codex v2 子代理，有一个重要限制（[issue #92](https://github.com/lidge-jun/opencodex/issues/92)）。原生父进程只能把新启动 worker 的任务，以为原生 ChatGPT 后端生成的密文形式发送出去。外部 provider 无法读取那段负载。

对于这类请求，combo 会把合格目标筛选为规范的原生 ChatGPT 路由，即使在一次可重试失败之后也是如此。如果 combo 没有任何具备解密能力的目标，opencodex 会在分发前停止，并返回 HTTP 400：

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

这样可以防止任务被发送到无法接收可读指令的 provider。可读的明文任务则使用正常的 combo 策略。

你有四种恢复方式：

1. 为子任务选择一个原生 ChatGPT 模型。
2. 向 combo 添加一个规范的原生 ChatGPT 目标。
3. 使用 v1 接口在不同 provider 之间委派。
4. 如果你控制调用方，请把任务作为明文 v2 `agent_message` 内容重新发送。

有关 v1/base/v2 模式以及完整的加密任务工作流，请参见 [子代理接口](/guides/sub-agent-surface/)。

<a id="operator-model-profiles-and-cost-tiers-for-jev"></a>

## JEV 的运营方模型档案与成本层级

每个 JEV 目标可以带有可选的 `modelProfile` 备注（最多 512 个字符）和可选的相对成本层级 `costTier`（`"low"`、`"medium"` 或 `"high"`）。默认情况下，没有内置档案的目标仍被描述为能力未指定。TypeSafe、System One 和模型决策会通过 `state.operator_notes` 收到该备注，而 Decisions 选项描述会追加原始备注。在 JEV combo 上设置 `decisionTrustModelProfiles: true` 后，会按后端应用受信任档案契约：

- TypeSafe 和 System One：当不存在内置档案时，去除首尾空白的备注会填充该目标的 `instructions.model_profiles` 条目。内置档案保持权威，运营方备注只补充而不替换它。
- Decisions 端点：各选项描述使用解析后的档案（内置档案，若不存在则为运营方备注）代替原始备注。
- opencodex 模型：仅在该开关启用时，各选项描述才包含解析后的档案。如果扩展后的模型负载或序列化调用信封（包括可选 reasoning 字段）超过 64 KiB，后端会从原始含额度数据的行重试且不扩展受信任档案。重建的请求只有在不超过 64 KiB 时才会发送给模型；否则 JEV 不调用模型，直接返回 `invalid` 回退结果。

开关未设置或为 `false` 时不会添加受信任档案扩展；若成本层级也省略，决策负载保持不变。

`costTier` 是运营方可选的相对资源成本层级：`"low"`、`"medium"` 或 `"high"`。存在时会作为 `cost_tier` 加入结构化条件，并在描述条件、Decisions 选项描述和模型后端选项描述中加入相对成本说明；它绝不会改变资格、回退顺序、effort 允许列表或提供方计费与额度策略。`decisionTrustModelProfiles` 未设置或为 `false` 且省略 `costTier` 时，决策负载保持不变；`null` 可通过 API 或 `--targets-file` 清除 `costTier`。两者都仅适用于 JEV 且需要显式启用。

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

请在现有 JEV combo 上运行该命令。

## 管理 combo

### Dashboard

打开本地 dashboard 并选择 **Models → Combos**。该工作区可以创建、编辑、重命名和删除 combo。模型选择器使用包含隐藏模型的完整目录：显示／隐藏设置只影响对外模型列表，不影响 Combo 内部选择，选中隐藏模型也不会将其对外显示。目标选择器仍排除已禁用的提供方、嵌套 combo 和仅用于决策服务的 JEV 提供方。

每个目标还会显示实时额度徽章：**可用**、**额度已用尽**或**额度未知**。只有当每个可用目标均有当前有效的服务器确认，表明其所配置凭据的推理限额已耗尽时，编辑器才会因额度而禁止保存和创建。仅供显示的账户、模型、搜索和 MCP 额度，以及缺失或已过期的路由依据，都不会触发此限制。此限制会在适用的重置时间或数据有效期结束时解除，并在页面变为活动或可见状态时重新检查；刷新会同时重新加载 Combo 数据和额度。dashboard 编辑器目前还不能设置 `cooldownMs` 或 `waitForCooldownMs`；在后续 UI 完成前，请使用配置文件或管理 API。

### CLI

主要命令如下：

```bash
ocx combo list
ocx combo show <id>
ocx combo set <id> --targets provider/model[:weight],...
ocx combo remove <id> --yes
```

`set` 也接受 `--strategy`、`--sticky`、`--effort`、`--alias`、`--native-alias`、
`--display-name`、`--description` 和 `--rename-from`。将 `--effort`、`--alias`、`--display-name` 或 `--description` 的值设为
`-` 可清除该字段。`--native-alias` 必须配合当前受支持的裸原生 alias 和非空显示名称使用。
`create` 和 `update` 是 `set` 的别名；`delete` 是 `remove` 的别名；同样的子命令也可通过
`ocx route combo` 使用。

### Management API

无头客户端会对 `/api/combos` 使用 `GET`、`PUT` 和 `DELETE`。`GET` 会列出规范化后的 combo 定义，`PUT` 会创建或替换一个定义（也可以重命名一个），`DELETE` 则使用 id 查询参数。认证以及请求/响应细节请见 [Management API 参考](/reference/management-api/)。如果 `PUT` 请求体省略 `cooldownMs` 或 `waitForCooldownMs`，API 会保留该 combo 已存储的值；要更改它，请显式发送一个值。显式设置的 `cooldownMs`（即使是 `60000`）会按原值持久化，因为它会覆盖请求速率限制回退值。已存储的 `cooldownMs` 只能通过编辑配置文件删除；如果 `PUT` 显式发送 `0`，`waitForCooldownMs` 会恢复为默认值，因为稀疏序列化器会省略这个默认值。省略字段会保留对应值，dashboard 目前还不能设置这两个参数。省略 `defaultEffortMode`、`reasoningEffortMode`、`imageInput` 或 `cooldownWaitPolicy` 同样会保留已存储的值，重新提交的目标如果不带 `lastResort`，也会保留该目标的标记（按 provider 和模型匹配）。dashboard 始终发送 `imageInput` 和 `reasoningEffortMode`，因此在 dashboard 中将其切回 `auto` 或 `strict` 仍会替换已存储的值。

如需查看完整的持久化配置，请参见 [配置](/reference/configuration/)。

## 配置参考

combo 会存储在顶层的 `combos` 对象中，并以 combo id 作为键：

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| 字段 | 必填 | 默认值 | 规则 |
| --- | --- | --- | --- |
| `targets` | 是 | — | 非空、有顺序的数组，元素为已配置的 `{ provider, model, weight? }` 目标。重复的 provider/model 对会被拒绝。 |
| `targets[].weight` | 否 | `1` | 1 到 10,000 的整数。`round-robin` 和 `random` 会使用它；`failover`、`least-used` 和 `reset-window` 会忽略它。 |
| `targets[].lastResort` | 否 | `false` | 标记为仅在紧急情况下使用的目标。未设置 `cooldownWaitPolicy` 时不生效。它不会永久排除该目标：当没有普通目标可用时，仍会照常派发。 |
| `strategy` | 否 | `"failover"` | `"failover"`、`"round-robin"`、`"random"`、`"least-used"`、`"reset-window"` 或 `"jev"`。JEV 只决定首个符合条件的目标和 effort；后续尝试由普通 Combo fallback 处理。 |
| `stickyLimit` | 否 | `1` | 每次 `round-robin` 选择可连续处理 1 到 100 个成功请求。仅适用于 `round-robin`。 |
| `cooldownMs` | 否 | 未设置 → 上游回退值（请求速率限制代码为 `1302`/`1305` 的 429 为 5 秒，配额窗口耗尽或凭据/计费失败时为 10 分钟，否则为 60 秒） | 1 到 600000 的整数。设置后，只要没有可用的上游 `Retry-After` 或 Codex 重置信号，就会作为每个目标的冷却时间应用，包括请求速率限制 429；未设置时使用上游回退值。 |
| `waitForCooldownMs` | 否 | `0` | 0 到 600000 的整数。在返回 `combo_unavailable` 前等待最早恢复资格的冷却中目标的最长时间；请求中止会取消等待。 |
| `cooldownWaitPolicy` | 否 | 未设置 | `"before-last-resort"` 会在普通目标处于冷却中、且其剩余时间在 `waitForCooldownMs` 之内时，推迟使用标记为 `lastResort` 的目标。标记为 `lastResort` 的目标只有在没有普通目标可用时才会使用。仅此字符串生效。推迟等待与普通等待在每次选择中共用同一个 `waitForCooldownMs` 预算。 |
| `defaultEffort` | 否 | `null` | `low`、`medium`、`high`、`xhigh`、`max` 或 `ultra`；仅当调用方省略 effort 且目标声明支持时才会应用。 |
| `reasoningEffortMode` | 否 | `"strict"` | `strict` 或 `adaptive`；选择混合能力交集和目标级控制归一化。 |
| `imageInput` | 否 | `"auto"` | `"auto"` 或 `"disabled"`。`"auto"` 仅在每个目标都支持图片时发布图片能力；`"disabled"` 强制仅文本（从对外能力中去掉图片，并在分发前拒绝带图请求）。 |
| `alias` | 否 | 无 | 可选的、已修剪的公开模型 id；使用上面的别名规则。空值会以“无别名”形式存储。 |
| `nativeAlias` | 否 | `false` | 显式允许当前受支持的裸原生 alias 接管路由和 catalog 优先级；绝不会根据 alias 自动推断。 |
| `displayName` | 否 | 无 | 仅用于 catalog 展示的有界标签；`nativeAlias` 为 true 时必须非空。 |
| `description` | 否 | 无 | 仅用于 catalog 展示的行描述，限制与 `displayName` 相同。未设置时保留生成的 `Routed via opencodex → combo (combo).` 文本。 |
| `jevSubscriptionFallback` | 否 | `false` | 仅 JEV，默认关闭。付费 API 目标需要付费同意，并且 `combo.targets` 中每个匹配的已启用、非计量订阅目标都已确认耗尽；未包含的 `anthropic2` 目标不会阻止回退。缺少或过期额度、临时失败和预测都不会解锁。 |
| `jevQuotaPacing` | 否 | `false` | 仅 JEV，默认关闭。选择预计能维持到每个适用重置的最快允许速度；缺少证据或付费 API 回退时使用 Standard。 |

## 故障排查

### 为什么 `combo/<id>` 会返回 404？

combo id 不存在。响应是 HTTP 404，类型为 `invalid_request_error`。运行 `ocx combo list`，检查拼写和大小写，并确认你的管理命令写入的是同一个正在运行、并接收模型请求的 opencodex 实例。

### 为什么会收到 `combo_unavailable`？

当前每个目标都不可用：例如，它的 provider 被禁用、它正在冷却、它已经在这次请求中被尝试过，或者加密的 v2 任务把它排除了。检查目标的 provider 状态和最近的上游错误。对于冷却，请先遵循响应中的 `Retry-After` 值。Codex 重置标头的优先级也高于 `cooldownMs`；只有在两个上游信号都不可用时，才应用已配置的 `cooldownMs`，未配置时应用上游回退值（请求速率限制代码 `1302`/`1305` 为 5 秒，配额窗口耗尽或凭据/计费失败时为 10 分钟，否则为 60 秒），显式 `Retry-After` 最多 24 小时，其他冷却最多 10 分钟。

### 为什么我的别名被拒绝了？

先检查别名语法和保留名称。重复别名或无效形状会被拒绝并返回 HTTP 400。首段是已配置 Codex 账户命名空间的带斜杠别名会被拒绝并返回 HTTP 409；请选用不同的别名命名空间。CLI 和 dashboard 会显示服务器返回的精确校验消息。

### 为什么故障切换在第一次错误后就停止了？

该错误是终止性的，而不是针对目标的。修复无效输入、处理策略拒绝，或者纠正被拒绝的请求来源。对于这些情况，combo 不会继续跳转。

## 可选参数兼容性

一般 400 错误仍会终止请求，但 OpenRouter 的不透明提供方包装（带有数字 `code: 400`、无 `type` 且 `metadata.raw: "ERROR"` 的 `Provider returned error`），或明确拒绝 `user`、对 `reasoning.effort`/`reasoning_effort` 返回不支持值、返回模型特定图像输入拒绝（`param: input`），或拒绝该路由无法读取的输入媒体（`unsupported_input_modality`）的结构化错误，以及完全匹配的供应商包 `{"code":"invalid-argument","error":"Invalid reasoning effort."}`，可在输出提交前跳转。当 combo 目标拒绝所请求的 reasoning effort 时，combo 首先在共享发送预算内、每次拒绝退一个档位地在该目标上重试下一个更低的已发布 effort 档位；这适用于所有识别出的 effort 拒绝。如果更低档位均未成功，符合上述形式之一的拒绝将前进到另一个目标而不冷却被拒绝的目标，在下一档位无剩余发送额度时保留该目标的原始 400；其他 effort 拒绝保持终止。以 `unsupported_input_modality` 拒绝媒体的路由以相同方式跳转。这些是针对该请求的不匹配，并非目标不健康的证据。直接请求保留其单次 effort 降级修复。兼容性恢复不会隐式将 `none` 改为其他 effort，也不会将 combo 跳转扩大到任意无效请求。安全策略拒绝、取消以及已经开始的输出仍不可重放。单目标请求仍返回未解决的上游拒绝。

[Canonical compatibility details](/guides/combos/#request-local-target-compatibility).

## 冷却恢复预约

通过 `cooldownReprobe: { enabled: true }` 启用的恢复尝试只属于预约它的请求；其他请求仍受已保存的冷却限制。预约会在冷却等待和 JEV 选择期间保留。目标在等待期间重新可用时，只要其冷却记录没有变化，就仍可重试；新的冷却记录会使该目标的预约失效。成功后，只清除实际响应目标未改变的冷却记录；未尝试的目标和新的失败仍保留冷却。提供方禁用、配额、请求资格和取消检查仍然生效。请参阅[设置与限制](/guides/combos/#retry-all-cooled-targets-opt-in)。

## 推荐组合

在组合工作区，可为多个提供商共享的模型生成故障转移草稿，或向现有组合添加缺少的目标。关闭的卡片会在当前浏览器中隐藏。排除的提供商保存在 `config.json` 的 `comboSuggestionExcludedProviders` 中。现有成员会保留，按量计费的建议目标遵循授权规则。
