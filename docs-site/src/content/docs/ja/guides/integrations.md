---
title: クライアント統合
description: ダッシュボードから opencodex を OpenCode、Pi、OMP、Hermes、OpenClaw、Kimi Code、gjc、DeepSeek Harness、MiniMax Code、ZCode、Prime Agent、Aside、Raycast、omo、Cline CLI、Kilo、Command Code、Factory Droid に接続します。クライアントごとにスイッチがあり、書き込み前には必ずバックアップを取ります。
---

**ルート** タブは、各クライアントの設定ファイルに opencodex のプロバイダーブロックを書き込み、必要に応じて削除します。以下のクライアントは、それぞれのスイッチで管理できます。

Windows で絶対パスが必要なオーバーライドには、ドライブ文字（`C:\Users\me\client`）または UNC 共有（`\\server\share\client`）が必要です。現在のドライブに依存する `\Users\me\client` と `/client/config` は拒否されます。`~` 対応と明記されたセレクターは有効なホームを基準に展開します。Gentle Shell は `~` を展開しません。

| クライアント | 設定ファイル | 形式 | 変更が反映される時点 | 認証情報 |
|---|---|---|---|---|
| OpenCode | `~/.config/opencode/opencode.json` | JSON | 次回の直接起動時 | `OPENCODEX_OPENCODE_API_KEY` |
| Pi | `~/.pi/agent/models.json` | JSON | 新しいセッション | ループバック用プレースホルダー |
| OMP | `~/.omp/agent/models.yml` | YAML | OMP の再起動後 | `opencodex-loopback` プレースホルダー |
| Hermes | `~/.hermes/config.yaml` | YAML | 新しいセッション | `OPENCODEX_HERMES_API_KEY` |
| OpenClaw | `~/.openclaw/openclaw.json` | JSON5 | 稼働中のゲートウェイに直ちに反映 | `OPENCODEX_OPENCLAW_API_KEY` |
| Kimi Code | `~/.kimi-code/config.toml` | TOML | 再起動時または `/reload` 実行時 | ループバック用プレースホルダー |
| gjc | `~/.gjc/agent/models.yml` | YAML | 新しいセッションまたは `/model` を開いたとき | 秘密情報ではないループバック用プレースホルダー |
| DeepSeek Harness Desktop (`dsh`) | `$DSH_HOME/profiles/desktop/cordis.patch.yml`（デフォルトは `~/.dsh/profiles/desktop/cordis.patch.yml`） | YAML | ホットリロード時 | 秘密情報ではないループバック用ベアラープレースホルダー |
| DeepSeek Harness TUI (`dsh-tui`) | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml`（デフォルトは `~/.dsh/profiles/dsh-tui/cordis.patch.yml`） | YAML | ホットリロード時 | 秘密情報ではないループバック用ベアラープレースホルダー |
| MiniMax Code | `~/.minimax/config.yaml` | YAML | 新しいセッションまたはモデル選択画面を開いた後 | ループバック用プレースホルダー |
| Prime Agent | `~/.prime/agent/models.json` | JSON | 新しいセッション | ループバック用プレースホルダー |
| ZCode | `~/.zcode/v2/provider_config.json` (schemaVersion 1); 旧形式のフォールバック: `~/.zcode/v2/config.json` | JSON | 再起動時 | ループバック用プレースホルダー |
| Aside | `~/.aside/u/<account>/models.json` | JSON | Aside を完全に終了して開き直した後 | ループバック用プレースホルダー |
| Raycast | `~/.config/raycast/ai/providers.yaml` | YAML | 保存後すぐ。Raycast がファイルを監視 | なし。ループバックのみ |
| omo | `~/.omo/agent/models.json` | JSON | 新しいセッション | ループバック用プレースホルダー |
| Cline CLI | `~/.cline/data/settings/providers.json` と同階層の `models.json` | JSON のペア | Cline の停止と再起動後 | ループバック用プレースホルダー |
| Kilo | `~/.config/kilo` 内で最初に存在する `kilo.jsonc`、`kilo.json`、`opencode.jsonc`、`opencode.json`、`config.json`（`XDG_CONFIG_HOME` でディレクトリを変更可能。どれもなければ `kilo.jsonc` を作成） | JSONC | 新しいセッション | `OPENCODEX_KILO_API_KEY` |
| Command Code | `~/.commandcode/providers.json` (Windows の既定ホームを使用する場合: `HOME ?? USERPROFILE` が空文字列や空白のみではなく Windows の絶対パスの場合に限り使用し、それ以外は `homedir()`。別途指定されたホームは保持。その配下の `.commandcode\providers.json`) | JSON | Command Code の次回起動時 | なし — キー不要のループバック (`apiKey: false`)。デスクトップアプリは独自のサインインが必要で、opencodex は `auth.json` を書き込みません |
| Factory Droid | `~/.factory/settings.json` (`%USERPROFILE%\.factory\settings.json` Windows の場合) | JSON | ファイル変更を即時反映 | キー不要のループバック |
| [Gemini CLI](/guides/integrations/#gemini-cli) | `~/.gemini/.env` + `settings.json` (`GEMINI_CLI_HOME`) | dotenv + JSON | 次回の起動 | ループバック用プレースホルダー、または既存のキー |

生成されるカタログには、各プロバイダーの選択で有効なモデルのみが含まれます。これはダウンロードと管理対象の統合の両方に適用され、Pi と Aside も対象です。管理画面のモデル一覧にはすべてのモデルが表示されるため、追加のモデルを有効にできます。

Gajae の組み込みプリセットでは、ルーティングの選択を `~/.gjc/agent/config.yml` に保持します。

```yaml
modelProfile:
  proxyProvider: opencodex
  proxyMode: always
```

通常の `gjc` 起動時に適用するには、選択した `modelProfile.default` を維持してください。管理対象の統合が所有するのは `models.yml` 内の `providers.opencodex` だけです。プロバイダーの更新や無効化でプリセットの選択は書き換わりません。出力するモデルの選択を変更した後は、統合を更新してください。

対応する推論負荷の段階を持つ GJC モデルは、`reasoning: true`、`thinking.levels`、`compat.supportsReasoningEffort` を出力し、GJC で負荷を選べるようにします。ネイティブ Codex モデルでは、カタログに段階がなくても標準の段階を出力します。段階が不明なモデルではこれらの項目を省略します。`none` は負荷を送信せず、`ultra` は送信時に `max` に変換されるため、選択肢には含めません。モデルの選択肢を更新するには統合を更新してください。

管理対象の OpenCode 統合は、`provider.opencodex`（opencode V1）と `providers.opencodex`（opencode V2）の 2 つの部分を所有します。両ブロックとも、宣言されたモデルごとの推論負荷の選択肢と既定値を同じ内容で持ちます。レガシーブロックではモデルの options の既定値とバリアントマップで、V2 ブロックではモデルの settings とネイティブなバリアント配列で表現され、両方が書き込まれて同期します。両者は同じプロバイダー ID とモデル ID を指定し、opencode V2 は 1 つのプロバイダー項目に統合します。Apply、Refresh、Disable、Restore は両方に作用し、他のプロバイダー、エージェント、キー割り当て、MCP 項目には触れません。これらのモデル定義は、Kilo のエクスポートや `ocx opencode` ランチャーと同じ実効的な正規モデルメタデータから作られます。明示的なカスタム上書きは常に優先され、空にクリアされた段階はそのまま維持され、段階も既定値も捏造されません。信頼できるコンテキスト上限が携帯され、その横に出力上限が並びます。出力は既知の値（明示的またはカタログメタデータ）が優先され、未知の場合はスキーマ必須のフォールバック値 `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))` が使われ、信頼できるコンテキストがなければ limit ブロック自体が省略されます。機能、負荷の段階、既定値、任意の入力上限は既知の場合にのみ書き込まれます。V2 ブロックのネイティブな capabilities オブジェクトには既知の tools 値が必要なため、ツール対応が不明な場合は一部分だけを書くのではなくオブジェクトごと省略され、レガシー側のモダリティ宣言はそのまま残ります。段階を捏造しない代わりに制御だけを書きます。V2 ブロックは常に明示的なバリアント配列を持ち、宣言がない場合は空になり、省略すると OpenCode が low/medium/high を合成するためです。固定された推論は既知だが調整可能な段階がないモデルには、選択可能な負荷ではなく無効化専用の抑止が書かれます。レガシー OpenCode ブロックも Kilo も、クライアントが本来生成する各段階 ID をすべて無効化します。どちらも選択可能な負荷は追加しません。選択可能なバリアント（モデル自身の段階が `none` を宣言している場合の `none` を含む）は、既知の場合に書き込まれる既定の推論負荷を上書きできます。クライアントが何を選んでも、プロキシの上流向けに固定されたポリシーは引き続き実際のリクエストに適用されます。

**DeepSeek Harness (DSH)**

管理対象の統合には **DSH 0.1.0-rc.6** 以降が必要です。Desktop には `dsh`、TUI には `dsh-tui` を選びます。DSH 0.1.7 以降は各プロファイルの `cordis.patch.yml` から `[id=llm-pi-ai].config.providers.opencodex` をホットリロードします。各プロファイルは個別に有効化、更新できます。

パッチがない場合、Desktop は `$DSH_HOME` 配下の `profiles/desktop/package.json` を確認します。TUI はこのファイル、`profiles/dsh-tui/package.json`、Desktop パッチを確認します。TUI はこの 3 ファイルがすべて存在しない場合のみ旧設定を使います。該当するアプリを一度起動し、それでもパッチがなければ、そのプロファイルに内容が `[]` の `cordis.patch.yml` を作成してください。

Desktop のパッチとマニフェストがない場合、Desktop は `$DSH_HOME/settings.yaml` の `llm-pi-ai.providers.opencodex` を使えます。Desktop と TUI の両方のプロファイルにパッチもマニフェストもない場合に限り、TUI は `$DSH_HOME/settings.yaml` を使います。連携を無効にすると、このファイルに空のマップ `providers: {}` が残ることがあります。共有ブロックを同時に管理できる統合は 1 つだけです。もう一方の統合が同じブロックを対象にすると `conflict` が表示されます。

`settings.yaml` のブロックを管理中にパッチが作成されると、Apply は `superseded_store` を返します。所有元の統合で Disable を実行し、削除に成功した場合のみプロファイルを有効にしてください。`conflict` または `unsafe` が出たら操作を中断し、表示されたファイルを確認してください。DSH がすでにブロックをプロファイルに取り込んでいる場合は、管理を引き継ぐ前にその項目を確認してください。

ブロックを手動で削除すると、ダッシュボードにはオフと表示されても、OpenCodex に所有者の記録が残ることがあります。中断した操作を先に完了してください。所有者が Desktop なら `ocx client off dsh`、TUI なら `ocx client off dsh-tui` を実行し、成功してからもう一方の連携を有効にしてください。記録を解除する場合や中断した変更を完了する場合は、ディレクトリへのリンクも含め、元の `DSH_HOME` パスを使ってください。

Apply と Refresh は管理対象の YAML ブロックだけを編集します。Apply と Refresh は既定のモデルと `deepseek-official` を保持します。Restore はファイル全体を置き換えます。ファイルが変更された場合、Restore は確認を求め、現在のファイルをバックアップしてから置き換えます。スナップショット以降の編集は失われることがあります。どちらの統合もループバック専用で、実際の認証情報は書き込みません。

MiniMax Code は `MINIMAX_DATA_DIR`、次に `MAVIS_DATA_DIR` を参照し、どちらもなければ `~/.minimax` を使います。管理対象ブロックが所有するのは `custom_provider.opencodex` のみです。`defaultModel`、選択済みの MiniMax 認証情報の取得元、ユーザーの MiniMax ログインは変更しません。接続後に MCode で `custom_provider:opencodex/<provider/model>` の項目を選んでください。統合の更新では、モデルごとの信頼できるコンテキストウィンドウと推論負荷の選択肢も更新されます。不明な機能は省略し、MCode のセッションが所有する現在の負荷は維持します。

Prime Agent は `PRIME_AGENT_CODING_AGENT_DIR` を優先し、指定がなければ `~/.prime/agent` を使います。相対値は、プロキシとエージェントが別のファイルを指すおそれがあるため拒否されます。管理対象ブロックが所有するのは `providers.opencodex` だけで、他のプロバイダーや設定済みの `modelOverrides` は維持されます。Prime Agent はセッション開始時に `models.json` を読むため、接続後は新しいセッションを開始してください。

Aside は、ローカルプロファイルも含め、登録済みの各プロファイルに別のモデルカタログを保持します。OpenCodex はローカルを含む全登録プロファイルを一覧表示し、まとめて同期するか、プロファイルごとに管理できます。統合の切り替えでは Aside のアクティブアカウントは変わりません。以前に Aside を接続していれば、全プロファイルがデフォルトで有効になります。個別の除外は後の同期でも維持されます。

Aside 固有の注意点として、稼働中のアプリ自身が `models.json` を書き換えます。適用後は Claude Desktop と同様に、Aside を完全に終了して開き直してください。Aside のブロックはループバック専用で、実際の認証情報は含みません。

管理対象の Raycast 統合は **macOS と Windows** に対応します。Custom Providers は **Raycast Pro** の機能です。無料プランでもファイルは書き込まれますが、Raycast は読み込まないため、`ocx integration client status --client raycast` と **ルート** ページに警告が表示されます。macOS または Windows では Raycast → Settings → AI → **Reveal Providers Config** を一度開き、`ai` フォルダーを作成してください。対応する OS では opencodex がそのフォルダーをインストール検出に使い、存在するまでクライアントを未インストールと報告します。フォルダーがあっても Linux は未対応です。

状態フィールド `aiDirPresent` が示すのは、Raycast のインストール状況や OS の対応状況とは無関係に、`~/.config/raycast/ai` の存在だけです。Raycast がインストール済み、または利用可能である証明にはなりません。CLI は `plan` を別行に表示し、`aiDirPresent` が false の場合は macOS/Windows での設定方法を追加します。`--json` は、入れ子の `raycast` ブロックを含む生の状態を維持します。Raycast は macOS と Windows の両方で `~/.config/raycast/ai/providers.yaml` を読み、`XDG_CONFIG_HOME` は尊重しないため、このパスは移動できません。

管理対象ブロックは、ファイルの `providers` 配列にある `id: opencodex` の要素 1 件です。`name: OpenCodex`、`base_url: http://<host>:<port>/v1`、および各ルーティング済みモデルとその `abilities` を含みます。エクスポーターはクライアント向けの慣例として `tools` と `system_message` を `true` に設定します。`vision` はカタログの入力モダリティに従い、`reasoning_effort` はモデルに負荷の段階がある場合に設定され、推論モデルでは `temperature` が無効になります。ファイル内の他のプロバイダーは維持され、無効化では OpenCodex の要素だけを削除します。Raycast はファイル保存直後に変更を反映し、再起動は不要です。モデルは Raycast の選択画面で **OpenCodex** の下に表示されます。Raycast は任意の `api_keys` に対応しますが、OpenCodex は意図的に省略し、ループバック以外や受け入れ認証が必要な接続先を拒否します。この統合では OpenCodex が要求する受け入れヘッダーを提供できません。

macOS の非公開設定は Pro プランを示す参考情報にすぎません。Windows はこれを読まず、プランを不明として報告します。プラン検出によって書き込みが許可または拒否されることはありません。出力メタデータには信頼できるツール対応フラグがないため、`tools: true` でも全ルーティングモデルのツール対応は証明されません。画像と推論負荷のフラグはカタログのメタデータに従います。負荷の段階がある場合に温度を無効にするのは、慎重な出力動作です。プロバイダー値は維持されますが、YAML の書式やコメントの保持は保証されません。形式は [manual.raycast.com/ai/custom-providers](https://manual.raycast.com/ai/custom-providers) に記載されています。

Raycast の CLI 出力とダッシュボードのダウンロードは、設定済みの認証不要ループバックリスナーを含む、稼働中サーバーの接続先と受け入れポリシーを使います。`ocx ensure` は保存済み設定のスナップショットから Raycast を更新しません。実行中サーバーと異なる可能性があるためです。サーバーの起動と明示的な同期が、引き続きカタログ更新の経路です。

Cursor にはタブがありますが、これらのスイッチには含まれません。通常版 Cursor は自社バックエンドからカスタムエンドポイントを呼ぶため、公開トンネルなしではループバックプロキシに届きません。別の Private Inference 版は Cursor 内で設定します。**Cursor** タブは読み取り専用で、インストール済みの版を検出し、Cursor に貼り付ける Base URL と API Key、Cursor からプロキシへの最後のリクエストを表示します。[Cursor Private Inference](/ja/guides/cursor-private-inference/) を参照してください。

パスは、各クライアントに環境変数の上書きがあればそれに従います。OMP では、明示的な空文字列でも `OMP_PROFILE` が存在すれば `PI_PROFILE` より優先されます。名前付きプロファイルは `PI_CONFIG_DIR` をユーザーのホームからの相対ディレクトリ名として使い、`PI_CODING_AGENT_DIR` を無視します。名前付きプロファイルがなければ `PI_CODING_AGENT_DIR` が優先されます。OMP はプロバイダー単位のヘッダーに対応しますが、この初期統合は意図的にループバック専用です。リモートの `x-opencodex-api-key` 設定は後続作業です。移動された `HERMES_HOME`、`KIMI_CODE_HOME`、`XDG_CONFIG_HOME` のパスも推測せずに尊重します。表には各クライアントのデフォルトを示しています。

ネイティブ OpenAI モデルでは、生成される OMP ブロックがモデル単位の Responses API を選び、画像入力と推論負荷の制御を維持します。ルーティングされたモデルは既存アダプターとの互換性のため、プロバイダーの Chat Completions 方言を維持します。

OpenClaw には複数の指定があり、役割も異なります。`OPENCLAW_CONFIG_PATH` はファイルを選びます。`OPENCLAW_STATE_DIR`、`OPENCLAW_PROFILE`、`OPENCLAW_HOME` は状態ディレクトリを選び、検出もそのディレクトリを参照します。このためプロファイルや移動先のホームもインストール済みとして認識されますが、設定パスの上書きはファイルだけを移します。古い `.clawdbot` 構成も検出します。新しいディレクトリがあれば優先し、古いものだけならそれを使います。

これらは**絶対パス**または `~` で始まるパスでなければなりません。相対パスは解決せず拒否します。各プロセスの起動ディレクトリによって意味が変わり、バックアップにも保存されるパスが翌日に別のファイルを指す可能性があるためです。

opencodex は自身の環境からこれらの値を読みます。ゲートウェイがプロファイルや移動されたホームで動作する場合、opencodex も同じ変数を設定して起動してください。そうしないと別のインストール先を参照します。

## Orca

Windows x64 で npm またはソースから OpenCodex を実行している場合、ルート画面の **Orca** タブまたは Codex の隣の **Orca** カードを開きます。作業を終えて Orca を完全に終了し、プロキシを設定して **Orca を起動** を押します。設定はこのボタンで次に起動するときに適用され、実行中のセッションは維持されます。

このボタンで Orca を起動すると、OpenCodex は付属の Bun を使って `<OPENCODEX_HOME>/orca-launcher/` に専用の実行ファイルを作成します。入れ替え時には約 350 MB の空き容量を確保してください。単体の実行ファイルとして配布される OpenCodex は Codex の設定を共有します。

使用量メニューでローカルのコンピューターを選択してください。リモートを選ぶと、そのコンピューターの使用率が表示されます。

- **オン** の場合、Orca 内の Codex チャットは OpenCodex を経由します。既定アカウントの使用量には、5 時間と週間の各期間について、容量で重み付けした GPT の合算使用率を表示します。最新の合算値がない期間はアカウントの値を使います。合算値に共通のリセット時刻はありません。プラン、リセット用クレジット、制限は元のアカウントに従います。
- **オフ** の場合、通常の Codex のルートがオンでも ChatGPT に直接接続し、既定アカウントの使用率を表示します。

ローカルのスタンドアロンダッシュボード、標準のユーザー別 Orca と npm 版 Codex、既定の ChatGPT プロバイダーが必要です。通常の起動時は Orca が選んだ [Codex ホーム](/ja/guides/codex-integration/) を使います。**Codex と設定を共有** はランチャーを利用できない状態です。Orca のファイル、ショートカット、グローバル設定は変更されません。リモート、WSL、カスタムプロバイダーは対象外です。Orca と判定されたリクエストは使用量とログで確認できます。

## 他の 5 つのサーフェスはスイッチではない

**API Keys** は opencodex 自身の認証情報を管理し、クライアントではありません。**Codex CLI** はプロキシサービス自体が接続します。opencodex の起動で適用され、停止でネイティブのルーティングに戻るため、ファイル単位の切り替えはありません。**Claude** は独自の有効化フラグと Desktop の Save/Apply 手順を維持し、**Grok Build** はモデルの選択後に適用する境界を維持します。これらはこの機能以前からある動作で、変わりません。**Cursor** は何も書き込みません。タブには検出結果、ゲートウェイの値、最後に観測したリクエストが表示され、残りは Cursor Private Inference 内で行います。

## ロールバック

成功するすべての書き込みでは、*先に*ファイルのスナップショットを取るため、元の状態を復元できます。

- ファイルが書き込み後の内容と一致していれば、最新の操作に **Undo** が表示されます。
- 古い操作、または操作後にファイルが変わった場合は **Restore this point…** が表示されます。変更をまたいで復元する場合は、新しい編集を置き換える前に再確認し、その編集もバックアップするため復元自体も取り消せます。
- クライアントごとにバックアップを 10 件保持します。それを超えると最古のスナップショットファイルが削除され、履歴行には **Backup expired** と表示されます。

Disable は opencodex が自身のものとして記録した項目だけを削除します。書き込み後にファイルが変更された場合の動作は、管理対象項目が無傷かどうかとファイル形式によって異なります。厳密な JSON 設定（Pi など）では、管理対象ブロックの*隣*に MCP サーバーや独自プロバイダーを追加すると **Update needed** と表示されます。更新時はそれらの項目を維持しながらマージしますが、書式は正規化されることがあります。例外は JSON が正確に書き直せない値です。`1e999` のような非有限数、書き直しで丸められる数（非常に大きな整数やゼロに潰れるほど小さい数）、`-0`、同一オブジェクト内で重複するキー、1000 階層を超える入れ子はスイッチをロックし、値が黙って変更・欠落するのを防ぎます。**OpenCode、OpenClaw、OMP、DSH、Hermes、Kimi Code、Gemini CLI** は別の理由で隣接する編集の影響を受けません。各書き込み処理が管理対象プロバイダーの範囲だけをバイト単位で変更し、ファイルの残りを書き直さないためです。コメントを含められる残りの形式（gjc、MiniMax Code、Raycast。ソース保持のない一般的な YAML）、あるいは管理対象項目自体が編集された場合は、どの編集を残したいか推測せず、スイッチをロックして Disable を拒否します。

Gemini CLI は例外です。接続中に 3 つの設定のいずれかを変更しても、スイッチをオフにできます。変更した設定は残り、opencodex のほかの項目だけが削除されます。`gemini -m <provider>/<model>` で起動してください。独自の `.env` があるプロジェクトや、Gemini CLI が信頼していないフォルダーでは、この接続は使われません。設定方法と制限は[英語版の Gemini CLI の説明](/guides/integrations/#gemini-cli)を参照してください。

ロックされても操作不能ではありません。競合したクライアントには、概要カードとクライアントページの両方で、スイッチの横に **Replace** が表示されます。管理対象設定が置かれている内容を opencodex のブロックで置き換える操作で、先に確認を求めます。ダイアログにはファイル名、失われる内容、元に戻すためのスナップショットが示されます。スイッチ自体はロックされたままです。どの編集を維持するか判断できるのは利用者だけだからです。それ以外の制約は緩めません。解析できないファイルや、構造を安全に判断できないファイルは引き続き拒否されます。

Hermes のセッション識別設定には例外があります。管理対象の設定に `session_affinity_header: session-id` だけを追加した場合、**Apply** で取り込めます。他の管理対象フィールドの変更は引き続き競合になります。適用するまでバックグラウンドのモデル一覧更新も保留されます。この設定は provider 内の全モデルに適用され、対応する Hermes バージョンが必要です。キャッシュヒット率は保証されません。[英語のアップグレード説明](/guides/integrations/#hermes-session-affinity)を参照してください。

<a id="interrupted-changes"></a>

## 中断された変更

クライアントの設定を変更している途中で opencodex が強制終了された場合や電源が切れた場合、その変更の記録が opencodex 設定ディレクトリの `integrations` フォルダに残ります。次の `ocx start`、同じクライアントへの次の変更、または `ocx uninstall` が、この記録を使って変更を完了するか取り消します。その間にファイルへ加えた編集は保持されます。

この変更を処理できない場合、`ocx uninstall` は opencodex 設定ディレクトリを削除する前に停止します。クライアントのファイルにあるブロックが opencodex のものだと示す唯一の証拠が、その記録かもしれないためです。この時点で、サービスとプロキシはすでに停止、削除されている場合があります。メッセージにはクライアントと理由が表示され、必要な場合は記録ファイルも表示されます。

| メッセージの理由 | 対処 |
| --- | --- |
| クライアントのディレクトリがない (**is missing**) | ドライブを接続し直すかディレクトリを元に戻し、`ocx uninstall` をもう一度実行します。クライアントを完全に削除し、ディレクトリが戻ることがない場合に限り、メッセージに示された記録を削除してから再実行します。その後ディレクトリが戻った場合、opencodex のブロックは手動で削除する必要があります。 |
| 新しいバージョンが書き込んだ (**a newer opencodex version wrote it**) | そのバージョン以降をインストールし、それで `ocx uninstall` を実行します。古いバージョンには変更の内容が分からないため、記録は削除しないでください。 |
| 現在の設定が指すファイルではない (**is not a file this configuration names**) | 変更時に使った変数 (`CLINE_DIR` や `OPENCODE_CONFIG` など) を再度設定するか、ディレクトリを書き込み可能にしてから、`ocx uninstall` をもう一度実行します。 |
| `integration_mutation_busy` | 別のプロセスがクライアントを変更しています。終わるのを待ってから `ocx uninstall` をもう一度実行します。 |

記録にはクライアント設定のコピーが含まれ、認証情報が入っている場合があるため、共有しないでください。壊れた記録は、名前の末尾に `.corrupt` が付いて同じ場所に残り、処理を止めることはありません。Cline は例外です。変更が 2 つのファイルにまたがるため、記録が壊れている場合や、中断後にどちらかのファイルを編集した場合は、アンインストールが停止します。Cline を終了してからメッセージの指示に従ってください。

## 変更内容を確認して確定する

Apply、Replace、Disable、Restore はプレビューから始まります。ダイアログには、変更対象の管理設定が、範囲を限定した変更パスと値の追加・更新・削除の区別とともに表示されます。確定前に内容を確認してください。

計画に変更がない場合、管理対象のクライアント文書は要求した状態にすでになっています。選択された Aside プロファイルでは、文書に変更がなくても、確定によって同期の設定が保存される場合があります。

確認後にファイルが変更されると、古い計画として書き込みが拒否されます。ダイアログは更新された計画に置き換えて再確認を求め、自動再試行はしません。プレビューがモデルカタログ未読み込みを報告した場合、ダイアログは開いたままで **カタログを読み込んで再試行** を表示します。統合一覧を読み直してから計画を再度取得します。

Aside も選択したプロファイル 1 件ずつ同じプレビューと確認の手順を使います。**Sync all profiles** は別の一括操作であり、1 つの統合プレビューには結び付きません。1 つの計画は 1 プロファイルのファイルだけを表すため、競合している Aside の概要カードには **プロファイルを選択** が表示され、ブロックの置き換えはそのプロファイルのページで行います。

## 実際に起こること

**通常、書式は保持されません。** 適用時には設定を解析して書き戻すため、JSON は再整形されることがあります。OpenCode、OpenClaw、OMP、DSH、Hermes、Kimi Code、Gemini CLI は例外です。OpenCode、OpenClaw、Gemini CLI では opencodex が管理する項目だけが変わり、コメントとキーの順序は残ります。YAML の書き込み処理は管理対象の範囲だけを変更します。OMP と Hermes では `providers.opencodex`、DSH では選択したプロファイルのパッチ内の `[id=llm-pi-ai].config.providers.opencodex` または従来の `settings.yaml` 内の `llm-pi-ai.providers.opencodex` が対象です。無関係なプロバイダーのコメントと書式はバイト単位で保持します。 その正確な範囲を安全に識別できなければ、操作を拒否します。Kimi Code の書き込み処理は `config.toml` 内の自身の `[providers.opencodex]` と `[models."opencodex/…"]` テーブルだけを置き換え、コメントと `[[hooks]]` テーブルを保持します。これらのテーブルが別の形で書かれている場合は拒否します。他のクライアントで以前のファイル内容が必要な場合は Restore を使ってください。スナップショットはバイト単位のコピーです。ただし GitHub Copilot Desktop App は例外で、Undo が復元するのは管理対象のプロバイダーとモデルの行だけです。データベース全体を復旧できるようにするには、SQLite のバックアップを別に作成してください。

**値を忠実に書き直せない場合も、スイッチは拒否します。** 通常使う値の種類は往復処理に対応していますが、たとえば利用可能なパーサーが正確に読み直せない `inf` や `nan` を使う TOML ファイルでは、変更された値を書いて成功とみなさず、適用を停止して理由を示します。ファイル名が表示され、ディスク上の内容は変わりません。手動編集は引き続き可能で、自動書き換えだけが拒否されます。

TOML の日付と時刻も、管理対象の書き換えでは拒否されます。マージ処理で型付きの値が引用符付き文字列に変わるためです。配列やインラインテーブルの値も対象です。引用符付きの日付文字列は利用できます。引用符のない日付は設定を手動で編集して保持してください。

**Pi、Kimi Code、gjc、MiniMax Code、Prime Agent、Aside、Raycast、omo、管理対象の DSH 統合はループバックバインドでのみ動作します。** 最初の 4 クライアントには、ループバック以外のバインドに必要な `x-opencodex-api-key` ヘッダー用の設定項目がありません。DSH には一般的なヘッダーマップがありますが、rc.6 の文書では専用の受け入れヘッダーが対応する統合契約として定義されていません。そのため管理対象の書き込み処理は推測せずに拒否します。Prime Agent のプロバイダーブロックはヘッダーを受け付けますが、リモートの認証情報設定は初期統合から先送りしています。SSH トンネル、またはヘッダーを追加するローカル転送経由でループバックアクセスを提供してください。

**生成される OMP 統合も意図的にループバック専用です。** OMP はプロバイダー単位のヘッダーに対応しますが、この初期統合はリモートの `x-opencodex-api-key` 認証情報を出力しません。リモート OMP の手動設定は、現時点では管理対象の統合の範囲外です。

**Kimi Code は環境変数への参照を保持できません。** そのため設定にはキーではなく `opencodex-loopback` プレースホルダーが入ります。どのクライアント設定にも実際の認証情報は書き込みません。

**`ocx opencode` ではランチャーのプロバイダーブロックが優先されます。** このランチャーは `OPENCODE_CONFIG_CONTENT` を通じて `provider.opencodex` と `providers.opencodex` を注入し、ディスク上の同じ項目より優先します。他の opencode 設定は通常どおり適用されます。これらのブロックはエクスポートと同じ実効的な正規モデルメタデータから構築されるため、ランチャーと管理対象の統合は同じモデル、上限、推論の選択肢を記述します。このスイッチが重要になるのは `opencode` を直接起動する場合です。

## ターミナルから操作する

同じ操作は GUI を使わずに実行できます。

```bash
ocx integration client status
ocx integration client enable --client hermes
ocx integration client disable --client hermes
ocx integration client history --client hermes
ocx integration client restore --op <opId> [--confirm-drift]
```

`--overwrite-conflict` は **Replace** に相当するターミナル用の指定です。

```bash
ocx integration client enable --client zcode --overwrite-conflict
```

`--confirm-drift` と同様に、この指定は暗黙に適用されません。指定しなければ競合は拒否されます。対象は `enable` のみです。競合した状態で*無効化*を強制すると、自分たちが書いていないブロックを削除する可能性があるため、その組み合わせは拒否されます。

MiniMax Code では、プロバイダーを一度接続し、検証付きラッパーで起動します。

```bash
ocx integration client enable --client mcode
ocx mcode
```

接続後、`ocx sync` と `POST /api/sync` は、所有する MCode、Pi、Aside、Raycast、omo、OpenCode、Kilo のカタログを現在のモデル選択、コンテキストウィンドウ、推論負荷の段階で更新します。プロキシ起動時には所有する Raycast カタログを更新します。モデルの表示設定、プロバイダーの選択、プリセットの変更でも、接続済みの Pi、Aside、Raycast、omo、OpenCode、Kilo カタログが更新されます。存在しないブロック、他者が編集したブロック、安全でないブロック、および手動で削除した以前の所有ブロックには触れません。

有効な Aside プロファイルは、通常の「所有済みのみ更新」の例外です。アカウントディレクトリが存在し、まだ所有ブロックがなく、その場所が空であれば、同期時に最初のブロックを作れます。以前の Aside 接続があれば、登録済みの全プロファイルでこの動作がデフォルトで有効になります。同期は存在しないアカウントディレクトリを作らず、手動のブロックも置き換えません。拒否または重複する更新は、クライアントごとに別々に報告されます。更新されたファイルを読み込むには、新しい Pi、OpenCode、Kilo セッションを開始するか、Aside を完全に終了して開き直してください。Aside の更新には[対応する稼働中のプロキシ](#aside-プロファイルの管理)が必要です。

Models に **“Model selection saved”** とクライアント更新の警告が一緒に表示された場合、モデルの選択自体はすでに保存されていますが、1 件以上のクライアントファイルを更新できていません。警告には該当するクライアントと、必要に応じて Aside プロファイル、拒否理由が示されます。新しいセッションを始める前に **ルート** で対象を確認してください。報告された問題を解消して `ocx sync` を再試行します。重複する操作は先に完了させてください。警告にバックアップパスがある、または復旧が未完了と表示される場合は、再試行前にその状態を調べてください。モデル選択の保存成功だけでは、クライアントファイルの復旧は確認できません。

別製品の MiniMax プラットフォーム CLI（`mmx`）は、ファイル切り替え式の統合ではありません。そのテキストコマンドは MiniMax の Anthropic 互換エンドポイントを使うため、OpenCodex は認証情報を分離したループバック専用ランチャーを提供します。

```bash
ocx mmx text chat --model anthropic/claude-opus-5 --message "Hello"
ocx mmx text repl --model openai/gpt-5.6-sol
```

プロキシされるのは `mmx text chat` と `mmx text repl` だけです。MiniMax 固有の image、video、speech、music、vision、search、quota、auth、config、file、update コマンドには通常の `mmx` を実行してください。ラッパーは秘密情報ではないループバック用プレースホルダーだけを含む一時設定を使います。`~/.mmx` の OAuth や API キーの認証情報は読み込まず、`--api-key`、`--base-url`、`--region` による上書きも拒否します。手順と制限の詳細は [MiniMax クライアント](/ja/guides/minimax/) を参照してください。

`--confirm-drift` は暗黙に適用されません。復元対象の操作後にファイルが変わっていれば、コマンドは拒否して通知します。新しい編集を置き換えるかどうかは利用者が決めるためです。

各クライアントの設定形式は、それぞれのプロジェクトを参照して検証しました。確認内容と時期は `devlog/_fin/260802_client_toggle_api/002_client_toggle_matrix.md` の調査メモを参照してください。

## Aside プロファイルの管理

Aside プロファイルの操作と `ocx sync` による Aside 更新には、Aside プロファイル API に対応する稼働中の ocx プロキシが必要です。CLI だけを更新しても、稼働中のプロキシは更新されません。プロキシが利用できない、または古い場合、Aside の操作は完了できず、CLI がローカルの Aside プロファイルファイルに直接書き込むこともありません。

プロキシが使う ocx を更新し、プロキシを再起動してください。停止中なら起動します。その後 `ocx sync` またはプロファイルコマンドを再試行します。プロファイルファイルの更新が成功したら、Aside を完全に終了して開き直し、新しいカタログを読み込ませてください。

```bash
ocx integration client status --client aside --json
ocx integration client enable --client aside
ocx integration client disable --client aside --profile 1
ocx integration client history --client aside --profile 1
ocx integration client restore --client aside --profile 1 --op <opId>
```

プロファイル番号は status コマンドが表示するアカウント ID です。Aside の切り替えで `--profile` を省略すると、登録済みの全プロファイルに希望する状態が適用されます。プロファイル単位の変更では、他のプロファイルはそのままです。希望する同期設定はファイル変更前に保存され、実際の状態と拒否はプロファイルごとに報告されます。一括操作が部分的に成功しても、全件成功とはみなされず、CLI はゼロ以外で終了します。Undo は選択したプロファイルのファイルに加えて同期の意図も復元するため、後の同期で取り消しが黙って覆ることはありません。

[プロファイル API](/reference/management-api/#aside-profile-controls) は、一括操作が成功した場合 HTTP 200、いずれかのプロファイルが拒否した場合 `ok: false` を伴う HTTP 207 を返します。`results` の各項目を確認してください。他が失敗しても、成功したプロファイルはロールバックされません。希望する設定は保存されたままなので、全体が失敗したと決めつけず、対象の問題を解消して再試行してください。設定の保存自体に失敗した場合、プロファイルファイルは変更されません。

各プロファイルの所有権と履歴は別々です。既存のユーザー編集、安全でないパス、リンクされたカタログは拒否されます。明示的な上書きと変更確認のコントロールは引き続き使えます。変更後のモデルファイルを読み込むには、Aside を完全に終了して開き直してください。

## ZCode 3.14 以降

上記のパスは既定値です。既定のホームにある `~/.zcode/v2/setting.json` に絶対パスの `dataBaseDir` を指定すると、保存先は `<dataBaseDir>/.zcode/v2/provider_config.json` に移ります。`ZCODE_DATA_DIR` は `.zcode` ルートそのものを指定して設定値より優先され、`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` はプロバイダーファイルのパスで優先されます。不正な設定、読み取れない設定、相対パスでは新しい適用と更新を拒否します。既存の所有権と復元記録は保持されます。[パスと復元規則の原文](https://opencodex.me/guides/integrations/#zcode-314-and-later)を参照してください。

ZCode 3.14 はカスタムプロバイダーの保存先を `~/.zcode/v2/provider_config.json` に移しました。`~/.zcode/v2/config.json` からは、新しいファイルがない場合に一度だけ行われるインポートでしか参照されません。ZCode は初回起動時に新しいファイルを作るため、一度でも起動した環境ではインポートは済んでおり、`config.json` に書いても反映されません。

opencodex は可能な場合、`provider_config.json` に直接書き込みます。統合を有効にすると `opencodex` プロバイダーの規則が追加され、カタログ更新でその内容が更新され、無効化では opencodex が書いた内容だけを削除します。ファイル内のその他の規則は維持されます。他のプロバイダーが opencodex と同じモデル ID に対して保持する規則も対象です。opencodex が書いていない `opencodex` ID の規則は、引き継ぐ対象ではなく競合です。ZCode 内で解決するか、明示的な上書きを使ってください。

プロバイダーストアが読めない、またはファイルではない場合も書き込みを拒否します。旧式のインポートを許す「ストアなし」とは扱いません。

さらに 2 つの場合は書き込みを拒否します。ZCode が保存先を移す前に opencodex が適用したブロックは、統合を `config.json` に保持します。まずそこで無効にしてから、新しい保存先へ書くために再度有効にしてください。また、`provider_config.json` の `schemaVersion` が opencodex の確認済みの値と異なる場合は、マージせず報告します。このファイルには ZCode の全プロバイダーが入っており、未確認の形式を押し付けると、黙って反映されない問題が黙ったデータ損失に変わるためです。統合が書き込まない場合、status は ZCode が読むファイルを示します。

後者の場合は ZCode 自身の設定画面でプロバイダーを追加します。ベース URL は `http://127.0.0.1:10100/v1`（バインドに合わせてポートを変更）、キーは空でない任意の値、モデル ID は `ocx export --client zcode` の出力を使います。インポートを再実行するために `provider_config.json` を削除する方法には対応していません。ZCode がそこに保持するすべてのプロバイダーが失われます。

## Cline CLI

この統合の対象は、ネイティブスキーマに `version: 1` を持つ現在の Cline CLI/共有 SDK のプロバイダーストアです。旧式の VS Code 拡張機能の `globalState` やシークレットストアは、この統合では移行も検出もしません。先に Cline を一度実行して設定ディレクトリを初期化してください。

**統合の有効化、同期、無効化、復元の前に Cline を停止してください。** OpenCodex は `providers.json` と同階層の `models.json` の両方に `providers.opencodex` を書き込みます。前者には秘密情報ではないループバック用プレースホルダーを使う OpenAI Responses 接続、後者には利用可能なコンテキストと画像メタデータを含む、絞り込まれたルーティングモデルカタログが入ります。既存のプロバイダー項目とデフォルトのプロバイダー選択は変わりません。

```bash
ocx integration client list --json
ocx integration client enable --client cline
ocx integration client history --client cline
ocx integration client restore --op <operation-id>
```

有効化後は Cline を再起動して OpenCodex を選ぶか、`cline --provider opencodex --model <provider/model>` で起動します。外部カタログの変更は Cline の再起動時に読み込まれます。Cline は無人のカタログ更新の対象外です。ルーティングモデルの選択を変えた後は、Cline を停止し、`ocx sync` または統合の再有効化で更新してください。選択中のモデルが引き続きルーティング対象なら維持され、出力カタログから削除されると選択は解除されます。

`CLINE_PROVIDER_SETTINGS_PATH` は主要ファイルを上書きします。それ以外では `CLINE_DATA_DIR` がデータディレクトリ、次に `CLINE_DIR` がルートを選び、最後に `~/.cline` が使われます。モデルファイルは常に、選択したプロバイダーファイルの横の `models.json` です。上書きパスは絶対パスか `~` で始まる必要があります。コマンドごとの Cline の `--config` パスを使う場合は、OpenCodex 起動時の `CLINE_PROVIDER_SETTINGS_PATH` に合わせてください。両ファイルを区別する必要があるため、主要ファイル名が `models.json` の場合は拒否されます。

各ファイルの置き換えはアトミックですが、両方を同時に置き換えるファイルシステム操作はありません。1 件のジャーナル操作が元の両ファイルのスナップショットを取り、書き込みや記録処理の失敗時は両方を補償します。中断した操作は非公開の復旧記録を残します。status は未完了の復旧を「復旧中」として報告します。**再試行** または次の明示的な変更は、どちらのファイルにも所有権にも無関係な編集がない場合だけ復旧します。復旧が拒否されたら、操作が報告したファイルと復旧パスを保持し、競合を解消してから再試行してください。

Undo は、もともと存在しなかったファイルも含め、**元の両方のバイト列**を復元します。操作後の編集には、既存の明示的な `--confirm-drift` が必要で、編集済みのペアも先にバックアップされます。すでに使われている OpenCodex 項目には、既存の `--overwrite-conflict` による同意が必要です。Disable は 2 つの管理対象項目を削除しますが、以前の他者の項目は復元しません。その場合は Undo を使ってください。スナップショットの保持件数と期限は他の統合と同じ規則です。

ダウンロードされる `cline-config-bundle.json` には、`providers.json` 用の `settings` と `models.json` 用の `catalog` という 2 つのネイティブ文書要素が含まれます。それ自体は Cline の設定ファイルではありません。ジャーナル付きのマージとロールバックには統合コマンドを使ってください。生成された統合はリモートの受け入れ認証に対応せず、認証不要のループバックアクセスが必要です。

## omo (Pi ベース) の Responses 方言

管理対象の Pi ベース omo ブロックは、既定で Chat 方言 (`api: "openai-completions"`) を使います。Chat はツール呼び出しをまたいで前のステップの推論を落とすため、長い omo のツールループで影響が出ます。有効化とすべての更新で Responses 方言を書き込むには、opencodex の設定ファイルにだけ設定できる次のキーを追加します。

```json
{ "omoClientExport": { "api": "openai-responses" } }
```

編集した設定を読み込むためにプロキシを再起動し (サービスとしてインストールした場合は `ocx service restart`、それ以外は `ocx stop` の後に `ocx start`)、ダッシュボードの **ルート → omo** から omo 統合を更新してください。更新だけでは実行中のプロキシの設定を使い、設定ファイルは読み直しません。この設定は omo にだけ適用され、Pi、Gentle Shell などほかの Pi 形式のクライアントは `openai-completions` のままです。Chat に戻すには、キーを削除して同じ手順で再起動し、**ルート → omo** を更新します。不明な値は無視されます。opencodex が所有するのは引き続き `~/.omo/agent/models.json` の `providers.opencodex` だけで、ほかのプロバイダーはそのまま残ります。

## omo (Codex / LazyCodex) のロール別推論負荷

LazyCodex が検出されると、omo タブの **omo (Codex / LazyCodex)** セクションで、`$CODEX_HOME/agents/*.toml` にある各ロールのモデルと推論負荷を選んで **保存** できます。モデルが固定されていないロールの行では推論負荷だけを保存でき、そのロールは引き続きモデルを継承します。opencodex はそのロールファイルのルートにある `model` と `model_reasoning_effort` のキーだけを更新し、存在しない固定値はファイルの先頭付近に追加します。ロールの指示、ほかのコメントやキーはそのまま残ります。モデルだけを変えて保存すると `effort` を送らないため、両方のファイルの推論負荷は変わりません。段階を選ぶとロールファイルの `model_reasoning_effort` を追加または置き換え、LazyCodex がその段階に対応していれば `~/.omo/omo.jsonc` の `[codex].agents.<role>.reasoning` にも書き込みます（`ultra` はロールファイルにだけ残り、以前の `reasoning` は削除されます）。コマンドラインでは `ocx agent roles set <role> <model> --effort <level>` で同じ操作ができます。

推論負荷が固定されたロールも含め、すべての行に **推論エフォートを継承** があります。固定済みの推論負荷をこれに変えて保存すると `"effort": null` を送り、ロールファイルのルートの `model_reasoning_effort` 行とその行末コメント、omo.jsonc の `[codex].agents.<role>.reasoning` を削除します。モデルの固定は残ります。以後 Codex は、独自の値を持たないほかのロールと同じ方法で推論負荷を決めます（明示的な spawn 値、`[agents]` の既定値、または親セッション）。モデル固有の既定値に固定されるわけではありません。削除できるのは既存の 1 行の文字列値だけで、複数行または文字列以外の値は 409 `unsupported_model_value` で拒否され、両方のファイルは変更されません。

`PUT /api/codex-agent-roles/{role}` で `model` を省略すると、ロールファイルの `model` の固定と omo.jsonc の `model` はそのまま残ります。そのため、固定のないロールはモデルを継承したまま、推論負荷だけが変わるか解除されます。ダッシュボードはそのような行に推論負荷だけのリクエストを送り、omo.jsonc にそのロールの項目がなければ、LazyCodex が対応する推論負荷の段階を保存する場合に限り、`reasoning` だけを持つ項目を作ります。保存でモデルの固定が消えることはないため、`null` のモデルは 400 `invalid_model` で拒否されます。`model` も `effort` もないリクエストは、ロールファイルや omo.jsonc を読む前に 400 `empty_update` で拒否されます。`ocx agent roles set` は常にモデルを受け取ります。

`~/.omo/omo.jsonc` が存在しない場合は作成しません。保存時はファイル内のその値だけを書き換えるため、コメント、キーの順序、書式はそのまま残ります。形式が正しくない場合、変更するキーが重複している場合、削除するキーの名前と値の間にコメントがある場合は、ファイルを変更せずその旨を表示します。その場合は項目を手動で編集してください。ミラーをスキップしても、ロールファイルの保存は取り消されません。ロールファイルの保存に成功して omo.jsonc の書き込みに失敗した場合、その行のボタンが **omo.jsonc を再試行** に変わり、**推論エフォートを継承** による解除（`null`）を含めて同じ推論負荷の選択を再送します。再試行が成功するまでは、そのロールで推論負荷を変えずに行う次の **保存** や **自動割り当て** の **適用** も、保留中の選択を一緒に送ります。推論負荷を明示的に選ぶと、その値が優先されます。

**自動割り当て** は、必要な能力と推論負荷を評価したロールのうち、選んだモデルの推論負荷の段階リストが空でないすべてのロールに推論負荷を提案します。**適用**、**すべて適用**、または `ocx agent roles suggest --apply` は、そのロールの `model_reasoning_effort` を追加または置き換えます。推論負荷は選んだモデル自身の段階から、最も低い段階、既定の段階、既定より 1 つ上の段階、最も高い段階のいずれかになります。段階リストが空なら推論負荷を提案せず（`proposedEffort: null`）、適用時は `effort` を送らないため既存の固定値はそのまま残ります。`null` の提案が固定値を消すことはありません。

CLI の `ocx agent roles suggest --apply` は、1 つの履歴バッチで最大 **50 件の変更対象ロール**を適用します。設定が既に一致するロール、評価されていないロール、割当先のないロールは数えません。50 件を超える場合は、ロールの更新を一件も送信せず終了コード 5 で拒否します。`--apply` なしでプレビューし、個別の変更には `ocx agent roles set <role> <model> [--effort <level>]` を使ってください。途中で失敗した場合の確認済み・未確認の更新と再試行の注意点は、[CLI の適用と復旧の契約](/reference/cli/agents/)を参照してください。

## Kilo

Kilo CLI、VS Code、JetBrains は同じグローバル設定を共有します。この統合は `~/.config/kilo` 内の `kilo.jsonc`、`kilo.json`、`opencode.jsonc`、`opencode.json`、`config.json` のうち最初に存在するファイルに `provider.opencodex` を書き込みます。`XDG_CONFIG_HOME` でこのディレクトリを変更できます。候補がなければ `kilo.jsonc` を作成します。プロジェクト設定には書き込みません。

Kilo はこれらのグローバルファイルをすべてマージします。別の候補も `provider.opencodex` を定義する場合、状態に競合ファイルが表示され、適用と置換は拒否されます。有効化する前に、そのファイルから `provider.opencodex` を削除してください。所有済みファイルの無効化は競合があっても実行できます。読み取れない候補や安全に扱えない候補も書き込みを妨げます。

管理対象は OpenCode V1 形式の `provider.opencodex`（`npm`、`options`、`models`）だけです。OpenCode V2 の `providers` は出力しません。代わりに、モデルごとの推論負荷の選択肢は、プロバイダーブロック内のバリアントマップとして、OpenCode エクスポートと同じ実効的な正規メタデータから書き込まれます。`$schema`、`model`、`enabled_providers`、MCP などのキーはユーザーが管理します。適用後、Kilo で `opencodex/<provider/model>` を選択してください。

ループバックでは `options.apiKey` に `{env:OPENCODEX_KILO_API_KEY}` を使います。ループバック以外へのバインドでは認証を `options.headers["x-opencodex-api-key"]` に移し、実際のキーは保存しません。適用時はグローバルファイル全体を整形済み JSON として書き直すため、他のキーのコメントと末尾カンマは保持されません。Kilo は自動カタログ更新の対象です。`ocx sync`、`POST /api/sync`、および表示設定・プロバイダー・プリセットの変更は、他のクライアントと同じ所有ブロックのみを対象にする安全な規則で所有済みの Kilo ブロックを更新し、新しい Kilo セッションが更新後のファイルを読み込みます。

```bash
ocx integration client enable --client kilo
ocx export --client kilo --out ./kilo.jsonc
```

## GitHub Copilot アプリ

ダッシュボードのスイッチ、または `ocx integration client enable --client github-copilot-app` で、デスクトップアプリが OpenCodex のローカル Responses エンドポイントを使うように設定します。セットアップ、カタログの更新、セッションとの関連付けの保護については [GitHub Copilot Desktop App ガイド](/guides/github-copilot-app/) を参照してください。これは、Copilot サブスクリプションを OpenCodex のバックエンドとして使う上流の `github-copilot` プロバイダーとは別のものです。

## Factory Droid

Factory Droid は `~/.factory/settings.json`（Windows では `%USERPROFILE%\.factory\settings.json`）を使用します。`ocx integration client enable --client droid` で明示的に有効化し、`/model` でカスタムモデルを選択します。管理対象の行はキーを使わず、ループバックでのみ動作します。無効化すると管理対象の行が削除され、Undo で保存済みのバイト列が復元されます。従来の `config.json` に OpenCodex の行がある場合や、`settings.local.json` が `customModels` を上書きする場合は、有効化する前に競合を解消してください。[Factory BYOK のドキュメント](https://docs.factory.ai/model-independence/byok)も参照してください。

## Hermes / Command Code: model names

Hermes and Command Code support `--model-names alias|routed` (API: `modelNames`).
The default is `routed`, independent of `preferModelAliasIds`. A connection
stores its mode; later Apply without the option preserves it. Alias mode uses
only provider-qualified aliases that the router proves equivalent; missing,
unsafe or colliding aliases fall back to routed keys. Combos keep their keys.
Removed/renamed aliases migrate on the next successful managed refresh, with
foreign-edit refusal. Named Hermes profiles need explicit Apply.

`ocx export --client hermes --model-names alias --json` previews a current
already loaded catalog without writing client files or managed state; a cold or
stale catalog returns unavailable. Explicit `--out` writes an export artifact.
See the [English integration guide](/guides/integrations/#opt-in-alias-model-names)
for the canonical workflow.
