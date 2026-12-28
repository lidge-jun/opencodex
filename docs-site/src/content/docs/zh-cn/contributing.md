---
title: 贡献指南
description: opencodex 的开发环境、结构、约定，以及添加 provider 或 adapter 的方法。
---

## 环境搭建

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
bun install
bun run setup:hooks  # 移除旧的托管 pre-push 和 post-merge
bun run dev:proxy    # 开发模式代理 API
bun run dev:gui      # 仪表盘 dev 服务器（另一个终端）
bun run typecheck    # bun check --no-script --noEmit
bun run test        # 完整测试套件（默认）
```

`bun run setup:hooks` 移除未经修改的旧版托管 `pre-push` 和 `post-merge` 钩子，
保留自定义钩子。`pre-push` 钩子不再是必需项；`bun run prepush` 仍可作为可选的手动检查。

`bun run dev` 继续作为 `bun run dev:proxy` 的别名。仪表盘 dev 服务器使用 `bun run dev:gui`；
`GET /` 提供的打包仪表盘由 `bun run build:gui` 构建到 `gui/dist`。

## 构建与测试命令

根 package 是 Bun-native TypeScript，没有单独的 server compile 步骤。请使用仓库内的 script，
确保本地命令与 CI 一致：

```bash
bun run typecheck                 # 严格 TypeScript 检查
bun run test:changed              # 针对解析出的 dev merge-base 的导入图测试
bun run test                      # 完整 tests/ suite
bun test tests/routing/router.test.ts     # 聚焦单个测试文件
bun run build:gui                 # Vite GUI 构建 + package 准备
bun run privacy:scan              # CI 使用的 credential/privacy 扫描
bun run prepare:package           # 刷新 package launcher/asset
```

默认运行 `bun run test` 执行完整测试套件。如果相对于任务规模、机器资源或并行使用的工作树，
完整运行的成本过高，仍必须至少运行实际验证变更行为的针对性回归测试，例如
`bun test tests/<domain>/<name>.test.ts`。说明缩小范围的原因，并报告准确的命令、结果和未测试范围。
`bun run test:changed` 可以补充覆盖，但无法发现所有间接依赖。不存在仅依赖 CI 或完全跳过本地测试
的一概豁免。合并前，所有必需的 CI 检查必须在当前 PR 头部的确切提交上通过。

测试是按 `src/` 划分的领域目录（`tests/<domain>/`）下的 Bun test，目录列表在 `tests/test-layout.test.ts`。`tests/helpers/` 存放共享 fixture，
`tests/e2e-style/` 存放范围更广的原生一致性场景。请在对应 subsystem 的现有测试附近加入聚焦的
回归测试。

你正在阅读的文档站点位于 `docs-site/`（Astro + Starlight）：

```bash
cd docs-site && bun install && bun dev
```

## CI / Release / Pages

文档发布、CI、发布与分支政策请参阅[英文权威文档](/contributing/)。


承载 Go 原生移植的 `dev2-go` 已经退役，同时维护两条集成线的政策也一并结束。其历史以只读
形式保存在
[lidge-jun/opencodex-go-archive](https://github.com/lidge-jun/opencodex-go-archive)。
现在 `dev` 上的 Bun 原生 TypeScript 是唯一的运行时线。

欢迎变基 PR。把陈旧分支变基到当前 head 是正常的贡献而非噪音。请在描述中注明来源提交。

## 约定

- **仅使用 ES Modules**（`import`/`export`）、TypeScript 和 `strict` mode。保持
  `bun run typecheck` 无报错。
- **每个文件最多约 500 行** —— 按职责拆分。`web-search/` 和 `vision/` sidecar 是很好的例子：
  小而专注的 module 位于单一 `index.ts` 之后。
- **在边界处理异步错误** —— sidecar 不会把异常抛进请求路径，而会降级成合适的 marker。
- **Structure SOT** —— 当前维护者不变量放在 `structure/`；公开用户流程放在 `docs-site/`；
  规划与调查记录放在 `devlog/`。
- **保留 export** —— 其他 module 可能依赖它们。

## 向目录中添加 provider

将预设追加到 `data/providers/registry.v1.json` 的 `providers` 数组末尾。多个条目共用同一目标地址时，优先使用第一个匹配项。在 `data/providers/capability-map.json` 中查找每个字段对应的能力，将其列入 `requires`，并在 `evidence` 中记录一手来源。运行 `bun test tests/providers/provider-registry-data.test.ts`，检查顺序和内容的变化后再更新预期哈希值。

```json
{
  "id": "my-provider",
  "label": "My Provider",
  "baseUrl": "https://api.example.com/v1",
  "adapter": "openai-chat",
  "authKind": "key",
  "dashboardUrl": "https://example.com/keys",
  "models": [
    "model-a",
    "model-b"
  ],
  "defaultModel": "model-a",
  "noVisionModels": [
    "model-a"
  ],
  "requires": [
    "provider.id",
    "provider.label",
    "provider.baseUrl",
    "provider.adapter",
    "provider.authKind",
    "provider.dashboardUrl",
    "provider.models",
    "provider.defaultModel",
    "provider.noVisionModels"
  ],
  "evidence": [
    "https://example.com/docs/chat"
  ]
}
```

`src/providers/derive.ts` 会把该条目提供给 `ocx init`、`ocx provider`、仪表盘 preset、API-key
登录和 OAuth config seed。`enrichProviderFromCatalog()` 会把模型 metadata 与 capability 分类复制到
保存的 provider 配置。OAuth protocol 实现仍位于 `src/oauth/`；只有 registry metadata 并不会
自动形成 OAuth flow。

## 添加 adapter

在 `src/adapters/` 中实现 `ProviderAdapter`（参见
[Adapters](/zh-cn/reference/adapters/)），在 `src/server/adapter-resolve.ts` 注册其名称，
并把输出桥接成内部 `AdapterEvent`。图像处理请复用 `image.ts`；普通 streaming/tool call 以
`openai-chat.ts` 为参考。只有 adapter 自己负责 transport retry 时才使用 `fetchResponse`；Cursor
这类真正的双向 transport 应使用 `runTurn`。在 `tests/` 中添加聚焦测试；如果 factory 属于 public
package API，还要从 `src/index.ts` export。

### 添加兼容性声明

兼容性声明位于 `src/compatibility/`。声明的范围比 adapter 更窄：它必须指定已经验证的准确 provider、
规范化 upstream base URL、认证模式、inbound/upstream 协议和 model id。不要仅因为使用相同的 adapter
或 wire format，就把声明复制到其他 provider 或目标地址。

请使用带版本的 disposition：`passthrough`、`translated`、`degraded` 或 `unsupported`。每个非
`passthrough` 声明都必须说明具体限制；基于 fixture 的声明必须列出证明它的准确 assertion id。
在 `tests/fixtures/compatibility/` 中添加不含 secret 的 request vector，并编写通过 production adapter
执行该向量的聚焦测试。
`passthrough` claim 只能引用 manifest test 中绑定到该 feature 的 selector 上的 `equals` assertion，
且其期望值必须正是调用方在同一位置的原值。因此，被删除、被改写或无关的字段都不能标为 lossless。
对于路由可能只保留其一的方面，例如 custom tool 及其 grammar，请拆成独立的 claim。

兼容性 manifest 是被动数据。普通 router、Responses handler 和 server startup path 不得导入 manifest
目录或激活 Compatibility Lab。

## 在声称完成前先验证

遵循上述测试政策，并针对类型变更运行 `bun run typecheck`，以及受影响范围所需的其他检查。
报告命令、结果和未测试范围，只声明实际完成的验证。
