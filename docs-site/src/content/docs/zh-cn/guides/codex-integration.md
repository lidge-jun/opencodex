---
title: Codex 集成
description: opencodex 如何将自身注入 Codex、同步模型目录、安装 shim，并干净地恢复。
---

opencodex 通过修改 Codex 读取的两样东西，让 Codex 经由 proxy 路由：它的 config
（`$CODEX_HOME/config.toml`，默认 `~/.codex/config.toml`）和它的 model catalog。每一次修改都
是幂等且可逆的。

proxy 提供一条裸 `openai` Codex 登录路由，支持 Pool（默认）和 Direct 账号模式，另有
`openai-apikey/<model>` 对应已配置的 API key。Pool 包含主账户加已添加账户；Direct 只使用调用方/
主 bearer。这些路由之间不会互相 fallback。已发布的 v1 config 会迁移到 marker 2，并保留
`config.json.pre-openai-tiers-v2.bak` 供手动恢复。

## Config 注入

`ocx init`、`ocx start` 和 `ocx sync` 都会调用注入器。在默认的 loopback 绑定下，它会保留
Codex 内置的 `openai` provider id，并将该 provider 指向 opencodex：

```toml
# root keys, before the first table
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"
# Auto-injected by opencodex (undo: ocx restore)
openai_base_url = "http://127.0.0.1:10100/v1"

# 仅在设置了 fastMode 时写入；未设置则不会创建 [features] 表
[features]
fast_mode = true
```

注入的 `fast_mode` 遵循三态 `fastMode` 配置：`true` 写入 `fast_mode = true`，`false` 写入
`fast_mode = false`，未设置时保留用户已有的 `fast_mode` 且不添加 `[features]` 表。

proxy 默认监听 `10100` 端口，并提供 `POST /v1/responses`、`POST /v1/responses/compact`、
`POST /v1/images/generations`、`POST /v1/images/edits`、`GET /v1/models`、`GET /healthz`，
以及 `/api/*` 管理面。

### 用 Claude 运行 Persistent

在 Codex 0.177.0 及以上版本，原生 GPT-6.3 Astra 继续使用自己的 Persistent 配置。
直接调用 Responses API 时，`reasoning.experimental.persistent` 和顶层 `reasoning_effort: "persistent"` 都不能开启代理模式。已打开此模式的模型收到它们会返回 HTTP 400（`provider_persistent_stopped`），其他模型按原有规则处理。
对第三方模型，OpenCodex 提供独立的代理执行模式，默认关闭。

能不能用，由供应商的连接方式决定，也就是 `config.json` 里该供应商的 `adapter`。

| 连接方式 | 可用的模型 |
| --- | --- |
| Chat Completions（`openai-chat`） | 所有能调用工具的模型，包括预设供应商、自建网关和本机服务，也包括只由在线列表发现的模型。 |
| Responses（`openai-responses`） | 所有能调用工具的模型，Azure 和 Meta 除外。通过 ChatGPT 登录的 OpenAI 模型，以及自带原生 Persistent 的模型，继续使用原生模式。 |
| Gemini（`google`） | 使用密钥的 Google AI Studio 和 Google Antigravity 的模型，包括 Antigravity 上的 Claude。图像模型和 Vertex AI 除外。 |
| Messages（`anthropic`） | OpenCodex 内置的 Claude 模型，须使用准确的 ID。 |

经由本机代理程序或浏览器会话访问的模型不能使用，例如 Cursor、Devin、Claude Code、Kiro、Microsoft 365 Copilot 和所有 ACP 代理。它们自己运行工具循环，或在内部重发请求，OpenCodex 无法在发送前逐次检查和计数。MiMo Free、GitHub Copilot 的 `auto`、Messages 连接上的其他模型、组合路由、别名和自定义模型也不能使用。控制台会在该模型的对话框里说明原因。

没有已知档位的模型按自己的默认强度运行。Codex 同样不知道它支持哪些档位，所以仍会在 **Persistent** 旁边列出常用档位。已声明为不支持档位的模型只显示一个普通档位。如果模型其实支持选择档位，请先在同一对话框的“覆盖推理强度”里声明。

**每个模型只需配置一次。** 打开控制台的 **Models** 页，在该模型所在行点击**编辑**，选好**实际使用的推理强度**，再打开 **Persistent 模式**。更改会立即保存，不用点**应用**，该行随后显示“Persistent 已开”和所选强度。超过全局 `effortCap` 的档位会标为不可选。对话框会写明允许发往的地址和登录方式。以后如果修改该供应商的地址、认证方式或静态请求头，此模式会关闭，需要重新打开。如果这台设备使用另一台 OpenCodex 的模型，请到那台上更改。在**单项任务的上限**里可以改**自动接着做的次数**、**时间上限（分钟）**和**模型调用次数**，改完点**保存上限**。点**恢复默认**会回到默认值。

调高推理强度上限后，如果点击**同步**仍提示目录待刷新，请检查供应商连接，恢复后再同步。此时 Codex 可能仍列出该模型，但还没有 Persistent 选项。

| 上限 | 默认值 | 可填范围 |
| --- | --- | --- |
| 自动接着做的次数 | 10 | 1 到 100 |
| 时间上限 | 1440 分钟（24 小时，与原生 Persistent 相同） | 1 到 1440 分钟 |
| 模型调用次数 | 300 | 3 到 2000 |

正在运行的任务保持原来的上限，新任务使用保存后的上限。调高后要重新打开 Codex 才会生效。更改强度会保留所有上限，关闭此模式会恢复默认值。

在 Codex 选中 **Persistent** 后，每个回合直接用一条普通文本描述任务即可，例如“用一句话解释冰为什么会浮在水面上”。不用加标记，也不用列出检查清单。OpenCodex 会在回合结束前对照任务评审答复。手工填写的策略要加上 `"completionReview": "independent"` 才有评审。要单独关闭评审，请删除此字段，重新加载配置并同步目录。

想设置输入字节数、单次输出长度，或不使用评审时，可以改用 `config.json`。在已有的供应商配置中，按完整模型 ID 设置
[`modelPersistent` 和预算](/guides/codex-app-models/#opencodex-persistent)，
例如把底层档位设为 `high`。如果管理员锁定的档位与它冲突，目录会隐藏此选项。全局 `effortCap` 低于它时也一样，所有回合都适用，OpenCodex 不会自动降档。若调低上限后 Codex 仍显示旧选项，选用时会被拒绝，正在运行的回合会在下一次调用前停止。在控制台或对运行中的代理使用 `ocx effort set` 修改上限会刷新本机目录。手工编辑配置文件后，请重新加载配置并同步。设置了 `liveModels: false` 时，模型 ID 必须出现在 `models`、`retainModels` 或 `defaultModel` 中。如果 `selectedModels` 非空，也要包含它。手工填写的策略里有值写错时，加载时只关闭该模型的授权，同一供应商的其他授权保留。如果出现当前版本不认识的字段，该供应商的 `modelPersistent` 会整体关闭。两种情况都会提示警告，文件内容保持不变。
每个模型都要声明 `target`。下面以 Chat Completions 供应商为例。

```json
{
  "modelPersistent": {
    "your-model-id": {
      "target": { "adapter": "openai-chat", "baseUrl": "https://api.example.com/v1", "auth": "bearer" },
      "effort": "high",
      "completionReview": "independent"
    }
  }
}
```

Messages 连接上的 Claude 不用写 `adapter`。

```json
{
  "modelPersistent": {
    "claude-opus-5-6": {
      "target": { "baseUrl": "https://api.anthropic.com", "auth": "x-api-key" },
      "effort": "medium",
      "completionReview": "independent"
    }
  }
}
```

`baseUrl` 要和该供应商的完整地址一致，包括端口和路径。`adapter` 要写这个模型实际使用的协议，只有 `anthropic` 可以省略。少数供应商的个别模型走另一种协议，控制台会自动填对。API 密钥用 `bearer`，Google AI Studio 的密钥用 `x-goog-api-key`，账号登录用 `oauth`，不需要密钥的本机服务用 `none`。Messages 连接的普通密钥用 `x-api-key`。没有已知档位的模型只能把 `effort` 设为 `default`，请求里不会带档位。自定义网关请使用独立供应商名和密钥认证。如果配置了非敏感的额外请求头，在 `target.headers` 中写相同的配置，环境变量引用保持原样。如果供应商设置了自己的 `chatCompletionsPath` 或 `responsesPath`，把与 `target.adapter` 对应的那个值写入 `target.path`。修改该值会撤销授权。值来自预设时不用写 `path`。请勿填入任何凭据或敏感值。旧编辑器改址、修改认证方式或请求头后，重新加载时，`target` 与供应商不符的模型会失去授权。

OpenCodex 会在交付内容前复核账号和密钥。Persistent 回合中，发现账号暂停、需要重新登录或凭据被替换时，停止后续交付和调用。已发送的请求仍可能计费。普通固定档保留原有的账号和重试行为。

先确认实际提供服务的 OpenCodex 版本已支持该模式。旧代理读到新目录的选择时可能发出 Max 和模型允许的最高输出上限。回退前先切换到固定档位，在新版代理上撤权并刷新各端目录。若客户端仍缓存旧选择，保存工作后重新打开。通过 Link 连接时，新版 Child 会拦下发往旧版 Home 的 OpenCodex Persistent 回合。压缩过的摘要请求无法读取，会照常放行，旧版 Home 可能用该模型的最高档位执行一次。

用 `ocx status` 确认已启用 Codex 集成且客户端版本不低于 0.177.0。手工改完文件后，等当前任务结束，按部署方式让实际提供服务的代理加载配置，再在 Home 用 `ocx sync --local-only` 写入本机目录。此选项关闭向 Child 的分发。单独同步不会让提供服务的代理重读文件。在已连接的 Child 上，同步仍会联系 Home 并可能重启本地中继。使用 Link 时，请把 Home 和 Child 都更新到支持此功能的版本，在 Home 配置并刷新目标 Child 的目录。HTTP 中继必须能在收到首包前传递取消信号。使用旧 HTTP 中继时，同步后看不到这个选项，使用缓存选择也会被拒绝。已验证的 Link WebSocket 可以直接处理取消。更换 Child 版本后即使 Home 显示上次目录已是最新，也要再同步。实际请求仍受模型权限限制。
在 Codex 选择该供应商下的直连模型，再选 **Persistent**。如果目录仍旧，保存工作后重新打开 Codex 并新建任务。Desktop 策略可能隐藏直连模型，此时可在终端用 `/model` 选择直连。别名和组合路由不继承此授权。
档位为 `medium` 时，模型目录显示 **OpenCodex Persistent (medium effort, independent review)**，部分菜单只显示档位名称。在 Codex Desktop 中，打开模型菜单，点击滑杆右侧的 **∞** 按钮即可选中。没有开启此模式的模型不会出现这个按钮。在终端里可用 `/model` 选择模型和 Persistent。切回普通档位即可退出。支持 `/persistent` 的终端也可用这个命令关闭。发过消息后，终端可能只对当前会话切换档位。要让以后新开的会话也默认使用普通档位，请在全新会话发第一条消息前选好普通档位，退出并再次打开后核对。要撤销授权，在控制台的同一对话框里关闭 **Persistent 模式**。使用 `config.json` 时，只删除 `providers[name].modelPersistent[modelId]`，保留模型和凭据，重新加载配置并再次同步。
请使用不带 `--fast` 后缀的模型。如果请求含有非空的 `service_tier`，代理会拒绝本回合。菜单显示 Fast 或 Auto 时，请以客户端实际发送的字段为准。请求记录中，`requestedEffort` 应为 `persistent`，`effectiveEffort` 应为你设置的档位。

默认每次最多输出 8192 个 token，包含[思考所用的 token](https://platform.claude.com/docs/en/build-with-claude/effort)。每次独立评审最多输出 8192 个 token，Messages 连接为 4096，且不超过 `maxOutputTokens`。如果供应商的 `minMaxOutputTokens` 高于该上限，目录会隐藏此选项。Opus 4.6、Sonnet 4.6 和 Haiku 4.5 使用思考预算，默认上限会更高，以便留出答复空间。手工设得过低时，放不下的档位会变为不可用。客户端自带的输出上限如果放不下所选档位，请求会被拒绝。输出被截断时，代理会停止当前回合。未开启独立评审时，最后一次可用调用可以直接答复。开启后，`maxRequests` 至少为 2，分别留给答复和评审。若剩余预算无法处理工具结果和必要的评审，代理会拦下这批新工具调用。`maxRequests` 设为 1 无法完成工具循环。

独立评审和续作各自按一次模型调用计费，共用原有时限、调用次数、输入字节数、费用额度、速率和授权限制。续作时会再次发送对话历史。例如，首次答复、评审、文字修订和最终评审共调用四次。在 Messages 连接上，`maxOutputTokens` 设为 8192 时，这四次合计最多输出 24576 个 token（8192 + 4096 + 8192 + 4096）。实际价格和缓存费用因供应商而异。

配置 `spend` 额度时，每次调用按完整请求体估算输入，再加该次输出上限。代理在下一次调用前先按上一笔完整读数结算。读数缺失则保留对应预留，部分本机服务和网关每次都会这样。评审不完整时停止。实际用量可能超过估算。API 密钥的请求预算按成功的客户端请求计数，即使调用四次模型，一次成功请求仍只占一个请求名额。后续请求被拒也会保留已经产生的费用。用量日志汇总各次调用。成功时，Codex 收到的是最终答复的上下文用量。

如果服务中的代理在响应过程中发现授权已失效，已显示的进度可能仍然可见。代理丢弃待发布内容并返回失败。已经发出的调用仍可能计费。请同时核对回合终态与文字内容。

如果客户端让自动标题请求沿用 Persistent，代理会拒绝生成标题，主任务继续执行。固定档位的标题请求单独计费。

**核对是谁在回答。** 在 Messages 连接上，如果换了别的模型回答，OpenCodex 会停止。其他连接只检查请求里写的模型，因为许多网关会返回不同的名称。供应商在同一名称背后换了模型时，OpenCodex 无法察觉。

**独立评审如何工作。** 模型以普通 `end_turn` 结束时，OpenCodex 可以请同一模型对照原始任务和已有的工具结果评审答复。评审使用单独的上下文，保持供应商、账号和推理档位不变。评审的输出上限为 8192 个 token，Messages 连接为 4096，且不超过 `maxOutputTokens`。因此在 Messages 连接上使用思考预算的 Claude 模型，评审时的思考量会少于执行任务时。评审模型不能调用工具或批准操作，评审文本也不会发给 Codex。如果任务尚未完成，原对话可以在已有权限内继续，或只补充文字。评审可能误判，导致提前停止或多做工作。能力较弱的模型，评审也更不可靠。如果结论不明确，答复会直接交还给你，不会继续执行。证据不足或预算耗尽也会停止。请自行核对实际结果。

**指定验收条件。** 新开回合，选择下面任意一条作为完整的首条消息。只使用耗时短、无条件且可以安全重复的检查。操作不能重复、需要满足前提或必须先征询意见时，请在普通回合中逐步操作。Codex 仍负责工具执行、沙箱和审批。

对普通任务，OpenCodex 可以先在本地核对从部分中英文指令中识别出的步骤，再评审答复。如果只想按本地规则验收，请使用 `OCX-CHECKS` 明确列出步骤。此时不会另发独立评审请求，完成任务所需的模型调用仍会计费。

你可以要求逐个读取本地文件，例如“请读取 x.md 和 y.md。”，也可以指定跟随文件引用的次数。

```text
Read x.md and y.md, then compare them.
```

```text
Start at index.txt and follow the two local pointers. Check the final marker. Report mismatch or verified, then stop.
```

沿两个引用共需读取三个文件。每个中间文件只能包含下一个文件名，例如 `part.txt`，末尾可以有一个换行符。请使用同一目录中带扩展名的简单文件名。中间文件含有路径、重复的文件名或额外指令时，验收会停止。

可以单独运行一条命令，也可以先完成任务再验收。请保留命令两侧的反引号。

```text
Run `bun test`.
```

```text
Fix the parser. Verify with `bun test`.
```

**明确列出步骤。** 只做检查时，将 `OCX-CHECKS` 和 JSON 数组写在同一行。先做任务再验收时，使用 `task` 和 `checks`。请勿追加其他文字，声明格式错误会被拒绝。

```text
OCX-CHECKS [{"cmd":"bun test"}]
```

```text
OCX-CHECKS {"task":"Fix the parser.","checks":[{"cmd":"bun test"}]}
```

按顺序列出 1–16 个不重复的步骤，每读一个文件计一步。每项使用 `cmd` 或 `read`。使用 `read` 时，`follow` 指定还要读取几个文件。两种形式都可以加 `sha256`，用 64 个小写十六进制字符表示。计算范围是 Codex 在 `Output:` 标头后返回的原始 UTF-8 文本，保留所有末尾换行。下例要求最后一个文件的内容是 `ok` 加一个 LF 换行符。

```text
OCX-CHECKS [{"read":"index.txt","follow":2,"sha256":"dc51b8c96c2d745df3bd5590d990230a482fd247123599548e0632fdbf97fc22"}]
```

客户端必须提供 `exec_command`，并按 Codex 的标准格式返回命令结果。每项检查单独调用一次，参数只能有逐字匹配的 `cmd` 和 `login: false`。读取文件用 `/bin/cat ./NAME` 或 `/bin/cat NAME`。请选用一次调用就能结束、输出简短完整的检查。检查进程仍在运行、输出被截断、退出码非零或摘要不匹配时，验收失败。使用简短的读取或运行指令时，若 Codex 选了其他工具或参数，代理可能停止自动跟踪。

**模型提前结束时。** 如果普通 `end_turn` 后仍缺少验收结果，即使答复写着“已完成”，OpenCodex 也可以把它显示为进度，在同一回合向原模型追加请求。这次请求只允许模型提出下一项匹配的检查。首个工具执行前最多有一次这样的机会，之后必须有新进展才能再复核。

未开启独立评审且没有可识别的验收条件时，普通结束语会结束回合。拿到新工具结果后，模型仍可单独发送 `OpenCodex: verification pending.` 请求复核。各类续作共用 `maxContinuations`，默认每回合 10 次，可设为 0–100 次，每个客户端请求最多续作 1 次。独立评审要求该值大于 0，每回合最多评审 `maxContinuations + 1` 次，每次插话再加 1 次。如果只用客户端工具循环，请省略 `completionReview` 并将 `maxContinuations` 设为 0。额外调用可能计费。压缩上下文会保留未完成的检查和原有上限。上限为 0 或次数用尽时，缺少验收结果可能导致回合报错结束。

**查看结果。** `/api/logs` 和 `usage.jsonl` 中可选的 `persistentVerification` 记录本回合截至当时的状态 `state`、已完成步骤 `completed`、总步骤 `total` 和模型调用总次数 `calls`。总次数包括续作次数 `continuations` 和适用时的独立评审次数 `reviews`。这个字段不含命令和工具输出，旧记录可能没有该字段。

- `unchecked` 表示没有正在跟踪的检查。`pending` 表示仍有检查或评审待完成。
- `reviewed` 表示评审模型认为答复完整。同一任务多次评审可能得出不同结论，无法证明对话之外的实际结果。
- `satisfied` 表示可观察的验收条件已满足。修复是否正确、比较结论是否可靠仍需人工判断。未指定摘要时，最后一次成功读取只能证明 Codex 返回了非空白文本。
- `paused` 表示遇到阻碍或需要你补充信息。请先阅读答复，再决定是否新开回合。`failed` 表示验收失败或回合异常结束。

模型停下来问要不要继续做你已经交代的事时，代理可以让它接着做。如果问题需要你审批、选择或拍板，涉及任务里没提过的动作（例如修改、删除、重启、发送或付费），或者权限不足，回合会交还给你。如果任务限定了范围，例如只许改某个文件，那么涉及改动的提问必须点名一个你要求修改的文件，否则也会交还给你。这些判断依据的是措辞，可能漏掉某种说法。遇到少见的问法，即使是你已经交代的事，也可能多问你一次。Codex 的沙箱和审批仍然有效。代理不会以你的名义回答。如果希望每一步都先征求意见，请在任务里写明。任务可以用任何语言书写，模型没有提问就提前结束时，各种语言都会评审。遇到多余的提问仍能接着做，目前只支持中文和英文。使用其他语言时，只要模型以提问收尾，回合就会交还给你。答复中提到错误或失败不影响评审。Persistent 回合只使用客户端自己的工具，代理端的 Advisor 和网页搜索不会启用。无进展、预算耗尽、用户拒绝工具、身份变化或上游报错都可能终止复核。到期后代理会停止模型调用。已经在客户端运行的命令可能稍后才结束，审批框也可能保持打开。要中断回合，请使用客户端的停止按钮。断线会结束当前请求。代理不会在后台续跑，也无法撤销客户端已执行的操作。

针对验收步骤以外的命令，模型仍可查看非零退出码的诊断信息，这次结果不能触发额外复核。

任务进行中可以随时插话。“把 c.txt 也读一下”“变量名用英文”这类消息会并入当前任务，同一回合继续使用原有的工具、权限、截止时间和调用预算。评审会把最初的要求和后来的补充放在一起判断，有冲突时以较新的为准。每次插话可多评审一次，仍计入 `maxRequests`。“停”“先别动”这类要求停止的消息只会得到一次文字答复，随后结束，控制台支持的各种语言都能识别。以下情况同样只给文字答复：消息带图片、回合声明了 `OCX-CHECKS`、只剩最后一次调用，或 Codex 没有标明消息由你输入。最后一种出现在单独的 `[model_providers.opencodex]` 配置中，内建 `openai` 供应商配合 `openai_base_url` 时会带上标记。默认使用 HTTP，发送插话后 Codex 会立即中断当前的模型请求，尚未接受的回复或工具调用会被丢弃，不会执行。开启 `websockets` 后，Codex 会等当前的回复或工具调用结束，再处理插话。插话恰好遇到最终答复时，可在五秒内接着同一回合继续。模型通过对话框提问后，工具在你回答后仍可使用，但在你再次发消息之前，代理不会自动续作。要取消请点停止，然后重新输入要求。**Resume** 按钮不带新消息，无从核对是否完成，因此此模式会拒绝，自动化任务以及 Codex 重启或更新后自动发起的回合也一样。
回合显示完成或进程退出码为零时，仍请核对实际任务结果。连续三批工具、参数和结果相同，代理会阻止下一次模型请求。客户端已执行这三批工具。若需继续，请发起新回合。

Codex 可能在午夜更新日期。代理会结合原始环境和自己的时钟核对变化。日期或设置对不上时，工具可能停用。如需继续，请新开回合。部分客户端会省略消息来源标记，在它们上面粘贴与自动日期更新完全相同的内容，可能无法与自动更新区分。要中断请使用停止按钮。

如果旧记录依赖远端引用、托管工具、未决审批或当前版本无法读取的加密历史，代理会停止。请先在原客户端处理待审批操作，再带着可读摘要新开线程。摘要不会授予新权限。

支持客户端本地摘要和内建供应商使用的远程压缩 v2。远程压缩将模型实际返回的摘要封装为可读的 `ocx1:` 记录。为保持签名历史一致，这条路径不会使用 `reasoningRetention` 另行改写或归档。选择 Persistent 后，自动摘要计入当前回合的预算，包括客户端在新任务开始前请求的摘要。切回固定档时，上一轮的摘要使用新选的档位，后续请求遵循普通路由和计费规则。单独运行 `/compact` 会另用一次请求。摘要不能执行工具。代理最多在内存中保存一小时的工具声明和校验信息。代理重启、记录被清理、用户输入被截断或权限变动都可能导致摘要无法核验。回合开始前的摘要一经发送就用掉该记录，中途点停止也一样。若下一回合无法核验，请携带可读摘要新开线程。切回固定档不能恢复记录。
回合前摘要只带旧历史，尚未包含新目录的指令。授权仍有效时，即使后续生成因目录文案过期被拒绝，摘要也可能已消耗一次调用。撤销授权后，Persistent 摘要本身也会被拦下。每次改动策略后请同步目录。
授权失效、预算用尽、签名历史不一致或模型被替换时会停止。修改服务端点、认证模式、密钥传输方式或静态请求头可能撤销沿用的配置。
使用密钥池时请在开始前选好当前密钥。历史缓存不会覆盖这次选择。启用 `requestPacing.enabled` 并在多把密钥间用 `keySelection: "round-robin"` 轮转时，目录会隐藏这个模式。
请在回合结束后切换模型、供应商或账号。下一回合会保留可读的工具记录，只向原来的模型、端点和账号回传与当前调用者匹配的签名和遮蔽推理块。
此模式只允许当前主任务。你自己分叉出来的线程可以照常使用，预算单独计算，不带原线程的签名思考。需要多代理时，请另开普通回合。其他回合派出的子代理不会使用此模式。角色文件只写了模型时，子代理会继承主任务的 **Persistent**，并按该模型最高的普通档位运行。想用别的档位，请在角色文件里设置 `model_reasoning_effort`。标题生成等独立请求单独计费。撤销配置后若供应商拒绝旧签名，请新开线程。
通过 Link 使用时，请选已绑定且具有持续授权的连接，并确保两端时钟同步。临时租约和缺少绑定证明的旧客户端仍可使用普通档位。代理重启后需要重新开始回合。在 Messages 连接上，自动续作过的线程会在签名历史里保留一条内部指令。代理没有重启时，权限、工具或配置一旦改变，即使切回固定档也可能需要分叉或新开线程。代理重启后，线程可以继续，只是不再带上那条指令和旧的签名思考。其他连接没有这个限制。

### 内置图像生成（`image_gen`）

Codex 内置的 `image_gen` 工具不会经过 `/v1/responses` —— codex-rs 扩展会直接 POST
`{base_url}/images/generations`（附带参考图像时则为 `/images/edits`），并使用它在聊天时相同的
ChatGPT bearer auth。由于注入的 `base_url` 指向 opencodex，proxy 会把这些调用中继到 OpenAI
上游。

这与 [Image Bridge](/guides/image-bridge/) 是分开的；后者只会在某个 **Responses** 回合列出
托管的 `image_generation` 工具、且当前选中了非 OpenAI 模型时才会激活。单独的
`/images/generations` 调用不会进入这个 bridge。

- **单一、感知模式的 forward 候选：** Pool 会选择一个符合条件的主账户/已添加账户；Direct 使用
  调用方 OAuth bearer。所配置的模式会一致地作用于图像请求。
- **OpenAI API-key provider：** 只有在没有 forward 候选持有认证失败时才会使用它。损坏或过期的
  Pool 凭据不会被单独计费的 API 用量遮盖。
- **显式自定义 provider：** 将 `images.provider` 设为一个自定义 API-key
  `openai-responses` provider 的 id，该 endpoint 必须实现 OpenAI Images API。显式选择会失败即关闭，
  不会 fallback 到其他付费上游。这里不接受 registry 管理的 provider id；省略 `images.provider`
  即可使用内置的 OpenAI tiers。
- **xAI Imagine（Grok OAuth）中继：** 当 `images.bridgeEnabled` 为 `true`、未设置 `images.provider`，且配置了 `xai` provider 时，`/v1/images/generations` 和 `/v1/images/edits` 会发到 `https://api.x.ai/v1`。使用哪种凭据由 provider 的 `authMode` 决定：`"oauth"` 时复用 `ocx login xai` 获得的 Grok CLI 授权，其他模式则使用 provider 的 API key。OAuth 登录不会启用 key 方式的 provider，反之亦然。ChatGPT 凭据不会被转发。若凭据缺失，代理返回 400，而不会向 ChatGPT 计费。显式设置 `images.provider` 后，`/v1/images` 由该 provider 接管，其校验错误原样返回，不会再尝试 xAI 中继。该中继会把 Codex 的 `size` / `aspect_ratio` 映射到 xAI Imagine 请求体，并返回同样的 `{created, data:[{b64_json}]}` 形状。整批（inline `b64_json` 与下载的 URL）解码字节与 base64 编码输出合计不超过 100 MiB；超出则返回 502。若 xAI 返回的是图片 URL 而非内联字节，代理会不带凭据自行下载：URL 必须是公开 HTTPS（不允许重定向、`file:`、回环或私有地址），每个文件上限 50 MiB，结果作为本地 artifact 保存，仅通过需认证的管理端点提供。这与仍仅支持 API key 的 Responses Image Bridge 循环相互独立。
- **Google Antigravity（CCA）fallback：** 当既没有 OpenAI forward 候选，也没有已配置的 keyed
  provider 时，`/v1/images/generations`（不是 `/images/edits`）会 fallback 到 Antigravity
  **Cloud Code Assist** endpoint，并使用 `gemini-3.1-flash-image` 模型。该 fallback 也会在
  OpenAI auth 解析失败后触发（例如 ChatGPT 凭据过期或缺失），而不只是没有配置任何 OpenAI 候选时才触发。
  这需要 `ocx login google-antigravity`；OAuth token 只会发送到固定的 CCA registry host，
  不会发送到配置级别的 `baseUrl` override。响应会以 Codex 期望的同一
  `{created, data:[{b64_json}]}` 形状返回。
- **两者都不是：** proxy 会返回清晰的错误，而不是泛化的 404。路由型 provider（Cursor、Gemini、
  Kiro 等）无法提供 `image_generation` 工具中继；如果你根本不想让这个工具被提供出来，可以在 Codex 中
  用 `codex features disable image_generation` 关闭它（即 `config.toml` 中
  `[features] image_generation = false`）。

工具声明仍会随模型的 Responses 请求一同发送。对于 API-key Responses provider，opencodex 会把
Codex 私有的 `image_gen` namespace 降级为上游安全的 `image_gen__<inner-name>` alias（例如
`image_gen__imagegen`）。当这个可用 alias 取代客户端声明时，opencodex 会移除重复的 hosted
`image_generation` 声明。它会在 Codex 看到之前把函数调用映射回显式的 `image_gen` namespace，
并在之后将历史记录重放到上游时再次编码原生调用。这样即可让客户端侧图像生成在那些保留该 namespace，
或拒绝带点号函数名的公有兼容上游上继续可调用。ChatGPT forward 模式保持不变，并维持其原生
Responses Lite 形状。

对于 OpenAI-compatible 的自定义 gateway，请配置一个专用 provider，并只在独立的 Images 请求中选用它：

```json
{
  "providers": {
    "custom-images": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example.com/v1",
      "authMode": "key",
      "apiKey": "${IMAGE_GATEWAY_API_KEY}"
    }
  },
  "images": {
    "provider": "custom-images",
    "timeoutMs": 300000
  }
}
```

该自定义 endpoint 必须接受 `POST /v1/images/generations` 和 `/v1/images/edits`，并返回 Codex 期望的
OpenAI Images 响应形状。provider 配置的 key 会在上游请求前替换任何调用方 bearer。

> **Note:** 这里仅指 Codex 的 `image_generation` 工具（`/images/generations` relay）。
> 具备图像能力的 Gemini 模型会通过 `google` adapter（使用 `responseModalities: ["TEXT", "IMAGE"]`）
> 原生生成内联图像，与这个 relay 无关 —— 参见 [Adapters](/reference/adapters/#google)。

对于非 loopback 的 `hostname`，Codex 必须发送生成出来的 API auth header。因此注入器会改用一个
专用 provider：

```toml
# root keys
model_provider = "opencodex"
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"

# appended at the end of the file
# Auto-injected by opencodex (undo: ocx restore)
[model_providers.opencodex]
name = "OpenCodex Proxy"
base_url = "http://your-host:10100/v1"
wire_api = "responses"
requires_openai_auth = true
env_key = "OPENCODEX_API_AUTH_TOKEN"
# supports_websockets = true   # only when config.websockets is true
```

当 OpenCodex 负责路由时，两种模式都会把 `$CODEX_HOME/opencodex.config.toml` 写成参考/回退配置。
在 loopback 情况下，它包含可在自动注入被移除后手动合并的 root keys；在非 loopback 情况下，
它包含专用 provider 形式。外部 provider 模式会保持这个 profile 不变。

重新生成这个文件时，会保留 OpenCodex 不管理的普通 root keys，所以你添加的 `stream_idle_timeout_ms` 或
`stream_max_retries` 这类设置在下一次注入后仍然存在。保留的赋值按原样复制，包括跨多行的值和 64 位整数，
并放在第一个表之前。表内的键以及 `a.b = 1` 这样的点分 root key 不会保留。发生冲突时总是以 OpenCodex
为准：它拥有的 root keys（`model_provider`、`model_catalog_json`、`openai_base_url`）会按当前路由模式
重写；与 profile 写入的表同名的 root key（例如 profile 写入 `[features]` 时的内联 `features = { ... }`）
会被丢弃。如果在注入等待写锁期间文件发生变化，注入会以可重试的错误停止，并保留你的修改。

:::caution
像 `openai_base_url`、`model_provider` 和 `model_catalog_json` 这样的 root keys **必须** 位于第一个
`[table]` 头之前。注入器会保证这一点，移除自己留下的陈旧/重复副本，并且绝不会覆盖用户拥有的 root
`openai_base_url`；如果已经存在一个这样的值，sync 仍会更新 catalog，但会报告路由没有被注入。
:::

## 共享模型目录

Codex CLI、TUI、App 和 SDK 都读取同一个 Codex home。opencodex 会从 `CODEX_HOME` 解析该目录，
回退到 `~/.codex`，并管理：

```text
$CODEX_HOME/config.toml
$CODEX_HOME/opencodex.config.toml
$CODEX_HOME/opencodex-catalog.json
$CODEX_HOME/models_cache.json
```

在 macOS 上，opencodex 在显式选择、shim、PATH、既有安装路径和可运行的裸 `codex` 后备命令之后，依次检查 `/Applications/ChatGPT.app` 和 `~/Applications/ChatGPT.app` 中的 Codex 应用内置 CLI，要求其 XML `Info.plist` 标识为 `com.openai.codex`。

如果此前自动选择的独立 CLI 版本低于 0.177.0，OpenCodex 可以切换到通过验证且版本为 0.177.0 或更高的 `CodexCLI.app` 内置 CLI，以保留 GPT-6.3 Astra 的 Persistent 选项。手动固定的版本或有效的 `CODEX_CLI_PATH` 优先。运行 `ocx status` 查看所选版本，并运行 `ocx sync` 刷新目录。

如果完全没有发现 Codex CLI，则 `ocx connect status` 就绪状态背后的目录探测也会尝试这些内置位置。执行时仍会应用下述检查。

执行检查还会识别任意位置的 `Codex.app` 和 `ChatGPT.app`，包括移动后的应用包、显式
`CODEX_CLI_PATH` 或配置的运行时命令，以及符号链接别名。名称只触发验证，不代表可信。
每次执行前，规范化的应用包和确切二进制都必须通过严格签名验证、OpenAI Team ID 及所有权、
权限和祖先目录策略。二进制必须位于包的 `Contents/` 内（包括 Codex.app 的
`Contents/Resources/codex-aarch64-apple-darwin`）；无法规范化应用包或二进制时拒绝执行。
普通非应用 CLI 和第三方应用包保留原有执行策略。

在 WSL 中，如果未设置 `CODEX_HOME`，且 Linux 侧的 `~/.codex` 目录不存在或不含任何 Codex 状态（`config.toml`, `auth.json`, `sessions`, `history.jsonl`），opencodex 还会检查
`/mnt/c/Users/*/.codex/config.toml` 下是否存在单一的 Windows Codex Desktop home。只要候选项恰好只有一个，
它就会使用那个目录，让 WSL app-server mode 和 Windows Codex Desktop 共享同一份 config 与 auth 文件。
如需覆盖这一检测，请显式设置 `CODEX_HOME`。

在 Windows 上，Orca shell 可能会把 `CODEX_HOME` 和 `ORCA_CODEX_HOME` 都设置为 Orca 打包的 runtime home，
而 ChatGPT/Codex app 仍然读取 `%USERPROFILE%\\.codex`。`ocx status` 和 `ocx doctor` 会提示这个确切的不一致，
并打印经过脱敏的目标路径。如果某个后台服务是在那个 Orca shell 中安装的，请先在原始 shell 中卸载它，
然后把 `CODEX_HOME` 设为 app home，取消 `ORCA_CODEX_HOME`，重新运行 sync/restore，再安装一次服务。

在专用 provider 模式下，`requires_openai_auth = true` 会让 Codex App/TUI 中受账号门控的界面与原生 Codex 保持一致。
opencodex 也会通过 WebSocket 提供 `/v1/responses`。专用 provider 只有在 `"websockets": true` 时才会声明
`supports_websockets = true`；在 loopback 情况下，Codex 的内置 provider 可能会先尝试 WebSocket，而关闭的 proxy
会返回 `426`，从而让 Codex fallback 到 HTTP/SSE。

启用 `v2-plaintext` 模式或 `plaintextV2AgentMessages` 标志时，本地重放要求同一个获准的 OpenCodex 调用方和请求自身的非空白 `thread-id`。父线程、loopback 地址、上游凭据或占位密钥都不是该身份。没有获准调用方主体标识的客户端以及没有自身线程的请求必须省略 `previous_response_id`，重新发送完整对话。默认的 loopback Codex 与 DSH 配置不建立该调用方身份。任一设置启用期间保留的状态在禁用后仍保持绑定。默认 `v1` 对未绑定的状态保留现有的父线程范围续接行为，包括默认 loopback 调用方。这与上游原生拥有的 Responses ID 相互独立。

## 线程标识与历史记录

默认的 loopback 形式会让新线程继续标记为 Codex 原生的 `openai` provider，因此正常的 resume history 不需要
重映射。sync 和 restore 只应用与当前状态数据库匹配的备份 manifest，并精确恢复每个线程原来的 provider、
source 和 event marker。没有 manifest 的 `opencodex` 行会保持不变；只有明确要强制执行旧式重标记时，才使用
`ocx recover-history --legacy-openai --yes`。此命令的作用范围有意设置得很广：它会把所有包含用户消息且当前标记为
`opencodex` 的线程改标为 `openai`，将 `exec` 规范化为 `cli`，并设置事件标记；正常的专用提供方历史记录也在
范围内。请先备份状态，并且仅在确实需要这一完整范围时使用。非 loopback 的专用 provider 模式在运行期间仍会把历史记录镜像到
`opencodex` provider 名下，并在退出时恢复已备份的 metadata。如需保持历史记录完全不变，请设置
`syncResumeHistory: false`。

## 模型目录同步

Codex 显示的模型来自一个磁盘上的 catalog（默认是 `$CODEX_HOME/opencodex-catalog.json`）。在启动时以及执行
`ocx sync` 时，opencodex 会：

1. **备份**一次干净的 catalog 到 `~/.opencodex/catalog-backup.json`（这样 featuring 是可逆的）。
2. **抓取**符合条件的 provider 的实时模型 catalog（缓存约 5 分钟；失败时先回退到上一个正常列表，再回退到
   已配置的 `models[]`）。forward auth 没有模型 endpoint，而 Cursor 使用它自己的 `GetUsableModels` RPC，
   不是 `/models`。
3. **合并**路由模型，把它们作为带命名空间的条目（`provider/model`）加入，且从原生 Codex catalog 模板克隆，
   以便 Codex 的严格 parser 能接受它们。
4. **过滤** `config.disabledModels` 和每个 provider 的非空 `selectedModels` allowlist。
5. **重新排序**，让 featured models 排在最前（见下文），然后把合并后的 catalog 写回去。

路由目录条目还会把 GPT-5 身份文案改为真实的上游模型名称。reasoning 选项会依据提供商和模型元数据，
使用 Codex 的 `low | medium | high | xhigh | max | ultra` 档位；上游不支持的值会在发送请求前完成
映射或下调。

### 路由模型的本地工具

非原生的路由 catalog 条目使用 `tool_mode: "code_mode_only"`。这样 Codex 可以公开其官方 `exec` 入口以及
嵌套的 MCP 工具，包括 Browser 和 Computer Use；opencodex 只负责路由模型发起的普通 function call。
工具执行、权限和确认仍由 Codex 在本地处理；opencodex 不会实现另一套浏览器或桌面控制 executor。

对于不接受 Codex `exec` custom-tool grammar 的 key-auth Responses provider，opencodex 会把该工具声明及其
历史记录编码成上游 function tool，再在 Codex 收到结果前，把流式 function-call lifecycle 还原成
`custom_tool_call`。原生 OpenAI forward routing 和已支持的 `apply_patch` custom tool 保持不变。

路由的 code-mode 轮次还会在首次调用前收到宿主对嵌套辅助工具的规则：`tools.apply_patch`
接收一个字符串，首尾必须是没有额外包装的独立补丁标记行；isolate 中没有 `import`，长时间运行的
命令通过 `write_stdin` 轮询。如果原生路由 Responses、Kiro 或 Cursor 路径上的 code-mode exec
结果仍包含宿主的某条失败消息，opencodex 会追加一行提示，指出对应规则。此变更不会重写模型的
代码或补丁文本。

如果路由模型误把 `{"cmd":"git status --short"}` 这样的 shell 参数对象传给 code-mode `exec`，
opencodex 会在确认工具目录为 code mode 且内容无歧义时，将它转换为调用
`tools.exec_command(...)` 并通过 `text(...)` 返回结果的 JavaScript。shell 选项会保留，
命令执行与权限检查仍由 Codex 处理。合法的 JavaScript 后备字段、歧义对象和其他工具命名空间
不会被转换；这项兼容修复不会绕过提供方限流，也不改变配置的重试策略。

所选 provider 必须支持 function/tool calling。不支持 tool call 的 text-only provider 无法使用 `exec`、
Browser 或 Computer Use。原生 OpenAI 条目会保持其上游 tool mode 不变。

`ocx sync` 修改这些 metadata 后，请重启 Codex App 并打开一个新任务。现有 app-server process 和任务可能仍会
保留它们在启动时加载的 catalog 和 tool plan。

### 自定义模型显示名

一个自定义模型可以带一个人类可读的 **display name**，覆盖 Codex 在模型选择器里显示的标签，而不会改变模型
的路由方式。display name 只会映射到 catalog 条目的 `display_name` 字段——routing slug
（`<provider>/<model>`）、alias 冲突顺序、provider，以及原生 OpenAI marketing names 都保持不变。

可以通过 CLI 添加 display name（proxy 在线时会立即同步 catalog）：

```bash
ocx models add deepseek deepseek-v4 --display-name "DeepSeek V4" --context-window 128000
```

对于自定义渠道，省略显式窗口后，目录会使用包括模型 ID 推断在内的[上下文窗口回退规则](/zh-cn/reference/configuration/providers/#自定义渠道的上下文窗口)。如果中转支持的容量低于厂商窗口，请显式设置窗口或 Context cap。

远程 Codex 客户端可以使用普通的数据面密钥（与 `/v1/responses` 所用凭据相同，而非管理员令牌）拉取同一个生成好的 catalog：

```bash
dest="${CODEX_HOME:-$HOME/.codex}/opencodex-catalog.json"
tmp="$(mktemp "${dest}.XXXXXX")"
curl -fsS -H "x-opencodex-api-key: $OPENCODEX_API_AUTH_TOKEN" \
  "https://proxy.example.com/v1/catalog" > "$tmp" \
  && mv "$tmp" "$dest"
ocx sync-cache
```

响应就是原始的 `opencodex-catalog.json` 文档（不含 provider 凭据）。当可用时，
`x-opencodex-codex-version` header 会报告服务器上的 Codex runtime 版本，方便客户端发现版本偏移。

你也可以通过管理 API（`POST /api/custom-models`、带 `displayName` 字符串的 `PUT /api/custom-models/<id>`）
以及 web dashboard 来设置或编辑它。因为会与路由 slug 分隔符冲突，所以 `/` 会被拒绝。

`GET /v1/catalog` 的存在是为了让读取模型列表不再需要管理员令牌。该路由为只读（`GET` 与 `HEAD`），接受 `x-opencodex-api-key`、bearer 令牌或 `x-api-key`，并返回与管理路由完全相同的字节。响应携带强 `ETag`——通过 `If-None-Match` 回传即可重新验证并获得 `304` 而非完整文档——同时设置 `Cache-Control: private, no-cache`。在此被接纳的数据面密钥在管理面上**不会**获得任何权限：`/api/catalog` 以及所有 `/api/*` 路由仍然要求管理员令牌或仪表板会话。

display name 是 **仅用于显示且在重新生成时保持稳定的**。每一次 `ocx sync` 和 catalog refresh 都会从
`config.json`（包括 `customModels`）重新派生路由条目，因此配置过的名称会重新应用，而不是漂回路由 slug。
受管服务重启后也会在 proxy 绑定完成后不久尝试做这次 sync。如果这个尽力而为的启动 sync 失败了，比如在离线登录时，
之前持久化下来的 catalog 会保留，而下一次成功的 `ocx sync` 会重新应用已配置的名称。真实的上游原生名称
（例如 `gpt-5.6-sol` → "GPT-5.6-Sol"）来自固定的上游快照，绝不会被自定义 display name 覆盖。

### 外部 provider 管理器

如果 `config.toml` 已经选择了 `openai` 或 `opencodex` 之外的 provider，OpenCodex 会保持文件不变，
并跳过 profile 写入、catalog/cache 刷新，以及立即和后台两种 Codex 历史元数据恢复。管理自定义 provider 的工具
通常会把现有会话标记为那个 provider id；如果替换活动 id，Codex 历史视图里那些完整会话可能会消失。
同样的保护也适用于由旧版 root profile 选择的外部 provider。

只保留一个工具作为 Codex provider 配置的 owner。若要在现有 provider 管理器之后使用 OpenCodex，
请把那个 provider 指向 `http://127.0.0.1:10100/v1`，并使用 Responses passthrough（Codex TOML 中的
`wire_api = "responses"`），而不是 Chat Completions translation。当启用 proxy API auth 时，也要像上面的非 loopback
provider 形式一样，从 `OPENCODEX_API_AUTH_TOKEN` 传入 `x-opencodex-api-key`。如果要让 OpenCodex 直接注入路由，
请先把 Codex 切回其内置的 `openai` provider，并移除任何用户拥有的 root `openai_base_url`，然后重新运行 `ocx start`。

### 目录排障

如果 Codex 里缺少某个模型，或者目录顺序/可见性看起来不对，请按下面顺序检查：

1. **`selectedModels`** 在 provider 上的设置 - 非空 allowlist 只会把这些 id 暴露给 Codex；空或省略则会暴露
   所有发现到的模型。一个不在 allowlist 里的 id 永远不会进入 catalog。
2. **`disabledModels`**（顶层） - 会同时隐藏 catalog 和 `/v1/models` 中的模型，并把裸原生 GPT slug
   切成 `visibility: "hide"`。
3. **`liveModels: false`** — `liveModels: false` 时，若 `models` 为空或省略，初始列表先加入已配置的 `defaultModel`，
   再加入 `retainModels`，重复 ID 仅保留首次出现的位置。若显式设置了非空 `models`，则按
   `models`、`retainModels` 顺序构建，不会自动加入另一个 `defaultModel`；仍可将该模型明确写入
   `models` 或 `retainModels`。这些字段均未提供 ID 时，初始列表为空。此顺序不保证最终选择器的显示顺序。
   `selectedModels`、`disabledModels` 和提供商禁用策略仍然适用。`authMode: "forward"` 保留原有独立分支，
   不使用此静态路由列表。这些规则不改变实时发现失败时的回退行为。
4. **Cursor `GetUsableModels`** - Cursor adapter 通过它的 protobuf `GetUsableModels` RPC 发现模型，而不是
   `/models`，所以 Cursor 侧的变动会独立于其他 provider 改变哪些 id 可见。
5. **缓存和 `ocx sync`** - live catalog 的缓存时间大约是五分钟（`modelCacheTtlMs`，默认 `300000`）。
   运行 `ocx sync` 可以强制立即重新抓取并重写 catalog。
6. **正在运行的 Codex `app-server`** - 当长生命周期的 Codex `app-server`（Desktop / CLI 后台宿主）还在
   内存中保留旧列表时，只重写磁盘上的 catalog 还不够。`ocx sync` 和 `ocx sync-cache` 会在检测到这些进程时给出
   警告。`ocx sync --restart-codex` 会重启这些进程，并在 macOS、Linux 和 Windows 上完全退出再重新启动 Codex
   桌面应用，让选择器重新读取 catalog。若要让桌面应用继续运行，请传入 `--restart-app-server-only`，或自行停掉匹配的
   `app-server` 进程。

:::caution[其他本地写入者]
在 opencodex 内部，catalog 写入（`opencodex-catalog.json`、`config.toml`）是原子的，这只能防止两个
opencodex 所有的 writer 竞争时写出半截文件。它**不能**阻止其他本地进程、文件 watcher 或同步 agent 在
opencodex 写入之后再次改写 catalog 的可见性或顺序。Codex 还有自己独立的 `models_cache.json`，并且可以独立刷新它，
从而在不重写 `opencodex-catalog.json` 的情况下改变可见列表。如果 proxy 正在运行时模型突然翻转，请停掉或重新配置
竞争中的写入者，然后运行 `ocx sync` —— 这是外部写入者风险，不是已确认的 opencodex 缺陷。
:::

## Proxy 连接错误

如果 Codex 重试后报出类似
`stream disconnected before completion: error sending request for url (http://127.0.0.1:10100/v1/responses)`
的错误——或者 Claude Code 报告类似的连接失败——说明 opencodex proxy 没有在运行：
配置端口上没有任何监听，所以客户端只能自己渲染出那条原始连接错误。重启 proxy：

```bash
ocx start              # foreground
ocx service install    # persistent: auto-starts on login and respawns on crash
```

`ocx status` 会显示 proxy 是否在运行，并在未运行时打印相同的重启提示；`ocx doctor` 会报告
重启安全性（service/shim 覆盖情况）。

## sub-agent 选择器

catalog sync 会让选中的 sub-agent 模型对 Codex 可用；关于 picker 排序，参见
[Codex App 模型选择器](/guides/codex-app-models/#subagent-selection)；关于 v1/base/v2 的委派和
fallback 行为，参见 [Sub-agent Surface](/guides/sub-agent-surface/)。

## Codex 账号预热

添加或重新认证账号时，通常会在保存前发送一个小型模型请求并等待 `response.completed`。默认使用 `gpt-5.6-luna`，HTTP 400 或 HTTP 404 时依次改用 `gpt-5.5` 和 `gpt-6-luna` 重试。公开错误仅包含固定分类，不包含原始响应正文。

如果新 OAuth 凭据的已认证用量查询确认5小时、每周或每月额度耗尽，则不调用模型而直接保存账号，显示**等待验证**。重启或刷新令牌也不会使其可用。额度恢复后刷新额度：只有完整的最新用量显示有余额，才会发送一个小型验证请求；请求完成后账号才可用于路由。查询或验证失败将保留等待状态。普通状态轮询不会发送该请求。初次注册时用量未知仍需常规预热验证。

`ocx account refresh openai` 和 `ocx account list openai --quota --refresh` 仅查询用量。模型验证会消耗配额，因此需要用户的仪表板会话：配额恢复后，打开 `ocx gui` 并点击 **Refresh quotas**。无界面主机也需要通过浏览器访问其仪表板；仅凭管理员令牌无法授权验证。暂停的账号可以完成验证，但不会因此恢复或被选中。模型授权错误会一直显示，直到验证或重新登录成功。

在 **Codex → 多账号认证** 中打开 **显示余额**，即可查看已具备凭据的主账号和池账号的积分信息。默认关闭，并保存为 `showCodexCredits`。达到超额使用上限的警告优先显示，且仅在有余额信息时附带余额。没有警告时，若上游报告无限额度则显示无限；否则显示数字余额（包括零），没有余额信息时则标为未报告。此开关仅控制显示。

点击**重置**次数可打开可用用量重置的只读列表。每行显示提供的标题；没有标题时显示通用标签。如有到期时间，则按本地时间显示。点击**查看重置确认**可打开确认界面。手动使用时，点击**使用 1 次重置**确认。启用 `resetCreditAutoRedeem.enabled` 后，服务器也可以在到期前自动使用主账号中符合条件的重置。

允许主账号在额度耗尽后使用积分且用量窗口已满时，后台恢复周期会从观察满三分钟起更新此前可用的积分余额，即使仪表盘已关闭。查询前先准备有效令牌，为五分钟有效期到期前重新观察余额留出时间。缺失、零余额、受限或已撤回的积分不会触发更新。查询失败或信息不完整不会刷新旧余额证据；证据过期后请求仍会被拒绝。独立的主账号硬锁和上游重试等待期限仍然适用。这是已认证的用量查询，不发送模型验证请求，也不会设置或清除账号的 needs-reauth 状态。

后台重新验证是独立功能，默认关闭。它要求 Token Guardian、`openai` 的 `proactive` 刷新策略及 `tokenGuardian.codexWarmupEnabled`，并跳过等待注册验证的账号。

### 账号停止处理请求的原因

账号退出账号池选择时，原因随判定一起传递，而不是为显示重新计算，因此界面不会在路由已排除该账号时仍显示正常。`GET /api/codex-auth/accounts` 在每个账号的 `needsReauth` 旁返回 `reauthReason`：从未保存凭据为 `missing_credential`，刷新持续失败为 `refresh_failed`，用量查询本身被拒绝为 `quota_unauthorized`。

主账号刷新未完成时仍返回带 `Retry-After` 的 `503`，因为重试仍可能成功。消息中现在补充说明：若持续失败，则主账号需要重新认证，而不只是再试一次。

### 让降级的账号退出轮换

`codexPool.excludedPlans` 列出自动账号池选择要跳过的套餐键，与每个账号上保存的套餐不区分大小写比对。默认不存在，因此现有安装的轮换完全不变。

```bash
ocx config set codexPool '{"excludedPlans":["free"]}'
```

这是选择策略，不是封禁。被排除的账号保留凭据、用量历史和线程亲和性，仍显示在账号列表中，也仍可通过 `work/gpt-5.5` 这类显式选择使用。改变的只是自动轮换不再选它，包括它已经是活跃账号或已绑定线程的情况——订阅到期后留下的正是这种状态。

主 Codex 账号不受套餐排除策略影响；仅选择模式不会读取受保护的原生凭据。如果所有可用的池账号都被排除，自动选择不返回账号。明确指定账号的路由仍可使用，并继续检查暂停、认证和模型权限。账号卡片与 CLI 将被排除的路由套餐与凭据健康状态分开显示。套餐没有全序关系，因此不提供 `minimumPlan` 设置。
## 恢复原生 Codex

`ocx stop` 会停止 proxy 和已安装的后台服务，然后尝试恢复原生 Codex。OpenCodex 只移除能够确认归属的路由配置；如果无法安全恢复配置文件，会报告恢复未完成。

如果当前 config 或 profile 与保存的原始内容不同，且日志缺少该文件注入状态的哈希值，自动快照恢复会保留两个文件和日志，不作修改。已经与原始内容相同的文件不会重写。对已路由配置的再次注入也会拒绝使用这种未确认的基线；原生配置可以建立新的快照。详见[恢复规则](/guides/codex-integration/#recovery-without-injection-hashes)。

```bash
ocx stop       # stop the proxy + service, restore native Codex
ocx restore    # restore without stopping  (alias: ocx eject)
ocx restore back # point plain Codex at the running proxy again
```

当 opencodex 作为受管的 [background service](/zh-cn/reference/cli/lifecycle/#ocx-service-installrepairrestartstartstopstatusuninstallremove) 运行时，它会设置
`OCX_SERVICE=1`，这样由服务驱动的重启**不会**反复改写 Codex config——只有显式的
`ocx stop` / `ocx service stop` 才会恢复原生 Codex。

## 分页历史记录安全拒绝

如果受影响的历史存储支持分页，提供商切换可能返回 `history_paginated_requires_native_writer`。该原因不再拒绝写入 Codex 配置、参考配置档和模型目录。`ocx sync` 与 `ocx start` 仍会写入这些文件并设置 `model_catalog_json`，因此 Codex 模型选择器会继续显示所有经 OpenCodex 路由的模型。只有这一条原因会让会话历史的重新标记停手，因为分页历史序号由 Codex 自己的写入器分配，重试也不会改变。无法读取的状态数据库、身份已变的历史文件、未能运行的预检等其他历史预检原因仍会拒绝整个切换并回滚，因为那些情况以后可能成功。在此状态下，OpenCodex 不会修改分页历史文件或线程行。现有会话保留已标记的提供商，不会被迁移；新会话仍正常经代理路由。重新标记停手时，主目录里已有的 `[model_providers.opencodex]` 表会保留而不是撤下，即便是 root-override（loopback）形式也一样，这样行上标记为 `opencodex` 的会话仍能对应到还存在的提供商 id。可迁移存储中的 legacy 记录也适用。CLI 会打印 `Codex resume history: left to Codex's native writer (history_paginated_requires_native_writer)`。`ocx restore`、`ocx stop` 和 `ocx uninstall` 不再因 `history_paginated_requires_native_writer` 被拒绝。它们会移除 OpenCodex 写入的全部根路由键，并把 `[model_providers.opencodex]` 定义保留在磁盘上，因此行上仍指向该提供商的会话依旧可以解析，而裸 `codex` 不再指向代理。结果会报告为部分恢复并列出保留的行；`ocx restore --remove-codex-provider-table` 会连这些行一并删除，之后那些会话将无法打开。另外，在 Codex 已把 `openai` 标记会话迁移为分页历史的主目录上启用提供商表形式的集成，过去会以 `history_paginated_openai_requires_native_writer` 整体拒绝：什么都不写，集成保持关闭。现在 OpenCodex 会保留受管的根 `openai_base_url` 覆盖，与 `[model_providers.opencodex]` 表并存，从而完成这次切换。Codex 会把该覆盖合并到内置 `openai` 提供商上，所以那些会话无需重新标记即可继续到达代理，历史文件与线程行都不会被改动。只有需要 `x-opencodex-api-key` 准入标头的路由形式仍会拒绝，因为 Codex 内置提供商无法携带该标头；此时消息会点名两个可行设置——让 Codex 走回环监听器以便保留该覆盖，或把 `syncResumeHistory` 设为 `false`，接受那些会话转向 Codex 自己的 OpenAI 端点。

返回根 URL 覆盖模式时，即使历史预检通过，OpenCodex 也会在提交配置前保留已有的 `[model_providers.opencodex]` 定义。这样，即使 Codex 在提交后或后台历史任务启动时迁移历史格式，旧的 `opencodex` 对话仍能找到其提供商。新对话继续使用所选的根提供商；显式恢复仍执行原有的独立删除检查。

不要改写正在使用的分页历史文件或线程行来自行迁移这些会话。恢复前关闭相关会话，并只报告准确的错误和版本，不要公开私人历史。备份或脚本成功并不能证明显示已恢复；重新打开 Codex 后检查会话。

## 取消主账号重新认证

取消主账号的设备代码重新认证时，如果 DELETE 请求暂时失败、发生网络错误，或响应状态未知或尚未结束，系统会保留当前流程和取消失败提示，以便重试取消。通常状态轮询会继续，因此仍能检测到登录完成。如果流程处于 `pending` 或 `committing` 状态时，可重试的取消失败与 GET 状态查询的非 2xx HTTP 响应同时发生，无论响应到达顺序如何，系统都会保留或恢复服务器最后提供的设备代码、验证 URL 和阶段，使同一流程仍可重试取消。GET 的 HTTP 失败仍会停止轮询，但无需发送第二次登录 POST 即可重试取消。终止状态为 `failed` 的响应会释放流程并显示规范化的失败原因，只有 `succeeded` 才表示登录成功。确认状态为 `cancelled` 的响应会释放流程，以便开始新的设备代码登录。明确返回 HTTP 404 且代码为 `unknown_flow` 的响应也会释放已过期的流程 ID，以便开始新的设备代码登录，但不会显示登录成功或已确认取消。先前流程中延迟到达的 POST、GET 或 DELETE 响应不能改变新流程，也不能将新流程报告为登录成功。

### 响应开始前的 HTTP 403

ChatGPT Responses 返回没有可识别身份验证代码的 HTTP 403 时，当前请求仍会失败，但空的或无法识别的拒绝本身不会将账户标记为需要重新验证。指定账户的请求仍使用所选账户。如果 ChatGPT 明确报告当前保存的凭据已失效，OpenCodex 仍会要求重新登录。
