---
title: CLI 生命周期
description: 安装、启动、停止、服务、诊断、同步和更新命令。
---

这些命令用于安装、运行、检查、修复并更新本地 opencodex 代理及其 Codex 集成。

## 初始化

### `ocx init` · `ocx setup`

交互式初始化向导（`setup` 是 `init` 的别名）。会提示选择提供方（预设或自定义）、API key（字面量或 `${ENV}`）、默认模型和代理端口；将内容保存到 `~/.opencodex/config.json`；可选地把代理注入 `$CODEX_HOME/config.toml`（默认 `~/.codex/config.toml`）；并可选安装 Codex 自启动 shim。

## 代理生命周期

### `ocx start [--port <port>] [--socks5 [host:port] | --socks5-off]`

启动代理服务器（首选端口 `10100`）。它会写入 PID/运行时端口状态，并拒绝启动第二个存活实例。当首选端口已被占用时，`start` 会探测占用者，并且无论结果如何都会停止：如果那里响应的是 opencodex，它会直接拒绝启动；否则会报告无法识别的占用者。它绝不会自行把监听地址移到其他端口，因为那会让第一个代理继续运行，并将 Codex 重新指向第二个代理。即使显式指定不同的 `--port`，共用同一个 `OPENCODEX_HOME` 时也会拒绝启动，因为仅观察模式和启用上限的模式都会写入同一个支出日志。独立的同级实例必须使用单独的 `OPENCODEX_HOME`；`port: 0` 只让操作系统分配端口，并不会隔离状态。启动时，它会把每个提供方的模型同步到 Codex 的目录中。关闭时，它会恢复原生 Codex，除非它是作为受管服务启动的（`OCX_SERVICE=1`）。在已运行的代理旁启动的同级实例两者都不做，即使通过 `ocx stop` 或信号停止也是如此：它只在自己的端口上处理直接请求，Codex、Grok 和 Claude 仍指向原本已在运行的代理。 从另一个 `OPENCODEX_HOME` 启动时，它会根据默认主目录的运行时记录及受管理的 Grok、Codex 本地回环地址查找存活的所有者。没有存活所有者的单独自定义主目录仍会正常同步；显式执行的 `ocx sync` 和 `ocx grok apply` 也保持可用。

`--socks5`（默认 `127.0.0.1:10808`）会将 SOCKS5 URL 保存到 `config.proxy`，并通过真正的 SOCKS5 隧道转发出站 HTTP(S) 请求。`--socks5-off` 只会清除已保存的 SOCKS5 代理，不会删除 HTTP 代理。该值保存在配置中，因此会在 `ocx update` 后保留。URL 可以包含用户名和密码，但启动日志会将其隐藏。

```bash
ocx start
ocx start --port 8080
ocx start --port 10100 --socks5
ocx start --socks5-off
```

### `ocx stop`

无人监督的 Link Child 处理退出信号时，会在每次写入前核对连接，并在关闭监听器前恢复 Codex 原生配置及受管理的 Grok。服务/Desktop、sibling、重启交接和父进程 stop 收据会保留配置。退出中的重启请求返回 `409 runtime_stopping`。强制终止可能跳过信号处理，仍需父进程 `ocx stop` 的恢复路径。

在 Windows x64 上，如果 WMI 未返回匹配的服务包装进程的所有者，OpenCodex 可以通过运行中进程的句柄核实 Windows 帐户和进程创建时间。无法确认所有者时，该进程将继续运行。如果错误明确指出任务计划程序的注册问题，请用 `ocx service status` 查看注册状态。

停止正在运行的代理（按 PID），移除 PID 文件；独立运行的所有者还会恢复原生 Codex。如果安装了受管后台服务，`ocx stop` 还会先停止该服务，这样它就无法重新拉起代理。Web 仪表盘侧栏的代理拉杆拉到底时，在多数后端执行同样的操作（`POST /api/stop`），但 Windows 任务计划程序除外：任务结束后包装器仍可能重新拉起代理，只有运行在代理之外的 stop 才能在恢复客户端配置前确认这个重启窗口，因此仪表盘会以 `respawnable_service` 拒绝、不做任何更改，并提示改用 `ocx stop`。

对于已连接的 hub 客户端，`ocx stop`（包括成功的 API 停止）会保留连接所拥有的 Codex 路由、模型目录和 Grok 配置。`ocx start` 使用这些保留的配置恢复服务，不会重新注入路由。要让 Codex 回到自己的账户，请运行 `ocx disconnect`；若已恢复为原生路由，要重新应用连接路由，请运行 `ocx sync --restart-codex`。

显式停止 Remote Link Child 时，若共享配置恢复成功，会恢复原生 Codex 路由、目录和已备份的恢复会话历史元数据，并移除托管的 Grok 配置。已保存的 Home 连接会保留，可用 `ocx disconnect` 移除。要再次从 Codex 使用 Home，请先运行 `ocx start`（已安装服务时使用 `ocx service start`），再运行 `ocx sync --restart-codex`。仅启动不会重新应用路由；sync 不会重新创建 Grok 配置块。

若在停止服务前无法确认连接所有权，停止 API 会返回 HTTP 409 和 `sharedTeardown: "refused"`，并保持代理和服务管理器运行。请等待正在进行的连接或断开操作完成后重试。

停止已连接的客户端时，命令会依据受保护的本地运行时记录验证监听器的身份证明。客户端监听器和普通代理都必须通过此验证；普通代理还必须通过经过身份验证的读取确认配置保留能力。对于旧版或无法验证的运行时，命令会在停止服务或进程前拒绝操作。请通过管理该运行时的应用或服务更新并重启它，然后重试。

对于已停止的客户端，命令会确认服务管理器未活动且已知本地端点没有运行时，然后返回正常的“未运行”结果。

### `ocx restart`

代理正在运行时，请求经过验证的准确 PID 和端口执行原位重启，等待正常排空，并确认同一端口上出现不同的运行时 PID。整个过程保留托管路由和服务监督；若请求结果不确定，也不会将其重放为单独的 stop/start。只有没有代理运行时，命令才回退到常规的 `ensure` 启动。

如果无法将正在运行的监听器验证为对应的运行时 PID（包括升级前的代理），重启会安全失败，不会回退到 `ensure` 或 stop/start。确认所有权后，请依次运行一次 `ocx stop` 和 `ocx start`。

### `ocx ensure`

以幂等方式确保后台代理正在运行，然后同步其当前模型目录。如果 `codexAutoStart` 为 `false`，它会打印自启动已禁用，并且不执行任何操作。

### `ocx restore [back]` · `ocx eject [back]`

在**不停止代理**的情况下恢复原生 Codex——移除注入的配置行和路由后的目录条目，让普通 `codex` 重新以原生方式工作。`eject` 是 `restore` 的别名。

恢复后的目录会排除已退役的原生模型，包括 `gpt-5.3-codex-spark` 的裸 ID 和可信的账户限定条目。
无论是否存在目录备份，此规则均适用；原始备份和用户保存的历史模型选择配置保持不变。

在任一命令后附加 `back`，即可在不改变代理生命周期的前提下，把普通 `codex` 重新指向一个已经在运行的代理：

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai --yes`

为更早期的开发构建提供显式恢复，这些构建在可逆备份支持存在之前就重映射了 Codex App 历史记录。如果其历史数据库已被锁定，请先关闭 Codex。

这是范围很广且具有破坏性的重标记：所有包含用户消息且当前标记为 `opencodex` 的线程都会改标为 `openai`，`exec` 会规范化为 `cli`，并设置事件标记。正常的专用提供方历史记录也在范围内。请先备份状态，并且仅在确实需要这一完整范围时执行。

如果某个线程的历史记录只剩 `.jsonl.zst` 文件、最后一条记录末尾没有换行符，或从文件末尾读取最多 16 MiB 仍无法判定末尾记录的格式，预检会报告 `history_rollout_uninspectable`，并在更改标签前停止。请保留现有文件。此命令不会重建移动应用的对话索引。

### `ocx recover-history --ocx-compaction <thread-id> --yes`

在通过原生 Codex 恢复某个曾由路由提供方压缩的任务前，修复该任务的历史记录。此命令按 UUID 精确选择一个任务，先保存私有的逐字节备份，然后仅将 OpenCodeX 自有的 `ocx1:`/`ocx2:` 压缩状态转换为原生 Codex 可重放的普通摘要。原生加密内容和其他任务保持不变。运行前请关闭所选任务；如果 rollout 在处理期间发生变化，恢复会停止且不会替换原文件。

### `ocx uninstall` · `ocx remove`

停止服务和代理，移除服务和 Codex shim，恢复原生 Codex，然后仅在所有恢复步骤都成功时才删除 opencodex 本地配置。`remove` 是 `uninstall` 的别名。配置清理需要由全新安装创建的所有权元数据；旧版或共享目录会保留原样。

当 `ocx uninstall` 以 root 身份或在已提升（管理员）权限的 Windows 提示符中运行时，它会先确认其他账户无法修改配置目录、其上级目录以及其中的任何目录，并确认配置目录内没有指向其外部的链接（在 Windows 上则是完全没有链接）。只要有一项不满足，卸载就会在做出任何更改之前停止并说明原因。请以拥有配置目录的账户、不使用 `sudo` 或管理员权限运行 `ocx uninstall`，或者将这些目录限制为仅该账户可写并删除此类链接，然后重新运行。在无法判断提示符是否已提升权限的 Windows ARM64 上也会进行同样的检查；如果检查无法完成，请先停止 opencodex，再手动删除配置目录。

如果某个已记录条目在配置目录内的上级目录是链接（符号链接或联接点），该条目会保留原样并列为剩余路径，本次运行以部分卸载结束。将该链接替换为真实目录或将其删除后，再次运行 `ocx uninstall` 即可完成。

如果对客户端配置的变更被中断且无法处理，例如客户端目录不存在，或变更由更新版本的 opencodex 写入，卸载会保留配置目录，并给出客户端和原因。各种情况的安全处理方法见[中断的变更](/zh-cn/guides/integrations/#interrupted-changes)。

## 状态与健康

### `ocx status [--json]`

输出只读诊断摘要：代理 PID、`/healthz` 可达性、仪表盘 URL、配置路径、默认提供方、Codex 自启动设置、服务状态、shim 状态，以及已脱敏的实际 Codex home。只有明确且高置信度的 Windows Orca 运行时 home 签名才会添加可执行的 App-home 不匹配警告；它绝不会自动更改 `CODEX_HOME`。

人类可读输出还会在 OAuth 登录摘要之后附加一个 **OAuth 健康** 区块：当所有已知账户都健康时显示 `OAuth health: ok`；否则显示 `OAuth health: warning`，并为每个不健康账户提供一行脱敏信息（提供方、打码后的账户 ID、状态，如需要重新认证、速率或配额受限、刷新冲突等），外加可选的 `Action:` 提示。账户 ID 会被脱敏；tokens 和邮箱绝不会打印。`--json` 协议目前不包含这个健康区块。

```bash
ocx status
ocx status --json
```

简化示例结构：

```json
{
  "schemaVersion": 1,
  "proxy": {
    "running": false,
    "pid": null,
    "health": {
      "ok": false,
      "url": "http://127.0.0.1:10100/healthz",
      "message": "unreachable"
    }
  },
  "dashboard": {
    "url": "http://localhost:10100/"
  },
  "paths": {
    "config": "/Users/example/.opencodex/config.json",
    "pid": "/Users/example/.opencodex/ocx.pid",
    "runtime": "/path/to/bun"
  },
  "runtime": {
    "source": "bundled"
  },
  "codexHome": {
    "effectiveCodexHome": "C:\\Users\\[USER]\\.codex",
    "appCodexHome": "C:\\Users\\[USER]\\.codex",
    "mismatch": false,
    "warning": null,
    "action": null
  },
  "codexAutostart": true,
  "defaultProvider": "openai",
  "service": {
    "summary": "not installed (logs: /Users/example/.opencodex/service.log)"
  },
  "codexShim": {
    "summary": "Codex autostart shim: not installed"
  }
}
```

真实对象还会包含 `listen`（端口、主机名、运行时/配置来源）、配置加载诊断，以及 bundled Codex 插件诊断。JSON schema 仅允许追加字段：未来版本可能新增字段，但现有字段应保持稳定。它刻意不包含 API keys、OAuth tokens、授权头、请求内容、邮箱和账户身份。

实时读取会等待有上限的服务探测完成：诊断缓存为空或过期时，macOS/Linux 最多等待 6.5 秒，Windows 最多等待 16.5 秒。已有缓存的读取会及时返回。如果一次诊断结束时没有得到新结果，或超过了上述等待时间，此后五分钟内的读取不会再次等待：诊断继续在后台运行，读取会立即返回标记为过期的上一次结果。因此，依赖本地路由的主机在新结果到达之前可能会短暂报告 `at-risk`。新结果到达后会恢复等待；保存设置不会解除这一状态。超时仍会回退到本地诊断；仅凭 `/healthz` 健康不能证明重启保护有效。

### `ocx health [--json]`

对正在运行的代理做身份校验。人类可读输出报告 PID/端口；`--json` 输出 `{ok, pid, port}`。只有在健康时该命令才以 0 退出，否则以 1 退出，因此适合用作服务探针。

### `ocx ready [--json] [--wait [--timeout <seconds>]]`

通过无需认证的 `GET /readyz` 端点检查同步后的就绪状态。就绪时返回 `200`；状态为 `pending` 或
终态 `failed` 时返回 `503`，并带有 `Retry-After: 1`。HTTP 仅返回经脱敏的身份字段
`{service, version, uptime, pid, port, status, protocol, minimumClientProtocol, managementUrl, features}`。`protocol` 是 Hub 当前的远程协议版本，`minimumClientProtocol` 是兼容的最低客户端协议版本，`managementUrl` 是浏览器可见的规范管理 origin。不支持 `/readyz` 的旧代理会按 `unreachable` 失败关闭；
`/healthz` 是独立的存活检查，不是就绪检查。默认只探测一次；`--wait` 会轮询到就绪或超时，但遇到终态
`failed` 会立即退出。默认超时为 45 秒；`--timeout <seconds>` 必须与 `--wait` 一起使用，取值范围为 1–300 秒的正整数。CLI JSON
输出 `{ready, status, pid, port}`，其中 `status` 为 `ready`、`pending`、`failed` 或
`unreachable`。退出码：就绪为 0；未就绪、pending、failed、超时或无法连接为 1；参数无效为 64。

如果代理启动时提示找不到 Codex 主目录，请先启动一次 Codex，或将 `CODEX_HOME` 指向 Codex 已初始化的目录，然后运行 `ocx sync`。同步成功后路由会恢复，但 `failed` 仍表示当前进程启动时的结果。请重启代理，再运行 `ocx ready` 检查新进程是否就绪。

对于由 CLI 管理的服务，请使用注册时的 `CODEX_HOME` 和 `OPENCODEX_HOME`。如果旧版服务定义中缺少这些路径，请使用相同设置运行一次 `ocx service repair`。按需初始化 Codex 主目录，运行 `ocx sync`，再重启服务。如果代理由桌面应用管理，请在应用中重启。

如需将 CLI 服务迁移到另一个已有的 Codex 主目录，请先使用原设置运行 `ocx service uninstall`。如果服务已卸载，但恢复原生 Codex 配置失败，请解决提示的错误，再用相同设置运行 `ocx restore`。

在 Windows 上，如果恢复失败后留下了待清理记录，请在切换主目录前，从原先管理服务的安装实例使用原主目录设置运行 `ocx stop`。记录仍存在时，`ocx update` 会拒绝替换软件包。

卸载和恢复都成功后，保留 `OPENCODEX_HOME`，选择新的 `CODEX_HOME`，再使用原后端和选项运行 `ocx service install`。使用新设置运行 `ocx sync`，并用 `ocx ready` 检查状态。如果启动失败，请按上文步骤恢复。

### `ocx doctor`

运行只读的环境与连通性诊断：状态路径和文件系统类型、WSL 双重安装、代理环境/配置、ChatGPT 可达性、Codex 插件和项目配置警告，以及待处理的历史迁移。Codex app-home 定位部分也会检测狭义的 Windows Orca 运行时 home 不匹配，并在适用时解释服务迁移。此诊断展示的路径会对操作系统用户名进行脱敏。Doctor 会输出修复提示，但不会自动应用。Windows 上有一个例外：当 Windows 拒绝打开由 OpenCodex 写入的文件时，**Private files** 部分会恢复该文件的权限，不会更改其内容。详情请参阅英文页面 [Windows File Permissions](/troubleshooting/windows-acl-timeouts/#a-private-file-cannot-be-opened)。

**OAuth 可靠性** 部分会报告凭据存储是否可写、是否能够在 `OPENCODEX_HOME` 下创建刷新 single-flight/锁文件、不健康的 OAuth 或 Codex 池账户（脱敏 ID）及其恢复 `Action:`，并给出一条静态 OK，说明 Codex 转发路径不会伪造官方客户端元数据。Doctor 绝不会修改凭据的内容。除上述 Windows 文件权限外，也不会执行其他修复。

## 目录同步

### `ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]` <span id="ocx-sync---restart-codex---restart-app-server-only"></span>

在 Remote Link Home 上，成功提交最新目录后，`ocx sync` 也会向符合条件的已连接 Child 同步。`--local-only` 可关闭此传播。`--json` 输出一个 `ocx.sync.fanout/1` 文档，包含 Home 的结果和每个 Child 的状态；被跳过的 Child 会注明原因。Home 自身的非零退出码会原样返回。Home 成功时，若传播时跳过已连接的 Child，或 Child 失败、超时或链接存储不可读，命令以退出码 6 结束。客户端发起的链接和 `--local-only` 等有意跳过的情况保留原有行为；被跳过的已连接 Child 会附带操作建议 `hint`。文本模式下，链接存储不可读的错误不包含路径。退出码 7 保留给正在进行的更新。JSON 模式下如果 Home 同步抛出异常，stdout 仍只包含一个结果文档，stderr 则输出经过安全转义的诊断信息。因 `--child` 未选中的链接（`not-selected`）和正被 Child 操作占用的 Child（`child-busy`）同样属于有意跳过，不会产生退出码 6；请求的 Child 重启未能确定完成时，命令以退出码 6 结束。

除非传入 `--restart-children`（重启 app-server）或 `--restart-children=codex --yes`（重启 Codex 桌面应用，会结束进行中的对话，并需要该机器上已登录的桌面会话），传播不会请求重启 Child 上的 Codex。Home 先同步每个选中的 Child，再重新读取该 Child 的活动状态，然后才通过第二次固定目标同步发送重启。对于此刻正在中继模型请求的 Child（`restart-skipped:link-active`）、无法读取活动状态的 Child（`restart-skipped:activity-unknown`）、Windows Child（`restart-skipped:windows`）以及 `ocx-child`（`restart-unsupported:ocx-child`），Home 照常同步、只跳过重启，并以退出码 6 结束。未记录 Child 类型的链接仍会在第二次同步中收到重启标志，Home 由此得知它运行的是 `ocx-child`；`ocx-child` 会忽略该标志。如果重启未能发送，或已发送但结果未知，该 Child 的行显示 `restart-not-run` 或 `restart-result-unknown`，退出码同样为 6。与 `ocx link restart-codex` 一样，这项保护是尽力而为的：在读取活动状态与重启之间开始的请求仍可能被中断。`--child <linkId>`（可重复）只向这些链接传播，其余链接报告为 `not-selected`。正被 `ocx link update` 等 Child 操作占用的 Child 会以 `child-busy` 跳过。不过，Child 的固定目标同步在应用已更改的 Home 设置后，仍可能重启它自己的 OpenCodex 客户端运行时。Home 超时并停止本地 SSH 进程后，已开始的远程同步仍可能在 Child 上继续。

> **Remote Link Child：** 在完整 `ocx` Child 上，`ocx sync` 还会应用 Home 的 Codex 设置并在客户端运行时早于该次应用启动时重启它；重启失败时原有运行时继续提供服务并以非零状态退出。在轻量级 `ocx-child` 主机上，`ocx-child sync` 会在中继未运行时启动 `ocx-child serve`，在 `runtimeStartedAt < lastApplyAt` 时轮换进程，并在非 `stale` 同步时尽力上报 parity（若轮换失败，旧中继已停止且命令以非零状态退出；Codex 桌面应用与长期运行的 `app-server` 进程如需刷新请单独重启）。Child 上的 `ocx status --json`（或 `ocx-child status --json`）与 Home 上的 `ocx link status --json` 相关字段见 [Remote Link apply parity](/reference/cli/lifecycle/#remote-link-apply-parity)（英文）。 在 Home 上，`ocx link check (--link-id <id> | --all)` 通过 SSH 运行 `ocx update --plan`（获取更新计划限时 60 秒，不修改安装）读取由 Home 添加的各台完整安装版子机的已安装版本和更新途径。对于由 Home 添加的 macOS 或 Linux 轻量版 `ocx-child`，Home 通过 SSH 读取状态。只有在确认此链接的中继正在运行已安装的正式发布版本后，Home 才会记录版本号。从源码构建或无法确认时，版本仍为未知。Home 不会通过 SSH 检查 Windows 上的 `ocx-child` 或由子机发起的链接。`ocx link status --json` 会为每一行添加 `child` 块；详见 [Child install, catalog and activity](/guides/remote-link/#child-install-catalog-and-activity)（英文）。`ocx link sync`、`ocx link restart-codex --yes` 和 `ocx link update --yes` 会在支持相应操作的完整安装版子机上运行同步、Codex 重启和更新任务，并输出 `ocx.link.child-job/1` 文档。轻量版 `ocx-child` 支持同步，但 Home 无法在其上重启 Codex。在 macOS 和 Linux 上，只有操作员明确请求后，Home 才能替换二进制文件。Windows 需要所有者手动处理。详见 [Operating Children from the Home](/guides/remote-link/#operating-children-from-the-home)（英文）。`ocx link policy` 读取或修改 Home 的子机策略；目录自动分发默认开启，Home 目录变化后会通过 SSH 同步符合条件的子机；参见 [Automatic catalog fan-out and the Child policy](/guides/remote-link/#automatic-catalog-fan-out-and-the-child-policy)（英文）。

显式指定重启标志后，即使目录和缓存的字节未变，成功提交 `config.toml` 更改也会触发重启。仅处理配置的操作若没有更改、被拒绝、仅作预检或写入已回滚，则不会触发重启。未指定重启标志时，sync 不会自动重启 Codex。

从每个已配置的提供方获取实时模型列表，并将合并后的目录重新注入 Codex。在添加提供方后运行，或用于刷新可用模型。

如果仍有长期运行的 Codex `app-server` 进程，`ocx sync` 会警告它们可能继续提供旧的内存模型列表，即使 `opencodex-catalog.json` / `models_cache.json` 已更新。传入 `--restart-codex` 会重启匹配的 `codex … app-server` 和 `codex-code-mode-host` 进程，并在 macOS、Linux 和 Windows 上完全退出再重新启动 Codex 桌面应用，让模型选择器重新读取目录。进行中的对话会结束。故意避免使用宽泛的 `pkill -f codex` 匹配。

`--restart-desktop-app` 是 `--restart-codex` 的已弃用别名。它仍然可用，会打印弃用提示，并且不再仅限 Windows。

`--restart-app-server-only` 恢复以前的窄范围行为：仅向当前用户拥有、匹配的 app-server / code-mode-host 进程发送 `SIGTERM`，桌面应用保持运行（当前活跃会话仍可能被打断）。如果与 `--restart-codex` 或 `--restart-desktop-app` 一起使用，窄范围优先，因为丢失进行中的对话无法恢复，而过期的选择器可以。

当命令在 Codex 应用内部运行时，重启会交给分离的 helper，当前会话会随应用一起结束。

**指定来源的同步。** `ocx sync --expect-link <linkId>`（Remote Link Child）和 `ocx sync --expect-hub-key <apiKeyId>`（hub 客户端）只有在本机仍连接到该链接或使用该密钥时才会同步。否则不做任何更改，也不同步本地提供方，命令以退出码 5 结束，stderr 最后一行为 `{"phase":"child_link_mismatch"|"hub_client_mismatch","reason":...}`。格式错误或重复的标志以退出码 2 结束。详情见[英文参考](/reference/cli/lifecycle/#sync-only-from-the-expected-home---expect-link-and---expect-hub-key)。

### `ocx sync-cache [--restart-codex] [--restart-app-server-only]`

使 Codex 的本地模型选择器缓存失效，让它根据当前激活的 opencodex 目录重新生成。与 `ocx sync` 相同的陈旧 `app-server` 警告和可选重启标志同样适用。

### `ocx catalog pull <https-url> [--auth-env <NAME>] [--json] [--restart-codex] [--restart-app-server-only]`

安装由另一个 OpenCodex 实例的 `/v1/catalog` 端点提供的完整目录，然后同步 `models_cache.json`。URL 必须是 HTTPS；仅回环地址允许 HTTP。URL 内嵌凭据、查询、片段、重定向、超出大小的响应以及无效目录，都会在任何本地写入之前被拒绝。认证是可选的，并且只通过环境变量名（`--auth-env`）读取，不接受 argv 传入。

如果 `HTTP_PROXY` 或 `http_proxy` 生效，且 `NO_PROXY` 或 `no_proxy` 中没有匹配的绕过规则，回环 HTTP 请求会在添加认证标头或发送请求之前被拒绝。`ALL_PROXY`/`all_proxy` 以及仅设置 `HTTPS_PROXY`/`https_proxy` 的情况不会触发此 HTTP 限制；仍允许通过 HTTPS 获取目录。拒绝消息不会包含代理地址或认证令牌。 非空的 `http_proxy` 和 `no_proxy` 分别优先于 `HTTP_PROXY` 和 `NO_PROXY`。要设置与 Bun 兼容的代理绕过规则，请使用主机名、匹配的 `host:port`、`[::1]` 等带方括号的 IPv6 地址或 `*`，不要使用 URL、路径或 `*.` 前缀。

目录和缓存在共享的 Codex 目录锁下写入；失败时保留 last-known-good 文件。字节完全相同时是保留 mtime 的空操作。`--restart-codex`、`--restart-app-server-only` 以及已弃用别名 `--restart-desktop-app` 仅在发生真实写入之后生效，含义与 `ocx sync` / `ocx sync-cache` 相同。`ETag` 条件请求不属于此命令。完整的 `--json` 信封与退出码请参见[英文参考](/reference/cli/lifecycle/)。

## 后台服务

### `ocx service [install|repair|restart|start|stop|status|uninstall|remove]`

将 opencodex 作为登录管理的后台服务运行（macOS **launchd**、Linux **systemd user unit**、Windows **Task Scheduler**），在登录时自动启动，在崩溃时自动重启。服务运行会设置 `OCX_SERVICE=1`，因此重启时不会反复改动 Codex 配置。

Windows 任务计划程序安装使用普通进程优先级（`Priority=4`）。旧的后台优先级（`7`，省略时调度器也默认使用 `7`）
可能在 CPU 竞争时延迟健康检查响应，导致进程仍存活时托盘显示 Offline。升级后运行 `ocx service repair`，
即可迁移该注册优先级并重启服务；过程中可能需要批准 UAC 提示。已设为普通或高优先级时，不会仅因优先级而重新注册。

在 Linux 上，systemd unit 调用安装时在 `PATH` 中找到的第一个常规可执行 `ocx` 文件，而不是已安装包目录内的 Bun 与 CLI 路径。**mise**、**asdf** 等版本管理器会安装到带版本号的目录并在升级时删除旧目录；其稳定的 shim 会让 unit 持续解析。没有 `ocx` 启动器的源码检出保留直接的 Bun + CLI 形式。Bun 启动前选定的可信 `OPENCODEX_BUN_PATH` 会透过 shim 保留；包内捆绑的 Bun 路径在升级后会被重新发现。

在 macOS 上，launchd 则改用安装或修复时选定的包内 Bun 与 CLI 路径。这可防止可变的 PATH shim 在后续重启时获得服务 API 令牌和已配置的代理环境。升级版本管理器安装后，请在重启服务前运行 `ocx service repair` 刷新这些路径。

macOS 代理使用 `ProcessType=Interactive`，以避免默认 daemon 类别的 CPU 和 I/O 限制，保持负载下的健康检查响应。升级现有安装后，请运行 `ocx service repair`，同时应用此策略。

若定义的加载尚未确认，即使令牌发生变化，该状态也会保留到下次修复。仅在最初的 launchd 状态探测可用时才重试注册；可能需要图形登录会话。成功创建的原始备份会保留到 bootstrap 被接受且探测确认任务匹配。备份创建是尽力而为的；新安装没有先前的定义。

若最初的 launchd 状态探测不可用，repair 会在写入新 plist 或备份之前拒绝操作。若更改后定义的 bootstrap 被拒绝且状态可检查，repair 会尝试恢复先前定义。若 bootstrap 后的立即探测无法检查状态，则不会再次移除任务或回滚：bootstrap 被接受时会警告重载尚未验证，被拒绝时则失败。对于未更改的定义，如果恢复 kickstart 成功但随后无法探测状态，仍可能再次移除任务。重试前请运行 `launchctl print gui/$(id -u)/com.opencodex.proxy` 检查任务。新安装会移除孤立的恢复文件，完整卸载也会在 plist 不存在时移除它们。新安装的恢复文件清理、待确认标记删除及卸载清理仅忽略文件已不存在的情况。这些步骤的其他错误会报告失败，且不会删除安装状态。经过验证的修复写入安装状态后，`.prev` 备份的删除是尽力而为的；该删除失败不会改变修复成功的结果。

在此变更之前安装的定义仍带有旧的带版本路径，无法自行迁移——一旦旧可执行文件被删除，就没有 opencodex 代码运行来修复它。升级后请运行一次 `ocx service repair`。之后 Linux 服务启动会跟随启动器；macOS 的 repair 会把新的包路径写入 launchd 定义。外部升级不会替换已在运行的代理：当已安装的 CLI 比运行中的代理更新时，运行 `ocx service restart` 让新构建提供服务。但在通过 Remote Link 连接、由任务计划程序运行的 Windows Child 上，`ocx service restart` 会被拒绝；此时请按 `ocx status` 给出的步骤操作。在 macOS 上，此处的 `repair` 并不够：定义没有变化，而不改变任何内容的 repair 不会重新加载任何内容。反之若代理更新，请按 [`ocx status`](#ocx-status---json) 中的说明检查 CLI 安装与 `PATH`。

| 子命令 | 操作 |
| --- | --- |
| none | 服务不存在时安装并启动；已存在时执行 `repair`。正常的 Windows 任务计划程序定义会复用；过时定义可能会重新注册并需要提升权限。 |
| `install` | 创建并启动服务。 |
| `repair` | 就地刷新已安装的服务。在 macOS 上，仅当有变更时才重新加载管理器，因此正常且未变更的任务会继续运行，repair 不会造成中断。在 Linux 和 Windows 上会重启服务；正常的 Windows 任务计划程序定义会复用，过时定义可能会重新注册并需要提升权限。 |
| `restart` | 执行相同的刷新，并在所有平台上保证重启。在 macOS 上，未变更且已加载的任务会就地 kickstart。不是 `repair` 的别名。 |
| `start` | 启动已安装的服务。 |
| `stop` | 停止服务并恢复原生 Codex。 |
| `status` | 报告服务和代理诊断信息及日志路径。 |
| `uninstall` | 移除服务并恢复原生 Codex。 |
| `remove` | `uninstall` 的别名。 |

```bash
ocx service
ocx service install
ocx service repair
ocx service restart
ocx service status
ocx service uninstall
```

在 Windows 上，bare `ocx service` 只有在 Task Scheduler 和 WinSW 两者的缺失都得到证实后才会走安装路径。如果任一状态查询结果不确定，它会拒绝任何注册并提示运行 `ocx service status`；只有在确认缺失之后才使用显式的 `ocx service install`。

在 Windows 上，`ocx service status` 会单独报告 Task Scheduler 注册状态和已身份验证的 OpenCodex 代理可达性。它不会打印本地化的 `schtasks` 表格，因此在不同 Windows 代码页下摘要仍然可读。

在 Windows 上使用任务计划程序全新安装时，CLI 会先尝试以当前权限注册任务。如果访问被拒绝，可在以管理员身份打开的 PowerShell 中运行 `ocx service install --scheduler`，或运行 `ocx service install --scheduler --allow-uac`，允许 Windows 请求提升权限。省略该选项时，注册任务和安装失败后的清理均不会触发 UAC 提示。如果回滚时尝试删除任务，且能够验证删除结果，CLI 会报告任务是否仍已注册。每次安装失败后，请先运行 `ocx service status` 查看状态，再重试。该选项仅适用于显式执行的任务计划程序 `service install` 命令。提升权限仍需批准，安装也可能失败。

如果 Windows 任务计划程序中没有 OpenCodex 的任务，OpenCodex 会在不加 `/f` 的情况下注册任务。`ocx service install` 识别到访问被拒绝时会报告错误，不会弹出 UAC 提示。在仪表盘中为任务计划程序选择**安装**会运行 `ocx service install --allow-uac`，允许 CLI 在 Windows 拒绝注册时请求提升权限。

使用 `/f` 替换自己的现有任务时，如果确认进程未提升权限，OpenCodex 也可以将退出码 1 判定为访问被拒绝。仪表盘只会为**安装**单独尝试提升权限并重试。**修复**会自行处理所需的权限提升。

如果启动时报告 `another process owns the runtime mutation lease`，或者 `ocx service status` 显示 `Runtime mutation lease busy`，说明即使代理没有在运行，这个租约也在阻止启动或服务变更。消息中包含锁路径、记录的 PID、该 PID 当前是否存活、能获取时的可执行文件名，以及租约已持有的时长。进程身份未经验证：PID 可能已被复用，因此存活状态和可执行文件名描述的是当前占用该 PID 的进程。请等待操作结束后重试；不要仅凭这个 PID 删除锁或终止进程。当租约时长超过 30 秒且记录的 PID 已不再存活时，之后的变更操作可以回收这个过期租约；`ocx service status` 只查看它，不会回收。

### `ocx codex-shim <install|status|uninstall|remove>`

在 macOS 和 Linux 上，`ocx codex-shim install` 会在解析后的 OpenCodex 主目录中安装私有 wrapper `<OPENCODEX_HOME>/bin/codex` 和可由 shell 加载的 `<OPENCODEX_HOME>/codex-shell-env.sh`。原生启动器保留在 brew、npm 或 fnm 安装的位置，包管理器升级和版本回滚无需重新包装。Windows 仍按原方式就地包装脚本启动器，真实的 `codex.exe` 保持不变。如果 Windows 安装只提供 `codex.exe`，请使用 `ocx service install`。

完成 brew/fnm 等 PATH 设置后，运行安装时输出的激活命令。默认主目录对应：

```sh
. "$HOME/.opencodex/codex-shell-env.sh"
```

自定义主目录请使用输出的带引号路径。重复加载会去掉私有 bin 的重复项，并将其放到 PATH 最前面。要在之后的 shell 中激活，请自行把这一行加到 shell 启动文件的 PATH 设置之后；OpenCodex 从不编辑启动文件，安装命令也无法改变父 shell 的 PATH。只要 wrapper 可运行，即使当前 shell 尚未激活，安装仍算成功；安装被拒绝或 wrapper 无法运行则失败。`ocx status`、`ocx codex-shim status`、`ocx doctor` 和 `ocx connect` 会将未被 PATH 选中的 wrapper 报告为 **not active**，并给出激活命令。connect 的警告不改变退出状态。别名、函数以及桌面或服务启动环境需要单独设置。

提交安装或修复前，OpenCodex 会在跳过服务启动的情况下，用 `--version` 运行已保存的启动器。如果启动器把 `codex` 再次解析到 shim、以非零状态退出、运行超过五秒、留下仍在运行的子进程，或无法被安全验证和清理，OpenCodex 会拒绝并回滚更改。因此 `codex-shim install` 并不是无条件安装。若被拒绝，请重新安装 Codex，使 PATH 条目指向具体的可执行文件或启动器，然后重试；如果动态命令管理器的启动器无法满足这些检查，请改用 `ocx service install`。

旧的 Unix 就地 shim 仅通过显式运行 `ocx codex-shim install` 迁移。迁移会恢复记录的原生启动器，但不会覆盖已经存在的较新启动器，然后安装私有 wrapper。如果原生恢复后私有安装失败，原生启动器会保持已恢复状态，操作可重试。记录的启动器缺失或无法运行时，请用包管理器修复；OpenCodex 不会猜测其他安装位置，也不会重新包装包管理器路径。

仅安装启动器并不能证明 Codex 请求会经过 OpenCodex。安装可运行的 wrapper 后，命令会检查当前 Codex 路由；当路由由外部配置、用户自有网关管理或无法验证时，会显示警告而不是绿色成功。若出站代理变量只存在于当前进程，而 `config.proxy` 未设置或无法解析，也会给出警告，因为 Codex 启动器和后台服务未必继承该环境。这些检查只读且绝不会打印代理值；在依赖自动启动前，请先处理提示的交接配置并运行 `ocx doctor`。

Unix 自动修复只刷新私有 wrapper，绝不重写包管理器启动器，也不迁移旧的就地 shim。Windows 上，完成的外部更新覆盖 shim 后，下一个普通 `ocx` 命令会备份稳定的新启动器并恢复 shim。仍在变化的启动器保持不动，稍后重试。`ocx status`、`ocx doctor`、`ocx codex-shim status`、`ocx system codex-cli-update check` 及其保留命名空间中的无效调用都不触发这项修复。修复失败只发出警告，不改变请求命令的退出状态；手动修复：`ocx codex-shim install`。将 `codexShimAutoRestore` 设为 `false`，或为进程设置 `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0`，即可关闭自动修复。

如果 Windows 批处理文件在 `call codex.cmd` 后停止执行，请在另一个命令提示符中运行 `ocx codex-shim install`。该命令会替换有问题的修订版 1 包装脚本，并保留已保存的启动器。自动修复会等到在该脚本之外运行命令时再执行。

| 子命令 | 操作 |
| --- | --- |
| `install` | 安装 shim（或在过期时修复）。 |
| `uninstall` | 删除 Unix 私有文件，保留原生 Codex；Windows 上恢复原始启动器。 |
| `remove` | `uninstall` 的别名。 |
| `status` | 报告 shim 状态及私有 wrapper 是否在 PATH 中激活。 |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

Unix 卸载后，请从 shell 启动文件中删除加载行，并重启 shell 或从 PATH 中移除私有 bin。卸载仅删除归 OpenCodex 所有的 wrapper、shell 环境文件和状态，包管理器启动器保持不变。旧的 Unix 就地 shim 会利用已记录的恢复信息解除包装。

:::note[Windows 令牌环境]
新生成的 Windows CMD 和 PowerShell shim 会在执行后恢复调用方原有的 `OPENCODEX_API_AUTH_TOKEN` 状态。Codex 及其子进程仍可能继承令牌。

更新 OpenCodex 后，如需让现有 Windows shim 采用此行为，请先运行 `ocx codex-shim uninstall`，再运行 `ocx codex-shim install` 重新安装。常规更新不会重写正常的 Windows shim。
:::

:::tip[Service vs Shim]
将 `ocx service` 用于始终在线的后台代理（推荐）。将 `ocx codex-shim` 用于无需守护进程的轻量按需启动——代理只会在启动 `codex` 时运行。
:::

#### 向 Codex 注入令牌

绑定到非回环地址时，注入的提供程序包含 `env_key = "OPENCODEX_API_AUTH_TOKEN"`。这一行告诉 Codex 应读取哪个变量，但不会创建该变量。如果变量不存在，Codex 会拒绝发起请求（`Missing environment variable: OPENCODEX_API_AUTH_TOKEN`），请求也不会到达代理。变量值保存在 `$OPENCODEX_HOME/service-api-token` 中；启动进程必须将其传入 Codex 的环境。

请使用通过 `ocx codex-shim install` 安装且受维护的 shim。如果启动上下文选择此 shim，它会读取 OpenCodex 创建的令牌文件，并将变量传给 Codex。从桌面、cron 或服务启动时，必须使用能够选中该 shim 的 PATH 或启动器路径；安装过程不会自动配置这些环境。Codex 自身的子进程也可能继承令牌。

不要在 shell 启动文件中导出此 Bearer 令牌，也不要将其复制到 `config.toml`。`service-api-token` 文件包含的是原始令牌，而不是 `NAME=value` 形式的赋值，因此不能直接用作 systemd 的 `EnvironmentFile=`。

`opencodex-proxy.service` 中的 `EnvironmentFile=` 或 `OCX_API_TOKEN_FILE` 仅配置代理进程，绝不会传入独立启动的 `codex exec`。

Unix 包管理器升级保留私有 wrapper；未激活时，请加载输出的激活文件。Windows 或旧的就地 shim 在启动器被更新替换后会丢失 shim；Windows 上下一次执行普通的 `ocx` 命令时会将其恢复（见上文），但在此之前运行的 `codex exec` 会失败。`ocx doctor` 会在 "Codex env_key launch readiness" 项下报告这一状态及未激活的 wrapper（env_key 已配置、变量未设置、shim 缺失或不正常、令牌文件存在），并给出修复或激活指引，且绝不会输出令牌。读取令牌文件不属于注入的 `env_key` 的约定；启动进程必须提供该变量。

### `ocx tray <install|start|stop|status|uninstall|remove> [--json] [--no-start]`

安装并控制 Windows 状态托盘图标。它会在 Windows 登录时启动，并提供一键代理控制。`start` 和 `stop` 只控制图标本身；要控制代理，请使用其菜单。`--no-start` 适用于 `install`，会安装托盘但不会立即启动。
已弃用：OpenCodex 桌面应用在 Windows、macOS 和 Linux 上提供托盘；没有桌面应用的安装仍可使用 `ocx tray`。
当发现有更新的包版本时，托盘会在在线、警告或离线图标上显示蓝点，并显示 **Update available**。托盘大约每分钟检查一次本地缓存的徽标；结果过期或不可用时会移除蓝点。该菜单项会打开仪表板，你可以在那里启动包更新。它不会自动安装。

## 仪表盘

### `ocx gui`

在 `http://127.0.0.1:<port>` 打开 [web dashboard](/guides/web-dashboard/)，如果代理未运行则会自动启动。在启用了管理 ingress 的 hub 上，打开的是 `http://127.0.0.1:<管理端口>`。

## 更新

`ocx update` 更新的是 OpenCodex 本身，而不是 Codex CLI。请使用 [system 检查命令](/zh-cn/reference/cli/agents/)中的 `ocx system codex-cli-update check`，对已配置的 Codex CLI 候选项进行有界、只读的 provenance 检查。该命令不会查询 package registry，也不会安装更新。

### `ocx update [--tag latest|preview]`

当 OpenCodex 由 mise 安装时，此命令会在停止代理或修改软件包文件之前以失败状态退出，并使用经过验证的本地 mise 别名显示 `mise upgrade <tool>`。更新检查仍然可用，并会报告该安装由外部管理。无法读取或不一致的 mise 所有权元数据也会阻止修改，且不会猜测工具名称；`--tag preview` 绝不会更改 mise 中配置的选择。

在 Linux 上，如果后台服务记录的启动器是 mise 的包启动器（`<tool>/latest/node_modules/.bin/ocx`，而不是 mise shim），服务会自动跟随 `mise upgrade`：新版本稳定后约十秒内，它会排空进行中的请求并在新版本上重启；如果 mise 之后清理了它正在运行的版本，也会以同样方式恢复。在 macOS 上、通过 mise shim 安装的服务以及前台代理，请在升级后自行重启（macOS 上先运行 `ocx service repair`）。

从 npm 自更新 opencodex。稳定版安装使用 `@latest`；预览版安装保持在 `@preview`，除非你传入 `--tag latest|preview`。它会检测源码检出，并提示你改为运行 `git pull && bun install`；如果你已经是该标签的最新版本，则不会执行任何操作。对于 npm 安装，它会在停止任何进程之前，对 Unix 缓存的所有权和访问权限执行有界检查。嵌套符号链接会通过 `lstat` 检查但不会跟随；Windows 会明确跳过这项仅适用于 Unix 的检查。检查失败时，更新会在托盘和代理仍运行的情况下中止。随后才会在替换文件之前停止正在运行的代理；已安装的服务会自动重建并启动，而前台安装则会打印 `ocx start` 作为下一步。持久化前，仪表板更新记录会隐去用户配置文件/缓存路径以及 UID/GID 值。

预览版的命名为 `X.Y.Z-preview.<date>` 或 `X.Y.Z-preview.<date>.<attempt>`，例如 `2.100.6-preview.20261119.1`；次数是该日期的发布序号。在 preview 通道中，预览版依次按基础版本、日期、次数比较，没有次数的版本视为次数 0。在任一通道中，只有当稳定版的基础版本高于预览版时，才会向预览版安装提供该稳定版；稳定通道从不提供预览版。这些规则适用于更新检查、通知和仪表盘的更新提示。`ocx update` 本身只要所选标签指向的版本与已安装版本不同就会安装它，因此在预览版安装上运行 `ocx update --tag latest` 会切换到当前稳定版，即使其基础版本并不更高。

```bash
ocx update
ocx update --tag preview
```

当 [Release workflow](https://github.com/lidge-jun/opencodex/actions/workflows/release.yml) 将新版本发布到 npm 时，这些新版本就会变得可用。

## Remote Hub 客户端生命周期

使用 `ocx connect <url> --pairing-code-stdin`、`ocx connect status`、`ocx sync` 和 `ocx connect rotate --pairing-code-stdin`。`ocx disconnect` 可离线恢复本地状态，但不会吊销 hub 密钥。仍连接时，`ocx connect revoke --admin-token-stdin` 会吊销已保存的 `apiKeyId`；断开后请使用 hub 的 **路由 → API 密钥**。密钥只能通过 stdin 传递，不能放入 argv。

Linux 的 `ocx service install` 检查 linger 是否已开启；关闭时才提示开启，无法诊断时明确说明不确定性。macOS 上有效且启用的 Desktop 登录注册，即使尚未在当前会话加载，也可用于下次登录的保护判定。`ocx service status` 和 `ocx status` 区分这些状态；错误 plist、禁用或不确定的检查仍不算保护证据。

## Claude Code 命令包装器（Linux 和 macOS）

如果之前已安装包装器，请先运行 `ocx claude-shim uninstall`，再运行 `ocx claude-shim install`。新版包装器会将进程 ID 和终端直接交给 Claude。详见[包装器使用说明（英文）](/reference/cli/lifecycle/#claude-code-command-shim-linux-and-macos)。
