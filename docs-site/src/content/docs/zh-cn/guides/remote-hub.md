---
title: Remote Hub 部署
description: 使用仅回环管理入口、Tailscale Serve 和无头 OAuth 运行 opencodex hub。
---

有关 SSH 机器链接，请参阅[远程链接](/zh-cn/guides/remote-link/)。

Remote Hub 将提供商凭据、模型目录和使用记录保存在一台主机上，经过身份验证的客户端直接访问其数据平面。管理平面相互独立：可选管理监听器只绑定 `127.0.0.1`，仅提供控制台和 `/api/*`。它不提供 `/v1/*`、`/healthz`、`/readyz` 或 WebSocket。不要直接发布 `10101`，也不要使用 Tailscale Funnel。

## 角色与信任边界

`standalone` 在一台机器上运行全部功能；`hub` 保存提供商密钥和使用记录；`client` 只保存连接状态和专属数据密钥。

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
ocx connect status
ocx sync
```

面向人阅读的就绪诊断会把目录值中的 C0/C1 控制字符、DEL 以及 Unicode 行分隔符和段落分隔符（U+2028、U+2029）显示为可见的十六进制转义，首次连接时如此，`ocx sync` 拒绝重新获取的 hub 目录时也一样。JSON 状态仍保留原始的诊断值。

客户端密钥写入仅所有者可读的 `service-api-token`，绝不会写入 `config.json`。连接期间，使用记录来自 hub 并按稳定的 `apiKeyId` 过滤；断开后显示本地记录。两者不会镜像。
`ocx service uninstall` 会移除本地服务，但在客户端处于连接状态、其连接元数据无效或不匹配，或待处理的连接标记与当前密钥一致时保留现有密钥。旧密钥的有效标记不会保留无关的服务密钥。如果标记不安全、格式错误或无法读取，则无法确认令牌清理结果，此时命令会发出警告，而不会声称密钥已保留。要移除已连接客户端的本地密钥和状态，请使用 `ocx disconnect`。

Admin token 只能执行普通管理，永远不能创建用户同意会话。用户同意操作必须使用服务器签发的 `gui-session`、匹配的 Origin 和 CSRF。`Tailscale-User-Login` 只在独立管理入口可信；请在 `remoteGui.allowedTailscaleUsers` 中填写准确登录名。

## systemd/launchd 与 Tailscale Serve

```bash
ocx config set runtimeRole hub
ocx config set hostname 100.64.0.10
ocx config set corsAllowOrigins '["http://localhost:10100"]'

# 全新的 standalone 配置没有 `hub` 或 `remoteGui` 对象，而 `ocx config set` 不会
# 自动创建缺失的父对象：直接写嵌套路径会以 `config parent path not found: hub` 失败。
# 设置 `runtimeRole` 同样不会创建它。请先建对象，再设置字段。
ocx config set hub '{}'
ocx config set remoteGui '{}'
ocx config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
ocx config set hub.managementIngress '{"enabled":true,"port":10101}'
ocx config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'
export OPENCODEX_API_AUTH_TOKEN="$(openssl rand -hex 32)"
ocx service install
```

如果配置确实还是空的，也可以一次性写入整个对象：

```bash
ocx config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","managementIngress":{"enabled":true,"port":10101}}'
ocx config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
```

只有在对象尚不存在时才用这种写法。整对象赋值是**替换**而不是合并：对已经含有 `hub.managementIngress` 的配置执行上面这行，该入口会被悄悄丢掉。调整既有配置时父对象已经存在，用嵌套路径逐个字段设置即可，不会动到其他值。

有两点决定一行命令能否被接受。值先按 JSON 解析，失败才回退为原始字符串——这就是 URL 要写成 `'"https://…"'` 的原因，对象、数组、布尔值和数字都必须是合法 JSON。另外 `hub` 和 `remoteGui` 采用严格模式：键名写错或取值不合规，都会在写入时以 `schema_invalid` 错误被拒绝，而不会变成一个永远不生效的设置。`managementPublicOrigin` 必须是不带路径、查询和片段的纯 origin。

systemd/launchd 从受保护的 `service-api-token` 读取密钥，plist 和 unit 不包含明文密钥。

```bash
curl --fail --silent http://100.64.0.10:10100/healthz
curl --fail --silent http://100.64.0.10:10100/readyz
tailscale serve --bg --https=443 http://127.0.0.1:10101
tailscale serve status
```

`/healthz` 只证明进程存活。还必须验证 `/readyz`、经过身份验证的 `GET /v1/catalog` 和一次真实模型响应。管理端口只能监听 `127.0.0.1`。自建 TLS 代理应使用 `tailscale cert hub-name.tailnet-name.ts.net`，并仅代理到 `127.0.0.1:10101`。不要伪造 `Tailscale-User-*`；没有可信身份时请使用一次性配对。

<a id="giving-the-data-listener-tls"></a>

### 为数据监听器提供 TLS

上面的 Serve 映射只发布**管理**入口。该入口从不提供 `/v1/*`、`/healthz` 或 `/readyz`，因此仅凭它并不能让远程客户端获得可用的数据平面。opencodex 自身也不终结 TLS：监听器是明文 HTTP，HTTPS 始终由运维方自建的前端负责。

数据平面同样可以交给 Serve，只需再用一个 HTTPS 端口。在 macOS 上还要多一跳，因为 Tailscale Serve 只能代理到 `127.0.0.1`，无法指向你绑定在节点自身 tailnet 地址上的监听器，而 App Store 版 macOS 客户端会直接拒绝远程目标。请在 hub 上运行一个回环转发器，再让 Serve 指向它：

```bash
# 任何回环 TCP 转发器都可以，socat 只是其中之一。请选一个 hub 尚未占用的端口：
# 启用回环 companion 后，127.0.0.1:10100 属于 opencodex 自己。
socat TCP-LISTEN:10110,bind=127.0.0.1,fork,reuseaddr TCP:100.64.0.10:10100 &

tailscale serve --bg --https=8443 http://127.0.0.1:10110
tailscale serve status   # 应同时出现 443 -> 10101 和 8443 -> 10110
```

Serve 只接受有限的几个 HTTPS 端口。请用 `tailscale serve status` 确认映射确实建立，而不要假定端口被允许。转发器应与 hub 拥有相同的生命周期：后台 shell 作业会在重启时消失而服务会自行恢复，于是 hub 在运行却无法经 TLS 访问。请随 `ocx service install` 一起，用 launchd 或 systemd 托管它。

连接时把两个 origin 分开写。位置参数 URL 是**数据** origin，`/readyz` 和 `/v1/catalog` 都从这里获取；`--management-url` 是用于配对和密钥签发的控制台 origin。两者不必共用端口：

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the management admin token without echoing it.
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --admin-token-stdin
unset admin_token
```

省略 `--management-url` 时，它取自 `/readyz` 响应，而该响应报告的正是 `hub.managementPublicOrigin`。两个 origin 不同时，显式写出更清楚。

**不要为图省事把数据监听器绑到 `127.0.0.1`。** 回环绑定正是 opencodex 判定“纯本地部署”的依据：它会不再要求数据凭据，转而要求请求的 `Host` 头也是回环地址。TLS 前端会原样转发 `Host: hub-name.tailnet-name.ts.net`，于是 `/v1/catalog` 返回 `403 origin_rejected`，而不做这项检查的 `/readyz` 仍然返回 `200`。部署看起来健康，却无法提供模型。请求路径中没有任何代码读取 `X-Forwarded-Host`，所以前端也无法修正。请把监听器留在 tailnet 地址上：凭据准入保持开启，而 `Host` 检查不会生效。

绑定 `0.0.0.0` 同样可行，而且因为回环也能访问，就不再需要转发器。但它会把数据端口发布到所有接口，所以只在你不在意其他网络的主机上这么做。

Serve 就绪后，请针对 HTTPS 数据 origin 重新执行验收检查：`/readyz`、经过身份验证的 `GET /v1/catalog` 和一次真实模型响应。

## OAuth、密钥轮换与断开

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: choose one authority source.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect rotate --pairing-code-stdin
unset pairing_code

# Alternatively, only over HTTPS, use the management admin token:
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect rotate --admin-token-stdin
unset admin_token
```

通过 `POST /api/oauth/login` 启动 OAuth。如果回调无法到达 hub，将最终 URL 或授权码作为 `{provider,input}` 发送到 `POST /api/oauth/login/code`。不要把 OAuth 码放入 argv 或日志。

轮换期间，旧密钥和新密钥在同一个 `apiKeyId` 下最多同时有效十分钟。旧密钥备份到 `service-api-token.prev`，新密钥以原子方式安装，并通过 `/v1/catalog` 验证后提交。如果提交结果不确定，请使用临时权限重新运行命令；在验证两个候选密钥前不要删除任何文件。

`ocx disconnect` 即使 hub 离线也能恢复本地状态，但不会吊销 hub 密钥。断开后，唯一的吊销入口是 hub 的 **路由 → API 密钥**。`ocx connect revoke --admin-token-stdin` 只能在仍连接时使用。

## Docker、回滚与排障

回滚时也要保留两个卷及其挂载路径。已有卷的所有权和权限不会自动修复。有关不使用 Compose 时的命名卷挂载及单独的状态路径，请参阅[英文基准指南](/guides/remote-hub/#docker-compose)。

部署使用两个独立持久卷：`ocx-state` 对应
`OPENCODEX_HOME=/home/bun/.opencodex`，`codex-state` 对应
`CODEX_HOME=/home/bun/.codex`。两个产品的 `auth.json` 格式不同，不能合并到同一个
主目录。即使根文件系统只读，这两个目录也可通过各自的卷写入。

此设置不会自动生成模型目录。在检查认证后的 `/v1/catalog` 前，必须生成或导入有效的
`/home/bun/.codex/opencodex-catalog.json`；空目录返回 `catalog_not_found` 404 属于正常行为。
升级会保留现有 `ocx-state` 并新增 `codex-state`，但不会自动迁移文件。若之前的临时方案
将模型目录放在 `.opencodex` 下，请先备份，再仅迁移模型目录文件，并保留仅所有者可访问的权限。
不要用一个产品的 `auth.json` 覆盖另一个。自定义 `CODEX_HOME` 时，必须将该确切目录挂载为
可写持久卷，并在 `${CODEX_HOME}/opencodex-catalog.json` 准备默认目录文件。
若 `model_catalog_json` 指向其他文件，也必须持久保存其解析后的路径。
在明确完成迁移前，请保留已有的环境变量与卷路径映射。
`docker compose down` 保留两个卷；`docker compose down --volumes` 则会删除
`ocx-state` 和 `codex-state`，包括配置、凭据、用量记录、数据密钥及 Codex 状态和模型目录。
这是破坏性操作，不能当作升级或重启命令使用。

opencodex 不发布官方 Docker 镜像，但仓库提供维护的 `Dockerfile` 和 `compose.yaml`，用于在本地构建按 digest 固定的 Bun 镜像。首次启动前，通过 stdin 初始化一次数据密钥；密钥不会输出，并以仅所有者可读的权限保存在 `ocx-state` 卷中。

本地 checkout 需要 Git 和 Docker Compose；远程 Git 上下文只需要 Docker Compose。两种方式都不再需要宿主机安装 Bun 或执行手动准备步骤。专用构建阶段会从所选 Git 快照生成规范清单，并在复制源码前完成验证。`.git` 仅通过只读挂载提供给该阶段，不会复制到任何镜像层。宿主机上已有的清单在通过验证后仍可继续使用。宿主机端口默认绑定 `127.0.0.1`。远程访问须显式使用 `OPENCODEX_BIND_ADDRESS=<LAN或Tailscale-IP> docker compose up -d`；`0.0.0.0` 会公开所有接口。请使用防火墙和经过身份验证的 TLS/tailnet 前端保护访问。

构建会拒绝过期清单，并将每个 SHA-256 分别与构建上下文及复制后的文件进行核对。缺失或不匹配的文件、清单之外的源码和符号链接都会导致失败。必须包含 `package.json`、`bun.lock`，以及 `scripts/` 中唯一纳入的 `scripts/model-metadata.source.json`。

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
```

直接从远程 Git 上下文构建时，请使用 BuildKit 内置参数保留 Git 元数据：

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

容器以非 root 的 `bun` 用户运行，根文件系统只读，并且只发布 `10100`。不要发布 `10101`，也不要把密钥放入 `ARG`、`ENV`、`COPY`、Compose、镜像历史或 argv。healthcheck 后仍需单独验证 readiness、认证目录和真实请求。`docker compose down` 会保留卷；`docker compose down --volumes` 还会删除配置、凭据和数据密钥。

- hub 宕机：可以离线断开，但远程密钥仍待吊销。
- 目录过期：仅在临时故障时保留已验证的 LKG；认证、架构、大小或协议错误不会回退到本地提供商。
- `.prev` 恢复：保留两个文件，使用临时权限重新运行轮换。
- `hub-too-new`/`hub-too-old` 会指出需要升级的一端，并在本地写入前失败。
- 配对码一次性使用，失败次数会触发 429；丢失后请重新创建。
- 非回环 HTTP 配对会被直接拒绝，且没有任何开关可以豁免。请把管理 origin 放到 HTTPS 之后，或改在回环上配对；Admin token 绝不通过 HTTP 发送。
- `/readyz` 返回 `200` 而 `/v1/catalog` 返回 `403 origin_rejected`：说明数据监听器绑在回环地址上却位于 TLS 前端之后，参见上文“为数据监听器提供 TLS”。
- 浏览器 logout/expiry 只影响会话，不会吊销数据密钥。
- `tailscale serve reset` 会删除节点上的所有映射，请先查看 `tailscale serve status`。

<a id="upgrade-and-roll-back-the-container"></a>

### 升级和回滚容器

**每次升级之前**，请停止 hub，用第二个标签保留当前镜像，并把两个卷复制到一个文件：

```bash
test ! -e ocx-before-upgrade.tar && test ! -d ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:local opencodex:before-upgrade &&
docker image tag opencodex:local opencodex:upgraded &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  sha256sum < "$part/tar" > "$part/sha256" &&
  mv -f "$part/sha256" ocx-before-upgrade.sha256 &&
  mv -f "$part/tar" ocx-before-upgrade.tar) && echo "backup complete"
```

只有在输出 `backup complete` 之后才能继续。如果 `ocx-before-upgrade.tar` 已经存在，该命令不会执行任何操作，因此请先移走上一次升级的两个文件。`.tar` 文件中包含您的登录信息、API 密钥和数据平面令牌。请妥善保密，不再需要时将其删除。`.sha256` 文件保存它的校验和，在用备份替换任何内容之前会先核对。如果系统中没有 `sha256sum`，请在两个命令中改用 `shasum -a 256`。

然后更新源码并启动新镜像：

```bash
docker compose build &&
docker image tag opencodex:local opencodex:upgraded &&
docker compose up -d --wait hub
```

只有 healthcheck 通过，`--wait` 才会成功，也就是说 `/healthz` 返回了 `ok` 状态。还请检查 `/readyz` 和经过认证的模型目录。

新镜像首次启动时，会在服务器打开任何文件之前，把状态副本保存到 `ocx-state` 的 `backups/` 下。副本包含 `config.json`、状态清单和机器连接记录。`config.json` 可能包含提供商的 API 密钥，其副本具有相同的私有权限。`auth.json`、`codex-accounts.json` 和令牌文件绝不会被复制。如果副本无法写入并读回，服务器就不会启动，您的状态保持不变。重启同一镜像不会增加副本。如果用自己的命令替换容器的默认命令，则会跳过这一步。

:::caution[重启不是回滚]
`restart: unless-stopped` 只会在相同的卷上再次启动相同的镜像。无论容器失败多少次，Docker 都不会回到以前的镜像或以前的状态。healthcheck 只报告失败。要回到之前的版本，请运行下面的回滚命令。
:::

**用一条命令同时回滚镜像和状态。**它先用新镜像恢复旧镜像无法读取的内容，再启动旧镜像。任何一步失败都会停在那里，并且可以从头重新运行：

```bash
upgraded=$(docker image inspect --format '{{.Id}}' opencodex:upgraded) &&
previous=$(docker image inspect --format '{{.Id}}' opencodex:before-upgrade) &&
docker compose stop hub &&
docker image tag opencodex:upgraded opencodex:local &&
{ test "$upgraded" = "$previous" ||
  docker compose run --rm --no-deps -T hub bun docker/state.ts restore; } &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose up -d --no-build --wait hub
```

如果旧镜像能读取全部状态，或者新镜像从未构建成功或启动过，则不会恢复任何内容。否则只从副本中恢复它无法读取的设置。当前的登录信息、API 密钥和用量记录都会保留，每个被替换的文件都保存在 `backups/update-…/live/` 下。

**要回退一次以上的升级**，需要当时的镜像。每次运行备份命令都会把 `opencodex:before-upgrade` 标签移到当前镜像，因此每次升级前还要给镜像加一个单独的标签，例如 `docker image tag opencodex:local opencodex:before-2027-01-15`。请用包含该命令的新镜像列出副本：

```bash
(current=$(docker image inspect --format '{{.Id}}' opencodex:local) &&
  trap 'docker image tag "$current" opencodex:local' EXIT &&
  docker image tag opencodex:upgraded opencodex:local &&
  docker compose run --rm --no-deps -T hub bun docker/state.ts list)
```

在回滚命令中，把副本名称加在 `restore` 后面，并用自己的标签代替 `opencodex:before-upgrade`。如果旧副本对应的镜像也能读取较新副本中的状态，该旧副本之后会在某个时候被删除。如果列表中已没有所需的副本，就只能用那次升级前制作的卷备份回到对应的镜像，方法见本节末尾。

| 卷中的状态 | 使用旧镜像的结果 |
| --- | --- |
| 新镜像以旧镜像能读取的格式写入 | 正常启动，并保留它不认识的字段。 |
| 副本中包含的某个文件使用了更新的格式 | 必须在恢复之后启动。带有此检查的镜像会在恢复之前拒绝启动。更旧的镜像不做检查，因此请始终使用上面的命令。 |
| 其他文件（例如登录存储）使用了更新的格式 | 恢复会被拒绝，不做任何更改。此时的处理方法见下文。 |

镜像也会拒绝只有更新的镜像才能读取的状态。此时它会在服务器启动之前退出，所有文件保持原样。

**如果恢复被拒绝**，请先阅读提示信息。如果信息说明某次恢复没有完成，请暂时不要启动任何镜像。先完成信息中所指副本的恢复，然后再次运行回滚命令：

```bash
docker compose run --rm --no-deps -T hub bun docker/state.ts restore update-ID
```

如果信息说明某个镜像无法读取当前状态，则没有副本覆盖这个更新的格式。不能在这种状态下启动旧镜像。请继续使用能够读取该状态的新镜像：

```bash
docker image tag opencodex:upgraded opencodex:local &&
docker compose up -d --no-build --wait hub
```

作为最后手段，可以用备份替换两个卷。

:::danger[这会恢复旧的登录信息和旧的用量记录]
备份之后写入的所有内容都会从卷中消失。此后更新过的登录可能会被提供商拒绝，这时需要重新登录。此后用掉的预算和重置额度会重新算作未使用，可能被第二次消耗。
:::

请先保存当前的卷，只有在输出 `current state saved` 之后才能继续：

```bash
test ! -e ocx-rejected.tar &&
docker compose stop hub &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  mv -f "$part/tar" ocx-rejected.tar) && echo "current state saved"
```

然后替换这些卷。前两行会将备份与其校验和进行比较。如果这一步失败，则不会替换任何内容，并且不能使用这个备份。如果后面的某一步失败，请再次运行此命令：

```bash
test -s ocx-before-upgrade.sha256 &&
sha256sum < ocx-before-upgrade.tar | cmp - ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose run --rm --no-deps -T hub sh -c \
  'find /home/bun/.opencodex /home/bun/.codex -mindepth 1 -delete && tar -C /home/bun -xpf -' \
  < ocx-before-upgrade.tar &&
docker compose up -d --no-build --wait hub
```

以下三点适用于上述所有命令：

- 如果像远程 Git 示例那样使用 `pull_policy: build`，请先改为 `pull_policy: never`。否则 Compose 会重新构建新版本，而不会启动已打标签的镜像。
- 标签是本地名称。`docker image inspect --format '{{.Id}}' opencodex:before-upgrade` 会显示确切的镜像，您也可以用这个 ID 代替标签。
- tar 命令使用默认的主目录路径。如果更改过 `CODEX_HOME`，请同时备份和恢复该路径。

如果之后容器报告 `Proxy ownership is unverified`，请按照[英文指南中的步骤](/guides/remote-hub/#restarts-after-an-unclean-exit)处理。

## 关闭 Hub

`ocx hub disable [--json]` 在一次经过验证的写入中移除 Hub 专用设置。现有密钥没有可信的客户端来源标记；先用 `ocx access key list --json` 查看 ID，再运行 `ocx hub disable --revoke-clients --client-key <id> [--json]`，可重复 `--client-key`。密钥名称不用于判断来源，未知 ID 或未选择 ID 的撤销请求会在修改前被拒绝。未选中的密钥保留。命令不会重启代理或修改外部发布配置；请按输出的提示重启，并检查 `tailscale serve status`。参见[英文详情](/guides/remote-hub/#return-a-hub-to-standalone)。
