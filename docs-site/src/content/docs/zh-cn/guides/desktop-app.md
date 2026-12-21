---
title: 桌面应用
description: 在 macOS、Windows 和 Linux 上安装并使用 OpenCodex 桌面应用。
---

OpenCodex 桌面应用将原生托盘与 web 仪表盘结合。其内置 CLI 会查找现有的本地 proxy；只有确认不存在时，应用才会启动内置运行时。

仪表盘由找到的本地 proxy 端点提供服务（默认端口为 `10100`）。桌面应用是围绕该仪表盘和内置运行时的本地外壳。

## 安装

### macOS

从[最新版本](https://github.com/lidge-jun/opencodex/releases)下载 `OpenCodex-<version>-macos.dmg`。打开 DMG，将 `OpenCodex.app` 拖入“应用程序”。应用要求 macOS 13 或更高版本。

发布版 `OpenCodex.app` 使用 Developer ID 签名，并经过 Apple 公证，因此首次启动时，macOS 通常只会显示下载应用的标准确认提示。如果仍被阻止，请使用 **System Settings → Privacy & Security → Open Anyway**。

#### Homebrew（桌面应用）

也可以通过 Homebrew Cask 安装桌面应用：

```bash
brew install --cask opencodex
```

- **内置更新（`auto_updates`）**：桌面应用包含更新机制，Cask 声明了 `auto_updates true`。但指定 Cask 的 `brew upgrade --cask opencodex` 或 greedy 升级仍可能替换已通过应用内更新升至更高版本的应用。使用 Homebrew 升级前，请检查已安装应用和 Cask 的版本。
- **CLI 与后台服务**：该 Cask 仅安装包含 CLI 和 proxy 运行时的 `OpenCodex.app`。如需独立 CLI 或无界面服务，可通过 npm 或发布包单独安装 `ocx`；两者共享 `~/.opencodex` 配置。要将服务交给单独安装的 CLI，请退出 OpenCodex，明确选择该 CLI（如已启用 [Desktop 的包启动器交接](/getting-started/installation/)，还需绕过该交接），然后运行 `ocx service install`。参见[终端命令选择](/guides/desktop-app/#using-the-ocx-cli-with-the-desktop-app)和[运行时所有权](/reference/cli/lifecycle/#runtime-ownership)。
- **Cask 升级后的服务**：Cask 的卸载步骤可能移除属于独立 CLI 的 `com.opencodex.proxy` launchd 作业和 plist，导致后台服务停止。升级后退出 OpenCodex，在 macOS GUI 登录会话中使用上述明确选定的独立 CLI 运行 `ocx service status`。如果服务不存在，运行 `ocx service install`；如果已安装但未加载，运行 `ocx service repair`。然后再次运行 `ocx service status` 检查。 `ocx service install` 从 `OCX_BAKE_PORT` 或 `config.port` 读取端口，而不是从已删除的任务读取；如果服务注册后其中任一值发生变化，请更新仍指向旧端口的客户端。同一卸载步骤还会删除 Desktop 自身的 Start at Login 项（launchd 任务 `OpenCodex`）；如果你在使用它，请在 OpenCodex 中重新开启 **Start at Login**。
- **使用 `--zap` 删除数据**：`brew uninstall --zap --cask opencodex` 会删除 `~/.opencodex` 和 `~/.opencodex-desktop`，包括这些目录中 CLI 和 Desktop 共享的配置及状态数据。使用 `--zap` 前，请备份需要保留的数据。 2.97.0 之前的 Cask 定义没有列出这两个目录，而 Homebrew 可能使用安装时记录的定义执行卸载；请在 `--zap` 后检查它们是否仍然存在，如需删除请手动删除。

### Windows

下载并运行 `OpenCodex-<version>-windows-x64.msi`。安装程序尚未经过代码签名，Windows SmartScreen 可能发出警告；确认文件来自发布页面后，选择 **More info → Run anyway**。

### Linux

从发布页面下载 `OpenCodex-<version>-linux-x86_64.AppImage` 或 `OpenCodex-<version>-linux-amd64.deb`。

使用 AppImage：

```bash
chmod +x OpenCodex-<version>-linux-x86_64.AppImage
./OpenCodex-<version>-linux-x86_64.AppImage
```

使用基于 Debian 的发行版：

```bash
sudo apt install ./OpenCodex-<version>-linux-amd64.deb
```

托盘图标需要支持 AppIndicator 的桌面环境。

## 首次启动

应用会让内置 CLI 运行 `ocx resolve --json`；如果已有可访问的本地 proxy，就连接到它。只有 CLI 证实不存在运行时，应用才会启动内置运行时；结果不确定时会显示启动失败。随后，仪表盘会在应用的 webview 中通过找到的 loopback 端点打开。登录时隐藏在托盘中启动的应用会保留轻量的启动页，直到你第一次从托盘打开或再次启动应用时才加载仪表盘。

使用托盘中的 **Open dashboard** 或 **Open in browser**，可在内嵌仪表盘与常用浏览器之间切换。托盘也提供更新检查。

在 macOS 上，关闭仪表盘后，应用会继续在菜单栏中运行。在菜单栏选择 **Open Dashboard**，或从访达重新打开 OpenCodex，即可恢复仪表盘，无需重启代理。在同一菜单中启用 **Hide Dock icon**，即可在仪表盘打开时继续隐藏程序坞图标。

当 Codex 启动找不到 proxy 时，内置 CLI 会等待经过独立验证的 Desktop 恢复——即使 Desktop 没有记录在案的所有权声明也不例外。匹配到的 Desktop 已停止其 proxy，或其恢复无法验证时，会报错；但在不支持运行镜像验证的平台上，若有记录在案的所有权声明且应用仍在运行，则保留现有的有界等待。仅凭进程名或定位文件不会阻止普通的 CLI 启动。在 macOS 上，如果 shim 发现 OpenCodex 已退出且记录的所有权与有效的 **Start at Login** 注册一致，就会打开它。自动重新打开时，会选择该注册记录中的应用 bundle 路径，并检查其声明的主可执行文件是否与已注册的 Desktop 可执行文件一致。注册缺失、过期或不一致时，请手动打开 OpenCodex；具有相同 bundle 标识符的其他副本不会作为回退被选中。如果 shim 显示“activation not confirmed”，请在 shell 启动文件中的其他 PATH 设置之后添加 `. ~/.opencodex/codex-shell-env.sh`。

恢复验证覆盖 macOS/Linux 上匹配的内置 CLI 以及受保护的系统级 Debian 安装。早期由 npm 创建的 shim 可能固定了单独的 Bun/CLI 安装，从而绕过 Desktop 的终端命令交接。该入口无法验证 macOS 或 Windows 的 Desktop（包括官方签名副本），也无法验证任意单用户 Linux 副本。请在 Desktop 的 Startup 页面重新创建 shim，或直接调用其内置 CLI。Windows 尚无法建立该恢复证明所需的运行镜像身份；被识别出的运行中同类进程不会获得恢复信任，在没有记录在案的 Desktop 声明时会报错，而不是启动 CLI proxy——即使其磁盘签名有效。存在记录声明且应用正在运行时，CLI 会保留对 Desktop proxy 的现有有界等待。

## 在托盘中查看用量

在 macOS 和 Windows 上，点击托盘图标即可打开紧凑的用量窗口。托盘中的 **Show usage** 也能打开它，包括在不转发点击事件的 Linux 桌面上。在 Linux 上，仪表盘会在启动时打开，即使桌面环境没有显示托盘图标也是如此。

用量窗口显示今日和近 30 天总量、已配置的用量图表、紧凑的模型列表，以及 provider／账户限额。配额条旁显示重置倒计时；悬停可查看准确时间。现有的 **Menu bar & widget** 设置控制可见区块和图表。隐藏的 provider 不计入标题、总量、配额或图表。图表包含当前时间区间内的活动。部分数据指示符表示某些图表数据无法可靠归属；缺失的测量值不会被显示为零用量。在 Windows 和 Linux 上，如果账户列表很长，请在用量窗口内滚动到底部，找到 Refresh 和 Dashboard。

在 macOS 上，该窗口使用原生 SwiftUI 控件和可滚动的 AppKit 面板。macOS 26 及更高版本使用 Apple Liquid Glass；旧系统使用原生弹出面板材质。长账户列表滚动时，标题和 Refresh、Dashboard 按钮仍保持可见。也可以通过 **View → Show Usage**（Command-Shift-U）打开。按 Escape 或点击面板外部即可关闭。

托盘菜单显示今日请求数和 token 数；启用时还会显示估算费用。它采用与 widget 相同的本地日期用量。选择 **Refresh now** 可立即更新；应用也会每 60 秒刷新一次。显示偏好仍在仪表盘的 **Menu bar & widget** 区域中。关闭 **Today** 会隐藏摘要，关闭 **Cost** 会从摘要中移除费用。

不可用或明确未测量的用量显示为 `—`，不会伪装成测得的零值。选择仅图标标题会清除之前的计数。缩写会保留整数位的零：一千万 token 显示为 `10M`，而非 `1M`。

## 更新

在托盘菜单中选择 **Check for Updates…** 可立即检查。发布版还会在启动后及每六小时自动检查。

当 Tauri 更新器发现新应用版本时，macOS 菜单栏图标或有 tray host 的 Windows/Linux 托盘图标上会出现蓝点。内嵌仪表板显示相同的桌面更新信号。连接同一代理的普通浏览器仍显示代理包的更新状态。如果 shell 约三分钟不再报告，内嵌徽标会变为 unknown，直到重新连接。蓝点只表示有更新；安装仍需明确操作。

在桌面应用中，选择仪表盘的更新按钮即可打开应用更新页面。你可以在那里重新检查、安装待处理的已签名更新，或返回仪表盘。托盘菜单也提供相同的安装操作。如果安装失败，更新仍可重试。如果运行时没有停止，托盘和更新页面会显示一条固定原因而不是原始诊断。可识别的原因包括：Windows 拒绝停止服务（请在管理员权限的终端中运行 `ocx stop`）、安全停止预算不足（请在终端中重试 `ocx stop`）、存在在服务之外启动的服务包装器、无法读取服务状态，或另一个程序占用了运行时端口。其他失败会显示“the runtime did not stop”，而不是原始详细信息。如果存在在服务之外启动的服务包装器，请先将其结束。然后，对于有托盘图标的会话，请在托盘菜单中选择 **Stop proxy**，再重新选择 **Install update**；直接重试可能会遇到应用已经重新启动的运行时。没有托盘图标时无法使用托盘中的停止控件，请使用下文所述的终端更新命令在不打开应用窗口的情况下完成更新。退出码为 0 时，请先完成命令要求的 Windows 重启，然后退出并重新打开桌面应用以加载更新后的版本；退出码为 2 时，请按照命令报告的恢复操作处理，然后用 `ocx status` 检查正在运行的版本，恢复完成后退出并重新打开桌面应用。AppImage 安装没有 `ocx update --desktop` 路径，只能使用应用自身的更新器。即使 Linux 桌面没有托盘图标，也可以使用此页面。普通浏览器仪表盘则管理该代理的包安装。

安装更新前，会使用项目已签名的更新器公钥进行验证。在 macOS 上，应用内更新会下载 `OpenCodex-<version>-macos.app.tar.gz`；DMG 用于首次安装。只有配置了更新器密钥 secret，才会生成发布清单；生成时要求四个平台都完成签名。

在 Windows 上也可以不打开应用窗口进行更新，例如通过 SSH。以运行 OpenCodex 的 Windows 账户打开具有管理员权限的终端，运行安装目录中的 `ocx.exe`：`"C:\Program Files\OpenCodex\ocx.exe" update --desktop`（如果安装在其他位置，请相应调整文件夹）。在 macOS 上运行 `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop`；在 Linux Debian 包上，以 root 身份或在允许非交互式 `sudo` 时运行 `/usr/bin/ocx update --desktop`（均需以运行 OpenCodex 的账户执行）。服务、以 SYSTEM 运行的计划任务或其他账户使用各自的 OpenCodex 主目录，找不到这个代理，会让它继续运行旧版本。它检查与托盘相同的已发布版本，使用相同的更新器密钥验证 MSI，任何不一致都会拒绝，然后静默安装，并重启仍在运行旧版本的代理，使新版本开始响应。`--check` 只报告状态，`--json` 输出机器可读的结果。退出码 0 表示完成或已是最新；1 表示没有安装任何内容；2 表示更新已安装但旧代理仍在运行（或需要先重启 Windows）；3 表示结果需要检查（安装程序未在时限内结束、更新被中断、`dpkg` 失败，或无法确认已安装的版本）。从其他安装启动的代理永远不会被停止。如果你手动安装了 MSI，`ocx status` 会提示已安装版本比正在运行的代理更新，并显示此命令。

## Widget

macOS 应用包含 OpenCodex WidgetKit 扩展。widget 的设置和本地快照细节参见 [macOS 菜单栏应用指南](/zh-cn/guides/macos-menu-bar/)。

## 卸载

在 macOS 上，将“应用程序”中的 `OpenCodex.app` 拖入废纸篓。在 Windows 上，从 **Installed apps** 中移除 OpenCodex。在基于 Debian 的 Linux 系统中运行：

```bash
sudo apt remove opencodex
```

对于 AppImage，删除下载的文件即可。

如果无法读取已保存的菜单栏设置，应用会拒绝部分编辑，以保留该文件。请恢复文件，或在再次编辑前明确重置配套设置。
