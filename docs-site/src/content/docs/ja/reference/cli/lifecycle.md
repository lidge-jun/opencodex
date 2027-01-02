---
title: CLI ライフサイクル
description: セットアップ、開始、停止、サービス、診断、同期、および更新コマンド。
---

これらのコマンドは、ローカル opencodex プロキシとその Codex 統合をインストール、実行、検査、修復、および更新します。

## 設定

### `ocx init`・`ocx setup`

対話型セットアップ ウィザード (`setup` は `init` のエイリアスです)。プロバイダー (プリセットまたはカスタム)、API キー (リテラルまたは `${ENV}`)、デフォルトのモデル、およびプロキシ ポートの入力を求めるプロンプトが表示されます。 `~/.opencodex/config.json` を保存します。オプションでプロキシを `$CODEX_HOME/config.toml` (デフォルトは `~/.codex/config.toml`) に挿入します。オプションで Codex 自動起動シムをインストールします。

## プロキシのライフサイクル

### `ocx start [--port <port>] [--socks5 [host:port] | --socks5-off]`

プロキシ サーバー (優先ポート `10100`) を起動します。PID/ランタイムポートの状態を書き込み、2 番目のライブインスタンスの起動を拒否します。優先ポートが使用中の場合、`start` はそのポートを使用しているプロセスを確認して、どちらの場合も停止します。opencodex が応答していれば起動を拒否し、それ以外は使用しているプロセスを特定できないと報告します。最初のプロキシを実行したまま Codex を 2 番目のプロキシへ向けることになるため、自動でリスナーを別のポートへ移すことはありません。同じ `OPENCODEX_HOME` では別の `--port` を明示しても拒否されます。監視のみの構成も上限を適用する構成も同じ支出ジャーナルへ書き込むためです。独立した sibling には別の `OPENCODEX_HOME` を使用してください。`port: 0` はポートだけを OS に割り当てさせ、状態を分離しません。開始時に、各プロバイダーのモデルを Codex のカタログに同期します。マネージド サービス (`OCX_SERVICE=1`) として起動されていない限り、シャットダウン時にネイティブ Codex が復元されます。既に稼働中のプロキシの横で起動した sibling は、`ocx stop` やシグナルで停止した場合も含めてそのどちらも行わず、自身のポートで直接のリクエストを処理するだけで、Codex、Grok、Claude は既に稼働していたプロキシを指したままになります。 別の `OPENCODEX_HOME` からの起動時は、既定ホームのランタイム記録と管理対象の Grok・Codex ループバック接続先から稼働中の所有者を確認します。所有者のいない単独のカスタムホームは通常どおり同期し、明示的な `ocx sync` と `ocx grok apply` も利用できます。

`--socks5`（デフォルト `127.0.0.1:10808`）は SOCKS5 URL を `config.proxy` に保存し、送信 HTTP(S) リクエストを実際の SOCKS5 トンネル経由で送信します。`--socks5-off` は保存された SOCKS5 プロキシだけを削除し、HTTP プロキシは削除しません。値は設定に保存されるため、`ocx update` 後も保持されます。URL にユーザー名とパスワードを含めることはできますが、起動ログでは非表示になります。

```bash
ocx start
ocx start --port 8080
ocx start --port 10100 --socks5
ocx start --socks5-off
```

### `ocx stop`

監督プロセスのない Link Child は終了シグナル時、各書き込みで接続を再確認し、リスナーを閉じる前に Codex と管理対象 Grok を復元します。サービス・Desktop、sibling、再起動の引き継ぎ、親 stop 記録がある場合は設定を保持します。終了中の再起動は `409 runtime_stopping` です。強制終了はシグナル処理を省略する場合があり、親 `ocx stop` の復元も必要です。

Windows x64 では、該当するサービスラッパーの所有者を WMI で取得できない場合、OpenCodex は実行中のプロセスのハンドルから Windows アカウントと作成時刻を確認できます。所有者を確認できないラッパーは実行を続けます。エラーがタスク スケジューラへの登録を示している場合は、`ocx service status` で登録状態を確認してください。

実行中のプロキシを (PID によって) 停止し、PID ファイルを削除します。スタンドアロンの所有者ではネイティブ Codex を復元します。マネージド バックグラウンド サービスがインストールされている場合、`ocx stop` はそれを最初に停止するため、プロキシを再起動できません。Web ダッシュボードのサイドバーにあるプロキシ レバーを下まで引く停止操作は同じ処理 (`POST /api/stop`) を実行しますが、Windows タスク スケジューラだけは例外です。タスク終了後もラッパーがプロキシを再起動しうるため、ダッシュボードは `respawnable_service` で拒否し、何も変更せずに `ocx stop` の実行を促します。

接続済みの hub クライアントでは、`ocx stop`（成功した API 停止を含む）は接続が所有する Codex のルーティング、モデルカタログ、Grok 設定を保持します。`ocx start` はルーティングを再注入せず、その設定で再び処理します。Codex を自身のアカウントへ戻すには `ocx disconnect`、既にネイティブルーティングへ戻した後の再適用には `ocx sync --restart-codex` を使います。

Remote Link Child を明示的に停止すると、共有設定の復元が成功した場合、ネイティブ Codex のルーティング、カタログ、バックアップ済みの再開履歴メタデータを復元し、管理対象の Grok 設定を削除します。保存済みの Home 接続は保持され、`ocx disconnect` で削除できます。Codex から Home を再び使うには、`ocx start`（サービス導入済みなら `ocx service start`）の後に `ocx sync --restart-codex` を実行してください。起動だけではルーティングは再適用されず、sync は Grok ブロックを再作成しません。

サービス停止前に接続の所有権を確認できない場合、停止 API は HTTP 409 と `sharedTeardown: "refused"` を返し、プロキシとサービスマネージャーを稼働させたままにします。接続または切断の処理が完了してから再試行してください。

接続済みクライアントの停止では、保護されたローカルのランタイム記録とリスナーの証明を照合します。クライアント用リスナーと通常プロキシの両方にこの確認が必要で、通常プロキシでは設定の保持機能も認証付きの読み取りで確認します。古いランタイムや確認できないランタイムは、サービスやプロセスを停止する前に拒否されます。監視元からランタイムを更新・再起動して再試行してください。

既に停止済みのクライアントでは、サービス管理側が非アクティブで、既知のローカル接続先にランタイムが存在しないことを確認してから、通常の未実行結果を返します。

### `ocx restart`

プロキシが実行中の場合、検証済みの正確な PID とポートに対して in-place 再起動を要求し、通常のドレインを待ってから、同じポートに別のランタイム PID が起動したことを確認します。管理対象ルーティングとサービス監視は維持され、不確実な要求を別の stop/start として再実行しません。実行中のプロキシがない場合に限り、通常の `ensure` 起動にフォールバックします。

稼働中のリスナーをランタイム PID に結び付けて検証できない場合（更新前のプロキシを含む）、`ensure` や stop/start へのフォールバックは行わず安全側で失敗します。所有権を確認してから `ocx stop`、`ocx start` の順に一度実行してください。

### `ocx ensure`

バックグラウンド プロキシが実行されていることを冪等的に確認してから、そのライブ モデル カタログを同期します。 `codexAutoStart` が `false` の場合、自動起動が無効であることが出力され、何も行われません。

### `ocx restore [back]`・`ocx eject [back]`

プロキシを停止せずに**ネイティブ Codex を復元します。挿入された設定行とルーティングされたカタログ エントリを削除し、プレーンな `codex` が再びネイティブに動作するようにします。 `eject` は `restore` の別名です。

復元後のカタログでは、`gpt-5.3-codex-spark` など提供終了したネイティブモデルの bare ID と
信頼済みのアカウント修飾エントリを除外します。バックアップの有無にかかわらず適用され、
元のバックアップとユーザーが保存した過去のモデル選択設定は保持します。

プロキシのライフサイクルを変更せずに、既に実行されているプロキシでプレーン `codex` を再指定するには、`back` をどちらかのスペルに渡します。

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai --yes`

可逆バックアップ サポートが存在する前に Codex App 履歴を再マップした古い開発ビルドの明示的なリカバリ。履歴データベースがロックされている場合は、まず Codex を閉じてください。

これは広範囲で破壊的な再ラベル付けです。ユーザーメッセージを持ち、現在 `opencodex` とタグ付けされているすべてのスレッドを `openai` に変更し、`exec` を `cli` に正規化してイベントマーカーを設定します。正当な専用プロバイダー履歴も対象です。状態をバックアップし、この全範囲を意図する場合にのみ実行してください。

スレッドの履歴が `.jsonl.zst` 形式でしか残っていない場合、最後のレコードの末尾に改行がない場合、または末尾から最大 16 MiB を読み取ってもレコードの形式を判定できない場合は、事前チェックで `history_rollout_uninspectable` が表示され、ラベルを変更する前に処理が停止します。既存のファイルはそのままにしてください。このコマンドはモバイルアプリの会話インデックスを再構築しません。

### `ocx recover-history --ocx-compaction <thread-id> --yes`

ルーティングされたプロバイダーで圧縮されたタスクをネイティブ Codex で再開する前に、その履歴を修復します。このコマンドは UUID で 1 つのタスクだけを選択し、非公開のバイト単位バックアップを保存してから、OpenCodeX 所有の `ocx1:`/`ocx2:` 圧縮状態だけをネイティブ Codex が再生できる通常の要約に変換します。ネイティブの暗号化コンテンツと他のタスクは変更しません。実行前に対象タスクを閉じてください。処理中に rollout が変更された場合、ファイルを置き換えずに修復を中止します。

### `ocx uninstall`・`ocx remove`

すべての復元手順が成功した場合にのみ、サービスとプロキシを停止し、サービスと Codex シムを削除し、ネイティブ Codex を復元してから、opencodex ローカル設定を削除します。 `remove` は `uninstall` の別名です。設定のクリーンアップには、新規インストールによって作成された所有権メタデータが必要です。従来のディレクトリまたは共有ディレクトリはそのまま残ります。

`ocx uninstall` を root または管理者として昇格した Windows プロンプトで実行すると、まず他のアカウントが設定ディレクトリ、その上位ディレクトリ、その中のどのディレクトリも変更できないこと、そして設定ディレクトリ内のリンクがその外を指していないこと (Windows ではリンクがまったくないこと) を確認します。どちらかを満たさない場合は、何も変更する前に停止し、理由を表示します。設定ディレクトリを所有するアカウントで `sudo` や管理者権限なしに `ocx uninstall` を実行するか、それらのディレクトリをそのアカウントだけに制限してそのようなリンクを削除してから、もう一度実行してください。昇格しているかどうかを判別できない Windows ARM64 でも同じ確認を行います。確認を完了できない場合は、opencodex を停止してから設定ディレクトリを手動で削除してください。

設定ディレクトリ内で親ディレクトリがリンク (シンボリックリンクまたはジャンクション) になっている記録済みの項目はそのまま残され、残ったパスとして表示され、実行は部分的なアンインストールとして終了します。そのリンクを実際のディレクトリに置き換えるか削除してから、`ocx uninstall` をもう一度実行すると完了します。

クライアント設定の変更が中断され、処理できない場合 (クライアントのディレクトリがない場合や、新しいバージョンの opencodex が変更した場合など)、アンインストールは設定ディレクトリを残し、クライアントと理由を表示します。安全に完了する方法は[中断された変更](/ja/guides/integrations/#interrupted-changes)を参照してください。

## ステータスと健康状態

### `ocx status [--json]`

読み取り専用の診断概要を出力します: プロキシ PID、`/healthz` 到達可能性、ダッシュボード URL、構成パス、デフォルト プロバイダー、Codex 自動起動設定、サービス状態、シム状態、および編集された有効な Codex ホーム。明示的で信頼性の高い Windows Orca ランタイム ホーム署名のみが、実用的なアプリとホームの不一致の警告を追加します。 `CODEX_HOME` が自動的に変更されることはありません。

人間の出力には、OAuth ログイン概要の後の **OAuth health** ブロックも含まれます。つまり、既知のすべてのアカウントが正常な場合は `OAuth health: ok`、または正常でないアカウントごとに 1 行が編集された `OAuth health: warning` (プロバイダー、マスクされたアカウント ID、再認証が必要、レートまたはクォータの制限、または更新の競合などのステータス) と、オプションの `Action:` ヒントが含まれます。アカウント ID は編集されます。トークンと電子メールは決して印刷されません。 `--json` 契約には現在、このヘルス ブロックは含まれていません。

```bash
ocx status
ocx status --json
```

省略形の例:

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

実際のオブジェクトには、`listen` (ポート、ホスト名、ランタイム/構成ソース)、構成ロード診断、およびバンドルされた Codex プラグイン診断も含まれています。 JSON スキーマは加算専用です。将来のバージョンではフィールドが追加される可能性がありますが、既存のフィールドは安定したままになるはずです。 API キー、OAuth トークン、認証ヘッダー、リクエスト コンテンツ、電子メール、アカウント ID は意図的に除外されます。

ライブ読み取りは、時間制限のあるサービス診断が完了するまで待機します。診断キャッシュが空または期限切れの場合、macOS/Linux では最大 6.5 秒、Windows では最大 16.5 秒です。キャッシュ済みの読み取りは速やかに返ります。診断が新しい結果なしに終了した場合、またはこの待機時間を超えた場合、その後 5 分以内の読み取りは再び待機しません。診断はバックグラウンドで継続し、読み取りは古いものとして印を付けた直近の結果を即座に返します。そのため、ローカルルーティングに依存するホストは、新しい結果が届くまで一時的に `at-risk` と報告されることがあります。新しい結果が届くと再び待機するようになり、設定の保存ではこの状態は解除されません。タイムアウト時は引き続きローカル診断にフォールバックします。`/healthz` が正常であることだけでは、再起動保護が有効とは確認できません。

### `ocx health [--json]`

稼働中のプロキシの ID を確認します。ヒューマン出力は PID/ポートをレポートします。 `--json` は `{ok, pid, port}` を出力します。このコマンドは正常な場合のみ 0 で終了し、それ以外の場合は 1 で終了するため、サービス プローブに適しています。

### `ocx ready [--json] [--wait [--timeout <seconds>]]`

認証不要の `GET /readyz` エンドポイントで同期後の準備状態を確認します。準備完了時は `200`、
`pending` または終端状態の `failed` では `Retry-After: 1` とともに `503` を返します。HTTP の
サニタイズ済み識別フィールドは `{service, version, uptime, pid, port, status, protocol, minimumClientProtocol, managementUrl, features}` です。`protocol` は hub の現在の remote protocol、`minimumClientProtocol` は互換性のある最小 client protocol、`managementUrl` は browser から見える canonical management origin です。`/readyz` がない
旧プロキシは `unreachable` として fail-closed し、`/healthz` は readiness ではなく別の liveness 確認です。
デフォルトでは 1 回だけ probe します。`--wait` は準備完了または timeout まで polling しますが、
終端 `failed` を確認すると即座に終了します。デフォルト timeout は 45 秒で、`--timeout <seconds>` には
`--wait` が必要です（1〜300 秒の正の整数）。CLI JSON は
`{ready, status, pid, port}` を出力し、`status` は `ready`、`pending`、`failed`、`unreachable` の
いずれかです。終了コードは ready が 0、not-ready/pending/failed/timeout/unreachable が 1、
不正な引数が 64 です。

プロキシの起動時に Codex のホームディレクトリが見つからないと表示されたら、Codex を一度起動するか、Codex が初期化済みのディレクトリを `CODEX_HOME` に指定してから、`ocx sync` を実行します。同期に成功するとルーティングは復旧しますが、`failed` は現在のプロセスの起動時の結果を示し続けます。プロキシを再起動し、`ocx ready` で新しいプロセスの状態を確認してください。

CLI で管理するサービスでは、登録済みの `CODEX_HOME` と `OPENCODEX_HOME` を使用します。古いサービス定義にこれらのパスがない場合は、同じ設定で `ocx service repair` を一度実行してください。必要に応じて Codex ホームを初期化し、`ocx sync` を実行してからサービスを再起動します。デスクトップアプリで管理するプロキシは、アプリから再起動します。

CLI サービスを別の既存の Codex ホームに移すには、元の設定で `ocx service uninstall` を実行します。サービスの削除後にネイティブ Codex の復元に失敗した場合は、表示されたエラーを解消し、同じ設定で `ocx restore` を実行してください。

Windows で復元に失敗し、後処理が未完了という記録が残った場合は、ホームを変更する前に、元のインストール環境とホームで `ocx stop` を実行してください。この記録が残っている間、`ocx update` はパッケージの置き換えを拒否します。

削除と復元の両方が成功したら `OPENCODEX_HOME` はそのままにして、新しい `CODEX_HOME` を選び、元のバックエンドとオプションで `ocx service install` を実行します。新しい設定で `ocx sync` を実行し、`ocx ready` で状態を確認してください。起動に失敗した場合は、上記の手順で復旧します。

### `ocx doctor`

読み取り専用環境と接続の診断を実行します: 状態パスとファイル システム タイプ、WSL デュアル インストール、プロキシ環境/構成、ChatGPT の到達可能性、Codex プラグインとプロジェクト設定の警告、保留中の履歴の移行。 Codex のアプリとホームのターゲット設定セクションでは、Windows Orca ランタイムとホームの狭い不一致も検出し、該当する場合はサービスの移行について説明します。この診断によって表示されるパスでは、OS ユーザー名が編集されます。doctor は修復のヒントを表示しますが、適用はしません。ただし Windows では例外が 1 つあります。**Private files** セクションは、OpenCodex が書き込んだファイルを Windows が開かせない場合に、そのファイルのアクセス許可を復元します。内容は変更しません。詳しくは [Windows File Permissions](/troubleshooting/windows-acl-timeouts/#a-private-file-cannot-be-opened)(英語)を参照してください。

**OAuth の信頼性** セクションでは、資格情報ストレージが書き込み可能かどうか、リフレッシュ シングルフライト/ロック ファイルが `OPENCODEX_HOME` で作成できるかどうか、回復 `Action:` を持つ正常でない OAuth または Codex プール アカウント (編集された ID)、および Codex 転送パスが公式クライアント メタデータを作成しない静的 OK が報告されます。 doctor が資格情報の内容を変更することはありません。上記の Windows のファイルのアクセス許可を除き、修復も適用しません。

## カタログの同期

### `ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]` <span id="ocx-sync---restart-codex---restart-app-server-only"></span>

Remote Link の Home では、最新のカタログが正常にコミットされた後、`ocx sync` は対象となるリンク済み Child にも同期を伝播します。`--local-only` はこの伝播を無効にします。`--json` は Home の結果と各 Child の状態を含む単一の `ocx.sync.fanout/1` 文書を出力し、スキップされた Child の理由も示します。Home 自体の終了コードが 0 以外の場合は、そのコードを変更せずに返します。Home が成功した場合、接続された Child の同期スキップ、失敗、タイムアウト、またはリンクストアの読み取り不能は終了コード 6 となります。クライアント主導リンクや `--local-only` などの意図的なスキップは従来どおりです。スキップされた接続済み Child には対処方法を示す `hint` が付きます。リンクストアを読み取れない場合、テキスト表示ではパスを含まないエラーを出します。コード 7 は更新処理中のために予約されています。JSON モードで Home の同期が例外を送出した場合も、stdout は単一の結果文書を保ち、stderr に無害化された診断を出力します。 `--child` で除外したリンク（`not-selected`）と Child 操作中の Child（`child-busy`）も意図的なスキップで、終了コード 6 にはなりません。要求した Child の再起動が確実に行われなかった場合は終了コード 6 になります。

伝播は、`--restart-children`（app-server）または `--restart-children=codex --yes`（Codex デスクトップアプリ。進行中の会話が終了し、そのマシンでサインイン済みのデスクトップセッションが必要です）を指定しない限り、Child の Codex 再起動を要求しません。Home は選択した各 Child をまず同期し、その Child のアクティビティを読み直してから、2 回目の固定先同期で再起動を送ります。その時点でモデルリクエストを中継している Child（`restart-skipped:link-active`）、アクティビティを読み取れない Child（`restart-skipped:activity-unknown`）、Windows Child（`restart-skipped:windows`）、`ocx-child`（`restart-unsupported:ocx-child`）では、同期は行い再起動だけをスキップし、終了コード 6 で終了します。Child の種類が記録されていないリンクにも 2 回目の同期で再起動フラグが送られ、Home はそれによって `ocx-child` であることを知ります。`ocx-child` はこのフラグを無視します。再起動を送れなかった場合や、送ったものの結果が不明な場合、その Child の行は `restart-not-run` または `restart-result-unknown` となり、終了コードは同じく 6 です。`ocx link restart-codex` と同様にこの保護はベストエフォートで、読み取りから再起動までの間に始まったリクエストは中断されることがあります。`--child <linkId>`（複数指定可）を指定すると、そのリンクにだけ伝播し、他は `not-selected` と報告されます。`ocx link update` などの Child 操作中の Child は `child-busy` としてスキップされます。ただし、Child の固定先同期は、変更された Home 設定を適用した後、自身の OpenCodex クライアントランタイムを再起動することがあります。Home がタイムアウトしてローカルの SSH プロセスを停止しても、すでに開始されたリモート同期は Child 上で続くことがあります。

> **Remote Link Child:** フル `ocx` Child では `ocx sync` が Home の Codex 設定も適用し、クライアントランタイムがその適用より前に起動していた場合は再起動フラグなしでも再起動します。再起動に失敗しても以前のランタイムは動作し続け、コマンドは 0 以外で終了します。軽量 `ocx-child` ホストでは `ocx-child sync` が未起動時に `ocx-child serve` を起動し、`runtimeStartedAt < lastApplyAt` のときにローテーションして非 `stale` 同期時にベストエフォートで parity を報告します（ローテーション失敗時は旧リレー停止後に 0 以外で終了するため再実行で復旧し、Codex デスクトップや `app-server` の再起動は別途行ってください）。Child の `ocx status --json`（または `ocx-child status --json`）と Home の `ocx link status --json` の関連フィールドは [Remote Link apply parity](/reference/cli/lifecycle/#remote-link-apply-parity)（英語）を参照してください。 Home では `ocx link check (--link-id <id> | --all)` が SSH 経由の `ocx update --plan`（計画の取得に 60 秒、インストールは変更しません）で Home から追加したフルインストールの Child のインストール済みバージョンと更新経路を読み取ります。Home から追加した macOS または Linux の `ocx-child` では、Home が SSH 経由で状態を読み取ります。このリンクのリレーがインストール済みのリリース版を実行していると確認できた場合のみ、バージョンを記録します。ソースからビルドした場合や確認できない場合は不明のままです。Windows の `ocx-child` と Child 側から開始したリンクでは SSH による確認を行いません。`ocx link status --json` は各行に `child` ブロックを追加します。詳しくは [Child install, catalog and activity](/guides/remote-link/#child-install-catalog-and-activity)（英語）を参照してください。`ocx link sync`、`ocx link restart-codex --yes`、`ocx link update --yes` は対応するフルインストールの Child で同期、Codex 再起動、更新のジョブを実行し、`ocx.link.child-job/1` ドキュメントを出力します。`ocx-child` は同期に対応していますが、Home から Codex を再起動することはできません。macOS と Linux では管理者の明示的な要求でバイナリを置き換えられます。Windows では所有者の対応が必要です。詳しくは [Operating Children from the Home](/guides/remote-link/#operating-children-from-the-home)（英語）を参照してください。`ocx link policy` は Home の Child ポリシーを読み、または変更します。カタログの自動配信は既定で有効で、Home のカタログが変わると対象の Child を SSH で同期します。詳しくは [Automatic catalog fan-out and the Child policy](/guides/remote-link/#automatic-catalog-fan-out-and-the-child-policy)（英語）を参照してください。

再起動フラグを明示した場合、カタログとキャッシュのバイト列が変わらなくても、`config.toml` の変更が正常にコミットされれば再起動します。設定だけを扱う操作が変更なし、拒否、事前検証、ロールバックとなった場合は再起動しません。再起動フラグがなければ、sync が Codex を自動的に再起動することはありません。

構成されているすべてのプロバイダーからライブ モデル リストを取得し、マージされたカタログを Codex に再挿入します。プロバイダーを追加した後、または利用可能なモデルを更新するために実行します。

存続期間の長い Codex `app-server` プロセスがまだ実行されている場合、`ocx sync` は、`opencodex-catalog.json` / `models_cache.json` が更新されても、以前のメモリ内モデル リストを提供し続ける可能性があることを警告します。`--restart-codex` を渡すと、一致する `codex … app-server` および `codex-code-mode-host` プロセスを再起動し、さらに macOS、Linux、Windows で Codex デスクトップ アプリを完全に終了して再起動します。モデル ピッカーがカタログを読み直すためです。進行中の会話は終了します。広範な `pkill -f codex` 一致は意図的に回避されます。

`--restart-desktop-app` は `--restart-codex` の非推奨エイリアスです。引き続き動作し、非推奨の案内を出力し、Windows 専用ではありません。

`--restart-app-server-only` は以前の狭い動作を復元します。現在のユーザーが所有する一致する app-server / code-mode-host プロセスにのみ `SIGTERM` を送り、デスクトップ アプリは起動したままにします (アクティブなターンは中断される可能性があります)。`--restart-codex` または `--restart-desktop-app` と同時に指定した場合は狭い範囲が優先されます。進行中の会話を失うことは取り返しがつかず、古いピッカーはそうではないからです。

コマンドを Codex アプリ内から実行すると、再起動は切り離されたヘルパーに引き渡され、このセッションはアプリとともに終了します。

**接続先を固定した同期。** `ocx sync --expect-link <linkId>`（Remote Link Child）と `ocx sync --expect-hub-key <apiKeyId>`（hub クライアント）は、このマシンがまだそのリンク、またはそのキーで接続している場合にのみ同期します。そうでなければ何も変更せず、ローカルのプロバイダーも同期せず、終了コード 5 で終了し、stderr の最後の行は `{"phase":"child_link_mismatch"|"hub_client_mismatch","reason":...}` になります。不正な形式または重複したフラグは終了コード 2 で終了します。詳細は[英語版リファレンス](/reference/cli/lifecycle/#sync-only-from-the-expected-home---expect-link-and---expect-hub-key)を参照してください。

### `ocx sync-cache [--restart-codex] [--restart-app-server-only]`

Codex のローカル モデル ピッカー キャッシュを無効にし、アクティブな opencodex カタログから再構築されるようにします。 `ocx sync` と同じ、古い `app-server` 警告とオプションの再起動フラグが適用されます。

### `ocx catalog pull <https-url> [--auth-env <NAME>] [--json] [--restart-codex] [--restart-app-server-only]`

別の OpenCodex インスタンスの `/v1/catalog` エンドポイントが提供する完全なカタログをインストール
し、続いて `models_cache.json` を同期します。URL は HTTPS が必須で、HTTP はループバックのみ許可
されます。URL 埋め込み資格情報、クエリ、フラグメント、リダイレクト、サイズ超過の応答、不正な
カタログは、ローカル書き込みの前に拒否されます。認証は任意で、環境変数参照 (`--auth-env`) から
のみ読み取られ、argv からは読み取られません。

`HTTP_PROXY` または `http_proxy` が適用され、`NO_PROXY` または `no_proxy` に一致する除外設定がない場合、ループバック HTTP リクエストは認証ヘッダーの付与や送信より前に拒否されます。`ALL_PROXY`/`all_proxy`、または `HTTPS_PROXY`/`https_proxy` だけの設定では、この HTTP 制限は適用されず、HTTPS によるカタログ取得は引き続き許可されます。拒否メッセージにプロキシのアドレスや認証トークンは含まれません。 空でない `http_proxy` と `no_proxy` は、それぞれ `HTTP_PROXY` と `NO_PROXY` より優先されます。Bun に対応する除外ルールには、ホスト名、一致する `host:port`、`[::1]` のように角括弧で囲んだ IPv6 アドレス、または `*` を使い、URL、パス、`*.` 接頭辞は使わないでください。

カタログとキャッシュは共有の Codex カタログロックの下で書き込まれ、失敗時は last-known-good の
ファイルが保持されます。バイトが同一の場合は mtime を保持する no-op です。`--restart-codex`、
`--restart-app-server-only`、非推奨エイリアス `--restart-desktop-app` は、実際の書き込みの後に
のみ適用され、`ocx sync` および `ocx sync-cache` と同じ意味です。`ETag` 条件付きリクエストは
このコマンドには含まれません。`--json` エンベロープと終了コードの詳細は
[英語版リファレンス](/reference/cli/lifecycle/)を参照してください。

## バックグラウンドサービス

### `ocx service [install|repair|restart|start|stop|status|uninstall|remove]`

opencodex を、ログイン時に自動起動し、クラッシュ時に自動再起動するログイン管理バックグラウンド サービス (macOS **launchd**、Linux **systemd ユーザー ユニット**、Windows **タスク スケジューラ**) として実行します。サービスは `OCX_SERVICE=1` を設定して実行されるため、再起動によって Codex 設定が変更されることはありません。

Windows タスク スケジューラでインストールするサービスは、通常のプロセス優先度（`Priority=4`）を使用します。
以前のバックグラウンド優先度（`7`。省略時もスケジューラの既定値は `7`）では、CPU の競合により
ヘルスチェックへの応答が遅れ、プロセスが動作中でもトレイに Offline と表示されることがあります。
アップグレード後に `ocx service repair` を実行すると、この登録済み優先度を移行してサービスを再起動します。
移行時に UAC の承認が必要になる場合があります。すでに通常または高優先度の場合、優先度だけを理由に再登録しません。

Linux では、systemd ユニットはインストール時に `PATH` 上で見つかった最初の通常の実行可能な `ocx` ファイルを呼び出します。インストール済みパッケージ ツリー内の Bun と CLI のパスは使用しません。**mise** や **asdf** などのバージョン マネージャーはバージョン付きディレクトリにインストールし、アップグレード時に古いディレクトリを削除しますが、安定した shim によりユニットは引き続き解決できます。`ocx` ランチャーのないソース チェックアウトでは、直接の Bun + CLI 形式が維持されます。Bun 起動前に選択された信頼済みの `OPENCODEX_BUN_PATH` は shim を通じて保持され、パッケージ同梱の Bun パスはアップグレード後に再検出されます。

macOS では、launchd は代わりにインストールまたは修復時に選択されたパッケージ内の Bun と CLI のパスを使用します。これにより、可変の PATH shim が後の再起動時にサービス API トークンや設定済みプロキシ環境を受け取ることを防ぎます。バージョン マネージャーによるインストールをアップグレードした後は、サービスを再起動する前に `ocx service repair` を実行してこれらのパスを更新してください。

macOS のエージェントは `ProcessType=Interactive` を使用し、負荷が高い場合もヘルスチェックに応答できるよう、既定の daemon の CPU・I/O 制限を避けます。既存のインストールをアップグレードした後は、`ocx service repair` を実行してこのポリシーも適用してください。

定義の読み込みを確認できなかった場合、トークンが変わっても未確認状態は次の修復に引き継がれます。登録の再試行は、最初の launchd 状態確認が可能な場合だけ行われ、GUI ログインセッションが必要なことがあります。作成に成功した元のバックアップは、bootstrap の受け入れと一致するジョブの確認がそろうまで保持されます。バックアップ作成はベストエフォートで、新規インストールには以前の定義がありません。

最初の launchd 状態確認ができない場合、repair は新しい plist やバックアップを書き込む前に失敗します。変更した定義の bootstrap が拒否され、状態を確認できる場合は以前の定義の復元を試みます。bootstrap 直後の確認で状態を読み取れない場合は追加の解除や復元を行わず、bootstrap が受け入れられた場合は未検証の再読み込みとして警告し、拒否された場合は失敗します。定義が変更されていない場合、復旧用の kickstart が成功しても次の状態確認ができなければ、再度ジョブを解除することがあります。再試行前に `launchctl print gui/$(id -u)/com.opencodex.proxy` で確認してください。新規インストールは孤立した復旧ファイルを削除し、完全アンインストールは plist がなくても削除します。新規インストールの復旧ファイル整理、未確認マーカーの削除、アンインストールの整理では、既に存在しないファイルだけを無視します。それ以外のエラーは失敗として報告し、インストール状態を削除しません。検証済みの修復がインストール状態を書き込んだ後の `.prev` バックアップ削除はベストエフォートで、その失敗によって修復の成功結果は変わりません。

この変更より前にインストールされた定義は、古いバージョン付きパスを保持したままで、自分自身を移行できません。古い実行ファイルが削除されると、修復する opencodex コードは実行されません。アップグレード後に一度 `ocx service repair` を実行してください。その後、Linux のサービス起動はランチャーに従い、macOS の repair は新しいパッケージ パスを launchd 定義に書き込みます。外部アップグレードによって実行中のプロキシが置き換えられることはありません。インストール済み CLI が実行中のプロキシより新しい場合は、新しいビルドが提供されるよう `ocx service restart` を実行してください。ただし、タスク スケジューラで実行され Remote Link で接続された Windows Child では `ocx service restart` が拒否されます。その場合は `ocx status` が示す手順に従ってください。macOS では、この場合 `repair` だけでは不十分です。定義は変更されていないため、何も変更しない repair は何もリロードしません。逆にプロキシの方が新しい場合は、[`ocx status`](#ocx-status---json) の説明に従って CLI のインストールと `PATH` を確認してください。

|サブコマンド |アクション |
| --- | --- |
|なし |未インストールなら作成して開始し、既存なら `repair` を実行します。正常な Windows タスク スケジューラ定義は再利用しますが、古い定義は再登録され、昇格が必要になる場合があります。 |
| `install` |サービスを作成して開始します。 |
| `repair` | インストール済みのサービスをその場で更新します。macOS では変更があった場合のみマネージャーをリロードするため、正常で変更のないジョブはそのまま実行され続け、repair は障害になりません。Linux と Windows ではサービスを再起動します。正常な Windows タスク スケジューラ定義は再利用しますが、古い定義は再登録され、昇格が必要になる場合があります。 |
| `restart` | 同じ更新を行い、すべてのプラットフォームで必ず再起動します。macOS では変更がなくすでにロードされているジョブはその場で kickstart されます。`repair` の別名ではありません。 |
| `start` |インストールされているサービスを開始します。 |
| `stop` |サービスを停止し、ネイティブ Codex を復元します。 |
| `status` |サービスとプロキシの診断とログ パスをレポートします。 |
| `uninstall` |サービスを削除し、ネイティブ Codex を復元します。 |
| `remove` | `uninstall`の別名。 |

```bash
ocx service
ocx service install
ocx service repair
ocx service restart
ocx service status
ocx service uninstall
```

Windows では、bare `ocx service` は、タスク スケジューラと WinSW の両方について不在が確認された後にのみ、インストール パスを実行します。どちらかのステータス照会が不確実な場合、何も登録せず、`ocx service status` の実行を案内します。不在を確認した後にのみ、明示的な `ocx service install` を使用してください。

Windows では、`ocx service status` は、ID 検証済みの OpenCodex プロキシの到達可能性とは別に、タスク スケジューラの登録を報告します。ローカライズされた `schtasks` テーブルは出力されないため、概要は Windows コード ページ間で読み取れるままです。

Windows のタスク スケジューラに新規インストールする場合、CLI はまず現在の権限でタスクの登録を試みます。アクセスを拒否された場合は、管理者として開いた PowerShell で `ocx service install --scheduler` を実行するか、`ocx service install --scheduler --allow-uac` で Windows に昇格の確認を許可してください。オプションを省略すると、登録時にもインストール失敗時の後処理にも UAC プロンプトは表示されません。ロールバックでタスクの削除を試みた場合、CLI は結果を確認できればタスクがまだ登録されているかどうかを報告します。インストールが失敗した場合は、再試行する前に `ocx service status` で状態を確認してください。このオプションは、タスク スケジューラを使う `service install` を明示した場合のみ有効です。昇格には承認が必要で、インストールが失敗することもあります。

Windows のタスク スケジューラに OpenCodex のタスクがない場合、`/f` を付けずに登録します。`ocx service install` はアクセス拒否を認識すると、UAC プロンプトを開かずにエラーを表示します。ダッシュボードでタスク スケジューラの**インストール**を選ぶと `ocx service install --allow-uac` が実行され、Windows が登録を拒否した場合に CLI が権限の昇格を要求できます。

OpenCodex が `/f` で自身の既存タスクを置き換える場合は、プロセスが昇格していないことを確認できれば、終了コード 1 からもアクセス拒否と判定します。ダッシュボードが別途昇格して再試行するのは**インストール**を選んだ場合だけです。**修復**では修復処理が必要に応じて昇格を要求します。

起動時に `another process owns the runtime mutation lease` と表示された場合、または `ocx service status` に `Runtime mutation lease busy` と表示された場合は、プロキシが動いていなくても、このリースが起動やサービスの変更を妨げています。メッセージにはロックのパス、記録された PID、その PID が現在生きているか、取得できた場合は実行ファイル名、リースの経過時間が含まれます。プロセスの同一性は検証されていません。PID は再利用されている可能性があるため、生存状態と実行ファイル名は、いまその PID を使っているプロセスについての情報です。処理が終わるのを待ってから再試行してください。この PID だけを根拠にロックを削除したり、プロセスを停止したりしないでください。リースの経過時間が 30 秒を超え、記録された PID が生きていなければ、後続の変更処理が古いリースを回収できます。`ocx service status` はリースを確認するだけです。

### `ocx codex-shim <install|status|uninstall|remove>`

macOS と Linux では、`ocx codex-shim install` は解決済みの OpenCodex ホームに専用 wrapper `<OPENCODEX_HOME>/bin/codex` と、読み込むための `<OPENCODEX_HOME>/codex-shell-env.sh` を作成します。ネイティブランチャーは brew、npm、fnm が配置した場所に残るため、パッケージマネージャーによる更新やバージョンの巻き戻しでも再ラップは不要です。Windows では従来どおりスクリプトランチャーをその場でラップし、実際の `codex.exe` は変更しません。`codex.exe` しかない Windows 環境では `ocx service install` を使用してください。

brew/fnm の PATH 設定後に、インストール時に表示された有効化コマンドを実行します。既定のホームの場合：

```sh
. "$HOME/.opencodex/codex-shell-env.sh"
```

ホームを変更している場合は、表示された引用符付きのパスを使用してください。何度読み込んでも専用 bin の重複を除去して PATH の先頭に配置します。今後のシェルでも使うには、起動ファイルの PATH 設定後にこの行を自分で追加します。OpenCodex はシェル起動ファイルを編集せず、インストールは親シェルの PATH を変更しません。wrapper が実行可能なら、現在のシェルで未有効でもインストールは成功です。拒否された場合や実行できない場合は失敗します。`ocx status`、`ocx codex-shim status`、`ocx doctor`、`ocx connect` は未選択の wrapper を **not active** として有効化コマンドとともに報告します。connect の警告は終了コードを変更しません。エイリアス、関数、デスクトップやサービスからの起動には個別の設定が必要です。

インストールまたは修復を確定する前に、OpenCodex はサービス起動をバイパスした状態で、保存済みランチャーを `--version` 付きで実行します。ランチャーが `codex` を再び shim に解決する、0 以外で終了する、5 秒を超える、子プロセスを残す、または安全に検証・クリーンアップできない場合、変更を拒否してロールバックします。したがって `codex-shim install` は無条件のインストールではありません。拒否された場合は、PATH エントリが具体的な実行ファイルまたはランチャーを指すよう Codex を再インストールしてから再試行してください。動的コマンドマネージャーのランチャーがこれらの検証を満たせない場合は、代わりに `ocx service install` を使用してください。

古い Unix のその場でラップする shim は、明示的な `ocx codex-shim install` でのみ移行します。記録済みのネイティブランチャーを復元しますが、すでにある新しいランチャーは置き換えません。その後、専用 wrapper をインストールします。復元後に専用 wrapper のインストールが失敗してもネイティブランチャーは復元されたままで、再試行できます。記録済みランチャーが存在しないか使用できない場合は、パッケージマネージャーで修復してください。別のインストールを推測したり、管理対象パスを再ラップしたりしません。

Unix の自動修復は専用 wrapper の更新だけを行い、パッケージマネージャーのランチャーを書き換えたり古いその場の shim を移行したりしません。Windows では、完了した外部更新で shim が上書きされると、次の通常の `ocx` コマンドが安定した新しいランチャーを保存して shim を復元します。変更中のランチャーはそのままにして後で再試行します。`ocx status`、`ocx doctor`、`ocx codex-shim status`、`ocx system codex-cli-update check` とその予約名前空間の不正な呼び出しは、この自動修復を実行しません。失敗しても要求されたコマンドは失敗せず、警告を表示します。手動の対処は `ocx codex-shim install` です。`codexShimAutoRestore` を `false` にするか、プロセス単位で `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` を設定すると無効になります。

Windows のバッチファイルが `call codex.cmd` の後で停止する場合は、別のコマンドプロンプトで `ocx codex-shim install` を実行してください。問題のあるリビジョン 1 のラッパーを置き換え、保存済みのランチャーは保持します。自動修復は、そのラッパーの外でコマンドが実行されるまで待ちます。

|サブコマンド |アクション |
| --- | --- |
| `install` |シムを取り付けます（または古い場合は修理します）。 |
| `uninstall` | Unix の専用ファイルを削除し、ネイティブ Codex は保持します。Windows では元のランチャーを復元します。 |
| `remove` | `uninstall`の別名。 |
| `status` | shim の状態と、専用 wrapper が PATH で有効かどうかを報告します。 |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

Unix でアンインストールした後は、起動ファイルから読み込み行を削除し、シェルを再起動するか専用 bin を PATH から取り除いてください。所有する wrapper、環境ファイル、状態だけを削除し、パッケージマネージャーのランチャーは変更しません。古いその場の Unix shim は記録済みの復元情報を使って解除します。

:::note[Windows のトークン環境]
新しく生成される Windows CMD と PowerShell のシムは、実行後に呼び出し元の `OPENCODEX_API_AUTH_TOKEN` を元の状態に戻します。Codex とその子プロセスには、引き続きトークンが継承される可能性があります。

OpenCodex の更新後、既存の Windows シムにこの動作を適用するには、`ocx codex-shim uninstall`、続いて `ocx codex-shim install` を実行して再作成してください。通常の更新では、正常な Windows シムは書き換えられません。
:::

:::tip[サービス vs シム]
常時オンのバックグラウンド プロキシには `ocx service` を使用します (推奨)。デーモンを使用しない軽量のオンデマンド起動には、`ocx codex-shim` を使用します。プロキシは、`codex` が起動された場合にのみ起動します。
:::

#### Codex へのトークン注入

非ループバックアドレスにバインドする場合、注入されるプロバイダーには `env_key = "OPENCODEX_API_AUTH_TOKEN"` が含まれます。この行は、読み取る変数を Codex に指定するだけで、変数を作成するものではありません。変数が存在しない場合、Codex はリクエストの開始を拒否し（`Missing environment variable: OPENCODEX_API_AUTH_TOKEN`）、プロキシには到達しません。値は `$OPENCODEX_HOME/service-api-token` に保存されており、起動元のプロセスが Codex の環境にその値を渡す必要があります。

`ocx codex-shim install` でインストールされる、保守対象のシムを使用してください。起動コンテキストでこのシムが選択されると、シムは OpenCodex が作成したトークンファイルを読み取り、変数を Codex に渡します。デスクトップ、cron、サービスから起動する場合は、このシムが選択される PATH またはランチャーパスを使用する必要があります。インストールによって、それらの環境が自動的に設定されるわけではありません。Codex 自身の子プロセスにも、トークンが継承される可能性があります。

この Bearer トークンをシェルの起動ファイルからエクスポートしたり、`config.toml` にコピーしたりしないでください。`service-api-token` ファイルに含まれるのは `NAME=value` 形式の代入ではなくトークンそのものなので、systemd の `EnvironmentFile=` として直接使用することはできません。

`opencodex-proxy.service` の `EnvironmentFile=` または `OCX_API_TOKEN_FILE` は、プロキシプロセスだけを設定するものであり、独立して起動された `codex exec` に渡されることはありません。

Unix のパッケージマネージャーによる更新では専用 wrapper は残ります。未有効なら表示されたファイルを読み込んでください。Windows または古いその場の shim では、ランチャーを置き換える更新によって shim が削除されます。Windows では、次に通常の `ocx` コマンドを実行すると復元されますが（上記参照）、その前に実行された `codex exec` は失敗します。`ocx doctor` は、この状態や未有効の wrapper（env_key が設定済み、変数が未設定、シムが存在しないか正常でない、トークンファイルは存在する）を修復または有効化の案内とともに "Codex env_key launch readiness" の項目で報告し、トークンを表示することはありません。トークンファイルの読み取りは、注入された `env_key` の契約には含まれません。起動元のプロセスがその変数を渡す必要があります。

### `ocx tray <install|start|stop|status|uninstall|remove> [--json] [--no-start]`

Windows ステータス トレイ アイコンをインストールして制御します。 Windows ログイン時に開始され、ワンクリックでプロキシ コントロールを提供します。 `start` および `stop` はアイコンのみを制御します。そのメニューを使用してプロキシを制御します。 `--no-start` は `install` に適用され、トレイをすぐに起動せずにインストールします。
非推奨: OpenCodex デスクトップアプリは Windows、macOS、Linux のトレイを提供します。`ocx tray` はデスクトップアプリを使わないインストール向けに残っています。
新しいパッケージバージョンが確認されると、トレイはオンライン、警告、オフラインの各アイコンに青い点を付け、**Update available** を表示します。ローカルにキャッシュされたバッジを約 1 分ごとに確認し、古い結果や利用できない結果では点を消します。この項目はダッシュボードを開き、そこでパッケージ更新を開始できます。自動インストールは行いません。

## ダッシュボード

### `ocx gui`

`http://127.0.0.1:<port>` で [ウェブダッシュボード](/guides/web-dashboard/) を開き、プロキシが実行されていない場合は自動起動します。ハブで管理イングレスが有効な場合は `http://127.0.0.1:<管理ポート>` を開きます。

## 更新

`ocx update` は OpenCodex 自体を更新し、Codex CLI は更新しません。[system 検査コマンド](/ja/reference/cli/agents/)の `ocx system codex-cli-update check` を使用すると、設定済みの Codex CLI 候補の provenance を範囲を限定して読み取り専用で確認できます。このコマンドは package registry に問い合わせず、更新をインストールしません。

### `ocx update [--tag latest|preview]`

OpenCodex が mise 経由でインストールされている場合、このコマンドはプロキシの停止やパッケージファイルの変更前に失敗終了し、検証済みのローカル mise エイリアスを使った `mise upgrade <tool>` を表示します。更新確認は引き続き利用でき、外部管理として報告されます。mise の所有権メタデータを読み取れない場合や整合しない場合もツール名を推測せずに変更を拒否し、`--tag preview` は mise の設定済み選択を変更しません。

Linux では、記録されたランチャーが mise のパッケージランチャー（mise の shim ではなく `<tool>/latest/node_modules/.bin/ocx`）であるバックグラウンドサービスは、`mise upgrade` に自動で追従します。新しいバージョンが安定してから約 10 秒以内に進行中のリクエストをドレインしてそのバージョンで再起動し、実行中のバージョンが後で mise によって削除された場合も同じ方法で復旧します。macOS、mise の shim 経由でインストールしたサービス、フォアグラウンドのプロキシでは、アップグレード後に手動で再起動してください（macOS では先に `ocx service repair`）。

npm から opencodex を自己更新します。安定したインストールでは `@latest` を使用します。 `--tag latest|preview` を渡さない限り、プレビュー インストールは `@preview` に残ります。ソース チェックアウトを検出し、代わりに `git pull && bun install` を使用するように指示しますが、そのタグの最新バージョンをすでに使用している場合は何もしません。npm インストールでは、何かを停止する前に Unix キャッシュの所有権とアクセスを上限付きで検査します。ネストされたシンボリックリンクは `lstat` で確認しますが追跡しません。Windows では、この Unix 専用検査を明示的にスキップします。検査に失敗した場合、トレイとプロキシを実行したまま更新を中止します。その後、実行中のプロキシはファイルが置き換えられる前に停止されます。インストールされたサービスは再構築されて自動的に開始されますが、フォアグラウンド インストールでは次のステップとして `ocx start` が出力されます。ダッシュボードの更新記録では、保存前にプロファイル／キャッシュのパスと UID/GID 値が秘匿されます。

プレビュー版の名前は `X.Y.Z-preview.<date>` または `X.Y.Z-preview.<date>.<attempt>` です（例: `2.100.6-preview.20261119.1`）。試行はその日付の公開回数を表します。preview チャンネルでは、プレビュー版をベースバージョン、日付、試行の順に比較し、試行のないバージョンは試行 0 として扱います。どちらのチャンネルでも、安定版がプレビュー版のインストールに提示されるのは、ベースバージョンがそのプレビュー版より高い場合だけです。安定チャンネルがプレビュー版を提示することはありません。これらの規則は更新チェック、通知、ダッシュボードの更新提示に適用されます。`ocx update` 自体は、選択したタグが指すバージョンがインストール済みのバージョンと異なれば、それをインストールします。そのため、プレビュー版のインストールで `ocx update --tag latest` を実行すると、ベースバージョンが高くなくても現在の安定版に切り替わります。

```bash
ocx update
ocx update --tag preview
```

新しいバージョンは、[リリースワークフロー](https://github.com/lidge-jun/opencodex/actions/workflows/release.yml) が npm に公開すると利用可能になります。

## Remote Hub クライアントのライフサイクル

`ocx connect <url> --pairing-code-stdin`、`ocx connect status`、`ocx sync`、`ocx connect rotate --pairing-code-stdin` を使います。`ocx disconnect` はオフラインでローカル状態を復元しますが hub のキーは失効させません。接続中は `ocx connect revoke --admin-token-stdin` が保存済み `apiKeyId` を失効させ、切断後は hub の **ルート → API キー** を使います。秘密値は stdin だけで渡し、argv には入れません。

## Claude Code コマンドシム（Linux と macOS）

以前にシムをインストールした場合は、プロセス ID と端末を Claude に直接引き継ぐ新しい方式を使うために、`ocx claude-shim uninstall` を実行してから `ocx claude-shim install` を実行してください。[シムの詳細（英語）](/reference/cli/lifecycle/#claude-code-command-shim-linux-and-macos)を参照してください。
