<p align="center">
  <img src="../assets/banner.png" alt="opencodex — Codex、Claude Code、Claude Desktop、Grok Build などのための一つのローカルゲートウェイ" width="100%">
</p>

<h3 align="center">AI コーディングツールとモデルをつなぐ、一つのローカルゲートウェイ。</h3>
<p align="center"><b>Codex、Claude Code、Claude Desktop、Grok Build で好きなモデルを使い、<br>管理対象の設定で OpenCode、Pi、Qoder、WorkBuddy、Kilo、Cline、T3 Code、GitHub Copilot Desktop App などを接続できます。</b><br>
<a href="https://opencodex.me/ja/reference/client-support/">対応ツールをすべて見る →</a></p>
<p align="center">GOAT の一部：任意のモデル、任意のマシンでコーディングエージェントを動かす → <a href="https://trygoat.ai">trygoat.ai</a></p>

<p align="center">
  <a href="https://x.com/claudeebum"><img src="https://img.shields.io/badge/%40claudeebum-000000?logo=x&logoColor=white" alt="X で @claudeebum をフォロー"></a>
  <a href="https://www.npmjs.com/package/@bitkyc08/opencodex"><img src="https://img.shields.io/npm/v/@bitkyc08/opencodex?color=cb3837&label=npm&logo=npm" alt="npm version"></a>
  <a href="https://github.com/lidge-jun/opencodex/blob/dev/LICENSE"><img src="https://img.shields.io/npm/l/@bitkyc08/opencodex?color=blue" alt="license"></a>
  <img src="https://img.shields.io/node/v/@bitkyc08/opencodex?logo=node.js&label=node" alt="node version">
</p>

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex
ocx start
```

<p align="center">
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/macOS-.dmg-24292f?logo=apple&logoColor=white" alt="macOS 版をダウンロード (.dmg)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Windows-.msi-24292f?logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik0zIDNoOC41djguNUgzem05LjUgMEgyMXY4LjVoLTguNXpNMyAxMi41aDguNVYyMUgzem05LjUgMEgyMVYyMWgtOC41eiIvPjwvc3ZnPg==" alt="Windows 版をダウンロード (.msi)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Linux-.AppImage-24292f?logo=linux&logoColor=white" alt="Linux 版をダウンロード (.AppImage)"></a>
  <a href="https://github.com/lidge-jun/opencodex/releases/latest"><img src="https://img.shields.io/badge/Linux-.deb-24292f?logo=debian&logoColor=white" alt="Linux 版をダウンロード (.deb)"></a>
</p>

<table>
<tr>
<td width="50%" valign="middle">

### Claude Code、どんなモデルでも

ピッカーは Claude Code のままです。その裏で動く頭脳だけが違います。

</td>
<td width="50%">
  <img src="../assets/claude-code-models.gif" alt="opencodex でルーティングされたモデルを動かす Claude Code — ステータスバーに gpt-5.6-luna-medium がアクティブモデルとして表示される" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Codex、どんなモデルでも

プロバイダーを選ぶだけです — 同じワークフロー、違う頭脳。

</td>
<td width="50%">
  <img src="../assets/demo.gif" alt="opencodex のデモ — Codex アプリで OpenAI 以外のルーティングモデルを使ってタスクを実行" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Claude Desktop、どんなモデルでも

Opus が答えてから、タスクを GPT-5.6 Sol のサブエージェントに渡します。

</td>
<td width="50%">
  <img src="../assets/claude-desktop-subagent.gif" alt="Claude Desktop が Claude Opus 4.8 として応答し、opencodex 経由で GPT-5.6 Sol のサブエージェントを起動する" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Grok Build、どんなモデルでも

Sol がセッションを進め、Kimi K3 のサブエージェントを呼び出します。

</td>
<td width="50%">
  <img src="../assets/grok-build-subagent.gif" alt="Grok Build が opencodex 経由で GPT-5.6 Sol を動かし、Kimi K3 のサブエージェントを呼び出す" width="100%">
</td>
</tr>
</table>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.fr.md">Français</a> · <a href="README.ko.md">한국어</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ru.md">Русский</a> · <b>日本語</b> · <a href="README.tr.md">Türkçe</a> · <a href="README.es.md">Español</a> · 📖 <a href="https://opencodex.me/ja/"><b>完全なドキュメント →</b></a>
</p>

opencodex は、コーディングツールとモデルプロバイダーをつなぐ軽量なローカルゲートウェイです。Responses、Chat Completions、Anthropic Messages API のリクエストを受け取り、プロバイダーのプロトコルに変換します。クライアント、モデル、プロバイダーが対応する場合は、ストリーミング、ツール呼び出し、推論、画像を中継します。Claude、Gemini、Grok、GLM、DeepSeek、Kimi、Qwen、Ollama などのプロバイダーを、Codex、Claude Code、Claude Desktop、Grok Build や[クライアント対応ページ](https://opencodex.me/ja/reference/client-support/)に記載のツールで使えます。

## クイックスタート

### 個人向けインストール（CLI）

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex   # Node 18 以上。Bun ランタイムは自動で同梱されます
ocx start                         # プロキシとダッシュボードが localhost:10100 で起動
```

バックグラウンドで動かすなら `ocx service` を使ってください。

**http://localhost:10100** を開き、Web ダッシュボードですべて設定します。プロバイダーの追加（40 以上の
組み込み、または任意の OpenAI 互換エンドポイント）、モデルの選択、アカウントの管理はここで行います。
`ocx gui` でいつでもダッシュボードを開き直せます。

### ツールを接続する

いま使っているツールを接続します。

| ツール | 接続方法 |
|---|---|
| Codex | ダッシュボードの **ルート** ページで Codex スイッチをオンにし、通常どおり `codex` を実行します。ローカルリスナーでは Codex の組み込みプロバイダーがプロキシを指すようになります。ターミナルからは、ダッシュボードでプロバイダーを追加する前に `ocx init` を実行し、Codex の確認に同意します。 |
| Claude Code | `claude` CLI をインストールした状態で `ocx claude` を実行します。必要に応じてプロキシを起動し、そこを経由して Claude Code を起動します。 |
| Claude Desktop | `ocx claude desktop` を実行します。新規インストールではアプリ全体にゲートウェイプロファイルを設定します。既存の first-party 設定は維持され、`ocx claude desktop apply --gateway` で明示的に切り替えられます。[Claude Code ガイド](https://opencodex.me/ja/guides/claude-code/)を参照してください。 切り替えた後は Claude Desktop を完全に終了してから開き直してください。 |
| Grok Build | ローカルリスナーで Grok 連携が有効かつ `~/.grok` が存在する場合、`ocx start` がモデルを登録します。Grok Build で `ocx-*` モデルを選択してください。リモート設定は [Grok Build ガイド](https://opencodex.me/ja/guides/grok-build/)を参照してください。プロバイダーを追加した後は、プロキシを再起動する（または Codex 自動起動が有効なら `ocx ensure` を実行する）と一覧を更新できます。 |
| Google Antigravity（デスクトップ） | ダッシュボードの **ルート → Antigravity** を開くか（**ルート → クライアント** からも移動できます）、インストール済みのマシンで `ocx connect antigravity` を実行します。 |
| agy (CLI) | **ルート → Antigravity** を開くか、インストール済みのマシンで `ocx connect agy` を実行します。`agy` を起動する前に、案内されたシェルプロファイルを再読み込みしてください。 |
| 管理対象の統合があるツール | ダッシュボードの **ルート** ページか `ocx integration client enable --client <id>` を使います。 |
| その他のツール | カスタムの OpenAI 互換ベース URL に `http://localhost:10100/v1` を、または Anthropic ベース URL に `http://localhost:10100` を設定します。 |

各ツールの接続方法と対応プロトコルは[クライアント対応ページ](https://opencodex.me/ja/reference/client-support/)に記載しています。

<details>
<summary><b>デスクトップアプリ（ベータ版）</b></summary>

デスクトップアプリは、同じプロキシとダッシュボードをネイティブウィンドウに収め、トレイと同梱の `ocx` を備えたものです。
すでに起動しているプロキシに接続するか、同梱のプロキシを起動します。ダッシュボードはプロキシの
ポートで開きます（別のポートを設定していなければ **http://localhost:10100**）。
[最新リリース](https://github.com/lidge-jun/opencodex/releases/latest)から、お使いのプラットフォーム向けのファイルを選んでください。

| プラットフォーム | ファイル | 備考 |
|---|---|---|
| macOS 13 以降（Apple Silicon と Intel） | `OpenCodex-<version>-macos.dmg` | ユニバーサルビルド。Developer ID で署名・公証済み |
| Windows（x64） | `OpenCodex-<version>-windows-x64.msi` | SignPath Foundation によるコード署名を導入中（[コード署名ポリシー](https://opencodex.me/ja/reference/code-signing/)）。署名前のリリースでは SmartScreen が一度だけ確認するので、**詳細情報 → 実行**を選択 |
| Linux（x86_64） | `OpenCodex-<version>-linux-x86_64.AppImage` または `-linux-amd64.deb` | トレイには AppIndicator 対応のデスクトップが必要 |

リリースページでは各ファイルの横に `.sha256` があります。macOS 14 以降では、プロキシの状態、
今日の使用量、プロバイダーのクォータを表示する WidgetKit 拡張も付属します。表示に使う
スナップショットモデルは [`app/`](../app)（`MenuBarCore`）にあります。アプリを自分でビルドするには、
リポジトリのルートで `bun install && bun run build:gui` を実行し、
`desktop/` で macOS なら `bun install && bun run prepare-sidecar && bun run prepare-widget && bun run build:local`、Windows と Linux なら `bun install && bun run prepare-sidecar && bun run build:local` を実行します（ウィジェットの手順は macOS 専用です）。
[デスクトップアプリガイド](https://opencodex.me/ja/guides/desktop-app/)と
[macOS メニューバーアプリガイド](https://opencodex.me/ja/guides/macos-menu-bar/)で初回起動について説明しています。
[`AGENTS_INSTALL.md`](../AGENTS_INSTALL.md#where-things-are-installed) にはディスクに書き込まれるすべてのものをまとめています。

</details>

### スポンサー

アップストリームのプロトコルが変わるたびに opencodex を追随させているのはスポンサーの支援です。
興味があれば [SPONSORS.md](../SPONSORS.md) をご覧ください。

<!-- sponsors:main — one banner, model developers only; empty until a Main sponsor signs -->

<!-- sponsors:standard — one row per sponsor, in order of signing -->
<table>
<tbody>
<tr>
<td width="180"><a href="https://www.orcarouter.ai/?utm_source=opencodex&utm_medium=readme"><img src="../assets/sponsors/orcarouter.png" alt="OrcaRouter" width="150"></a></td>
<td>このプロジェクトを支援してくださる <a href="https://www.orcarouter.ai/?utm_source=opencodex&utm_medium=readme">OrcaRouter</a> に感謝します。OrcaRouter は本番の AI 向けに作られた OpenAI 互換の AI ゲートウェイです。すべてのプロンプトを採点して基準を満たすモデルへ送る適応型ルーティング、自動 failover、コードとして書けるルーティングルール、プロンプトキャッシュ付きのマークアップなしプロバイダー価格、そして 200 以上のモデルへのすべての呼び出しに付くガードレール・エージェントファイアウォール・リクエストログを備えています。Add provider ピッカーで <code>OrcaRouter</code> を選ぶか <code>ocx provider add orcarouter</code> を実行してください。適応型ルーターは <code>orcarouter/auto</code> です。</td>
</tr>
<tr>
<td width="180"><a href="https://tokenlab.sh/r/OPENCODEX"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/tokenlab-dark.png"><img src="../assets/sponsors/tokenlab-light.png" alt="TokenLab" width="150"></picture></a></td>
<td>このプロジェクトを支援してくださる <a href="https://tokenlab.sh/r/OPENCODEX">TokenLab</a> に感謝します。TokenLab はコーディングエージェントに主要モデル向けの API キーを 1 つだけ提供し、OpenAI Responses と Chat Completions、Anthropic Messages、Gemini ネイティブ API の各形式に、ストリーミングとツール呼び出し込みで対応しています。MCP サーバーとエージェント Skills も用意されており、簡単に組み込めます。配信モードを選び、使った分だけ支払えます。Add provider ピッカーで <code>TokenLab</code> を選ぶか <code>ocx provider add tokenlab</code> を実行してください。<br><sub>TokenLab 为编程智能体提供统一的多模型 API，一枚 API Key 即可接入主流模型，支持 OpenAI Responses、Chat Completions、Anthropic Messages 和 Gemini 原生 API 格式，以及流式输出和工具调用。同时提供 MCP 服务器和 Agent Skills，方便接入现有工作流；交付模式可选，按量付费。</sub></td>
</tr>
<tr>
<td width="180"><a href="https://runapi.host/register?aff=5RJC"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/runapi-dark.svg"><img src="../assets/sponsors/runapi-light.svg" alt="RunAPI" width="150"></picture></a></td>
<td>このプロジェクトを支援してくださる <a href="https://runapi.host/register?aff=5RJC">RunAPI</a> に感謝します。RunAPI は統合 AI API ゲートウェイで、1 つの API キーで OpenAI、Anthropic、Google、xAI、DeepSeek、Alibaba、Moonshot などの 200 以上のモデルのカタログを利用できます。モデルに応じて、OpenAI Chat Completions と Responses、Anthropic Messages、Gemini ネイティブ API の各形式に対応しています。スマートルーティングにより、自動フェイルオーバー付きで高速かつ安定したアクセスを実現します。料金は従量課金制で、価格は公式 API 料金のわずか 10% からです。Add provider ピッカーで <code>RunAPI</code> を選ぶか <code>ocx provider add runapi</code> を実行してください。</td>
</tr>
<tr>
<td width="180"><a href="https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main"><picture><source media="(prefers-color-scheme: dark)" srcset="../assets/sponsors/cometapi-dark.png"><img src="../assets/sponsors/cometapi-light.png" alt="CometAPI" width="150"></picture></a></td>
<td>このプロジェクトを支援してくださる <a href="https://www.cometapi.com/quickstart/?utm_source=github&utm_medium=oss_sponsor&utm_campaign=opencodex&utm_content=sponsor_main">CometAPI</a> に感謝します。CometAPI は OpenAI 互換のマルチモデル API ゲートウェイで、GPT、Grok、Gemini、DeepSeek を含む 480 以上の AI モデルを、1 つのエンドポイントと 1 つの API キーで利用できます。プロバイダーごとに API キーや請求設定を使い分けることなく、コーディングのワークフロー全体でモデルを切り替えられます。料金は明瞭な従量課金制です。Add provider ピッカーで <code>CometAPI</code> を選ぶか <code>ocx provider add cometapi</code> を実行してください。</td>
</tr>
</tbody>
</table>

---

<details>
<summary>Docker Compose</summary>

このリポジトリには、digest 固定で非 root の Compose ビルドが入っています。ビルドは、選択した Git
スナップショットから正式な互換性マニフェストを生成して検証します。ローカルクローンには Git と Docker
Compose、リモート Git コンテキストには Docker Compose が必要です。どちらの方法でも、ホスト上の Bun や
準備手順は不要です。データプレーンのトークンを stdin から一度だけ初期化してハブを起動します:

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
curl --fail --silent http://127.0.0.1:10100/healthz
curl --fail --silent http://127.0.0.1:10100/readyz
```

既定のホストバインドは `127.0.0.1:10100` です。リモートへ公開するには
`OPENCODEX_BIND_ADDRESS=<LAN-or-Tailscale-IP> docker compose up -d` を明示する必要があり、
`0.0.0.0` はホストのすべてのインターフェースを開きます。ファイアウォールと、認証付きの TLS または
tailnet のフロントエンドでアクセスを制限してください。生成された JSON は追跡されません。ビルド
コンテキストが受け入れるのは `.git/index` と `.git/HEAD`、つまり `git ls-files` が読み取るインベントリ
だけです。オブジェクトストア全体ではなく約 1 MB であり、読み取り専用マウントを通じてビルド専用の
マニフェストステージからのみ参照できるため、`.git` を含む `COPY` はありません。ホストで生成済みの
マニフェストは検証後にのみ受け入れられ、それ以外の場合はビルドが自動生成します。ビルドは古い
マニフェスト、欠けているファイルや不一致のファイル、余分なソースファイル、シンボリックリンクを
拒否します。記録された SHA-256 は、ビルドコンテキストとコピーされたランタイム
ファイル（`package.json`、`bun.lock`、明示的に含めた `scripts/model-metadata.source.json`）の
すべてと照合されます。

リモート Git コンテキストでは、BuildKit が Git メタデータを保持する必要があります。次の Compose
ビルド断片はリモートスナップショットを選択し、必要な組み込み引数を渡します:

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

トークンと可変状態は `ocx-state` という named volume に残り、イメージ、Compose ファイル、環境変数、
シェル引数のどこにも認証情報は置かれません。プロバイダーの設定、認証付きの受け入れ確認、リモート管理、
ロールバックは [Remote Hub デプロイガイド](https://opencodex.me/ja/guides/remote-hub/)
を参照してください。

</details>

<details>
<summary>ソースからインストール（最新の dev）</summary>

**macOS / Linux:**

```bash
curl -fsSL https://bun.sh/install | bash
git clone -b dev https://github.com/lidge-jun/opencodex.git
cd opencodex && ~/.bun/bin/bun install
~/.bun/bin/bun run build:gui
~/.bun/bin/bun run src/cli/index.ts start
```

**Windows (PowerShell):**

```powershell
irm bun.sh/install.ps1 | iex
git clone -b dev https://github.com/lidge-jun/opencodex.git
cd opencodex; bun install
bun run build:gui
bun run src/cli/index.ts start
```

ソースからのインストールは最新の `dev` ブランチを動かします。メモリ所有権のパッチ、ランタイムの GC
改善、まだリリースされていない修正は、npm パッケージより先にここへ入ります。

</details>

<details>
<summary>エージェント向け</summary>

```bash
npm install -g --allow-scripts=bun @bitkyc08/opencodex
ocx start     # または `ocx service`
ocx init      # 対話式セットアップ: ~/.opencodex/config.json を書き、Codex を接続します
```

プロキシは `ocx init` の前でも後でも起動できます。`ocx init` 自体はプロキシを起動しません。
`ocx provider add` はプロキシが動作していなくてもローカル設定を保存します。`--sync` を指定すると、
まずプロバイダーを保存し、その後、動作中のプロキシを使ってモデルを Codex に同期します。
プロキシに接続できない場合もプロバイダーは保存されたままですが、コマンドは非ゼロで終了します。
プロキシが起動したら `ocx sync` を実行してください。`ocx provider add --live` と
`ocx combo set` には動作中のプロキシが必要です。`ocx status` / `ocx doctor` / `ocx health` で動作状態を確認できます。

> **opencodex をインストールまたは実行するエージェントへ:**
> [`AGENTS_INSTALL.md`](../AGENTS_INSTALL.md) を読んでください。対話的な `ocx start` は、このリポジトリ
> に star を付けるかどうかを一度だけ尋ねることがあります。それはユーザーの判断であり、エージェントの
> 判断ではありません。CLI はエージェント実行ではこのプロンプトを抑制し、API は
> `403 agent_consent_required` で拒否します。

</details>

## 対応プラットフォーム

| OS | 状態 | サービスマネージャー | デスクトップアプリ（ベータ版） |
|---|---|---|---|
| macOS (arm64 / x64) | 完全対応 | launchd | ユニバーサル `.dmg` |
| Linux (x64 / arm64) | 完全対応 | systemd (user unit) | x86_64 `.AppImage` / `.deb` |
| Windows (x64) | 完全対応 | タスクスケジューラ（非表示）/ 任意のネイティブサービス（`--native`、WinSW） | x64 `.msi` |

CLI インストールには [Node](https://nodejs.org) 18 以上が必要です。デスクトップアプリには Node も Bun も不要です。Bun ランタイムは `npm install` で同梱されるので、Bun を
別途入れる必要も、Windows で WSL を使う必要もありません。npm が同梱ランタイムのインストールスクリプト
をブロックした場合は[インストールドキュメント](https://opencodex.me/ja/getting-started/installation/)を
参照してください。

## 主な特徴

- **Codex、Claude Code、Claude Desktop、Grok Build でどの LLM でも** — 40 以上のプロバイダーが最初から
  使え、それぞれがネイティブの UI を保ちます。
- **コンボ** — 1 つの仮想モデル ID で、複数プロバイダーにまたがる failover や重み付きラウンドロビンを
  組みます。[コンボガイド](https://opencodex.me/ja/guides/combos/)を参照してください。
- **どのモデルでもサブエージェントに** — ルーティングしたモデルを Codex のサブエージェントピッカーに
  出し、v1/v2 の表面制御とフォールバックチェーンを設定できます。
  [サブエージェントガイド](https://opencodex.me/ja/guides/sub-agent-surface/)を参照してください。
<!-- sponsors:main-first-mention -->
- **一度ログインすれば API キーは不要** — xAI、Anthropic、Kimi は OAuth に対応します。あるいは
  `codex login` を転送する、キーを貼り付ける、`${ENV_VAR}` 参照を使う、のいずれでもかまいません。
- **Web 検索とビジョンのサイドカー** — OpenAI 以外のモデルも、ChatGPT ログインの上で動くサイドカーを
  通じて本物の Web 検索と画像理解を使えます。
- **何が起きているか見える** — ダッシュボードがプロバイダー、OAuth の状態、モデルの選択、そしてキャッシュ
  トークン数まで含むリアルタイムのリクエストログを表示します。
- **後始末の要らない終了** — `ocx stop` が Codex を元の設定に戻します。
- **上限のあるメモリ所有権** — 長く生きるキャッシュ、リングバッファ、プロトコル変換のストアには、必ず
  有限の上限、バイト予算、あるいは能動的な reconciliation があります。config を再読み込みしたあとに
  上限のない `Map` や `Set` は残りません。

<details>
<summary>メモリ所有権の詳細</summary>

OpenCodex はプロセスが保持する状態を以下のカテゴリで追跡し、それぞれに文書化された上限があります:

- **保持ストア 15 個**（リクエストログ、デバッグリング、画像キャッシュ、モデルキャッシュ、ビジョンの
  説明、カーソル blob、responses の継続など）はバイト単位で集計され、アプリが持つメモリ予算
  （既定 256 MiB）によって退避されます。ただしネイティブ制御のリプレイ用ストアは固定され、
  退避されません。
- **観測バッファ 4 個**（トランスレーターのアキュムレーター、画像・OAuth・Grok の tail）は処理中の
  バイト圧力を監視するだけで、退避はしません。
- **state-store の登録 32 個**が期限切れの掃除（60 秒間隔）と config 世代の reconciliation を担い、
  古いプロバイダー／アカウントのキーを取り除きます。
- **パスとフィンガープリントのメモ**（ワークスペースのメタデータ、hardened identity、インストール
  salt、mode-hint の capability）は挿入順の LRU 上限（8〜128 件）を使います。
- **モデルキャッシュの世代 tombstone** は reconciliation のあとに削除されます。グローバルな世代を
  進めることで、進行中だった古い discovery が削除済みのプロバイダーを復活させないようにしています。
- **Lab のイベント ID 重複排除**はディスク上の ledger ロックの下で動き、プロセス側の RAM インデックス
  は持ちません。

管理トークンを付けて `GET /api/system/memory` を叩けば、現在の保持バイト数、退避カウンター、
ウォッチドッグのサンプルを確認できます。

</details>

## モデルルーティング

`provider/model` の書き方で、設定済みのどのプロバイダーとモデルでも指定できます:

```bash
codex -m "anthropic/claude-opus-5" "このスタックトレースを説明して"
codex -m "google/gemini-3-pro" "auth.ts のユニットテストを書いて"
codex -m "ollama/llama3" "この関数をリファクタリングして"
```

`provider/` の接頭辞を省くと、既定のプロバイダーを使うか、モデル名のパターンで自動的に一致させます。
`/` を含むプロバイダーのモデル ID は、内側のスラッシュを `-` に置き換えた別名で公開され、スラッシュ
のままの完全形も引き続き使えます。詳細は
[モデルルーティングのドキュメント](https://opencodex.me/ja/guides/model-routing/)を参照してください。

### JEV Auto ルーティング（任意）

TypeSafe JEV は、明示的に有効にした Combo の最初のモデルと推論エフォートを選べます。通常のモデル
ピッカーと直接ルートは変わりません。認証情報は `ocx login jev`、**Providers → TypeSafe JEV → Add API key**、
または `TYPESAFE_API_KEY`/`JEV_API_KEY` で追加します。次に **Models → Combos → Create JEV Auto** を開き、
許可するターゲットモデルを選んで、ターゲットごとに JEV が選べるエフォートをチェックします。
エフォート設定に触れていないターゲットは、そのモデルが現在公開しているすべてのエフォートを許可します。

JEV は `jev-auto` でのみ、論理的なモデル呼び出しごとに一度だけ使われます。認証情報がない場合、
ネットワーク障害、または不正な判定のときは、現在利用可能な最初のターゲットへフェイルオープンします。
呼び出し元のキャンセルは引き続きリクエストをキャンセルします。自動テストは TypeSafe のモック
エンドポイントを使い、実際の JEV アカウントは検証しません。

JEV Combo は、キー不要の Ollama `tev1` のようなセルフホストの判断モデルを代わりに使うこともできます。
`baseUrl` が完全な `/v1/systemone` エンドポイントである `jev-decision` プロバイダーを追加し、Combo の
`decisionProvider` に指定します。TypeSafe の認証情報がそこへ送られることはありません。詳しくは
[セルフホストの判断モデル](https://opencodex.me/ja/guides/combos/)を参照してください。

## プロバイダーとアダプター

<!-- sponsors:main-first-mention -->
OpenAI（ChatGPT ログインまたは API キー）、Anthropic、Google Gemini、xAI、Kimi、Azure OpenAI、Ollama
（ローカル + Cloud）、Cursor（実験的）、そしてあらゆる OpenAI 互換エンドポイント。さらに DeepSeek、
Groq、OpenRouter、[OpenDesign Router](https://go.open-design.ai/?utm_source=affiliate&utm_medium=creator&utm_campaign=affiliate_evergreen&utm_content=aff_091&ref=82ff13c263dc4eb5a2c393be795966e1)（アフィリエイト）、OpenGateway、Together、Fireworks、Cerebras、Mistral、Hugging Face、NVIDIA NIM、MiniMax、
Qwen Cloud、Qoder Global と CN（公式 PAT + CLI）、SiliconFlow などがあります。全一覧は `ocx init` か
[プロバイダーのドキュメント](https://opencodex.me/ja/guides/providers/)で確認できます。

## CLI

```bash
ocx init                       # 対話式セットアップ（config を書き、Codex を接続し、shim を提案）
ocx start [--port 10100] [--socks5 [host:port] | --socks5-off]  # SOCKS5 の既定値は socks5://127.0.0.1:10808
ocx stop                       # 停止してネイティブの Codex を復元
ocx service [install|repair|restart|start|stop|status|uninstall|remove]  # バックグラウンドサービス
ocx codex-shim install         # `codex` の起動時にプロキシをオンデマンドで立ち上げる
ocx health [--json]            # プロキシが今生きているかを確認
ocx ready [--json] [--wait [--timeout <seconds>]]  # 同期後の準備状態を確認
ocx status                     # プロキシは動いているか
ocx gui                        # Web ダッシュボードを開く
ocx provider <...>             # プロバイダーの管理（list/add/edit/test/remove）
ocx account <...>              # ChatGPT アカウントと API キープールの管理
ocx combo <...>                # failover / ラウンドロビンのコンボ管理
ocx v2 <...>                   # マルチエージェント v1/v2 の表面制御
ocx update [--tag preview]     # opencodex の更新
```

希望するポートが使用中の場合、起動は別のポートへ移らずに停止し、そのポートを保持しているプロセスを示します。
そのため、既存のプロキシと並んで 2 つ目のプロキシが動き続けることはありません。ポートを空けるか、`--port` で
別のポートを指定してください。全リファレンスは
[CLI のドキュメント](https://opencodex.me/ja/reference/cli/)にあります。

### ヘルスと準備状態

`GET /healthz` はプロキシが今生きているかをすぐに返します。認証の要らない `GET /readyz` は、同期が
終わったあとの準備状態を、機微な情報を除いた JSON identity `{service, version, uptime, pid, port, status}`
で返します。`status` が `ready` なら `200`、`pending` と最終的な `failed` は `Retry-After: 1` を
付けて `503` を返します。

`ocx ready [--json] [--wait [--timeout <seconds>]]` は既定で 1 回だけ probe します。`--wait` は既定で
最大 45 秒ポーリングしますが、最終的な `failed` を見た時点ですぐ終了します。`--timeout <seconds>` は
1〜300 秒の上限を設定し、`--wait` を必要とし、正の整数だけを受け付けます。CLI の `--json` 出力は
`{ready, status, pid, port}` で、`status` は `ready`、`pending`、`failed`、`unreachable` のいずれかです。

| 終了コード | 結果 |
| --- | --- |
| `0` | 準備完了 |
| `1` | 準備できていない: pending、failed、タイムアウト、到達不能 |
| `64` | 引数が不正 |

`/readyz` を持たない古いプロキシは `unreachable` として fail-closed になり終了コード 1 を返します。
`ocx health` はそのまま互換です。

### 自動起動: service と shim

常時稼働でクラッシュ時に再起動させたいなら **service**（`ocx service`）を使います。バックグラウンド
デーモンなしで軽くオンデマンドに起動したいなら **shim**（`ocx codex-shim install`）を使います。削除は
`ocx service uninstall` / `ocx codex-shim uninstall` です。

### アンインストール

```bash
ocx uninstall                  # 停止し、service/shim を削除し、ネイティブ Codex を復元し、状態を片づける
npm uninstall -g @bitkyc08/opencodex
```

## リモートアクセス

opencodex は既定で `127.0.0.1` にバインドし、データプレーンには追加の認証が不要です。
ループバックの外にバインドする場合（例：`"hostname": "0.0.0.0"`）は、**設定済みのクライアント API キー
または共有データトークンが必要**です。共有トークンは `OPENCODEX_API_AUTH_TOKEN`、`OCX_API_TOKEN_FILE`、
またはインストールされた所有者のみがアクセスできる `service-api-token` から取得されます。
推論クライアントは受け入れ可能な認証情報を `x-opencodex-api-key` に入れて送信します。
管理操作には別の管理者用認証情報を使います。詳細は[設定リファレンス](https://opencodex.me/ja/reference/configuration/)を参照してください。

## 高度な使い方

上級ユーザー向けのセルフホスト型オプションです。有効にする前に各プロバイダーの規約を確認してください。

### ChatGPT アカウントプール

opencodex では、Codex 認証用の **ChatGPT アカウントプール**も管理できます。ChatGPT / Codex のアカウントを
複数追加し、5 時間 / 週間 / 30 日のクォータをダッシュボードで更新します。クォータルーティングでは、新しい
セッションが使用量の最も少ない健全なアカウントを使えます。ラウンドロビンと fill-first はそれぞれの方針に
従います。既存の Codex スレッドは通常、開始したアカウントとの affinity を保つので、長い SSH・tmux・
モバイル接続のセッションが会話の途中でアカウントを乗り換えることはありません。ただしクォータの再評価、
failover、アカウントの除外、affinity の失効、401/403 や 429 からの復帰では再バインドされることがあります。
ふだんは使わず他が尽きたときだけ回したいアカウント（多くは Codex Desktop のログイン）があるなら、
アカウントに選択順を指定してください。

- **ChatGPT アカウントのプール** — スレッド affinity、クォータを見た自動切り替え、クールダウン、
  fail-closed な認証処理。

  > **プロバイダーポリシーに関する注意:** アカウントプールはルーティングと運用の耐障害性のためのもので
  > あり、プロバイダーのレート制限、措置、停止その他のアカウント処分から守るものではありません。
  > OpenCodex は、プロバイダーの制限を回避するために追加のアカウントを使うことや、アカウントの認証情報
  > を人と共有することを推奨しません。各プロバイダーの現行の規約を守る責任は利用者にあります。
  > [Codex Auth とアカウントプールの案内](https://opencodex.me/ja/guides/web-dashboard/)
  > と [OpenAI の現行利用規約](https://openai.com/policies/terms-of-use/)をご覧ください。

## ドキュメント

公開ドキュメント（インストール、プロバイダー、ルーティング、コンボ、サブエージェント、サイドカー、
連携、CLI／設定／管理 API のリファレンス）は [`docs-site/`](../docs-site) からビルドされ、
**[opencodex.me](https://opencodex.me/ja/)** に公開されています。

メンテナー向けの source-of-truth なノートは [`structure/`](../structure) に、コントリビューターの
セットアップは [`CONTRIBUTING.md`](../CONTRIBUTING.md) に、セキュリティ報告は
[`SECURITY.md`](../SECURITY.md) にあります。未公開の脆弱性は公開 issue ではなく
[GitHub の非公開脆弱性報告](https://github.com/lidge-jun/opencodex/security/advisories/new)から
非公開で報告してください。
技術的な窓口はこのフォームだけで、セキュリティ用のメールアドレスはありません。やり取りは非公開の報告の
中で続けてください。公開 issue に置いてよいのは調整のための連絡だけで、脆弱性の詳細は置けません。受領の
連絡はトリアージではなく、初回応答までの期限も約束していません。

## 開発

ソース開発には `PATH` に `bun` CLI が必要です。公開 npm パッケージはインストール済みの `ocx`
コマンド用に Bun ランタイムを同梱し、パッケージのスクリプトもこの同梱依存関係から Bun を解決することがあります。

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
bun install
bun run typecheck
bun run test
```

**[コントリビューション](../CONTRIBUTING.md)**を参照してください。

メンテナーが代わりに取り込んだり作り直したりして入ったものの、コミットに原作者が記されていない
コントリビューターの作業は **[CREDITS.md](../CREDITS.md)** に記録しています。

## コード署名ポリシー (Code signing policy)

Windows 向けバイナリは Authenticode 署名へ移行中です（[#7207](https://github.com/lidge-jun/opencodex/issues/7207)）。移行状況、署名の確認方法、ポリシー全文は [Windows コード署名ガイド](https://opencodex.me/ja/reference/code-signing/) を参照してください。

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- Committers and reviewers: [lidge-jun](https://github.com/lidge-jun)
- Approvers: [lidge-jun](https://github.com/lidge-jun)
- Privacy: opencodex sends one anonymous daily usage summary (a per-day install hash that changes daily, version, release channel, platform, install channel, provider kind, coarse model family, active minutes and request, token and error counts; never prompts, model outputs, keys, accounts, hostnames or paths) to telemetry.opencodex.me, and only after the person installing or operating it has seen the notice in the dashboard or an interactive CLI prompt and has not declined. It can be turned off in that notice, in the Windows installer ("Send anonymous usage statistics", checked by default), in Proxy details, or with ocx telemetry disable, OCX_TELEMETRY=0 or DO_NOT_TRACK=1. Only project-wide aggregates of this anonymous data are public. A separate public leaderboard profile is off unless you connect one yourself (dashboard Home or ocx telemetry profile connect); it shares only a chosen handle, display name and colour and your daily request, token and model-family totals, never your anonymous telemetry ID, and disconnecting deletes it. Everything else goes only to the providers and services you configure. See the [telemetry guide](https://opencodex.me/ja/guides/telemetry/).

## 免責事項

opencodex はコミュニティが維持する独立したプロジェクトであり、**OpenAI、Anthropic をはじめとするどの
プロバイダーとも提携しておらず、承認も受けていません。**

一部のプロバイダー、とくに Anthropic (Claude) は、サードパーティのプロキシ経由で API トラフィックを流すアカウントを停止または制限することがあります。**自己責任でご利用ください (UAYOR)。** プロバイダーを接続する前に、その利用規約でプロキシ経由のアクセスが認められているか確認してください。opencodex のメンテナーは、アップストリームのプロバイダーが取ったアカウント処分について責任を負いません。

## ライセンス

MIT
