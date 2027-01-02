---
title: Claude Code 指南
description: 在 Claude Code 中使用任意已路由模型——opencodex 在同一端口提供 Anthropic Messages API 和网关模型发现功能。
---

opencodex 在 `/v1/responses` 之外还提供 `POST /v1/messages`（以及 `count_tokens`），因此 Claude
Code 可以使用每一个已路由的提供商——包括 OAuth 登录、账户池、密钥故障转移和 sidecar——
而无需进行任何额外的身份验证配置。

通过 Messages API 使用 Devin 路由（包括 SWE-2）时，文本和工具调用会等到上游轮次完成后再发送，
以便将晚到的推理签名放在答案之前。这样可以避免 Claude Code 的最终结果为空；
生成期间，推理内容和 keepalive 进度通知仍会持续传输。
缓冲区与请求共用 32 MiB 的转换上限，取消请求会停止生成过程。
这项输出顺序修复不会解决 Cognition 拒绝部分生成的系统文本这一独立问题。
系统指令和安全约束会保持不变。

## CLI 与外部启动器的层级默认模型

在 Claude Code 页面选择 Opus、Sonnet、Haiku 或 Fable 默认模型并**保存**。
`claudeCode.tierModels` 会传给新的 `ocx claude` 进程，不会修改当前主模型、推理强度或 Desktop 系列分配。

直接启动 `claude` 的应用不会继承 `ocx` 的环境。保存后，选择**预览 Claude 设置**，核对
`ANTHROPIC_DEFAULT_*_MODEL` 更改，再选择**应用到 Claude 设置**。修改的是 OpenCodex 主机上的
Claude 用户设置，而非浏览器所在电脑。要使用新值，需要启动新的 Claude 进程；现有会话不会重启。
该操作不配置路由或认证，因此直接调用的应用必须已连接 OpenCodex。

仅应用明确选择的层级。**未设置**会保留现有 Claude 设置，不会恢复原生模型。文件不存在时可以创建，
但现有空文件或损坏的 JSON 会被拒绝。预览后发生更改时必须重新预览。

应用时先将实际文件暂时移动到 Claude 配置目录下的私有 `model-default-backups/apply-*/settings.json`，
核对内容，再仅在目标路径空闲时发布新设置。冲突和回滚都不会覆盖其他写入者创建的新文件。
此过程有短暂的文件缺失窗口，应用期间请勿编辑设置或启动 Claude。文件系统须支持同卷移动和硬链接；
失败时不会退回不安全的覆盖方式。中断或自动恢复失败后，请将备份与较新的修改核对后恢复。
Windows 和 Linux 必须分别验证。请在请求日志中核对实际模型；请求 Sonnet 的外部分类器也能使用此功能。

## 快速开始

```bash
ocx claude
```

`ocx claude` 会确保代理正在运行，然后在接好环境变量的情况下启动 Claude Code：

| 变量 | 值 |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | 仅在代理要求 API 密钥时设置——否则不会设置，因此你的 claude.ai 登录（订阅 + 连接器）会保持有效 |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1`（原生 `/model` 选择器发现） |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 自动上下文压缩阈值（默认 `829800`）；仅在启用自动上下文时注入 |
| `ANTHROPIC_MODEL` | `claudeCode.model`（可选） |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel`（可选，也包括旧版 `ANTHROPIC_SMALL_FAST_MODEL`） |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`。使用订阅在本地启动时，如果启用了 `nativePassthrough`，且上下文计量模式为 1M（默认），符合自动标记条件的未设置槽位会填入原生模型：Claude Code 2.1.354 或更高版本使用 `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]`，版本较低或未知时使用 `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]`。Fable 在 Claude Code 2.1.290 或更高版本中使用 `claude-fable-5-2[1m]`，版本较低或未知时使用 `claude-fable-5-1[1m]`。将 `claudeCode.contextAccounting` 设置为 `200k` 会禁用自动添加 `[1m]` 标记，未设置的槽位保持为空。 仪表板中的手动启动命令仅在配置了 Fable 槽位时才导出该变量。槽位为空时，由粘贴命令的终端中运行的 Claude Code 选择 Fable 模型。 |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | OpenCodex 将层级槽位设为路由别名时对应的 `/model` 标签（例如 `ocx-claude-native--gpt-6.1-sol` → `gpt-6.1-sol (native)`）。launchd 系统环境和 shell 钩子中也成对写入。模型 ID 仍为别名。您自己设置的槽位或标签不会被修改 |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | 启用 `alwaysEnableEffort` 时设为 `1`（条件注入） |
| `ENABLE_TOOL_SEARCH` | 设置了 `claudeCode.toolSearch` 时注入（条件注入；默认不注入，沿用 Claude Code 自身的默认值） |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | 设置 `maxContextTokens` 时使用的旧版上下文覆盖项（条件注入） |
你自行导出的变量始终优先。额外参数会直接透传：`ocx claude -p "hello"`。

### Claude 路由关闭时的原生回退

以前当 Claude 路由被关闭时，`ocx claude` 会直接报错退出。现在它会改为启动原生 `claude`
可执行文件，因此在关闭路由的情况下该命令依然可用：

| 路由关闭的位置 | 行为 |
| --- | --- |
| 配置中的 `claudeCode.enabled: false` | 原生启动，并提示路由已被禁用 |
| 运行中的代理在 `GET /api/claude-code` 中返回 `enabled: false` | 原生启动，并提示重新启用后重启服务 |
| `claudeCode.enabled` 缺失或为 `true` | 与以往一致，经代理路由 |

只有显式的 `false` 才会触发回退，因此早于该字段的旧代理仍会保持路由。代理缺失同样不是触发条件
——只要路由是开启的，`ocx claude` 仍会照常启动代理。

原生会话不应继承代理状态，因此回退只移除能够**证明**属于 OpenCodex 的值：仅当
`ANTHROPIC_BASE_URL` 指向本代理自身的回环地址与配置端口、且配对的 admission 令牌确实由代理签发
时才移除；此外还会移除 `CLAUDE_CODE_*` 的发现与自动上下文开关，以及只能经由代理解析的模型槽位
（路由别名与 `provider/model` 形式）。其余都属于你自己的配置并被保留——无关的
`http://localhost:8080` 网关和你自己的 `sk-ant-` 凭据都会保留。

如果保存的 `/model` 选择器默认值是仅限代理的模型，当 `claudeCode.model` 可在原生环境使用时会
回退到它，否则会警告你传入 `--model <Anthropic 模型>`。显式的 `--model` 参数始终优先。

## 系统环境集成（macOS）

当 `claudeCode.systemEnv` 设置为 `true`（默认：**关闭**）时，`ocx start` 会使用 `launchctl setenv`
在系统范围内注入 `ANTHROPIC_BASE_URL` 和相关的 Claude Code 环境变量。因此，新打开的终端窗口和
标签页可以直接通过代理路由普通的 `claude` 命令，无需使用 `ocx claude` 包装器。已经打开的
shell 不受影响，必须重新打开。

`ocx stop` 和代理关闭操作会**取消设置已注入的键**（不会恢复之前的值——只会移除 opencodex
注入的键）。代理还会写入 `~/.opencodex/claude-env.sh`；`ocx start` 会安装一个 `.zshrc`
source hook，以自动加载该文件，但仅限 `PATH` 中存在可执行的 Claude Code CLI。Claude Code
不存在或系统环境集成未启用时，启动过程和 `ocx ensure` 会移除 OpenCodex 自己写入的 hook。
Claude Desktop 使用独立 profile，不会触发 shell hook 安装。

未设置 Opus 和 Sonnet 槽位时，共享值跟随代理找到的 Claude Code 版本。如果新 shell 自己的 `claude` 早于 2.1.354，`claude-env.sh` 会把该 shell 切换为 `claude-opus-5-5[1m]` 和 `claude-sonnet-5-5[1m]`。它根据加载该文件时的 `PATH`，从已安装的文件中读取版本，不会启动 Claude Code。如果无法确定版本，则保留共享值。只从 `launchctl` 获取环境的应用始终使用共享值。如果这类应用运行较旧的 Claude Code，请在 OpenCodex 中设置这两个槽位。您在 shell 中导出的值，或在 opencodex 注入该键之前用 `launchctl` 设置的值，仍然优先，因此请先修改或删除它。

每个槽位单独处理。只有当槽位未在 OpenCodex 中设置、且其值与自动值完全一致时，`claude-env.sh` 才会切换它。您自己导出的值会保留，除非它与自动值相同。

可以在配置中设置 `claudeCode.systemEnv: false`，或使用 GUI 开关来禁用。此功能仅适用于
macOS；在其他平台上，请使用 `ocx claude`。

## 原生 Claude 透传（订阅直通）

未设置身份验证覆盖时，Claude Code 会保留其 claude.ai OAuth 登录，并将其发送给代理。
对于未被任何别名或模型映射占用的真正 `claude*`/`anthropic*` 模型，请求会连同你的凭据
**原样**转发到 `api.anthropic.com`——beta、思考签名、提示缓存和计费身份都保持完全原生，
而已路由模型仍可在同一会话中通过选择器别名使用。

**请求头处理：**转发前始终会移除逐跳请求头以及 `host`、`content-length`、
`accept-encoding`、`x-opencodex-api-key` 和 `origin`。在非回环绑定上，原生透传还要求通过
`x-opencodex-api-key` 提供有效的代理准入凭据；此时 `Authorization` 和 `x-api-key` 只属于
Anthropic。若任一提供方请求头包含代理准入密钥，该密钥会被移除，而另一请求头中的真实提供方
凭据会保留。含逗号拼接的歧义凭据请求头不会被转发。

只有同时满足以下所有条件时才会触发透传：`nativePassthrough` 不为 `false`；模型以
`claude` 或 `anthropic` 开头；bearer 令牌或 `x-api-key` 以 `sk-ant-` 开头；并且别名/模型映射
解析后返回的模型保持不变；并且在非回环绑定上，专用代理准入请求头有效。这也意味着使用 `ocx claude` 时不再出现
“claude.ai connectors are disabled”警告。

在使用调用方凭据的这条透传路径中，请求体只会改动工具调用 ID。Anthropic 会拒绝的 `tool_use.id` 或 `tool_result.tool_use_id`（含 `a-zA-Z0-9_-` 以外的字符或超过 64 个字符，例如会话早先由路由模型生成的 ID）会被改写为合规 ID，并保持调用与结果的配对。合规 ID 原样发送，空 ID 会在本地直接返回 400。

使用代理已保存 OAuth 凭据的受管理原生请求还会统一已声明自定义工具在延迟引用和内联添加或删除中的名称。参数、模式和缓存标记保持不变。系统消息中的内联工具变更需要发送 `inline-tools-2026-09-15`；存在相应类型的块时，面向 Anthropic 官方 API 的构建器会保留该请求头。

可以设置 `claudeCode.nativePassthrough: false`、运行 `ocx claude config set --native-passthrough off`，
或关闭仪表盘 Providers → Anthropic Claude → Accounts 中 Claude 账户池下方的 **Claude 原生透传** 开关来禁用；也可以通过
`claudeCode.anthropicBaseUrl` 指向其他位置。Claude 模型选择器和 Claude Desktop 传入的别名先于 `modelMap` 解析。以原始模型 ID 为键的
`modelMap` 条目，无论透传开启还是关闭，都会将请求发送到其他提供商的目标模型。关闭透传后，没有映射的原始
Claude 模型 ID 会交给路由器。路由器先检查路由策略别名，再检查组合别名。
两者均不匹配时，依次检查：`defaultModel` 为该 ID 的已启用提供商、已启用的
`anthropic` 或 `anthropic-*` 提供商、模型列表包含该 ID 的提供商、提供商侧的模型别名，最后是默认提供商。
当路由是 Anthropic OAuth 提供商时，由 OpenCodex 中保存的 Anthropic 账户处理请求；再保存一个账户即可在
429 时故障转移，而主动的 Claude OAuth 账户池 需要开启 `anthropicAccountPool.enabled` 才会生效。
路由从下一个请求开始按新设置执行；已在运行的 Claude Code 会话需要重新启动，以便模型槽位和上下文窗口
保持一致。

## Claude Desktop 模式：网关（默认）与第一方

在控制台的 **路由 → Claude Desktop → 连接模式** 中，或使用
`ocx claude desktop apply --first-party|--gateway` 选择互斥的模式。

### 网关（默认）

新安装默认应用网关配置档案：包括聊天标签页在内的整个应用都通过 OpenCodex。
仅限 claude.ai 的功能此时不可用。旧版 `--static`、`--hybrid` 和 `--discovery-only`
选项也会选择网关。

### 第一方（主动选择）

:::caution[账户风险]
第一方模式会让你的 Claude 订阅流量经过本地拦截代理。
Anthropic 可能认为这违反其条款并暂停你的账户。默认模式是网关；
只有接受这一风险时才选择第一方模式。
:::

Desktop 第一方模式通过 OpenCodex 处理 Code 标签页及其子代理。独立的 Claude Code CLI 有单独开关。两者读取同一份 `settings.json` 代理与 CA 设置：只开启其中一个时，另一个仍会经过本地代理，TLS 在本地终止，但 Messages 请求会原样转发给 Anthropic。

模式保存在 `claudeCode.desktopMode`。此前明确应用第一方模式或在本版本之前应用过
第一方模式的安装会保留该模式；现有网关安装也保持不变。没有明确设置时，依次检查
OpenCodex 拥有的已选网关条目、保存的网关指纹、`settings.json` 中属于 OpenCodex 的
第一方设置；都没有时使用网关。仅为 CLI 第一方模式写入的环境变量，不能证明 Desktop 处于第一方模式。目录同步和模型列表更新绝不会在已解析为第一方模式的
安装上写入网关配置档案。若 `claudeCode.intercept.enabled: false`，现有第一方安装的
应用操作会以 `intercept_disabled` 拒绝，新安装则应用网关。不会覆盖其他代理的设置。
切换模式后请完全退出并重新打开 Desktop。

### Claude Code CLI 第一方模式

在 路由 → Claude 中开启 CLI 开关，或运行 `ocx claude config set --first-party on`；关闭时用 `off`。若本地代理不可用、CA 无法准备、设置无法读取，或代理键由其他程序所有，开启请求会被拒绝。关闭操作始终可以保存。仅开启 Desktop 第一方模式时，要让终端完全原生直连，请在 shell 中设置 `NO_PROXY='*'`。上述账户风险也适用于 CLI。 第一方模式开启期间，OpenCodex 还会在 `~/.claude/settings.json` 的 `NO_PROXY` 中加入 `127.0.0.1`、`localhost`、`::1` 和 `0.0.0.0`，让本地 MCP 服务器（包括 `*.localhost` 名称）绕过代理；其他 `127.x` 地址需自行添加。已有的 `NO_PROXY` 只会补上缺少的条目，关闭后，若 OpenCodex 已成功记录原值且你之后未修改该值，则恢复原值；否则保留当前值（包括新增的条目）。
关闭 Claude 路由会保留由 OpenCodex 管理的代理设置。监听器仍运行时，所有 Messages 请求原样转发；停止后，运行 OpenCodex 或关闭 Desktop/CLI 第一方模式之前，直接运行 `claude` 无法连接。`ocx claude` 原生启动仅在有自有设置且未继承外部 HTTPS 代理时设置 `NO_PROXY=*`。否则保留外部代理，并警告设置中的拦截仍生效；请关闭第一方模式或取消该设置。
界面区分设置不可读（unknown）、带 opencodex 令牌的代理 URL 却搭配外部 CA（foreign：手动修正 HTTPS_PROXY / NODE_EXTRA_CA_CERTS），以及 Claude 路由已关闭但仍有监听器原样转发请求（disabled：重启前关闭第一方模式以清除设置）。没有监听器时为 stopped；使用受管理的 CA 但端口或令牌不匹配时为 broken。第一方模式开启但无法提供拦截服务时，stopped 和 broken 都显示 routingOff：Claude 路由或拦截功能已关闭，或此设备是另一台 opencodex 中枢的客户端；请在此设备上重新启用拦截服务，或关闭第一方模式以移除设置。仅在拦截服务可用时，stopped 才提示启动 opencodex，broken 才提示运行 `ocx ensure` 或重启。CLI 已开启但没有代理设置为未应用；仅开启一个客户端且代理正常时提示共享转发；两个客户端都关闭但代理设置仍在时提示残留。
unknown 表示 opencodex 无法确定设置是否仍指向自己的代理。外部 CA 搭配 127.0.0.1 上无令牌的代理时显示 local：归属无法确认；如果不再使用，请从 ~/.claude/settings.json 中删除 HTTPS_PROXY。disabled 仅在设置与运行中的监听器匹配时出现；端口或令牌不匹配时，即使路由关闭也显示 broken。

### Picker 模式：在第一方 Code 标签页中显示 opencodex 模型

Picker 模式是第一方模式的一部分。在 macOS、Windows 和 Linux 上选择第一方时默认开启；设置
`claudeCode.intercept.picker: false` 后会保持关闭。它会修改第一方 Desktop 的 Code 标签页模型选择器，
按名称列出可用的 opencodex 模型。首次开启时，macOS 可能会要求你在登录钥匙串中、Windows 可能会要求你在当前用户根存储中信任本地证书颁发机构。
该颁发机构限制为 `claude.ai` 及其子域名。可导出的签名身份由 OS 凭据存储保护，普通重启会复用同一证书和密钥。
OpenCodex 配置目录中不保存明文 Picker 签名密钥。受限 CA 的完整验证和 OS 信任检查仍然适用(Windows 按精确指纹与已验证叶子验证)。
已批准的身份不变且凭据存储可用时，重启不会添加或删除 macOS 证书信任设置。启动恢复与状态检查绝不会安装信任：
若信任缺失、被撤销或无法确认，Picker 会保持待处理状态。请明确运行 `ocx claude desktop picker on`
或 `ocx claude desktop picker trust` 来授予信任(Windows 需要时含确认)。

从旧身份进行一次性迁移时，清除原有信任可能需要同意。清理未完成时，Picker 不可用，已应用的配置档案
会使用不解密的中继。macOS 还可能单独要求解锁钥匙串或批准应用访问凭据，重启或升级时也可能出现这些提示。Windows 上显式 `on` 或 `trust` 可能显示添加根的确认。
在 Linux 上显式启用 Picker 时，`certutil` 会将受限的 Picker CA 添加到用户的 NSS 数据库并设为受信任。

Picker 模式开启期间，Claude Desktop 通过 OpenCodex 访问网络。如果 OpenCodex 停止，Desktop 会处于离线状态，
直到你完全重启 Desktop 或关闭 Picker 模式。使用 `ocx claude desktop picker status` 查看状态，使用
`ocx claude desktop picker trust` 重复信任步骤，或使用 `ocx claude desktop picker off` 关闭。
控制台 **路由 → Claude Desktop** 中也有同样的开关。选择 Picker 配置档案后，请完全退出并重新打开 Claude Desktop。

Picker 模式属于第一方模式，因此[第一方账户风险](#第一方主动选择)同样适用。

在上游首次响应之前，Picker 上传若连续 60 秒没有进展就会关闭。超时会中断上传，不会返回成功响应；HTTP/2 仅重置受影响的流。上游背压导致传输暂停时，空闲计时也会暂停；上传完成或上游首次响应后，计时器会被移除。此空闲保护机制不会额外限制上传总时长，现有运行时和协议限制仍然适用。响应流不受此计时器约束。

## 连接远程 hub 的 Claude Desktop

已连接的机器运行 `ocx claude desktop apply` 或 `ocx claude desktop` 时，会读取 hub 的
Desktop 快照，将 hub origin 和 hub 发放的完整模型 ID 原样写入本机 Desktop 配置，不再本地
生成别名。static/hybrid 模式也复制模型列表；discovery-only 模式使用 hub origin，不嵌入列表。

Desktop 配置、模型家族分组及默认值由 hub 管理。在 hub 上修改后，请在客户端重新应用，
并在 Desktop 中重新选择模型。以前只在客户端生成的别名也需要重新应用、重新选择，不会自动
迁移。`show`、本地编辑和 import/export 仍只操作本地配置。连接期间不支持
`ocx claude desktop import <path> --apply`，会在保存前拒绝；不带 `--apply` 的 import 仍是本地操作。

读取使用现有连接的数据访问凭证，不需要管理员令牌，也不上传配置。旧版 hub 不支持快照、
响应无效或 Desktop 列表为空时，应用会失败，不会改用本地目录或回环地址。
请更新或配置 hub 后重新应用。

本次别名修改不解决 [#3719](https://github.com/lidge-jun/opencodex/issues/3719) 中独立的 `thinking` / `redacted_thinking` 重放与提示缓存请求。
只有代理接入凭证不会启用原生 Anthropic 透传，但经过转换的 Anthropic 路由仍可使用提示缓存。
重放保真和缓存命中率对比仍是独立工作。

### 在 Desktop Code 标签页使用 opencodex 模型（第一方绑定）

在第一方模式下，Code 标签页的模型选择器属于 claude.ai：其中的条目（Opus 5.5、Sonnet 5、
Haiku 4.5 以及 **More models** 下的旧模型）来自你的账户，任何本地设置都无法添加 opencodex
条目。OpenCodex 在每个请求中收到的是选择器里的 Anthropic 模型 ID，因此改为把选择器条目绑定到
opencodex 路由：

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

也可以在仪表板中通过 **路由 → Claude Desktop → Code 标签页模型绑定** 完成同样操作。绑定之后，在
Code 标签页选择 **Sonnet 4.6** 时会由 `xai/grok-4.7` 响应。选择器仍显示 Anthropic 名称，且
Claude Code 的系统提示仍会把模型介绍为那个 Claude 模型，所以建议选择平时不用的条目
（**More models** 中的条目是不错的候选）。绑定在下一个请求即生效，无需重启 Desktop。

- 路由使用 Desktop 路由记法：`provider/model`，原生 OpenAI 池使用 `native/<slug>`。路由必须
  是仪表板中列为可用的路由。
- 带日期的选择器 ID（`claude-haiku-4-5-20251001`）会匹配无日期的绑定（`claude-haiku-4-5`），
  `[1m]` 和快速模式选择也遵循同一绑定。
- 绑定保存在 `claudeCode.intercept.modelMap` 中，仅适用于经由本地拦截代理的 Claude Code 流量：
  第一方模式下的 Desktop Code 标签页和独立的 `claude` CLI。`ocx claude` 会话和公开的
  `/v1/messages` 端点会忽略绑定；全局 `claudeCode.modelMap` 仍然处处生效，同一 ID 时绑定优先。
- `ocx claude desktop status --json` 在 `firstParty.modelBindings` 中报告当前生效的绑定。

### 密钥轮换、恢复与断开连接

密钥轮换和恢复会同步更新本地连接凭证与该连接管理的 Desktop 配置中的密钥，无需为了迁移
密钥而手动重新 apply。模型 ID、家族分组、默认值及当前配置选择都会保留；轮换不会重新选中
管理配置，也不会启用已关闭的集成。CLI JSON 的 `rotation: "committed"` 表示新密钥已生效，
`rotation: "rolled_back"` 表示保留或恢复了旧密钥，不代表新密钥已提交或旧密钥已撤销。
结果不确定或恢复未完成时，不会报告轮换成功。

首次连接应用会保存原先的管理设置和选择，用于恢复；后续 apply 和轮换不会覆盖这份初始记录。
`ocx disconnect` 恢复连接管理的设置，同时保留用户新增字段和其他配置。只有管理配置仍被选中
时才恢复之前的选择；用户后来选择的其他有效配置保持不变。新建配置若已包含用户新增内容，
会保留为可读取的标准模式，而不是删除这些内容。`--keep-catalog` 保留的是目录，不是 Desktop
连接密钥。

没有原始记录的旧管理配置，只要能明确确认属于当前 hub 和已识别的连接密钥，就能迁移。
apply、轮换/恢复或直接 disconnect 均可处理，无需新参数或事先重新 apply。系统会警告：
之前的设置未记录，断开连接时将使用标准模式。只移除连接拥有的网关设置，保留用户字段和
另行选择的有效配置；结果标为标准回退，而非恢复原始设置。

管理字段冲突、无法识别的凭证或损坏的恢复记录会保留并报告，不会覆盖。中断的清理仅针对
同一连接继续，不会删除新连接，也不会在恢复未完成时声称完成。断开前先完成待处理的密钥
轮换恢复；重试断开时保持原来的目录保留选项。

应用、轮换/恢复或恢复设置后，请完全退出并重新打开 Claude Desktop。修改磁盘文件不会替换
运行中应用持有的密钥，也不会自动退出或重启应用。断开在本地完成，不会自动撤销 hub 密钥或
删除外部副本；如有需要，请另行在 hub 撤销。

## /model 选择器（“From gateway”）
每个条目带有诚实的显示名（如 `gemini-3-pro (gemini)`），并以官方 ModelInfo 形态附带模型能力
信息（推理强度梯度、thinking 类型），使 Claude Desktop 的第三方网关模式能够启用推理强度选择
UI。真实 Anthropic 模型保留其原始 id。合成的 2026 日期是内部槽位，不是发布日期。旧版哈希
别名和 `claude-ocx-<provider>--<model>` 别名仍可解析，转义的 `claude-ocx2-<provider>--<model>` 也同样可解析。
已保存的旧 id 仍会路由，但 Claude Code 对它仍按 200k 计算。把已保存的 `claude-ocx-` 重新选一次对应的
`ocx-claude-`，转义的 `claude-ocx2-` 重新选一次 `ocx-claude2-`，即可同时用上目录中的有效上下文窗口和 compact。
上下文为 1M 或不低于默认压缩阈值（829,800）的模型会多出一行 `…[1m]`：
选中后 Claude Code 会按 1M 计算该模型的上下文（自动压缩保留，代理在路由前去掉该标记）。
选中后会保存到 Claude Code 的 `settings.json` `model` 字段；入站请求会将别名解析回路由
模型。旧版 Claude Code 中选择器保持原生 — 通过 `ANTHROPIC_MODEL` 设置槽位，或直接在 `/model`
中输入任意路由 id（Claude Code 会原样传递字符串）。

Claude Code 2.1.129+ 通过 `GET /v1/models?limit=1000` 发现网关模型，并在原生 `/model`
选择器中列出。没有 `description` 的行显示为“From gateway”；opencodex 会为 Claude Code CLI 的每一行发送
`description`（`Routed by OpenCodex to <provider>/<model>`；原生行为 `Routed by OpenCodex to native <model>`，Fast 行末尾加 ` · Fast`，1M 行沿用基础描述），Claude Code 2.1.257+ 会改为显示它。
Claude Code 2.1.278 接受包含 `claude` 或 `anthropic` 的 ID。以 `claude-` 开头的未知 ID 在不关闭 compact 时按 200k 计算，因此 opencodex 会将已路由模型公开为包含 `claude`、但不以 `claude-` 开头的稳定且可逆别名：

| 界面 | 格式 | 示例 |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>`（plain）或 `ocx-claude2-…`（escaped） | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>`（3 字符 base36 配置槽） | `claude-fable-5-p01q` |

代理会按请求选择别名族：`?ids=cli` 或 `?ids=desktop` 优先；否则，`claude-code/*`
user-agent 会获得易读的 CLI 形式，其他客户端会获得 Desktop 代码形式。两种别名族都会永久
保持可解码——以任一形式保存在 `settings.json` 中的模型都能继续工作。

如果 Claude Desktop 底部的选择器没有切换正在进行的 3P 对话的模型，可以尝试
`/model <id>`，但在受影响的 Desktop 版本中，这种变通方法也可能失败。
[Issue #3782](https://github.com/lidge-jun/opencodex/issues/3782) 报告称，在 Windows 上使用
Claude Desktop 1.46388.4 时，无论通过底部选择器还是 `/model` 更改模型，对话都会继续使用
最初的模型。该报告并未确定是哪个客户端组件或路由组件导致了这一行为。

也可以尝试在 OpenCodex 的 Claude Desktop 配置档案中选择所需的默认模型，重新应用配置档案，
然后开始新对话。这是一项排查步骤，不保证能解决问题。OpenCodex 无法读取选择器状态，
而是根据每个请求携带的模型 ID 进行路由。请在 **Logs → requestedModel** 中确认客户端实际发送的内容。

**别名语法规则：**provider 不得包含 `/` 或 `--`，也不得等于 `native`。
不含 `/` 或 `~` 的普通 model ID 继续使用 v1 前缀 `ocx-claude-…`。包含 `/` 或 `~` 的 model ID
会使用 v2 前缀 `ocx-claude2-…` 并转义（`/` → `~s`，`~` → `~t`），例如
`openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`。
v1 别名按字面解码（历史上 model ID 中包含的两字符序列 `~s` / `~t` 会被保留）；v2 别名会展开转义。
易读形式无法表达的路由会回退到哈希别名。模型 ID **可以**包含 `--`（解析时只按第一个 `--` 分割）；
含 `--` 的原生 slug 会回退到哈希形式。

**模型解析顺序：**移除 `[1m]` 标记 → 解码易读别名 → 解码 Desktop 哈希别名 →
`modelMap` 精确匹配 → 移除日期后的匹配（移除 `-20250514`）→ 透传。

<a id="desktop-alias-resolution"></a>

无法解析的日期型 Desktop ID 也可能是发现结果中缺失的真实原生模型 ID。现有信息不足以
解析该 ID 时，Messages 和 count-tokens 返回 HTTP 503 及固定错误 `desktop_model_mapping_unavailable`；这并不证明
模型无效。未知的旧版哈希别名仍返回 HTTP 400。两种情况都不会去除日期或回退到其他路由。
已知 ID、已注册映射、精确 `modelMap` 匹配及已识别的真实原生 ID 保持原有处理方式。
请刷新模型发现或重新应用已连接 hub 的配置后再试；仅重试本身不能保证解决。

每个条目都带有类似 `gemini-3-pro (gemini)` 的显示名称，以及官方 `ModelInfo` 结构中的完整
模型能力（推理强度阶梯、思考类型）。真正的 Anthropic 模型在两个界面上都保留其规范 ID。

### 上下文变体 `[1m]` 标记

这些判断使用目录中的有效窗口，其中可能包含[自定义渠道的推断值](/zh-cn/reference/configuration/providers/#自定义渠道的上下文窗口)。推断值并不证明中转的实际容量。

目录中的有效上下文窗口为 1M 或不低于默认压缩阈值（829,800）的模型会多出一个带 `…[1m]` 的选择器条目。
该下限是固定的，修改压缩值不会降低它；Anthropic 路由上的 Claude 模型必须真正达到 1M；关闭自动上下文后只对 1M 模型生效。
超出真实窗口时会返回 `prompt is too long` 错误，Claude Code 会自动压缩。选择它后，Claude Code 会按完整的 1M 上下文计算。
代理会在进行别名解析和路由之前移除不区分大小写的 `[1m]` 后缀。

## 自动上下文（突破 200k 上限的大上下文模型）

对于任何无法识别的模型，Claude Code 都会按 200k token 计算。默认开启的**自动上下文**可解决
这一问题：

1. 启动环境槽位会在目录中的有效窗口大于 200k **且**至少达到所配置的自动压缩阈值时带上
   `[1m]` 标记。发现列表和 Desktop 选择器条目不跟随该阈值：它们使用固定的 829,800 token 下限（Anthropic 路由上的 Claude 模型必须真正达到 1M）。
2. 系统会注入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`（默认 `829800`，范围 `100000`–`1000000`），
   使对话在该位置自动进行摘要。经代理运行 `ocx claude` 时，如果模型目录中有更小的窗口，
   启动器可以通过 `--settings` 为各模型设置压缩阈值。参数超出启动器的长度限制时，仍使用环境变量。

生成的 JSON 属于 Claude Code 的命令行设置，优先级高于本地、项目及用户设置文件，低于托管设置。传入 `--settings <file>` 或 `--autocompact` 会跳过 JSON 生成。启动器原样传递显式指定的 `--settings` 参数，由 Claude Code 处理文件。

使用任一选项跳过 JSON 生成时，如果自动上下文设置了 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，启动器会保留该环境变量。显式导出该变量也会跳过 JSON 生成并保留其值。在 Claude Code 中，该变量的有效值优先于 `--autocompact` 和已保存的压缩设置。要使用文件中的压缩设置，请将 `claudeCode.autoContext` 设为 `false` 以关闭自动注入，取消导出的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，然后传入 `--settings <file>`。参见 [Claude Code 自动压缩设置的优先级](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window)。

只要有一个参数（包括选项值和 `--` 后的参数）与 Remote Control 命令或别名（`remote-control`、`rc`、`bridge`、`remote` 或 `sync`）完全匹配，启动器就会跳过生成的设置，并保留原始参数和启动环境。

配置有三种状态：

- **缺省 / `true`：**启用（默认）
- **`false`：**禁用——不添加标记，也不注入压缩窗口
- **设置了旧版 `maxContextTokens`：**隐式禁用自动上下文

可以在 Claude 页面调整压缩值。**警告：**如果将其提高到超过模型的实际窗口，该模型将无法正常
工作——聊天会在触发摘要之前报错。

Messages 错误响应规范化使用固定文案，不保留提供方的原文或 token 数量。识别到上下文超限时返回 `prompt is too long: The request exceeds the model's context window.`。流中首个字段为 error 事件的块最多保留 1 MiB；超过后返回不含压缩触发短语的固定错误。范围和两项例外见[英文指南](/guides/claude-code/#auto-context-big-context-models-without-the-200k-ceiling)。

低于 1M 的原生 Anthropic 模型绝不会被自动标记。你自行导出的压缩值在启动槽位标记上始终优先（代理会使用**你的**
值来判断哪些模型可以安全标记）。发现列表忽略该导出值并保持固定下限。手动编辑配置时填入的无效值会回退到 829,800。

### 上下文计算方式（默认 1M，200k 需选择启用）

`claudeCode.contextAccounting` 决定 opencodex 默认选用的值。未设置（`1m`，默认）时，长上下文模型在启动环境槽位、
Desktop 选择器、Desktop 3P（`prefer1m`）和生成的子代理中按 1M 提供。设为 `200k` 即可退出：不再自动添加 `[1m]` 标记，
不注入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，Desktop 3P 保留 `supports1m` 但去掉 `prefer1m`。你自己标记 `[1m]` 的选择仍可使用
（生成的子代理和强制子代理仍会去掉模型窗口无法承载的标记），发现列表中目录窗口至少为 1M 的模型的 `· 1M` 条目也仍然存在。`200k` 优先于
自动上下文：你自行导出的压缩值不会重新启用自动标记，但 opencodex 不会改动你导出的值。

```bash
ocx claude config set --context-accounting 200k
```

### 有效模型环境变量

`effectiveModelEnv` 会计算由 `ocx claude` / 系统环境 / shell 文件注入的六个槽位：
`ANTHROPIC_MODEL`、四个 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`，以及旧版
`ANTHROPIC_SMALL_FAST_MODEL`。有效 Haiku 值为 `tierModels.haiku ?? smallFastModel`，并会
提供给两个 Haiku 变量。

以订阅模式启动 `ocx claude` 时，Claude Code 自身的登录会把 `claude-sonnet-5` 这类裸 Claude ID 直接发送给 Anthropic，因此无论其他提供方为同一 ID 列出什么，这些 ID 的上下文窗口都取自提供方注册表。未设置的 Opus、Sonnet 或 Fable 槽位会填入 Claude Code 为该别名解析出的原生 ID，并带上 `[1m]` 标记，因为在网关之后，Claude Code 会把不带标记的 ID 按 200k 计算。上限低于 1M 的 `anthropic` 行或 `claudeCode.modelMap` 条目会让对应 ID 保持无标记，Haiku 永远不会被填入或标记。以代理认证启动或关闭 `nativePassthrough` 时，由路由器决定，只有路由行的窗口生效。系统环境和 shell 文件会让未设置的槽位保持为空，因为它们的值也会传到经由 hub 的启动。

当 `tierModels.haiku` 和 `smallFastModel` 均未设置时，OpenCodex 会让两个辅助模型变量保持未设置；随后 Claude Code 会选择其原生辅助模型（目前为 Sonnet），并可能产生原生提供方费用。

## 名册代理（injectAgents）

代理启动/ensure、`ocx claude` 和相关的控制面板保存会把你的精选子代理名册（Subagents 标签页，最多 5 个模型）
和 `ocx-self` 同步到 `~/.claude/agents/ocx-*.md`。

- **`ocx-self`** 固定你在 `/model` 选择器中的默认模型（回退到 `claudeCode.model`）；两者均
  不存在时省略。它**不**使用模型继承。
- 每个代理正文都包含一条 `<!-- ocx-route: <model> -->` 指令——代理使用该指令固定实际路由。
  因此 Agent 工具的 `model` 参数不起作用；请传入 `"haiku"` 作为占位符。
- Frontmatter 携带别名；路由由指令驱动。
- 只有包含 `generated-by: opencodex` 且通过标记验证的 `ocx-*.md` 文件才会被覆盖或清理；
  你自己的代理绝不会被改动。
- 文件按单个文件进行原子同步（写入 + 重命名）。
- `enabled: false` 或 `injectAgents: false` 会清理所有经验证归属的定义。
- GUI PUT 和名册变更会立即重新同步；启动器/系统环境会在启动时同步。

派发方式：`subagent_type: "ocx-gpt-5-6-sol"`。支持 1M 的目标会自动携带 `[1m]`。

## 内置技能省略（blockedSkills）

Claude Code 内置的 `claude-api` 技能会注入约 840KB（约 136k token）的 Anthropic 文档，
并在提及 Claude 模型时自动触发。已路由模型并未针对该文档包进行训练，因此默认情况下，
opencodex 会在**已路由**请求中将该技能内容替换为一个短占位说明。原生 Anthropic 透传不受影响。

**会处理两种载体：**

1. **工具结果载体：**assistant 的 `Skill(...)` 调用——当转为小写的 JSON 输入包含被屏蔽名称时，
   与之配对的 `tool_result` 正文会被替换为占位说明。
2. **文本块载体：**以 `Base directory for this skill: ` 开头且不少于 10,000 字符的用户
   文本块——当目录 basename 等于被屏蔽名称时匹配（不区分大小写）。目录行最多只检查 4,096 个
   UTF-16 代码单元；更长的行会原样发送，包括没有结尾换行的情况。

通过 `claudeCode.blockedSkills` 配置（默认 `["claude-api"]`；`[]` 会完全禁用省略）。
占位说明会保持工具调用/结果的配对关系不变。

## 模型映射（拦截）

`claudeCode.modelMap` 会在路由前重写传入的 Anthropic 模型 ID：

```json
{
  "claudeCode": {
    "modelMap": {
      "claude-sonnet-4-5": "gemini/gemini-3-pro",
      "claude-haiku-4-5": "gemini/gemini-3-flash"
    }
  }
}
```

查找顺序：发现别名 → 精确 ID → 移除日期后缀的 ID（`-20250514`）→ 透传。

拒绝规则见 [Desktop 别名解析](#desktop-alias-resolution)。

## Sidecar 矩阵：Web Search 与图像理解

不同路由模型拥有的托管工具和图像能力并不相同。opencodex 会在主模型回答前补齐这些能力：

- **Web-search sidecar** 执行真实的托管搜索，再把答案和来源作为工具结果交给路由模型。
- **Vision sidecar** 在调用 `noVisionModels` 中的模型前描述附件图像，并用文字描述替换图像。

两个 sidecar 都可使用以下任一后端：

| 后端 | 运行方式 | 所需条件 |
| --- | --- | --- |
| `openai` | 通过 ChatGPT `forward` provider 调用小型 GPT 模型 | ChatGPT 登录，以及已启用的 `authMode: "forward"` provider |
| `anthropic` | 通过已存储的 Anthropic OAuth 调用 Claude；Web Search 使用 `web_search_20250305`，Vision 让 Claude 描述图像 | 已启用的 `adapter: "anthropic"`、`authMode: "oauth"` provider，且其活动账户未标记 `needsReauth` |

显式设置的 `backend` 始终优先。省略时，如果存在可用的 Anthropic OAuth 活动账户，则选择
`anthropic`；否则选择 `openai`。显式选择 `anthropic` 却没有可用凭据时会**关闭失败
（fail closed）**：不会借用 ChatGPT 凭据，也不会静默切换后端。同样，OpenAI 后端缺少 ChatGPT
登录或 forward provider 时不会启用。

Claude 入站的路由重放会把主 ChatGPT 登录附加到内部请求，因此即使 Claude Code 的 bearer 仅用于
代理认证，OpenAI sidecar 仍可访问。该 ChatGPT bearer 不会发送给主路由 provider。

```json
{
  "webSearchSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxSearchesPerTurn": 3
  },
  "visionSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxDescriptionsPerTurn": 8
  }
}
```

`maxDescriptionsPerTurn` 限制一个主模型 turn 中新增的图像描述次数。缓存命中和同一 turn 内重复的
进行中描述不会消耗配额。成功的 `data:` 图像描述会按后端、模型、detail、图像字节和请求上下文
缓存，避免每次重放都重复描述同一图像与上下文。内容可能变化的远程 `https:` 图像不会缓存。

全部配置项见[配置参考](/zh-cn/reference/configuration/server/#侧车)。Anthropic OAuth Web
Search 和图像描述沿用仓库已有的 Claude Code OAuth fingerprint 先例，但在用于长时间无人值守任务前，
仍应使用你的账户和实际负载进行充分 soak test。

<!-- TODO(WP5 GUI): GUI 控件完成后补充 sidecar 设置页面操作说明。 -->

## 推理强度

对于从 Messages 转换为 Responses 的请求，Claude Code 的 `/effort` 设置按下表映射：

| 传输格式 | 映射 |
| --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | 直接传递强度（`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`\|`ultra`） |
| `thinking.type: "enabled"` + `budget_tokens` | ≤4096→`low`，≤16384→`medium`，更高→`high` |
| `thinking.type: "disabled"` | 显式发送 `reasoning: { effort: "none" }`，并省略 `summary` |

对于转换后的请求，映射得到的档位会显示在请求日志的 **Reasoning effort** 列中。
托管的原生 Messages 请求在没有可识别的 `output_config.effort` 时，将启用的 thinking 预算记录为
`budget:<tokens>`；此日志记录不会更改传输的请求正文。

## 入站转换（Messages → Responses）

代理会将每个 Anthropic Messages API 请求转换为 Codex Responses API 格式：

| Messages 输入 | Responses 输出 |
| --- | --- |
| 顶层 `system` | `instructions`（文本块以 `\n\n` 连接）；通过 Codex 登录使用 GPT-6.2 Sol/Astra 和 GPT-6.3 Astra 时，改为作为第一条 `developer` 消息发送，以便缓存 |
| `messages[].role: "system"` | 在原位置转换为 `developer` 消息 |
| 用户文本 / 图像 | `input_text` / `input_image`（base64 → data URL） |
| Assistant 文本 | `output_text` |
| Assistant `tool_use` | `function_call`（`input` → JSON 字符串化的 `arguments`） |
| 用户 `tool_result` | `function_call_output`（`is_error` → `[tool error]` 前缀） |
| 重放 `thinking` / `redacted_thinking` | `reasoning` 项；签名和脱敏载荷保存在有界 `ocxr1` 信封中 |
| Function 工具 | `{type: "function"}`（`web_search*` → `{type: "web_search"}`）. 在到 `api.anthropic.com` 的转换路由上，带类型的 `web_search_*` 和 `web_fetch_*` 声明也会发送到 Anthropic 并在服务端执行；如果网页搜索边车提供了 `web_search`，则优先使用边车。搜索和抓取结果以 `server_tool_use` 及对应的 `web_search_tool_result` / `web_fetch_tool_result` 块返回客户端 带有 `allowed_domains`、`blocked_domains` 或 `user_location` 的托管搜索会从转换后的 Responses/Chat 路由中移除；强制调用已移除的搜索返回 400。有效的 `defer_loading` 函数定义仍可作为普通函数调用。参见[转换限制](/guides/claude-code/#search-restrictions-and-deferred-tools-on-translated-routes)。 |
| `tool_choice` | `auto`→`auto`，`none`→`none`，`any`→`required`，指定函数→`{type:"function",name}`，托管 WebSearch/web_search→`{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

Claude Code 自动模式总是发送 `stop_sequences`。对于路由目标提供方 `noStopModels` 列表中的模型，OpenCodex 在 Chat Completions 和 Responses 两种线路上都会省略 `stop`，因此 grok-4.7、grok-4.6 等 xAI 推理模型不会返回 `400 invalid-argument` 并被标记为暂时不可用。参见 [`noStopModels`](/zh-cn/reference/configuration/providers/)。

在预期的 Anthropic 适配器上，保留未隐藏的签名块（包括空 thinking）和不透明的 redacted 块。`hideThinkingSummary` 策略不变：不会向 Claude 客户端公开本地隐藏的签名文本，尚未证明经过此隐藏边界的无损重放。旧版组合信封在流式文本发出后无法恢复原始块顺序。`claudeCode.compatibility: "enforce"` 仍拒绝 thinking 重放。这不证明真实 Anthropic 接受请求或缓存命中改善；[#3719](https://github.com/lidge-jun/opencodex/issues/3719) 仍未关闭。

**错误情况（400）：**JSON 格式错误；缺少/空的 `model`；缺少/空的 `messages`；不支持的
role；`tool_result` 缺少 `tool_use_id`；`tool_use` 缺少 id/name；指定名称的 `tool_choice`
缺少 name。

## 出站转换（Responses → Messages SSE）

| Responses 事件 | Messages SSE |
| --- | --- |
| `response.created` | `message_start` + `ping` |
| 心跳 | `ping` |
| 文本增量 | `content_block_start` → `content_block_delta`（文本）→ `content_block_stop` |
| 推理摘要/文本 | 带重放签名或有界 `ocxr1` 回退信封的 `thinking` 块 |
| 脱敏推理 | 从推理信封重放的 `redacted_thinking` 块 |
| Function-call 帧 | 带 `input_json_delta` 的 `tool_use` 块 |
| 终止事件 | `message_delta` → `message_stop` |
| 在终止事件前 EOF | 502 风格的 `api_error` |

**停止原因映射：**`completed` → `tool_use`（如果有客户端 `tool_use` 块）、`refusal`（如果上游返回了拒绝文本，[详情](/reference/proxy-formats/#post-v1messages-and-count_tokens)）或 `end_turn`；
`incomplete/max_output_tokens` → `max_tokens`；`incomplete/content_filter` → `refusal`。

**错误分类：**400 `invalid_request_error`、401 `authentication_error`、
402 `billing_error`、403 `permission_error`、404 `not_found_error`、409 `conflict_error`、
413 `request_too_large`、429 `rate_limit_error`、504 `timeout_error`、529 `overloaded_error`，
其他 5xx 为 `api_error`。`Retry-After` 以整数秒发送（HTTP 日期会换算为剩余秒数），上限为 8 天。

## 提示缓存与 token 用量

**Anthropic 路由请求：**适配器会管理工具、系统内容和倒数第二条用户消息的缓存断点，以及顶层
自动 `cache_control`。稳定轮次通常能达到约 99.9% 的缓存命中率。

**原生 OpenAI/ChatGPT 路由：**派生 `prompt_cache_key`（`metadata.user_id` 为字符串时取自该值，
否则回退到系统内容哈希），并仅在存在会话标识时派生用于缓存亲和性的 `session_id` 请求头（不会从共享回退键派生）。
由系统内容哈希派生的回退键（仅在存在系统内容时使用）还包含模型和完整的工具 schema。

**Token 计算：**Anthropic 输出会从 `input_tokens` 中减去 `cached_tokens` 和
`cache_write_tokens`，并将它们分别公开为 `cache_read_input_tokens` 和
`cache_creation_input_tokens`。请求日志会将其映射回包含这些值的 `inputTokens`，读取量同时
记录在 `cachedInputTokens` 和 `cacheReadInputTokens` 中，写入量记录在
`cacheCreationInputTokens` 中。Usage 页面会分别报告缓存命中和缓存创建。

**count_tokens：**已路由模型使用近似值（序列化后的 system + messages + tools）。使用
`sk-ant-` 凭据的原生 Anthropic 模型会将请求透传到真实的 Anthropic
`/v1/messages/count_tokens` 端点。

## 调试捕获

`ocx debug claude on|off|status|reset`、`OCX_CLAUDE_DEBUG=1` 或
`PUT /api/debug {"claude": true}` 控制入站捕获。`GET /api/claude/inbound-debug` 返回
`{enabled, entries}`（最新条目在前，环形缓冲区大小为 20）。

每个条目记录：`at`、`endpoint`、`model`、`resolvedModel`、`stream`、`maxTokens`、
`thinkingType`、`thinkingBudgetTokens`、`outputConfigEffort`、`metadataKeys`、
`hasMetadataUserId`、`hasSystem`、原始 `anthropicBeta`，以及 user id / system 的八字符
HMAC 等值标签。**不会存储提示文本、原始对象或跨运行稳定的哈希。**禁用 Claude 调试会立即
清空环形缓冲区。

## GUI（Claude 页面）

仪表板的 **路由 → Claude** 在同一页面显示 Claude Code 设置。**Claude Desktop** 是 **路由** 下的另一个标签页。路由概览中的 Claude 卡片也提供同一个连接开关。
页面从上到下依次显示：

- **Claude Code CLI 第一方** 开关。
- **开始使用**：`ocx claude` 和手动环境变量块。
- **常规**：Fast Mode、自动上下文、压缩阈值和子代理自动注册设置。
- **后台辅助模型**：选择用于聊天摘要、主题识别等后台工作的模型。
- **模型拦截**：将特定模型请求重定向到其他模型的 `modelMap` 编辑器。
- **可用模型**：`/model` 菜单中模型别名的实时预览。
- **Claude 连接** 开关。

页面底部的保存栏在滚动时保持可见，显示 **没有更改** 或 **有未保存的更改**。**还原** 撤销未保存的设置更改；**保存** 保存编辑后的设置。**Claude 连接** 和 **Claude Code CLI 第一方** 开关立即生效；**保存** 永远不会改变这两个开关的状态。

`GET /api/claude-code` 返回有效默认值、配置、上下文窗口注册表、有效环境变量、可用路由 ID、
别名和端口。`PUT /api/claude-code` 接受部分更新并保留省略的字段；`null` 会重置
context/blocklist/compact-window 值。

## 故障排除

**Claude Code 显示“Did 0 searches”**——当前版本会把已完成的 Responses
`web_search_call` 转换成配对的 Anthropic `server_tool_use` 和 `web_search_tool_result` block，
并写入 `usage.server_tool_use.web_search_requests`。如果旧版本已经完成搜索却仍计为 0，请更新
opencodex。

**Sidecar 未启用**——使用 `backend: "openai"` 时，请确认已登录 ChatGPT，并存在已启用的
`authMode: "forward"` provider。使用 `backend: "anthropic"` 时，请确认已存储的 Anthropic
OAuth 活动账户未标记 `needsReauth`。显式选择 Anthropic 却没有可用凭据时会按设计关闭失败。

**“claude.ai connectors are disabled”**——你的 shell 中设置了 `ANTHROPIC_API_KEY` 或
`ANTHROPIC_AUTH_TOKEN`。`ocx claude` 特意**不会**设置 `ANTHROPIC_API_KEY`；如果你已将其
导出，请取消设置。`ocx claude` 会注入 `ANTHROPIC_BASE_URL`、发现相关变量、自动上下文和已配置的模型槽位，但绝不会注入 `ANTHROPIC_API_KEY`。

**模型未显示在 /model 选择器中**——确认已设置
`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`（使用 `ocx claude` 时会自动设置）。如果需要使用网关，先在 API 页面打开 Messages（`apiSurfaces.messages.enabled`），并确认 Claude 路由已启用（`claudeCode.enabled` 不为 `false`）。对于模型列表，Messages 的显式设置优先。未设置时沿用旧规则：除非 `claudeCode.enabled` 为 `false`，否则启用列表。`claudeCode.enabled` 独立控制路由。然后运行 `ocx claude` 以刷新 `~/.claude/cache/gateway-models.json` 中的网关模型缓存。

**端口更改后环境变量过时**——如果代理端口发生变化，旧 shell 中的
`ANTHROPIC_BASE_URL` 可能已经过时。请打开一个新终端，或重新运行 `ocx claude`。

**大模型仍受 200k 上下文上限限制**——在选择器中选择 `[1m]` 变体，或启用自动上下文
（默认开启）。如果选择器中没有 `[1m]` 条目，该模型在目录中的有效上下文窗口可能低于固定的 829,800 token 下限。

**技能加载导致 token 数量过高**——内置的 `claude-api` 技能（约 136k token）会在提及
Claude 模型时自动加载。对于原生透传，这是正常现象；对于已路由模型，opencodex 默认会将其
替换为占位说明（`blockedSkills: ["claude-api"]`）。

**子代理派发到错误模型**——名册代理（`ocx-*`）使用 `<!-- ocx-route: ... -->` 指令，
而不是 Agent 工具的 `model` 参数。请确保指令与预期路由一致。传入 `"haiku"` 作为模型占位符。

在 `config.json` 中设置 `claudeCode.stabilizePromptCache: true`，可在转换路由上剥离系统指令末尾受支持的 Claude 提示。识别出的 `<total_tokens>N tokens left</total_tokens>` 形式的 token 页脚会被删除，包括重复出现的页脚。TaskCreate 提醒仍按原有方式移到末尾的用户消息；如果剥离的只有 token 页脚，则不会添加输入消息。默认值为 `false`。仅在客户端允许这种角色变化时启用。代码围栏内的示例和不匹配的文本会保留，Anthropic 原生透传不变。没有元数据时，缓存键按稳定后的指令计算。该选项不会生成会话标识，也不保证上游缓存命中。

在所有转换后的 Chat 路由上，时间线提醒都会保留在对话中的原有位置（排在尚待返回的工具结果之后）。因此，追加提醒不会重写开头的系统提示，对话中途的指令也不会被挪到它本应跟随的轮次之前。该位置携带哪个角色是单独决定的：除非提供方记录了 `foldDeveloperRoleToSystem: false`，否则提醒以 `system` 发送；该记录表示上游接受 `developer` 角色，此时提醒在同一位置按原样转发。不接受该角色的上游会返回 `400 role 'developer' is not allowed`，这一轮根本无法开始，所以未记录的目的地采用折叠。无论 `stabilizePromptCache` 是否启用，该行为都会生效；Anthropic 原生透传保持不变。缓存复用仍需要稳定的会话标识和可用的上游缓存。修改较早的指令或工具、压缩对话也可能影响缓存命中；仅保留提醒顺序并不保证缓存复用。

### 第一方模型选择器的上下文标记

对于目录中的有效上下文窗口至少为一百万 token，或不低于默认压缩阈值 829,800（例如选择了 872k 窗口的原生 GPT-6 模型）的路由模型，Desktop Code 标签页的模型选择器会添加 `[1m]`，使 Claude 按 1M 窗口计量，而不是使用自定义模型较小的默认窗口。Anthropic 路由上的 Claude 模型仍必须真正达到 1M。标签、配置中的顺序和提供方路由保持不变。窗口未知或更短的模型不添加标记。选择器无法保证 Desktop 或远程运行器收到配套的压缩环境设置，因此超出真实窗口的长窗口模型会收到 `prompt is too long` 错误，Claude Code 会据此压缩。Desktop 3P 的 `supports1m`/`prefer1m` 和生成的子代理遵循同一规则。`ocx claude` 的自动上下文与压缩配套设置保持不变。现有对话会保留已保存的选择器，直到你在刷新后的模型选择器中重新选择该模型。

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` when the effective catalog window reaches the fixed 829,800-token floor, and only for a genuine 1M window on Anthropic Claude models and bare `claude-*` selectors; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

Explicit gateway selectors on a generated agent request take precedence over its legacy `ocx-route` fallback, even if the saved force setting changes after launch. For shell or settings overrides of generated roster agents, use an explicit gateway alias; bare Claude ids retain the older-client fallback behavior. Native aliases restore their bare model before the existing credential and model-map checks. Connected launches validate force targets against a fresh authenticated gateway catalog; failed discovery skips automatic force injection, and cached context windows alone never prove availability.

仅在输出开始前的响应中，仅当 HTTP 401 的 authentication_error（无 error.code） 消息完全等于 “OAuth access token has been revoked.” 时，发送请求的 OAuth 账户会被标记为需要重新登录，并清除会话绑定。输出开始前，可在现有发送限制内切换到同一池的可用账户；没有替代账户时返回原始 401，该账户在重新登录前不会被选择。其他 401 的处理保持不变。
