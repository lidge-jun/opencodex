<p align="center">
  <img src="../assets/banner.png" alt="opencodex — 连接 Codex、Claude Code、Claude Desktop、Grok Build 等工具的本地网关" width="100%">
</p>

<h3 align="center">一个本地网关，连接你的 AI 编程工具与模型。</h3>
<p align="center"><b>在 Codex、Claude Code、Claude Desktop 和 Grok Build 中使用你选择的模型，<br>并通过托管配置连接 OpenCode、Pi、Qoder、WorkBuddy、Kilo、Cline、T3 Code、GitHub Copilot Desktop App 等工具。</b><br>
<a href="https://opencodex.me/zh-cn/reference/client-support/">查看所有受支持的工具 →</a></p>
<p align="center">GOAT 的一部分：在任意模型、任意机器上运行你的编码智能体 → <a href="https://trygoat.ai">trygoat.ai</a></p>

<p align="center">
  <a href="https://x.com/claudeebum"><img src="https://img.shields.io/badge/%40claudeebum-000000?logo=x&logoColor=white" alt="在 X 上关注 @claudeebum"></a>
  <a href="https://www.npmjs.com/package/@bitkyc08/opencodex"><img src="https://img.shields.io/npm/v/@bitkyc08/opencodex?color=cb3837&label=npm&logo=npm" alt="npm 版本"></a>
  <a href="https://github.com/lidge-jun/opencodex/blob/dev/LICENSE"><img src="https://img.shields.io/npm/l/@bitkyc08/opencodex?color=blue" alt="许可证"></a>
  <img src="https://img.shields.io/node/v/@bitkyc08/opencodex?logo=node.js&label=node" alt="Node 版本">
</p>

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex
ocx start
```

<p align="center">
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/macOS-.dmg-24292f?logo=apple&logoColor=white" alt="下载 macOS 版 (.dmg)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Windows-.msi-24292f?logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik0zIDNoOC41djguNUgzem05LjUgMEgyMXY4LjVoLTguNXpNMyAxMi41aDguNVYyMUgzem05LjUgMEgyMVYyMWgtOC41eiIvPjwvc3ZnPg==" alt="下载 Windows 版 (.msi)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Linux-.AppImage-24292f?logo=linux&logoColor=white" alt="下载 Linux 版 (.AppImage)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Linux-.deb-24292f?logo=debian&logoColor=white" alt="下载 Linux 版 (.deb)"></a>
</p>

<table>
<tr>
<td width="50%" valign="middle">

### Claude Code，运行任意模型

选择器还是 Claude Code 原装的，换掉的只是背后的大脑。

</td>
<td width="50%">
  <img src="../assets/claude-code-models.gif" alt="Claude Code 通过 opencodex 运行路由模型 —— 状态栏显示 gpt-5.6-luna-medium 为当前模型" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Codex，运行任意模型

选好提供商就能开跑 —— 同样的工作流，换个大脑。

</td>
<td width="50%">
  <img src="../assets/demo.gif" alt="opencodex 演示 —— 在 Codex 应用中用路由的非 OpenAI 模型执行任务" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Claude Desktop，运行任意模型

Opus 作答，然后把任务交给 GPT-5.6 Sol 子代理。

</td>
<td width="50%">
  <img src="../assets/claude-desktop-subagent.gif" alt="Claude Desktop 以 Claude Opus 4.8 作答，然后通过 opencodex 派发 GPT-5.6 Sol 子代理" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Grok Build，运行任意模型

Sol 驱动会话，并调用 Kimi K3 子代理。

</td>
<td width="50%">
  <img src="../assets/grok-build-subagent.gif" alt="Grok Build 通过 opencodex 运行 GPT-5.6 Sol，并调用 Kimi K3 子代理" width="100%">
</td>
</tr>
</table>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.fr.md">Français</a> · <a href="README.ko.md">한국어</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.es.md">Español</a> · 📖 <a href="https://opencodex.me/zh-cn/"><b>完整文档 →</b></a>
</p>

opencodex 是连接编程工具与模型提供商的轻量级本地网关。它接受 Responses、Chat Completions 和 Anthropic Messages API 请求，并将请求转换为提供商使用的协议；在客户端、模型和提供商支持的情况下，传递流式输出、工具调用、推理和图像。你可以在 Codex、Claude Code、Claude Desktop、Grok Build 及[客户端支持页面](https://opencodex.me/zh-cn/reference/client-support/)列出的工具中使用 Claude、Gemini、Grok、GLM、DeepSeek、Kimi、Qwen、Ollama 等提供商。

## 快速开始

### 个人安装（CLI）

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex   # Node 18+；Bun 运行时会自动捆绑
ocx start                         # 代理 + 仪表板：localhost:10100
```

使用 `ocx service` 在后台运行。

打开 **http://localhost:10100**，在 Web 仪表板中完成所有配置 —— 添加提供商
（40 多个内置，或任意 OpenAI 兼容端点）、选择模型、管理账户。随时运行 `ocx gui`
可重新打开仪表板。

### 连接你的工具

连接你正在使用的工具：

| 工具 | 连接方式 |
|---|---|
| Codex | 打开仪表盘 **路由** 页面上的 Codex 开关，然后照常运行 `codex`。在本地监听下，这会让 Codex 内置提供商指向代理。使用终端时，请在仪表盘添加提供商之前运行 `ocx init` 并接受其 Codex 提示。 |
| Claude Code | 安装 `claude` CLI 后运行 `ocx claude`。它会在需要时启动代理，并通过代理启动 Claude Code。 |
| Claude Desktop | 运行 `ocx claude desktop`。全新安装时会为整个应用设置网关配置；已有的 first-party 设置会保持原样，可运行 `ocx claude desktop apply --gateway` 明确切换。详见 [Claude Code 指南](https://opencodex.me/zh-cn/guides/claude-code/)。 切换后请完全退出并重新打开 Claude Desktop。 |
| Grok Build | 在本地监听且启用 Grok 集成时，若 `~/.grok` 存在，`ocx start` 会注册模型；在 Grok Build 中选择 `ocx-*` 模型。远程配置请参见 [Grok Build 指南](https://opencodex.me/zh-cn/guides/grok-build/)。添加提供商后，重启代理（或在启用 Codex 自启动时运行 `ocx ensure`）以刷新列表。 |
| Google Antigravity（桌面版） | 在控制台打开 **路由 → Antigravity**（也可从 **路由 → 客户端** 进入），或在安装客户端的机器上运行 `ocx connect antigravity`。 |
| agy (CLI) | 打开 **路由 → Antigravity**，或在安装客户端的机器上运行 `ocx connect agy`。运行 `agy` 前，重新加载提示的 shell 配置文件。 |
| 有托管集成的工具 | 使用仪表盘 **路由** 页面，或运行 `ocx integration client enable --client <id>`。 |
| 其他工具 | 将自定义 OpenAI 兼容 base URL 设为 `http://localhost:10100/v1`，或将 Anthropic base URL 设为 `http://localhost:10100`。 |

[客户端支持页面](https://opencodex.me/zh-cn/reference/client-support/)列出了各工具的接入方式及所用协议。

<details>
<summary><b>桌面应用（测试版）</b></summary>

桌面应用把同一个代理和仪表板装进原生窗口，附带系统托盘和内置的 `ocx`。
它会连接已在运行的代理，或启动自带的代理；仪表板仍使用代理端口
（未另行配置时为 **http://localhost:10100**）。从
[最新发布版本](https://github.com/lidge-jun/opencodex/releases/latest)中选择适合你平台的文件：

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS 13+（Apple Silicon 和 Intel） | `OpenCodex-<version>-macos.dmg` | 通用构建，使用 Developer ID 签名并完成公证 |
| Windows (x64) | `OpenCodex-<version>-windows-x64.msi` | 正在通过 SignPath Foundation 推出代码签名（[代码签名政策](https://opencodex.me/zh-cn/reference/code-signing/)）；在版本签名之前，SmartScreen 会询问一次，选择 **更多信息 → 仍要运行** |
| Linux (x86_64) | `OpenCodex-<version>-linux-x86_64.AppImage` 或 `-linux-amd64.deb` | 托盘需要支持 AppIndicator 的桌面环境 |

每个文件在发布页面上都带有对应的 `.sha256`。在 macOS 14+ 上，应用还附带一个
WidgetKit 扩展，可显示代理状态、今日用量和提供商配额；它所呈现的快照模型位于
[`app/`](../app)（`MenuBarCore`）。如需自行构建应用，先在仓库根目录运行
`bun install && bun run build:gui`，然后在
`desktop/` 中运行：macOS 上用 `bun install && bun run prepare-sidecar && bun run prepare-widget && bun run build:local`，Windows 和 Linux 上用 `bun install && bun run prepare-sidecar && bun run build:local`（小组件步骤只能在 macOS 上执行）。
[桌面应用指南](https://opencodex.me/zh-cn/guides/desktop-app/)和
[macOS 菜单栏应用指南](https://opencodex.me/zh-cn/guides/macos-menu-bar/)介绍了首次启动，
[`AGENTS_INSTALL.md`](../AGENTS_INSTALL.md#where-things-are-installed)列出了写入磁盘的所有内容。

</details>

### 赞助商

赞助商支撑 opencodex 跟上每一次上游协议变更。有兴趣？
见 [SPONSORS.md](../SPONSORS.md)。

<!-- sponsors:main — one banner, model developers only; empty until a Main sponsor signs -->

<!-- sponsors:standard — one row per sponsor, in order of signing -->
<table>
<tbody>
<tr>
<td width="180"><a href="https://www.orcarouter.ai/?utm_source=opencodex&utm_medium=readme"><img src="../assets/sponsors/orcarouter.png" alt="OrcaRouter" width="150"></a></td>
<td>感谢 <a href="https://www.orcarouter.ai/?utm_source=opencodex&utm_medium=readme">OrcaRouter</a> 赞助本项目！OrcaRouter 是面向生产环境的 OpenAI 兼容 AI 网关：自适应路由会给每条提示打分，并把它送到达到你门槛的模型，自动故障转移，路由规则即代码，零加价的提供商定价并支持提示缓存，以及护栏、代理防火墙和每次调用的请求日志，覆盖 200+ 模型。在添加提供商选择器中选择 <code>OrcaRouter</code>，或运行 <code>ocx provider add orcarouter</code>；<code>orcarouter/auto</code> 是自适应路由器。</td>
</tr>
<tr>
<td width="180"><a href="https://tokenlab.sh/r/OPENCODEX"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/tokenlab-dark.png"><img src="../assets/sponsors/tokenlab-light.png" alt="TokenLab" width="150"></picture></a></td>
<td>感谢 <a href="https://tokenlab.sh/r/OPENCODEX">TokenLab</a> 赞助本项目！TokenLab 为编程智能体提供统一的多模型 API，一枚 API Key 即可接入主流模型，支持 OpenAI Responses、Chat Completions、Anthropic Messages 和 Gemini 原生 API 格式，以及流式输出和工具调用。同时提供 MCP 服务器和 Agent Skills，方便接入现有工作流；交付模式可选，按量付费。在添加提供商选择器中选择 <code>TokenLab</code>，或运行 <code>ocx provider add tokenlab</code>。</td>
</tr>
<tr>
<td width="180"><a href="https://runapi.host/register?aff=5RJC"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/runapi-dark.svg"><img src="../assets/sponsors/runapi-light.svg" alt="RunAPI" width="150"></picture></a></td>
<td>感谢 <a href="https://runapi.host/register?aff=5RJC">RunAPI</a> 赞助本项目！RunAPI 是统一的 AI API 网关，一个 API Key 即可使用涵盖 OpenAI、Anthropic、Google、xAI、DeepSeek、阿里巴巴、Moonshot 等厂商 200 多个模型的目录。根据模型不同，支持 OpenAI Chat Completions 与 Responses、Anthropic Messages 以及 Gemini 原生 API 格式。智能路由确保快速稳定的访问，并支持自动故障切换。按量付费，价格低至官方 API 价格的 10%。在添加提供商选择器中选择 <code>RunAPI</code>，或运行 <code>ocx provider add runapi</code>。</td>
</tr>
<tr>
<td width="180"><a href="https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/cometapi-dark.png"><img src="../assets/sponsors/cometapi-light.png" alt="CometAPI" width="150"></picture></a></td>
<td>感谢 <a href="https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main">CometAPI</a> 赞助本项目！CometAPI 是兼容 OpenAI 的多模型 API 网关，开发者只需一个端点和一个 API Key，即可使用包括 GPT、Grok、Gemini 和 DeepSeek 在内的 480 多个 AI 模型。在编程工作流中切换模型时，无需分别管理各提供商的密钥和计费设置，并采用透明的按量付费定价。在添加提供商选择器中选择 <code>CometAPI</code>，或运行 <code>ocx provider add cometapi</code>。</td>
</tr>
</tbody>
</table>

---

<details>
<summary>Docker Compose</summary>

本仓库提供摘要固定、非 root 的 Compose 构建。构建会根据所选 Git 快照自行生成并验证规范兼容性
清单。本地克隆需要 Git 和 Docker Compose；远程 Git 上下文需要 Docker Compose。两种方式都不需要
宿主机安装 Bun，也不需要准备步骤。通过 stdin 初始化一次数据面令牌，再启动 hub：

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
curl --fail --silent http://127.0.0.1:10100/healthz
curl --fail --silent http://127.0.0.1:10100/readyz
```

默认主机绑定是 `127.0.0.1:10100`。远程暴露需要显式
`OPENCODEX_BIND_ADDRESS=<LAN-or-Tailscale-IP> docker compose up -d`；`0.0.0.0` 会选择加入
全部主机接口。用防火墙和经过认证的 TLS/tailnet 前端限制访问。
生成的 JSON 保持未跟踪。构建上下文只接收 `.git/index` 和 `.git/HEAD`，也就是
`git ls-files` 读取的清单；其大小约为 1 MB，而不是完整的对象存储。这些文件只能通过只读挂载
在构建专用的清单阶段中看到，因此没有任何 `COPY` 会包含 `.git`。宿主机上已有的清单只有在
通过验证后才会被接受；否则构建会自行生成。构建会拒绝过期清单、缺失或不匹配的文件、额外源文件以及符号链接。
它会核对构建上下文和复制进运行时的每个已记录 SHA-256，包括
`package.json`、`bun.lock`，以及被明确纳入的 `scripts/model-metadata.source.json`。

远程 Git 上下文需要 BuildKit 保留 Git 元数据。以下 Compose 构建片段会选择远程快照，
并传入所需的内置参数：

```yaml
services:
  hub:
    pull_policy: build
    build:
      context: https://github.com/lidge-jun/opencodex.git#dev
      dockerfile: Dockerfile
      target: runtime
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
```

令牌和可变状态留在 `ocx-state` 命名卷中；镜像、Compose 文件、环境或 shell 参数里
都不会放入任何凭证。提供商配置、经认证的验收检查、远程管理和回滚，见
[Remote Hub 部署指南](https://opencodex.me/zh-cn/guides/remote-hub/)。

</details>

<details>
<summary>从源码安装（最新 dev）</summary>

**macOS / Linux：**

```bash
curl -fsSL https://bun.sh/install | bash
git clone -b dev https://github.com/lidge-jun/opencodex.git
cd opencodex && ~/.bun/bin/bun install
~/.bun/bin/bun run build:gui
~/.bun/bin/bun run src/cli/index.ts start
```

**Windows (PowerShell)：**

```powershell
irm bun.sh/install.ps1 | iex
git clone -b dev https://github.com/lidge-jun/opencodex.git
cd opencodex; bun install
bun run build:gui
bun run src/cli/index.ts start
```

源码安装运行最新的 `dev` 分支。内存所有权补丁、运行时 GC 改进以及尚未发布的修复
会先在这里出现，再进入 npm 包。

</details>

<details>
<summary>面向 agent</summary>

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex
ocx start     # 或 `ocx service`
ocx init      # 交互式设置：写入 ~/.opencodex/config.json 并接入 Codex
```

可以在运行 `ocx init` 之前或之后启动代理；`ocx init` 本身不会启动代理。
`ocx provider add` 无需正在运行的代理即可保存本地配置。指定 `--sync` 时，
命令先保存提供商，再通过正在运行的代理将模型同步到 Codex。如果无法连接代理，
提供商仍会保留已保存的配置，但命令以非零状态退出。代理启动后请运行 `ocx sync`。
`ocx provider add --live` 和 `ocx combo set` 都需要正在运行的代理。
`ocx status` / `ocx doctor` / `ocx health` 报告运行状态。

> **正在安装或运行 opencodex 的代理：** 请阅读
> [`AGENTS_INSTALL.md`](../AGENTS_INSTALL.md)。交互式 `ocx start` 可能会询问一次是否为
> 本仓库加星 —— 那是用户的决定，绝不是代理的决定。CLI 会在代理驱动的运行中抑制该提示，
> API 则以 `403 agent_consent_required` 拒绝它们。

</details>

## 支持平台

| 操作系统 | 状态 | 服务管理器 | 桌面应用（测试版） |
|---|---|---|---|
| macOS (arm64 / x64) | 完整支持 | launchd | 通用 `.dmg` |
| Linux (x64 / arm64) | 完整支持 | systemd（用户单元） | x86_64 `.AppImage` / `.deb` |
| Windows (x64) | 完整支持 | 任务计划程序（隐藏） / 可选原生服务 (`--native`，WinSW) | x64 `.msi` |

CLI 安装需要 [Node](https://nodejs.org) 18+；桌面应用既不需要 Node 也不需要 Bun。Bun 运行时在 `npm install` 时捆绑 —— 无需单独安装
Bun，Windows 也不需要 WSL。如果 npm 拦截了捆绑运行时的安装脚本，见
[安装文档](https://opencodex.me/zh-cn/getting-started/installation/)。

## 亮点

- **在 Codex、Claude Code、Claude Desktop 和 Grok Build 中使用任意 LLM** —— 开箱即用
  40 多个提供商，各自保留自己的原生界面。
- **Combos** —— 一个虚拟模型 id，跨提供商做故障转移或加权 round-robin。见
  [combo 指南](https://opencodex.me/zh-cn/guides/combos/)。
- **任意模型上的子代理** —— 把路由模型放进 Codex 的子代理选择器，带 v1/v2
  表面控制和回退链。见
  [子代理指南](https://opencodex.me/zh-cn/guides/sub-agent-surface/)。
<!-- sponsors:main-first-mention -->
- **登录一次，跳过 API 密钥** —— xAI、Anthropic 和 Kimi 支持 OAuth；或转发
  `codex login`、粘贴密钥，或使用 `${ENV_VAR}` 引用。
- **网页搜索与视觉边车** —— 非 OpenAI 模型通过你的 ChatGPT 登录上的边车，获得真正的
  网页搜索和图片理解。
- **看清正在发生什么** —— 仪表板展示提供商、OAuth 状态、模型选择，以及带缓存令牌计数的
  实时请求日志。
- **干净退出，零残留** —— `ocx stop` 把 Codex 恢复为原始配置。
- **有界内存所有权** —— 每一个长期缓存、环形缓冲区和协议翻译存储都有有限上限、
  字节预算或主动对账。配置重载后不会留下无界的 `Map` 或 `Set`。

<details>
<summary>内存所有权详情</summary>

OpenCodex 在下列类别中跟踪进程保留状态。每一类都有文档化的边界：

- **15 个保留存储**（请求日志、调试环、图片缓存、模型缓存、视觉
  描述、光标 blob、responses 续写等）按字节记账，并由应用自有的内存预算
  （默认 256 MiB）逐出；其中 native control replay 存储是固定的，
  不会被逐出。
- **4 个观测缓冲区**（翻译累加器、图片/OAuth/Grok 尾部）会监测飞行中的字节压力，
  但不做逐出。
- **32 个状态存储注册** 负责过期扫描（60 秒间隔）和配置世代对账，从而移除过期的
  提供商/账户键。
- **路径与指纹备忘**（工作区元数据、加固身份、安装盐、模式提示能力）使用按插入顺序的
  LRU 上限（8–128 条）。
- **模型缓存世代墓碑** 在对账后删除；全局世代递增阻止过期的飞行中发现重新填入已移除的
  提供商。
- **Lab 事件 id 去重** 在磁盘账本锁下运行，没有进程级 RAM 索引。

运行 `GET /api/system/memory`（带管理令牌）可检查实时保留字节、
逐出计数器和看门狗采样。

</details>

## 模型路由

用 `provider/model` 语法指向任意已配置的提供商和模型：

```bash
codex -m "anthropic/claude-opus-5" "解释这个 stack trace"
codex -m "google/gemini-3-pro" "为 auth.ts 写单元测试"
codex -m "ollama/llama3" "重构这个 function"
```

省略 `provider/` 前缀则使用默认提供商，或按模型名模式自动匹配。
包含 `/` 的提供商模型 id 会把内部斜杠别名为 `-` 再对外暴露；带全部斜杠的原始形式
仍然可用。详情：[模型路由文档](https://opencodex.me/zh-cn/guides/model-routing/)。

### JEV Auto 路由（可选）

TypeSafe JEV 可以为显式启用的 Combo 选择首个模型和推理强度，普通模型选择器和所有直连路由保持不变。
通过 `ocx login jev`、**Providers → TypeSafe JEV → Add API key** 或 `TYPESAFE_API_KEY`/`JEV_API_KEY`
添加凭据。然后打开 **Models → Combos → Create JEV Auto**，选择允许的目标模型，并为每个目标勾选
JEV 可选的推理强度。未改动强度设置的目标允许该模型当前声明的全部强度。

JEV 只用于 `jev-auto`，且每次逻辑模型调用只咨询一次。缺少凭据、网络失败或决策无效时，会回退
（fail-open）到当前第一个可用目标；调用方取消仍会取消请求。自动化测试使用模拟的 TypeSafe 端点，
不验证真实的 JEV 账户。

JEV Combo 也可以改用自托管的决策模型，例如无需密钥的 Ollama `tev1`：添加一个 `baseUrl` 为完整
`/v1/systemone` 端点的 `jev-decision` 提供商，并将其设为 Combo 的 `decisionProvider`。TypeSafe 凭据
绝不会发送到该端点。详见[自托管决策模型](https://opencodex.me/zh-cn/guides/combos/)。

## 提供商与适配器

<!-- sponsors:main-first-mention -->
OpenAI（ChatGPT 登录或 API 密钥）、Anthropic、Google Gemini、xAI、Kimi、Azure OpenAI、Ollama
（本地 + Cloud）、Cursor（实验性），以及每一个 OpenAI 兼容端点 —— 再加上 DeepSeek、
Groq、OpenRouter、[OpenDesign Router](https://go.open-design.ai/?utm_source=affiliate&utm_medium=creator&utm_campaign=affiliate_evergreen&utm_content=aff_091&ref=82ff13c263dc4eb5a2c393be795966e1)（联盟推广链接）、OpenGateway、Together、Fireworks、Cerebras、Mistral、Hugging Face、NVIDIA NIM、MiniMax、
Qwen Cloud、Qoder Global 和 CN（官方 PAT + CLI）、SiliconFlow，以及更多。完整列表：`ocx init` 或
[提供商文档](https://opencodex.me/zh-cn/guides/providers/)。

## CLI

```bash
ocx init                       # 交互式设置（写入配置、接入 Codex、提供 shim）
ocx start [--port 10100] [--socks5 [host:port] | --socks5-off]  # SOCKS5 默认为 socks5://127.0.0.1:10808
ocx stop                       # 停止并恢复原生 Codex
ocx service [install|repair|restart|start|stop|status|uninstall|remove]  # 后台服务
ocx codex-shim install         # 每当启动 `codex` 时按需启动代理
ocx health [--json]            # 检查代理即时存活
ocx ready [--json] [--wait [--timeout <seconds>]]  # 检查同步后就绪
ocx status                     # 代理是否在运行？
ocx gui                        # 打开 Web 仪表板
ocx provider <...>             # 管理提供商（list/add/edit/test/remove）
ocx account <...>              # 管理 ChatGPT 账户与 API-key 池
ocx combo <...>                # 管理故障转移 / round-robin combo
ocx v2 <...>                   # 多智能体 v1/v2 表面控制
ocx update [--tag preview]     # 更新 opencodex
```

首选端口被占用时，启动会停止并指出占用者，而不会改用其他端口，因此绝不会在第一个代理旁留下另一个
运行中的代理。请释放该端口，或用 `--port` 指定其他端口。完整参考：[CLI 文档](https://opencodex.me/zh-cn/reference/cli/)。

### 健康与就绪

`GET /healthz` 报告代理即时存活。未经认证的 `GET /readyz` 端点以经过净化的 JSON 身份
`{service, version, uptime, pid, port, status}` 报告同步后就绪。
`status` 为 `ready` 时返回 `200`；`pending` 和终态 `failed` 返回 `503`，并带
`Retry-After: 1`。

`ocx ready [--json] [--wait [--timeout <seconds>]]` 默认只探测一次。`--wait` 默认最多轮询
45 秒，但一旦观察到终态 `failed` 立即退出；
`--timeout <seconds>` 设定 1–300 秒上限，必须配合 `--wait`，且只接受正整数。CLI `--json` 输出为
`{ready, status, pid, port}`，其中 `status` 为 `ready`、`pending`、`failed` 或 `unreachable`。

| 退出码 | 结果 |
| --- | --- |
| `0` | 就绪 |
| `1` | 未就绪：pending、failed、超时或不可达 |
| `64` | 参数无效 |

没有 `/readyz` 的旧代理会 fail-closed 为 `unreachable` 并以退出码 1 结束，而 `ocx health`
保持兼容。

### 自动启动：service 与 shim

使用 **service**（`ocx service`）得到崩溃后会重启的常驻代理。使用
**shim**（`ocx codex-shim install`）做轻量按需启动，无需后台守护进程。
用 `ocx service uninstall` / `ocx codex-shim uninstall` 移除它们。

### 卸载

```bash
ocx uninstall                  # 停止、移除 service/shim、恢复原生 Codex、清理状态
npm uninstall -g @bitkyc08/opencodex
```

## 远程访问

opencodex 默认绑定 `127.0.0.1`，数据平面无需额外认证。绑定到回环以外的地址
（例如 `"hostname": "0.0.0.0"`）**需要配置客户端 API 密钥或共享数据令牌**。
共享令牌来自 `OPENCODEX_API_AUTH_TOKEN`、`OCX_API_TOKEN_FILE` 或安装后仅所有者
可访问的 `service-api-token` 文件。推理客户端在 `x-opencodex-api-key` 中发送
受支持的凭据。管理操作使用单独的管理员凭据。详情见[配置参考](https://opencodex.me/zh-cn/reference/configuration/)。

## 高级用法

面向高级用户的自托管选项。启用前请先查看各提供商的条款。

### ChatGPT 账户池

opencodex 还能为 Codex 认证管理一个 **ChatGPT 账户池**。添加多个 ChatGPT / Codex 账户，
在仪表板中刷新它们的 5 小时 / 每周 / 30 天配额。在配额路由下，新会话可以使用
使用量最低的健康账户；round-robin 和 fill-first 则各自使用自己的策略。现有 Codex
线程通常会保持对启动它的账户的亲和性，因此长时间的 SSH、tmux 或移动端连接的会话
不会在对话中途跳账户 —— 但配额重新评估、故障转移、账户排除、亲和性过期，或
401/403 与 429 恢复，仍可能重新绑定。给账户设定选择顺序，以便其中某个账户 ——
通常是你的 Codex Desktop 登录 —— 只在其他账户耗尽后才被选中。

- **池化 ChatGPT 账户** —— 线程亲和性、感知配额的自动切换、冷却以及
  fail-closed 认证处理。

  > **提供商政策说明：** 账户池仅用于路由和运行韧性；它不保证能避开提供商的速率限制、
  > 执法、停用或其他账户处置。OpenCodex 不支持用额外账户规避提供商限制，也不支持
  > 在人与人之间共享账户凭证。你有责任遵守各提供商的现行条款。见
  > [Codex Auth 账户池指南](https://opencodex.me/zh-cn/guides/web-dashboard/)
  > 以及 [OpenAI 现行使用条款](https://openai.com/policies/terms-of-use/)。

## 文档

公开文档 —— 安装、提供商、路由、combo、子代理、边车、集成，以及
CLI/配置/管理 API 参考 —— 由 [`docs-site/`](../docs-site) 构建，并发布到
**[opencodex.me](https://opencodex.me/zh-cn/)**。

维护者 source-of-truth 笔记位于 [`structure/`](../structure)，贡献者设置见
[`CONTRIBUTING.md`](../CONTRIBUTING.md)，安全报告见 [`SECURITY.md`](../SECURITY.md)。
未公开的漏洞请通过
[GitHub 私有漏洞报告](https://github.com/lidge-jun/opencodex/security/advisories/new)
私下报告，不要开公开 issue。
这个表单是唯一的技术渠道，没有安全邮箱。后续沟通都留在这份私有报告里；公开 issue 只能用来协调，不能放
漏洞细节。确认收到报告不等于已经分诊，也不承诺首次响应的时限。

## 开发

源码开发需要 `PATH` 上的 `bun` CLI。已发布的 npm 包为已安装的 `ocx` 命令捆绑自己的 Bun
运行时；包脚本也可能通过这个捆绑依赖解析 Bun。

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
bun install
bun run typecheck
bun run test
```

见 **[贡献指南](../CONTRIBUTING.md)**。

经由维护者转写或重实现落地、且提交未点名原作者的贡献者工作，记录在
**[CREDITS.md](../CREDITS.md)**。

## 代码签名政策 (Code signing policy)

Windows 二进制文件正在改用 Authenticode 签名（[#7207](https://github.com/lidge-jun/opencodex/issues/7207)）。推出进度、签名验证方法和完整政策见 [Windows 代码签名指南](https://opencodex.me/zh-cn/reference/code-signing/)。

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- Committers and reviewers: [lidge-jun](https://github.com/lidge-jun)
- Approvers: [lidge-jun](https://github.com/lidge-jun)
- Privacy: opencodex sends one anonymous daily usage summary (a per-day install hash that changes daily, version, release channel, platform, install channel, provider kind, coarse model family, active minutes and request, token and error counts; never prompts, model outputs, keys, accounts, hostnames or paths) to telemetry.opencodex.me, and only after the person installing or operating it has seen the notice in the dashboard or an interactive CLI prompt and has not declined. It can be turned off in that notice, in the Windows installer ("Send anonymous usage statistics", checked by default), in Proxy details, or with ocx telemetry disable, OCX_TELEMETRY=0 or DO_NOT_TRACK=1. Only project-wide aggregates of this anonymous data are public. A separate public leaderboard profile is off unless you connect one yourself (dashboard Home or ocx telemetry profile connect); it shares only a chosen handle, display name and colour and your daily request, token and model-family totals, never your anonymous telemetry ID, and disconnecting deletes it. Everything else goes only to the providers and services you configure. See the [telemetry guide](https://opencodex.me/zh-cn/guides/telemetry/).

## 免责声明

opencodex 是一个独立的社区维护项目，**与 OpenAI、Anthropic 或任何其他提供商无关，也未获得其认可。**

某些提供商 —— 尤其是 Anthropic (Claude) —— 可能会暂停或限制通过第三方代理路由 API 流量的账户。**使用风险自负 (UAYOR)。** 在连接提供商之前，请查阅其服务条款以确认是否允许基于代理的访问。opencodex 维护者不对上游提供商采取的任何账户操作承担责任。

## 许可证

MIT
