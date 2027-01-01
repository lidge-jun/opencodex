---
title: Claude Code の使い方
description: Claude Code でルーティングされたすべてのモデルを使います。opencodex は同じポートで Anthropic Messages API とゲートウェイモデル検索を提供します。
---

opencodex は `/v1/responses` と共に `POST /v1/messages`(`count_tokens` も)を提供します。そのため Claude
Code から OAuth ログイン、アカウントプール、キーフェイルオーバー、サイドカーを含むすべてのルーティングプロバイダーを別途の
認証作業なしで使えます。

Messages API 経由の Devin ルート（SWE-2 を含む）では、テキストとツール呼び出しの送信を
上流のターンが完了するまで待ち、遅れて届く推論署名を回答より先に送ります。これにより Claude Code の
最終結果が空になるのを防ぎます。生成中も推論と keepalive による進行通知は送信されます。
バッファはリクエストの 32 MiB の変換上限を共有し、キャンセルすると生成処理も停止します。
この出力順序の修正は、生成された一部のシステムテキストを Cognition が拒否する別の問題を解決するものではありません。
システム指示と安全上の制約は保持されます。

## CLIと外部ランチャーのティア既定値

Claude CodeタブでOpus、Sonnet、Haiku、Fableの既定モデルを選択し、**保存**してください。
`claudeCode.tierModels`は新しい`ocx claude`起動に渡されます。現在の主モデル、推論強度、
Desktopのモデル系列割り当ては変更しません。

`claude`を直接起動するアプリには`ocx`の環境変数が渡されません。保存後、**Claude設定をプレビュー**で
`ANTHROPIC_DEFAULT_*_MODEL`の変更を確認し、**Claude設定に適用**を選びます。対象はブラウザーのPCではなく
OpenCodexホストのClaudeユーザー設定です。反映には新しいClaudeプロセスが必要です。既存セッションは再起動せず、
ルーティングや認証も設定しないため、直接起動するアプリのOpenCodex接続は事前に設定してください。

明示的に選んだティアのみ適用します。**未指定**は既存のClaude設定を維持し、ネイティブモデルには戻しません。
ファイルがない場合は作成できますが、既存の空ファイルや壊れたJSONは拒否します。プレビュー後の変更には再プレビューが必要です。

適用は実際のファイルをClaude設定ディレクトリ内の非公開`model-default-backups/apply-*/settings.json`へ一時移動し、
内容を検証してから、対象が空いている場合のみ新設定を公開します。競合や復元時も他の書き込みを上書きしません。
ファイルが一時的に存在しないため、適用中は設定の編集やClaude起動を避けてください。同一ボリュームの移動と
ハードリンクが必要で、失敗時に上書きへ切り替えません。中断や自動復元失敗後はバックアップと新しい編集を照合してください。
WindowsとLinuxは別々に検証が必要です。実際の提供モデルはリクエストログで確認します。Sonnetを使う外部分類器にも有用です。

## クイックスタート

```bash
ocx claude
```

`ocx claude` はプロキシが実行中か確認した後、環境を接続して Claude Code を実行します。

| 変数 | 値 |
 --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | プロキシに API キーが必要なときのみ設定します。それ以外は設定せず、claude.ai ログイン(サブスクリプション + コネクター)を維持します |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1` (デフォルトの `/model` ピッカーのモデル検索) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 自動コンテキスト圧縮のしきい値(デフォルト `829800`)。自動コンテキストがオンのときのみ注入します |
| `ANTHROPIC_MODEL` | `claudeCode.model` (任意) |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel` (任意、従来の `ANTHROPIC_SMALL_FAST_MODEL` もサポート) |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`。ローカルでサブスクリプションを使って起動し、`nativePassthrough` が有効でコンテキストの計算モードが 1M（既定）の場合、自動マーキングの対象となる未設定スロットにはネイティブモデルが入ります。Claude Code 2.1.354 以降では `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]`、それより古い場合やバージョンが不明な場合は `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]` です。Fable には Claude Code 2.1.290 以降で `claude-fable-5-2[1m]`、それより古い場合やバージョンが不明な場合は `claude-fable-5-1[1m]` が入ります。`claudeCode.contextAccounting` を `200k` に設定すると、`[1m]` は自動付与されず、未設定スロットは空のままです。 ダッシュボードの手動設定用コマンドは、Fable スロットが設定されている場合にのみ Fable をエクスポートします。未設定の場合、コマンドを貼り付けたシェルの Claude Code がモデルを選びます。 |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | OpenCodex がルーティングエイリアスを設定した Tier スロットの `/model` ラベル（例: `ocx-claude-native--gpt-6.1-sol` → `gpt-6.1-sol (native)`）。launchd のシステム環境とシェルフックにも同じ組で書き込みます。モデル ID はエイリアスのままです。自分で設定したスロットやラベルは変更しません |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | `alwaysEnableEffort` がオンなら `1` (条件付き) |
| `ENABLE_TOOL_SEARCH` | `claudeCode.toolSearch` が設定されている場合 (条件付き、既定では注入せず Claude Code 自身の既定値に従う) |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | `maxContextTokens` が設定された場合の従来コンテキスト上書き値 (条件付き) |
直接 export した変数が常に優先します。追加引数はそのまま渡されます: `ocx claude -p "hello"`。

### Claude ルーティングが無効なときのネイティブフォールバック

以前は Claude ルーティングが無効だと `ocx claude` はエラーで終了していました。現在は代わりに
ネイティブの `claude` バイナリを起動するため、ルーティングを切ったままでもこのコマンドを使えます。

| ルーティングが無効な場所 | 動作 |
| --- | --- |
| 設定の `claudeCode.enabled: false` | ルーティングが無効である旨の通知とともにネイティブ起動 |
| 実行中のプロキシが `GET /api/claude-code` で `enabled: false` を返す | ネイティブ起動 + 有効化後にサービスを再起動する案内 |
| `claudeCode.enabled` が無い、または `true` | 従来どおりプロキシ経由でルーティング |

明示的な `false` のみがフォールバックの条件なので、このフィールドを持たない古いプロキシは
ルーティングのままです。プロキシが無いことも条件ではありません — ルーティングが有効なら
`ocx claude` はこれまでどおりプロキシを起動します。

ネイティブセッションがプロキシの状態を引き継いではならないため、フォールバックは OpenCodex の
所有だと**証明できる**値だけを削除します。`ANTHROPIC_BASE_URL` はこのプロキシ自身のループバック
アドレスと設定済みポートを指し、かつ対になる admission トークンがプロキシの発行したものである場合
のみ削除します。加えて `CLAUDE_CODE_*` の検出・自動コンテキスト用スイッチと、プロキシ経由でしか
解決しないモデルスロット(ルーティング用エイリアスと `provider/model` 形式)も削除します。それ以外
はあなたの値なので保持されます — 無関係な `http://localhost:8080` ゲートウェイと自分の
`sk-ant-` 資格情報はどちらも残ります。

保存された `/model` ピッカーの既定値がプロキシ専用モデルの場合、`claudeCode.model` がネイティブ
で使えるならそれにフォールバックし、使えなければ `--model <Anthropic モデル>` を渡すよう警告します。
明示的な `--model` 引数が常に優先します。

## システム環境統合(macOS)

`claudeCode.systemEnv` を `true` に設定すると(デフォルト: **オフ`)`ocx start` が `launchctl setenv` を
使い `ANTHROPIC_BASE_URL` と関連 Claude Code 環境変数をシステム全体に注入します。そのため新規
ターミナルのウィンドウとタブでは `ocx claude` ラッパーなしでも通常の `claude` コマンドがプロキシを経由します。すでに開いている
シェルには適用されないので開き直す必要があります。

`ocx stop` とプロキシ終了は**注入されたキーを解除します**。以前の値を復元せず、opencodex が
注入したキーのみ削除します。プロキシは `~/.opencodex/claude-env.sh` も書き出し、`ocx start` はこのファイルを
自動で読み込む `.zshrc` source hook を、実行可能な Claude Code CLI が `PATH` にある場合にのみインストールします。
Claude Code が存在しない場合、またはシステム環境連携が無効な場合、起動処理と `ocx ensure` は OpenCodex が追加した
hook を削除します。Claude Desktop は独立した profile を使用し、shell hook のインストールを引き起こしません。

Opus と Sonnet のスロットが未設定の場合、共有の値はプロキシが検出した Claude Code のバージョンに従います。新しいシェルの `claude` が 2.1.354 より古い場合、`claude-env.sh` はそのシェルの値を `claude-opus-5-5[1m]` と `claude-sonnet-5-5[1m]` に切り替えます。バージョンは、ファイルを読み込む時点の `PATH` に基づき、Claude Code を起動せずにインストール済みのファイルから読み取ります。バージョンを判別できない場合は、共有の値がそのまま残ります。環境変数を `launchctl` からのみ受け取るアプリは、常に共有の値を使います。そのようなアプリが古い Claude Code を実行する場合は、OpenCodex で両方のスロットを設定してください。シェルでエクスポートした値や、opencodex がそのキーを注入する前に `launchctl` で設定した値は引き続き優先されるため、先に変更または削除してください。

各スロットは個別に処理されます。`claude-env.sh` が切り替えるのは、OpenCodex で未設定で、値が自動設定の値と完全に一致するスロットだけです。自分でエクスポートした値は、自動設定の値と同一でない限り維持されます。

設定で `claudeCode.systemEnv: false` に指定するか GUI トグルでオフにできます。この機能は macOS
専用で、他のプラットフォームでは `ocx claude` を使ってください。

## ネイティブ Claude パススルー(サブスクリプション直接接続)

認証上書きがない場合、Claude Code は claude.ai OAuth ログインを維持したままプロキシに送られます。エイリアスや
モデルマップが占有していない実際の `claude*`/`anthropic*` モデルリクエストはユーザー認証情報と共に
`api.anthropic.com` に**そのまま**転送されます。ベータ、thinking シグネチャ、プロンプトキャッシュ、請求 ID はすべて
ネイティブ状態で維持され、同じセッションでピッカーエイリアスを使ってルーティングモデルも引き続き使えます。

**ヘッダー処理:** hop-by-hop ヘッダーと `host`、`content-length`、`accept-encoding`、
`x-opencodex-api-key`、`origin` は常に転送前に削除します。非ループバック bind のネイティブ
パススルーでは、有効なプロキシ認証情報を `x-opencodex-api-key` でも要求し、
`Authorization` と `x-api-key` は Anthropic 専用になります。いずれかの provider ヘッダーに
プロキシ admission secret があれば削除し、もう一方の実際の provider 認証情報は維持します。
カンマで結合された曖昧な認証ヘッダーは転送しません。

次の条件を**すべて**満たすとパススルーが動作します。`nativePassthrough` が `false` でなく、
モデル名が `claude` または `anthropic` で始まり、bearer トークンまたは `x-api-key` が `sk-ant-` で
始まり、エイリアス/モデルマップ解決結果が変更されていない同じモデルであり、非ループバック bind
では専用プロキシ admission ヘッダーも有効であること。そのため `ocx claude` を
使うとき "claude.ai connectors are disabled" 警告ももう表示されません。

このユーザー認証情報を使うパススルーで変更するのはツール呼び出し ID だけです。Anthropic が拒否する `tool_use.id` や `tool_result.tool_use_id`(`a-zA-Z0-9_-` 以外の文字を含むもの、または 64 文字を超えるもの。セッション中にルーティングモデルが作った ID など)は、呼び出しと結果の対応を保ったまま適合する ID に書き換えます。適合する ID はそのまま送り、空の ID にはローカルで 400 を返します。

プロキシが保存済み OAuth 認証情報を使う管理対象のネイティブリクエストでは、宣言されたカスタムツール名も遅延参照とインライン追加・削除で揃えます。引数、スキーマ、キャッシュマーカーは保持します。システムメッセージ内のインライン変更には `inline-tools-2026-09-15` を指定してください。対応する型付きブロックがある場合、ファーストパーティ宛てのビルダーはこのヘッダーを保持します。

`claudeCode.nativePassthrough: false`、`ocx claude config set --native-passthrough off`、または
ダッシュボードの Providers → Anthropic Claude → Accounts にある Claude アカウントプールの下の
**Claude ネイティブパススルー** トグルでオフにでき、
`claudeCode.anthropicBaseUrl` で別のアドレスを指定できます。Claude のモデル選択画面と Claude Desktop の受信時エイリアスは、`modelMap` より先に解決されます。
エイリアスではないモデル ID をキーにした `modelMap` エントリは、パススルーのオン・オフにかかわらず、
指定された別のプロバイダーのモデルへリクエストを送ります。パススルーをオフにすると、マッピングのない
Claude のモデル ID はルーターに渡されます。ルーターはまずルーティングポリシーのエイリアスを確認し、次にコンボのエイリアスを確認します。
どちらにも一致しない場合は、その ID を `defaultModel` にした有効なプロバイダー、
有効な `anthropic` または `anthropic-*` プロバイダー、その ID をモデル一覧に含むプロバイダー、
プロバイダー側のモデルエイリアス、最後に既定のプロバイダーの順に確認します。
ルートが Anthropic OAuth プロバイダーの場合は OpenCodex に保存した Anthropic アカウントが処理し、2 つ目の
アカウントを保存していれば 429 時のフェイルオーバーが加わります。能動的な
Claude OAuth アカウントプールは `anthropicAccountPool.enabled` を有効にすると適用されます。
ルーティングは次のリクエストから切り替わります。実行中の Claude Code セッションは、モデルスロットと
コンテキストウィンドウを合わせるために再起動してください。

## Claude Desktop のモード: ゲートウェイ（デフォルト）と 1P

ダッシュボードの **ルート → Claude Desktop → 接続モード**、または
`ocx claude desktop apply --first-party|--gateway` で排他的なモードを選びます。

### ゲートウェイ（デフォルト）

新規インストールではゲートウェイプロファイルが適用され、Chat タブを含むアプリ全体が
OpenCodex を使います。claude.ai 専用の機能は利用できません。従来の `--static`、`--hybrid`、
`--discovery-only` もゲートウェイを選びます。

### 1P（オプトイン）

:::caution[アカウントのリスク]
1P モードでは Claude サブスクリプションの通信がローカルのインターセプトプロキシを通ります。
Anthropic がこれを利用規約違反とみなし、アカウントを停止する可能性があります。デフォルトは
ゲートウェイです。このリスクを受け入れる場合にのみ 1P を選んでください。
:::

Desktop の 1P は Code タブとそのサブエージェントを OpenCodex に接続します。単独の Claude Code CLI には別の 1P スイッチがあります。両者は同じ `settings.json` のプロキシと CA 設定を読むため、一方だけオンでももう一方はローカルプロキシを通ります。その場合 TLS はローカルで終端しますが、Messages 要求は変更せず Anthropic に中継します。

モードは `claudeCode.desktopMode` に保存されます。明示的に、またはこの更新以前に 1P を
適用した環境は 1P を維持し、既存のゲートウェイも維持します。明示設定がない場合は、
OpenCodex 所有の選択済みゲートウェイ行、保存済みのゲートウェイ指紋、所有する
`settings.json` の 1P 設定の順に判定し、証拠がなければゲートウェイです。CLI の 1P だけのために書かれた環境変数は、Desktop が 1P モードである証拠にはなりません。
カタログ同期やモデル一覧の更新が 1P 環境にゲートウェイプロファイルを書くことはありません。
`claudeCode.intercept.enabled: false` なら既存の 1P 環境での適用は
`intercept_disabled` で拒否され、新規環境はゲートウェイを適用します。外部の企業プロキシ
設定は上書きしません。モード変更後は Desktop を完全に終了して開き直してください。

### Claude Code CLI の 1P

ルート → Claude で CLI の 1P をオンにするか、`ocx claude config set --first-party on` を実行します。オフには `off` を使います。プロキシの停止、CA の準備失敗、設定の読み取り失敗、他プログラムが所有するキーがある場合、オンへの切り替えは拒否されます。オフはプロキシが使えなくても保存できます。Desktop の 1P だけがオンのとき、ターミナルから完全に直接接続するにはシェルで `NO_PROXY='*'` を設定してください。上記のアカウントリスクは CLI にも適用されます。 1P がオンの間、OpenCodex は `~/.claude/settings.json` の `NO_PROXY` に `127.0.0.1`、`localhost`、`::1`、`0.0.0.0` も追加し、ローカルの MCP サーバー（`*.localhost` 名を含む）がプロキシを経由しないようにします。その他の `127.x` アドレスは自分で追加してください。既存の `NO_PROXY` には不足分だけを追記し、オフにすると、OpenCodex が元の値を記録でき、その後変更していなければ元の値に戻します。それ以外の場合は、追加した項目を含む現在の値をそのまま残します。
Claude のルーティングを無効にしても管理対象の設定環境変数は残ります。リスナーが動いている間はすべての Messages 要求を変更せず中継しますが、停止後は OpenCodex を起動するか Desktop/CLI の 1P をオフにするまで通常の `claude` は接続できません。`ocx claude` は管理対象の設定があり、外部の HTTPS プロキシを継承していない場合だけ `NO_PROXY=*` を設定します。外部プロキシは保持し、設定側の傍受が続くため 1P をオフにするか設定を解除するよう警告します。
画面では設定を読めない unknown、opencodex のトークン付き URL と管理外 CA が組み合わさった foreign、Claude ルーティングがオフでも動作中のリスナーが要求をそのまま中継する disabled を区別します。foreign は HTTPS_PROXY / NODE_EXTRA_CA_CERTS を手動で直し、disabled は再起動前に 1P をオフにして設定を消してください。リスナーがなければ stopped、管理対象 CA でもポートやトークンが違えば broken です。1P がオンでもインターセプトを提供できなければ、stopped と broken は routingOff を表示します。Claude ルーティングまたはインターセプトがオフか、この端末が別の opencodex ハブのクライアントであるため、この端末で再度有効にするか 1P をオフにして設定を削除するよう案内します。インターセプトを提供できる設定の場合だけ、stopped は opencodex の起動、broken は `ocx ensure` または再起動を案内します。CLI だけオンでプロキシ設定がなければ未適用、片方だけオンで正常なら共有中継、両方オフでも設定が残れば残留設定を表示します。
unknown は設定がまだ opencodex のプロキシを指すか判断できない状態です。外部 CA とトークンなしの 127.0.0.1 プロキシがある場合は local と表示します。所有者を確認できないため、使っていなければ ~/.claude/settings.json から HTTPS_PROXY を削除してください。disabled は設定と動作中のリスナーが一致する場合だけで、ポートやトークンが違えばルーティングがオフでも broken です。

### Picker モード: 1P の Code タブで opencodex モデルを表示する

Picker モードは 1P モードの一部です。macOS、Windows、Linux で 1P を選ぶとデフォルトで有効になりますが、
`claudeCode.intercept.picker: false` を設定した場合は無効です。1P の Desktop の Code タブにある
モデルピッカーを書き換え、利用できる opencodex モデルを名前付きで表示します。初回の有効化時は、
macOS がログインキーチェーン内、Windows が現在のユーザーのルートストアでローカル証明書認証局を信頼するよう求めることがあります。この認証局の
制約は `claude.ai` とそのサブドメインに限られます。エクスポート可能な署名用 ID は OS の資格情報ストアで
保護され、通常の再起動でも同じ証明書と鍵を再利用します。OpenCodex の設定ディレクトリには Picker の
署名鍵を平文で保存しません。制約付き CA の完全な検証と OS の信頼確認は引き続き必要です(Windows では正確なフィンガープリントと検証済みリーフで確認します)。
承認済みの同じ ID と利用可能な資格情報ストアがあれば、再起動で macOS の証明書の信頼設定を追加・削除しません。
起動時の復元や状態確認は信頼をインストールしません。信頼が未設定、取り消し済み、不明の場合は保留となり、
`ocx claude desktop picker on` または `ocx claude desktop picker trust` を明示的に実行して信頼を付与します(Windows では確認が表示されることがあります)。

旧 ID からの一度限りの移行では、以前の信頼を削除するために同意が必要になる場合があります。
削除が完了するまでは Picker は利用できず、適用済みプロファイルは復号しない中継を使います。
キーチェーンのロック解除やアプリの資格情報へのアクセス許可は macOS 独自の動作で、再起動や更新時にも
表示される場合があります。Windows では `on` や `trust` の明示的な実行時にルート追加の確認が表示されることがあります。
Linux で Picker を明示的に有効にすると、`certutil` がユーザーの NSS データベースに制約付き Picker CA を信頼済みとして登録します。

Picker モードが有効な間、Claude Desktop のネットワークは OpenCodex を経由します。OpenCodex が停止
すると、Picker モードをオフにするか Desktop を完全に再起動するまで Desktop はオフラインになります。
状態は `ocx claude desktop picker status`、信頼操作は `ocx claude desktop picker trust` で確認・実行できます。
`ocx claude desktop picker off` またはダッシュボードの **ルート → Claude Desktop** の切り替えでオフにできます。
Picker プロファイルを選択した後は、Claude Desktop を完全に終了して開き直してください。

Picker モードは 1P の一部なので、[1P のアカウントリスク](#1pオプトイン)も同じように適用されます。

上流サーバーの最初の応答前に、60 秒間転送が進まない Picker アップロードは終了します。タイムアウトしたアップロードに成功応答は返しません。HTTP/2 では対象のストリームだけをリセットします。上流のバックプレッシャーで転送が一時停止している間は、このタイマーも停止します。アップロード完了時または上流の最初の応答時にタイマーを解除します。このアイドル監視はアップロード全体の所要時間に追加の上限を設けません。既存のランタイムやプロトコルの制限は引き続き適用されます。応答ストリームはこのタイマーの対象外です。

### Code タブで opencodex モデルを使う（1P バインディング）

1P モードでは、Code タブのモデルピッカーは claude.ai が提供します。各行（Opus 5.5、Sonnet 5、
Haiku 4.5、**More models** 以下の旧モデル）はアカウントから来るもので、ローカル設定で
opencodex の行を追加することはできません。OpenCodex に届くのは、リクエストごとのピッカーの
Anthropic モデル ID なので、代わりにピッカーの行を opencodex のルートにバインドします。

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

ダッシュボードの **ルート → Claude Desktop → Code タブのモデルバインディング** からも同じ操作ができます。
こうすると Code タブで **Sonnet 4.6** を選んだとき `xai/grok-4.7` が応答します。ピッカーには
Anthropic の名前がそのまま表示され、Claude Code のシステムプロンプトもモデルにその Claude モデルだと
伝えるため、普段使わない行（**More models** の項目が候補）を選ぶのがおすすめです。バインディングは
次のリクエストから有効になり、Desktop の再起動は不要です。

- ルートは Desktop のルート表記を使います: `provider/model`、ネイティブ OpenAI プールは
  `native/<slug>`。ダッシュボードで利用可能と表示されているルートのみ指定できます。
- 日付付きのピッカー ID（`claude-haiku-4-5-20251001`）は日付なしのバインディング
  （`claude-haiku-4-5`）にマッチし、`[1m]` とファストモードの選択も同じバインディングに従います。
- バインディングは `claudeCode.intercept.modelMap` に保存され、ローカルのインターセプトプロキシを
  通る Claude Code トラフィック（1P モードの Desktop Code タブとターミナルの `claude` CLI）にのみ
  適用されます。`ocx claude` セッションと公開 `/v1/messages` エンドポイントはこれを無視します。
  グローバルな `claudeCode.modelMap` は引き続き全体に適用され、同じ ID ではバインディングが優先します。
- 有効なバインディングは `ocx claude desktop status --json` の `firstParty.modelBindings` で確認できます。

## リモートハブに接続した Claude Desktop

接続中のマシンで `ocx claude desktop apply` または `ocx claude desktop` を実行すると、
ハブの Desktop スナップショットを取得し、ハブの origin と発行済みモデル ID をそのまま
ローカル Desktop 設定に書き込みます。ローカルの別名は生成しません。static/hybrid は
モデル一覧もコピーし、discovery-only は一覧を埋め込まずハブの origin を使います。

プロファイル、ファミリー、デフォルトはハブ側で管理します。ハブで変更してからクライアントで
再適用し、Desktop でモデルを選び直してください。以前クライアントだけで作成した別名も
再適用・再選択が必要です。`show`、ローカル編集、import/export はローカル設定だけを扱います。
接続中の `ocx claude desktop import <path> --apply` は未対応で、保存前に拒否します。
`--apply` なしの import はローカル操作のままです。

取得には既存の接続のデータ用認証情報を使い、管理者トークンもプロファイルのアップロードも
不要です。古いハブが未対応の場合、不正な応答や空の Desktop 一覧の場合は適用に失敗します。
ローカル一覧やループバック URL への代替は行いません。ハブを更新・設定して再適用してください。

この別名変更では、[#3719](https://github.com/lidge-jun/opencodex/issues/3719) の `thinking` / `redacted_thinking` 再送とプロンプトキャッシュの
別件は修正しません。プロキシの接続認証だけではネイティブ Anthropic パススルーは有効に
なりませんが、変換された Anthropic ルートでもキャッシュは利用できます。再送の保持と
キャッシュヒットの比較は別の作業です。

### キーのローテーション、復旧、切断

キーのローテーションと復旧では、ローカル接続の認証情報とともに接続管理下の Desktop
プロファイルのキーも更新します。キー移行のための手動再適用は不要です。モデル ID、
ファミリー、デフォルト、現在のプロファイル選択は維持し、管理プロファイルの再選択や無効な
統合の再有効化は行いません。CLI JSON の `rotation: "committed"` は新しいキーが有効に
なったことを示します。`rotation: "rolled_back"` は以前のキーを保持または復元したことを
示し、新しいキーの確定や以前のキーの失効を意味しません。不確実・未完了の復旧は成功として
報告しません。

最初の接続中の適用で、復元対象の元の管理設定と選択を保存します。再適用やキー更新で
この最初の記録を置き換えません。`ocx disconnect` は接続が管理する設定を復元し、ユーザーが
追加したフィールドや他のプロファイルを保持します。管理プロファイルがまだ選択されている
場合だけ元の選択に戻し、その後選んだ別の有効なプロファイルは変更しません。新規プロファイルに
ユーザー設定が追加されていれば削除せず、読み込み可能な標準モードで残します。
`--keep-catalog` が保持するのはカタログであり、Desktop の接続キーではありません。

元の設定記録がない旧管理プロファイルも、現在のハブと認識済みの接続キーへの所属が明確なら
移行できます。apply、ローテーション・復旧、直接の disconnect で処理でき、新しいフラグや
事前の再適用は不要です。元の設定が未記録のため切断時に標準モードを使うという警告を表示します。
接続所有のゲートウェイ設定だけを除去し、ユーザーフィールドと別の有効な選択は保持します。
この結果は元の復元ではなく標準モードへのフォールバックとして報告します。

管理設定の競合、不明な認証情報、破損した復元記録は上書きせず報告します。中断した処理は
同じ接続について再開でき、新しい接続を消したり復元前に完了と報告したりしません。
切断前に保留中のキー復旧を完了し、切断を再試行するときは同じカタログ保持設定を使ってください。

適用、ローテーション・復旧、復元後は Claude Desktop を完全に終了して開き直してください。
ディスク上の更新では実行中のアプリが保持するキーは変わらず、自動終了・再起動もしません。
ローカルの切断はハブのキーや外部コピーを自動失効・削除しません。必要ならハブで別途失効させてください。

## /model ピッカー("From gateway")

Claude Code 2.1.129 以降は `GET /v1/models?limit=1000` でゲートウェイモデルを探し、デフォルトの `/model`
ピッカーに表示します。`description` のない行は "From gateway" と表示されます。opencodex は Claude Code CLI
向けの各行に `description`（`Routed by OpenCodex to <provider>/<model>`、ネイティブ行は `Routed by OpenCodex to native <model>`、Fast 行は末尾に ` · Fast`、1M 行は元の説明のまま）を送り、Claude Code 2.1.257 以降は
その内容を代わりに表示します。Claude Code 2.1.278 のピッカーは `claude` または `anthropic` を含む ID を受け付けます。`claude-` で始まる未知の ID は compact を無効にしない限り 200k として計算されるため、opencodex はルーティングモデルを `claude` を含みつつ `claude-` で始まらない安定した可逆エイリアスとして公開します。

| 画面 | 形式 | 例 |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>` (plain) または `ocx-claude2-…` (escaped) | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>` (3 桁の base36 プロファイルスロット) | `claude-fable-5-p01q` |

プロキシはリクエストごとに系列を選びます。`?ids=cli` または `?ids=desktop` が優先し、指定しないと
`claude-code/*` user-agent には読みやすい CLI 形式を、他のクライアントには Desktop コードを
提供します。両系列は継続してデコードできるため、どちらの形式でも `settings.json` に保存したモデルは
引き続き動作します。古い設定の `claude-ocx-<provider>--<model>` / `claude-ocx2-<provider>--<model>` も
引き続き解決されますが、保存済みの旧 ID はルーティングされても Claude Code 側では 200k として計算されます。
保存済みの `claude-ocx-` は `ocx-claude-` に、エスケープ付きの `claude-ocx2-` は `ocx-claude2-` に一度選び直すと、
カタログの有効なコンテキストウィンドウと compact が両方とも適用されます。

Claude Desktop のフッターピッカーで実行中の 3P 会話のモデルが切り替わらない場合は、
`/model <id>` を試せますが、影響を受ける Desktop ビルドではこの回避策も失敗することがあります。
[Issue #3782](https://github.com/lidge-jun/opencodex/issues/3782) では、Windows 上の
Claude Desktop 1.46388.4 で、フッターピッカーと `/model` のどちらで変更しても、会話が最初の
モデルを使い続けると報告されています。この報告だけでは、クライアントやルーティングのどの
コンポーネントがこの動作の原因なのかは確定できません。

OpenCodex の Claude Desktop プロファイルで希望するデフォルトモデルを選択し、プロファイルを
再適用して、新しい会話を開始することも試せます。これはトラブルシューティングの手順であり、
解決を保証するものではありません。OpenCodex はピッカーの状態を参照できず、各リクエストに
含まれるモデル ID をルーティングします。クライアントが何を送信しているかは
**Logs → requestedModel** で確認してください。

**エイリアス構文ルール:** provider には `/` や `--` を含められず `native` と同じでもいけません。
`/` も `~` も含まない plain な model ID は v1 接頭辞 `ocx-claude-…` のままです。`/` または `~` を含む
model ID は v2 接頭辞 `ocx-claude2-…` で発行し、エスケープします(`/` → `~s`、`~` → `~t`)。例:
`openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`。
v1 エイリアスはリテラルにデコードします(歴史的に model ID に含まれていた 2 文字列 `~s` / `~t` も保持)。
v2 エイリアスはエスケープを展開します。読みやすい形式で表現できないルートはハッシュエイリアスに
置き換えます。モデル ID には `--` を含め**られます**(解析時は最初の `--` だけを基準に分割します)。
`--` を含むネイティブスラッグはハッシュ形式に置き換えます。

**モデル解決順序:** `[1m]` 標識の削除 → 読みやすいエイリアスのデコード → Desktop ハッシュエイリアスのデコード →
`modelMap` の完全一致 → 日付を削除した値との一致(`-20250514` 削除) → パススルー順です。

解決できない日付形式の Desktop ID は、モデル検出に含まれていない実際のネイティブモデル
かもしれません。判断材料が足りず ID を解決できない場合、Messages と count-tokens は固定エラー
`desktop_model_mapping_unavailable`と HTTP 503 を返します。これはモデルが無効だという判定ではありません。
不明な旧ハッシュ別名は引き続き HTTP 400 で拒否します。どちらも日付を除去したり別ルートへ
フォールバックしたりしません。既知の ID、登録済みマッピング、正確な `modelMap` 一致、
認識済みの実ネイティブ ID の処理は変わりません。モデル検出を更新するか接続先ハブの
プロファイルを再適用してから試してください。再試行だけで解決する保証はありません。

各項目には `gemini-3-pro (gemini)` のような表示名と公式 `ModelInfo` 形式の完全なモデル能力
(推論負荷段階、thinking 型)が含まれます。実際の Anthropic モデルは両画面で正式 ID を維持します。

### コンテキスト変種 `[1m]` 標識

これらの判定にはカタログの有効なウィンドウを使い、[カスタムプロバイダー向けの推定値](/ja/reference/configuration/providers/#カスタムプロバイダーのコンテキスト)が含まれる場合があります。推定値は中継サービスの実際の容量を保証しません。

カタログの有効なコンテキストウィンドウが 1M、またはデフォルトの圧縮しきい値（829,800）以上のモデルには `…[1m]` ピッカー行がもう一つできます。
この基準は固定で、圧縮値を変えても下がりません。Anthropic 経路の Claude モデルは実際に 1M である必要があります。自動コンテキストをオフにすると
1M のモデルだけが対象です。実際のウィンドウを超えると `prompt is too long` エラーが返り、Claude Code が自動で圧縮します。この行を選ぶと Claude Code が
全体 1M コンテキストを計算します。プロキシはエイリアス解決とルーティング前に大文字小文字を区別せず `[1m]`
接尾辞を削除します。

## 自動コンテキスト(200k 制限なしで大型コンテキストモデルを使用)

Claude Code は未知モデルのコンテキストを 200k トークンとして計算します。デフォルトでオンの**自動
コンテキスト**がこの問題を解決します。

1. 起動時の環境スロットには、カタログの有効なコンテキストウィンドウが 200k より大きく、設定した自動圧縮しきい値以上のとき
   `[1m]` 標識が付きます。ディスカバリーと Desktop のピッカー行はこのしきい値に従わず、固定の 829,800 トークン下限
   （Anthropic 経路の Claude モデルは実際の 1M）を使います。
2. `CLAUDE_CODE_AUTO_COMPACT_WINDOW`(デフォルト `829800`、範囲 `100000`–`1000000`)を注入し、該当
   地点で会話を自動要約します。プロキシ経由の `ocx claude` では、カタログにより小さいウィンドウが
   ある場合に `--settings` でモデル別のしきい値を設定できます。引数がランチャーの上限を超えると、
   環境変数が使われます。

生成された JSON は Claude Code のコマンドライン設定として適用されます。優先順位はローカル、プロジェクト、ユーザーの設定ファイルより上で、管理設定より下です。`--settings <file>` または `--autocompact` を指定すると、JSON の生成をスキップします。ランチャーは明示された `--settings` の引数をそのまま渡し、ファイルの処理は Claude Code に任せます。

いずれかのオプションで JSON の生成をスキップしても、自動コンテキストが設定した `CLAUDE_CODE_AUTO_COMPACT_WINDOW` はそのまま引き継がれます。この変数を明示的にエクスポートした場合も、JSON は生成されず、その値が引き継がれます。Claude Code では、この変数の有効な値が `--autocompact` や保存済みの圧縮設定より優先されます。ファイルの圧縮設定を使うには、`claudeCode.autoContext` を `false` にして自動注入を止め、エクスポート済みの `CLAUDE_CODE_AUTO_COMPACT_WINDOW` を解除し、`--settings <file>` を指定します。[Claude Code の自動圧縮設定の優先順位](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window)を参照してください。

オプションの値や `--` より後の引数も含め、いずれかの引数が Remote Control のコマンドまたは別名（`remote-control`、`rc`、`bridge`、`remote`、`sync`）と完全に一致する場合、ランチャーは生成した設定を適用せず、元の引数と起動環境をそのまま渡します。

設定状態は 3 つです。

- **なし / `true`:** 使用(デフォルト)
- **`false`:** 使用不可。標識も付かず圧縮ウィンドウも注入しません
- **従来の `maxContextTokens` 設定:** 自動コンテキストを自動でオフにします

**ルート → Claude** で圧縮値を調整できます。**警告:** モデルの実際のコンテキストウィンドウより大きく上げると
要約を開始する前にチャットエラーが発生します。

Messages のエラー応答の正規化では、プロバイダーの文章やトークン数ではなく固定文を使います。認識したコンテキスト超過は `prompt is too long: The request exceeds the model's context window.` として返します。最初のフィールドが error イベントのストリームブロックは 1 MiB まで保持し、超過時は圧縮を促さない固定エラーにします。対象範囲と二つの例外は[英語ガイド](/guides/claude-code/#auto-context-big-context-models-without-the-200k-ceiling)を参照してください。

1M 未満のネイティブ Anthropic モデルには自動で標識を付けません。自分で export した圧縮値は起動スロットの標識に優先し、プロキシは**ユーザーが指定した**値を基準にどのモデルに安全に標識を付けるか決定します。ディスカバリー行はその export を無視し、固定の下限を保ちます。
直接編集した設定値が不正な場合は 829,800 に戻ります。

### コンテキスト計算方式（既定は 1M、200k はオプトイン）

`claudeCode.contextAccounting` は opencodex が既定で選ぶ値を決めます。未設定（`1m`、既定）では、
長いコンテキストのモデルが起動環境スロット、Desktop ピッカー、Desktop 3P（`prefer1m`）、生成されたサブエージェントで 1M として扱われます。
`200k` にすると `[1m]` 標識を自動では付けず、`CLAUDE_CODE_AUTO_COMPACT_WINDOW` も注入せず、Desktop 3P は `supports1m` を残して
`prefer1m` だけを外します。自分で `[1m]` を付けた選択は引き続き使えます（生成されたサブエージェントと強制サブエージェントは、モデルのウィンドウが支えられない標識を引き続き外します）。
ディスカバリーにはカタログのウィンドウが 1M 以上のモデルの `· 1M` 行が引き続き表示されます。`200k` は自動コンテキストより優先され、自分で export した圧縮値があっても自動標識は
再び有効になりません。その export 値自体は opencodex が変更しません。

```bash
ocx claude config set --context-accounting 200k
```

### 実モデル環境

`effectiveModelEnv` は `ocx claude` / システム環境 / シェルファイルが注入するスロット 6 つを計算します。
`ANTHROPIC_MODEL`、4 つの `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`、従来
`ANTHROPIC_SMALL_FAST_MODEL` です。実際の Haiku 値は `tierModels.haiku ?? smallFastModel` で、
両 Haiku 変数に入ります。

`ocx claude` をサブスクリプションモードで起動すると、Claude Code 自身のログインが `claude-sonnet-5` のような素の Claude ID をそのまま Anthropic に送ります。そのため、これらの ID のコンテキストウィンドウは、別のプロバイダーが同じ ID に何を載せていてもプロバイダーレジストリから取ります。未設定の Opus / Sonnet / Fable スロットには、Claude Code がそのエイリアスを解決するネイティブ ID が `[1m]` マーカー付きで入ります。ゲートウェイ越しの Claude Code は、マーカーのない ID を 200k として数えるためです。1M 未満に上限を設定した `anthropic` 行や `claudeCode.modelMap` のエントリがある ID にはマーカーを付けず、Haiku は埋めることもマーカーを付けることもありません。プロキシ認証で起動した場合や `nativePassthrough` がオフの場合はルーターが決め、ルーティングされた行のウィンドウだけが使われます。システム環境とシェルファイルは、ハブ経由の起動にも値が届くため、未設定のスロットを空のままにします。

`tierModels.haiku` と `smallFastModel` の両方がない場合、OpenCodex は 2 つのヘルパーモデル変数を未設定のままにします。その後 Claude Code がネイティブのヘルパーモデル（現在は Sonnet）を選択し、ネイティブプロバイダーで料金が発生する可能性があります。

## ロスターエージェント(injectAgents)

プロキシの起動/ensure、`ocx claude`、関連するダッシュボード保存は推奨サブエージェントロスター(Subagents タブ、最大 5 モデル)と
`ocx-self` を `~/.claude/agents/ocx-*.md` に同期します。

- **`ocx-self`** は `/model` ピッカーのデフォルトを固定し、値がない場合は `claudeCode.model` を使います。
  両方ない場合は作成しません。モデル継承は使いません。
- 各エージェント本文には `<!-- ocx-route: <model> -->` ディレクティブが含まれます。プロキシはこのディレクティブで
  実際のルートを固定します。そのため Agent ツールの `model` 引数は機能せず、プレースホルダとして
  `"haiku"` を渡してください。
- frontmatter にはエイリアスが入り、ルーティングはディレクティブに従います。
- `generated-by: opencodex` が含まれる標識検証済み `ocx-*.md` ファイルのみ上書きまたは整理します。
  ユーザー作成のエージェントは触りません。
- ファイルごとに原子的に同期します(write + rename)。
- `enabled: false` または `injectAgents: false` を設定すると所有権確認済みの定義をすべて整理します。
- GUI PUT とロスター変更は即座に再同期し、launcher/system-env は実行時に同期します。

ディスパッチ例: `subagent_type: "ocx-gpt-5-6-sol"`。1M をサポートする対象には `[1m]` が自動で
付きます。

## バンドルスキルの省略(blockedSkills)

Claude Code のバンドル `claude-api` スキルは Anthropic ドキュメント約 840KB(約 136k トークン)を注入し、
Claude モデルに言及すると自動実行されます。ルーティングモデルはこのバンドルで学習されていないため、
opencodex はデフォルトで**ルーティングされた**リクエストのスキル内容を短いスタブに差し替えます。ネイティブ
Anthropic パススルーはそのまま維持します。

**2 つの配信形式を処理します。**

1. **ツール結果配信:** assistant の `Skill(...)` 呼び出しの小文字化した JSON 入力にブロック名が
   含まれる場合、対になる `tool_result` 本体をスタブに差し替えます。
2. **テキストブロック配信:** `Base directory for this skill: ` で始まる 10,000 文字以上のユーザー
   テキストブロックでディレクトリ basename がブロック名と一致するか確認します(大文字小文字区別なし)。
   ディレクトリ行は UTF-16 コード単位で 4,096 までしか調べません。それより長い行は、末尾に改行がない場合も含めてそのまま送られます。

`claudeCode.blockedSkills` で設定できます(デフォルト `["claude-api"]`、`[]` で省略機能を完全に
オフ)。スタブはツール呼び出しと結果の対を維持します。

## モデルマップ(傍受)

`claudeCode.modelMap` はルーティング前の受信 Anthropic モデル ID を書き換えます。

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

照合順序: 検索エイリアス → 完全一致 ID → 日付接尾辞を削除した ID(`-20250514`) → パススルー順です。

解決できない日付形式の Desktop ID は、モデル検出に含まれていない実際のネイティブモデル
かもしれません。判断材料が足りず ID を解決できない場合、Messages と count-tokens は固定エラー
`desktop_model_mapping_unavailable`と HTTP 503 を返します。これはモデルが無効だという判定ではありません。
不明な旧ハッシュ別名は引き続き HTTP 400 で拒否します。どちらも日付を除去したり別ルートへ
フォールバックしたりしません。既知の ID、登録済みマッピング、正確な `modelMap` 一致、
認識済みの実ネイティブ ID の処理は変わりません。モデル検出を更新するか接続先ハブの
プロファイルを再適用してから試してください。再試行だけで解決する保証はありません。

## サイドカーマトリクス: ウェブ検索と画像理解

ルーティングモデルごとに使えるホスト型ツールと画像サポート範囲が異なります。opencodex はメインモデルが
応答する前に不足機能を次の 2 つのサイドカーで補います。

- **ウェブ検索サイドカー**は実際のホスト型検索を実行した後、回答と出典をツール結果としてルーティングモデルに
  渡します。
- **ビジョンサイドカー**は `noVisionModels` に登録されたモデルを呼ぶ前に添付画像を説明し、
  元の画像をその説明に差し替えます。

両サイドカーとも次のいずれかのバックエンドを使えます。

| バックエンド | 実行方式 | 必要な条件 |
 --- | --- | --- |
| `openai` | ChatGPT `forward` プロバイダー経由で小さな GPT モデルを呼び出し | ChatGPT ログインと有効化された `authMode: "forward"` プロバイダー |
| `anthropic` | 保存された Anthropic OAuth で Claude を呼び出し。ウェブ検索は `web_search_20250305` を使い、ビジョンは Claude が画像を説明 | アクティブアカウントが `needsReauth` 状態でない `adapter: "anthropic"`、`authMode: "oauth"` プロバイダー |

`backend` を直接指定するとその値が常に優先します。省略すると使える Anthropic OAuth アカウントが
あるとき `anthropic`、ないとき `openai` を選びます。使える認証情報なしに
`anthropic` を明示すると**失敗後停止(fail closed)**します。ChatGPT 認証情報を借りたり別
バックエンドに黙って切り替えたりしません。OpenAI バックエンドも ChatGPT ログインと forward プロバイダーが両方
ないと起動しません。

Claude Code から入ってきたルーティングリクエストを内部で再実行する際はメイン ChatGPT ログインを添えます。
そのため Claude Code の bearer がプロキシ認証用の値でも OpenAI サイドカーに接続できます。この
ChatGPT bearer はメインルーティングプロバイダーには転送しません。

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

`maxDescriptionsPerTurn` はメインモデルの 1 ターンあたりの新規画像説明数を制限します。キャッシュ
ヒットや同じターンでの重複説明要求は限度を消費しません。成功した `data:` 画像説明はバックエンド、
モデル、detail、画像バイト、リクエストコンテキストを基準にキャッシュし、同じ画像とコンテキストを毎回再説明
しません。内容が変わり得るリモート `https:` 画像はキャッシュしません。

全設定キーは[設定リファレンス](/ja/reference/configuration/server/#サイドカー)で確認できます。
Anthropic OAuth のウェブ検索と画像説明は保存所ですでに使っている Claude Code OAuth
fingerprint 方式をそのまま踏襲しますが、長時間の無人作業に使う前に自身のアカウントと実際の作業で
十分 soak test するのが無難です。

<!-- TODO(WP5 GUI): GUI コントロールが完成したらサイドカー設定画面の案内を追加してください。 -->

## 推論負荷

Messages → Responses に変換されるリクエストでは、Claude Code の `/effort` 設定を次のようにマッピングします。

| 転送形式 | マッピング |
 --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | Effort をそのまま渡します(`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`\|`ultra`) |
| `thinking.type: "enabled"` + `budget_tokens` | ≤4096→`low`、≤16384→`medium`、それより大→`high` |
| `thinking.type: "disabled"` | `reasoning: { effort: "none" }` を明示し、`summary` は省略します |

変換されたリクエストでは、マッピングされたレベルがリクエストログの **Reasoning effort** 列に表示されます。
管理されたネイティブ Messages は、認識可能な `output_config.effort` がない場合、有効な thinking 予算を
`budget:<tokens>` として記録します。このログ記録は送信本文を変更しません。

## 入力変換(Messages → Responses)

プロキシはすべての Anthropic Messages API リクエストを Codex Responses API 形式に変換します。

| Messages 入力 | Responses 出力 |
 --- | --- |
| 最上位 `system` | `instructions`(テキストブロックを `\n\n` で連結)。Codex ログイン経由の GPT-6.2 Sol・Astra および GPT-6.3 Astra では、キャッシュできるよう最初の `developer` メッセージとして送信 |
| `messages[].role: "system"` | 元の位置で `developer` メッセージに変換 |
| ユーザーテキスト / 画像 | `input_text` / `input_image`(base64 → data URL) |
| Assistant テキスト | `output_text` |
| Assistant `tool_use` | `function_call`(`input` → JSON 文字列に変換した `arguments`) |
| ユーザー `tool_result` | `function_call_output`(`is_error` → `[tool error]` 接頭辞) |
| `thinking` / `redacted_thinking` 再生 | シグネチャと秘匿ペイロードを境界付き `ocxr1` エンベロープに保持した `reasoning` 項目 |
| Function ツール | `{type: "function"}`(`web_search*` → `{type: "web_search"}`). `api.anthropic.com` への翻訳ルートでは、型付き `web_search_*` と `web_fetch_*` 宣言も Anthropic に送信され、サーバー側で実行されます。ただし Web 検索サイドカーが `web_search` を提供する場合はそちらが優先されます。検索と取得の結果は `server_tool_use` と対応する `web_search_tool_result` / `web_fetch_tool_result` としてクライアントに返されます `allowed_domains`、`blocked_domains`、`user_location` を指定したホスト検索は翻訳された Responses/Chat ルートから除外され、強制すると 400 を返します。有効な `defer_loading` 関数定義は通常の関数として呼び出せます。[翻訳の制限](/guides/claude-code/#search-restrictions-and-deferred-tools-on-translated-routes)を参照してください。 |
| `tool_choice` | `auto`→`auto`、`none`→`none`、`any`→`required`、名前指定関数→`{type:"function",name}`、ホスト型 WebSearch/web_search→`{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

Claude Codeの自動モードは常に`stop_sequences`を送ります。ルーティング先プロバイダーの`noStopModels`リストにあるモデルでは、OpenCodexはChat CompletionsとResponsesの両方のワイヤーで`stop`を省きます。そのため、grok-4.7やgrok-4.6などのxAI推論モデルが`400 invalid-argument`を返したり、一時的に利用不可と判定されたりしません。[`noStopModels`](/ja/reference/configuration/providers/)を参照してください。

意図した Anthropic アダプターでは、非表示でない署名付きブロック（空の thinking を含む）と不透明な redacted ブロックを保持します。`hideThinkingSummary` は変更しません。ローカルで隠した署名付きテキストは Claude クライアントに公開せず、この非表示境界での無損失再生は未確認です。旧形式の結合エンベロープは、テキスト送信後に元のブロック順を復元できません。`claudeCode.compatibility: "enforce"` は引き続き thinking 再生を拒否します。実際の Anthropic 受理やキャッシュ改善の証明ではなく、[#3719](https://github.com/lidge-jun/opencodex/issues/3719) は未解決です。

**エラー条件(400):** 不正な JSON、欠落または空の `model`、欠落または空の `messages`、未サポートの
role、`tool_use_id` のない `tool_result`、id/name のない `tool_use`、name のない名前指定 `tool_choice` です。

## 出力変換(Responses → Messages SSE)

| Responses イベント | Messages SSE |
 --- | --- |
| `response.created` | `message_start` + `ping` |
| Heartbeat | `ping` |
| テキスト delta | `content_block_start` → `content_block_delta`(text) → `content_block_stop` |
| 推論要約/テキスト | 再生されたシグネチャ、または境界付き `ocxr1` フォールバックを持つ `thinking` ブロック |
| 秘匿化された推論 | 推論エンベロープから再生される `redacted_thinking` ブロック |
| Function-call フレーム | `input_json_delta` を持つ `tool_use` ブロック |
| 終了イベント | `message_delta` → `message_stop` |
| 終了前に EOF | 502 形式 `api_error` |

**中断理由マッピング:** `completed` → `tool_use`(クライアントの `tool_use` ブロックがあるとき)、`refusal`(上流が拒否文を返したとき、[詳細](/reference/proxy-formats/#post-v1messages-and-count_tokens))または `end_turn`、
`incomplete/max_output_tokens` → `max_tokens`、`incomplete/content_filter` → `refusal` です。

**エラー分類:** 400 `invalid_request_error`、401 `authentication_error`、
402 `billing_error`、403 `permission_error`、404 `not_found_error`、409 `conflict_error`、
413 `request_too_large`、429 `rate_limit_error`、504 `timeout_error`、529 `overloaded_error`、
それ以外の 5xx は `api_error` です。`Retry-After` は整数の秒数で送信し（HTTP 日付は残り秒数に変換）、上限は 8 日です。

## プロンプトキャッシュとトークン使用量

**Anthropic ルーティングリクエスト:** アダプターがツール、システム内容、最後から 2 番目のユーザーメッセージのキャッシュ
分岐点と最上位自動 `cache_control` を管理します。安定した会話では通常キャッシュヒット率が約
99.9% です。

**ネイティブ OpenAI/ChatGPT ルーティング:** `prompt_cache_key`(`metadata.user_id` が文字列であれば
使用、なければシステム内容ハッシュ使用)と、セッション識別子がある場合のみキャッシュ選好のための `session_id` ヘッダーを作ります(共有フォールバックキーからは作りません)。
システム内容ハッシュから作るフォールバックキー(システム内容がある場合のみ)には、モデルと全体ツールスキーマも含まれます。

**トークン計算:** Anthropic 出力は `input_tokens` から `cached_tokens` と `cache_write_tokens` を引き、
それぞれ `cache_read_input_tokens` と `cache_creation_input_tokens` として公開します。リクエストログはこれを再び
包括的な `inputTokens` にマッピングし、読み取りは `cachedInputTokens` と `cacheReadInputTokens` の両方に、
書き込みは `cacheCreationInputTokens` に記録します。Usage ページはキャッシュヒットとキャッシュ作成を別々に表示します。

**count_tokens:** ルーティングモデルは直列化した system + messages + tools に基づく近似値を使います。
`sk-ant-` 認証情報を持つネイティブ Anthropic モデルはリクエストを実際の Anthropic
`/v1/messages/count_tokens` エンドポイントに転送します。

## デバッグキャプチャ

`ocx debug claude on|off|status|reset`、`OCX_CLAUDE_DEBUG=1` または
`PUT /api/debug {"claude": true}` で入力キャプチャを制御します。`GET /api/claude/inbound-debug` は
`{enabled, entries}` を返します(最新項目から、20 件の循環バッファ)。

各項目には `at`、`endpoint`、`model`、`resolvedModel`、`stream`、`maxTokens`、
`thinkingType`、`thinkingBudgetTokens`、`outputConfigEffort`、`metadataKeys`、
`hasMetadataUserId`、`hasSystem`、元の `anthropicBeta`、ユーザー ID / system の 8 桁 HMAC 同等性
タグが記録されます。**プロンプトテキスト、元のオブジェクト、実行間で持続するハッシュは保存しません。** Claude
デバッグをオフにすると循環バッファは即座に空になります。

## GUI(Claude ページ)

ダッシュボードの **ルート → Claude** で Claude Code を設定できます。設定は1つのページにまとまっており、**Claude Desktop** は **ルート** 内の別タブです。ページには次の順序で項目が表示されます。

1. **Claude Code CLI の 1P**：CLI の first-party モードのスイッチ。
2. **はじめる**：`ocx claude` と手動設定用の環境変数ブロック。
3. **一般**：Fast Mode、自動コンテキスト、圧縮しきい値、サブエージェントの自動登録。
4. **バックグラウンドヘルパーモデル**：バックグラウンド処理に使うモデルの選択。
5. **モデルの傍受**：`modelMap` ルールの編集。
6. **利用可能なモデル**：`/model` ピッカーのエイリアスのプレビュー。
7. **Claude 接続**：ルーティング全体のスイッチ。**ルート** の概要にある Claude カードと同じ設定です。

保存バーはスクロール中も画面下部に表示され、**変更なし** または **未保存の変更があります** を示します。**元に戻す** は未保存の設定変更を破棄し、**保存** は変更を適用します。**Claude 接続** と **Claude Code CLI の 1P** のスイッチは即時に反映され、**保存** で変更されることはありません。

`GET /api/claude-code` は実際のデフォルト、設定、コンテキストウィンドウレジストリ、実行環境、利用可能なルート
ID、エイリアス、ポートを返します。`PUT /api/claude-code` は部分更新で省略したフィールドを維持します。
`null` は context/blocklist/compact-window 値を初期化します。

## トラブルシューティング

**Claude Code に "Did 0 searches" と表示される** — 現在バージョンは完了した Responses
`web_search_call` を Anthropic の `server_tool_use` と `web_search_tool_result` ブロック対に変換し、
`usage.server_tool_use.web_search_requests` も同時に記録します。検索は行われたのに 0 回と表示される古い
バージョンを使っている場合は opencodex を更新してください。

**サイドカーが起動しない** — `backend: "openai"` の場合 ChatGPT ログインと有効化された
`authMode: "forward"` プロバイダーが両方あるか確認してください。`backend: "anthropic"` の場合保存された
Anthropic OAuth アクティブアカウントが `needsReauth` 状態でないか確認してください。使える認証情報なしに
Anthropic バックエンドを明示すると意図的に失敗後停止します。

**"claude.ai connectors are disabled"** — シェルに `ANTHROPIC_API_KEY` または
`ANTHROPIC_AUTH_TOKEN` が設定されています。`ocx claude` は意図的に `ANTHROPIC_API_KEY` を
設定しないため、直接 export していれば解除してください。`ocx claude` 使用時は
`ANTHROPIC_BASE_URL`、検索、自動コンテキスト、設定されたモデルスロットを注入しますが
`ANTHROPIC_API_KEY` は絶対に注入しません。

**/model ピッカーにモデルが表示されない** — `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` が
設定されているか確認してください（`ocx claude` では自動）。ゲートウェイを使用する場合、先に API ページで Messages をオンにし（`apiSurfaces.messages.enabled`）、Claude ルーティングが有効であること（`claudeCode.enabled` が `false` ではないこと）を確認してください。モデル一覧の提供については Messages の明示設定が優先されます。未設定の場合は従来の動作に従い、`claudeCode.enabled` が `false` でない限り一覧表示が有効になります。ルーティングは `claudeCode.enabled` が独立して制御します。その後 `ocx claude` を実行して `~/.claude/cache/gateway-models.json` のモデルキャッシュを更新してください。

**ポート変更後に古い環境が残る** — プロキシポートが変わった場合、既存シェルの
`ANTHROPIC_BASE_URL` が古い値の可能性があります。新規ターミナルを開くか `ocx claude` を再実行してください。

**大型モデルなのにコンテキストが 200k に制限される** — ピッカーで `[1m]` 変種を選ぶか、デフォルトでオンの
自動コンテキストを使ってください。ピッカーに `[1m]` 行がない場合はカタログ上のモデルの有効なコンテキストウィンドウが
固定の 829,800 トークン下限より小さい可能性があります。

**スキル呼び出し時のトークン数が多い** — バンドル `claude-api` スキル(約 136k トークン)は Claude モデルに
言及すると自動で読み込まれます。ネイティブパススルーでは正常で、ルーティングモデルでは opencodex が
デフォルトでスタブに差し替えます(`blockedSkills: ["claude-api"]`)。

**サブエージェントが誤ったモデルにディスパッチされる** — ロスターエージェント(`ocx-*`)は Agent ツールの `model`
引数ではなく `<!-- ocx-route: ... -->` ディレクティブを使います。ディレクティブが希望ルートと一致するか確認し、
モデルプレースホルダとして `"haiku"` を渡してください。

`config.json` の `claudeCode.stabilizePromptCache` を `true` にすると、変換ルートのシステム指示末尾にある対応済み Claude 通知を切り離します。認識された `<total_tokens>N tokens left</total_tokens>` 形式のトークンフッターは、繰り返されている場合もすべて削除します。TaskCreate のリマインダーは従来どおり末尾のユーザーメッセージへ移します。トークンフッターだけを切り離した場合、入力メッセージは追加しません。既定値は `false` です。このロール変更が適切なクライアントでのみ有効にしてください。コードフェンス内の例と一致しない本文は保持され、Anthropic のネイティブ転送は変わりません。メタデータがない場合のキャッシュキーは安定化した指示から計算されます。会話 ID の生成やキャッシュヒットの保証は行いません。

変換されたすべての Chat ルートで、タイムライン上のリマインダーは保留中のツール結果の後、会話内の元の位置を保ちます。これにより、新しいリマインダーを追加しても先頭のシステムプロンプトが書き換わらず、会話の途中に置かれた指示がそれより前のターンの前に移動することもありません。そのスロットが運ぶロールは別に決まります。プロバイダーが `foldDeveloperRoleToSystem: false` を記録していないかぎり、リマインダーは `system` として送られます。この記録は上流が `developer` ロールを受け付けることを表し、その場合は同じ位置のまま転送します。受け付けない上流は `400 role 'developer' is not allowed` を返してターンが始まらないため、記録のない宛先は畳む側になります。`stabilizePromptCache` の設定にかかわらず適用され、Anthropic のネイティブ転送は変わりません。キャッシュの再利用には、安定したセッション ID と上流キャッシュの利用可能性が引き続き必要です。過去の指示やツールの変更、会話の圧縮もキャッシュヒットに影響します。リマインダーの順序を保つだけで再利用が保証されるわけではありません。

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` when the effective catalog window reaches the fixed 829,800-token floor, and only for a genuine 1M window on Anthropic Claude models and bare `claude-*` selectors; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

Explicit gateway selectors on a generated agent request take precedence over its legacy `ocx-route` fallback, even if the saved force setting changes after launch. For shell or settings overrides of generated roster agents, use an explicit gateway alias; bare Claude ids retain the older-client fallback behavior. Native aliases restore their bare model before the existing credential and model-map checks. Connected launches validate force targets against a fresh authenticated gateway catalog; failed discovery skips automatic force injection, and cached context windows alone never prove availability.

出力前の応答に限り、HTTP 401 の authentication_error（error.code なし） が正確に “OAuth access token has been revoked.” を返した場合、送信した OAuth アカウントを再ログインが必要な状態にし、セッションの紐付けを解除します。出力前に限り、既存の送信上限内で同じプールの利用可能なアカウントに切り替えます。候補がなければ元の 401 を返し、再ログインまで選択から除外します。他の 401 の処理は変わりません。
