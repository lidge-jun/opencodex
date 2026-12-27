---
title: コントリビュート
description: opencodex の開発環境、構成、規約、プロバイダーとアダプターの追加方法。
---

## セットアップ

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
bun install
bun run setup:hooks  # 旧管理対象 pre-push・post-merge の削除
bun run dev:proxy    # 開発モードのプロキシ API
bun run dev:gui      # ダッシュボード dev サーバー(別ターミナル)
bun run typecheck    # bun check --no-script --noEmit
bun run test        # 全テストスイート（既定）
```

`bun run setup:hooks` は変更されていない旧管理対象の `pre-push` と `post-merge`
フックを削除します。カスタムフックは保持します。`pre-push` フックは必須ではなくなりました。
`bun run prepush` は任意の手動チェックとして引き続き利用できます。

`bun run dev` は引き続き `bun run dev:proxy` のエイリアスとして動作します。ダッシュボード dev サーバーは
`bun run dev:gui` で、`GET /` で提供するパッケージダッシュボードは `bun run build:gui` でビルドして
`gui/dist` に作成します。

## ビルドとテストコマンド

ルートパッケージは Bun ネイティブの TypeScript で、サーバーを別途 compile するステップはありません。リポジトリに
定義されたスクリプトを使えば、ローカル実行と CI を一致させられます。

```bash
bun run typecheck                 # 厳密な TypeScript 検査
bun run test:changed              # 解決した dev マージベースに対する import graph テスト
bun run test                      # tests/ の全体スイート
bun test tests/routing/router.test.ts     # 特定テストファイル
bun run build:gui                 # Vite GUI ビルド + パッケージ準備
bun run privacy:scan              # CI で使う資格情報/個人情報検査
bun run prepare:package           # パッケージランチャー/asset 更新
```

既定では `bun run test` で全テストスイートを実行してください。作業規模、マシンのリソース、
同時使用中のワークツリーに対して全体実行の負担が過大な場合でも、変更した動作を実際に検証する
回帰テストを最低限実行する必要があります。例は `bun test tests/<domain>/<name>.test.ts` です。
範囲を絞った理由、正確なコマンド、結果、未テストの範囲を明記してください。
`bun run test:changed` は補完に使えますが、すべての間接依存関係を検出するものではありません。
CI だけに任せたり、ローカルテストを一律に省略したりする例外はありません。マージ前には、
現在の PR ヘッドの正確なコミットですべての必須 CI チェックが成功している必要があります。

テストは `src/` を写したドメインディレクトリ（`tests/<domain>/`）に置かれた Bun テストで、ディレクトリの一覧は `tests/test-layout.test.ts` にあります。共有 fixture は
`tests/helpers/`、範囲の広いネイティブ等価性シナリオは `tests/e2e-style/` にあります。変更した
サブシステムの既存テストの近くに集中した回帰テストを追加してください。

いま読んでいるドキュメントサイトは `docs-site/` にあります(Astro + Starlight)。

```bash
cd docs-site && bun install && bun dev
```

## CI / Release / Pages

公開、CI、リリース、ブランチについては[英語の正本](/contributing/)を参照してください。


Go ネイティブポートを担っていた `dev2-go` は廃止し、2 本の統合ラインを維持する方針も
終了しました。履歴は
[lidge-jun/opencodex-go-archive](https://github.com/lidge-jun/opencodex-go-archive)
に読み取り専用で残しています。現在は `dev` の Bun ネイティブ TypeScript が単一のランタイム
ラインです。

リベース PR を歓迎します。古いブランチを現在の head にリベースすることは、ノイズではなく
通常の貢献です。説明欄に元のコミットを記載してください。

## 規約

- **ES Modules のみ**(`import`/`export`)、TypeScript、`strict` モード。`bun run typecheck` をクリーンに
  保ってください。
- **ファイルあたり最大約 500 行** — 責任ごとに分割してください。単一の `index.ts` の後に小さく集中したモジュールを置いた
  `web-search/` と `vision/` サイドカーが良い例です。
- **非同期エラーは境界で処理** — サイドカーはリクエストパスにエラーを投げず、適切な marker で
  低下します。
- **Structure SOT** — 現在のメンテナンス不変条件は `structure/` に置きます。公開ユーザーワークフローは
  `docs-site/`、計画と調査の記録は `devlog/` に置きます。
- **export の保存** — 他のモジュールが依存している可能性があります。

## カタログにプロバイダーを追加

`data/providers/registry.v1.json` の `providers` 配列の末尾にプリセットを追加します。送信先が同じ場合は、最初に一致した項目が優先されます。`data/providers/capability-map.json` で各フィールドに対応する機能を調べて `requires` に列挙し、一次資料を `evidence` に記録します。`bun test tests/providers/provider-registry-data.test.ts` を実行し、順序と内容の変更を確認してから、期待するハッシュ値を更新します。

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

`src/providers/derive.ts` はこのエントリを `ocx init`、`ocx provider`、ダッシュボード preset、API キーログイン、
OAuth 設定 seed に供給します。`enrichProviderFromCatalog()` はモデルメタデータと capability 分類を
保存するプロバイダー設定にコピーします。OAuth プロトコル実装は引き続き `src/oauth/` にあります。
レジストリメタデータを追加するだけでは OAuth flow は生まれません。

## アダプターを追加

`src/adapters/` に `ProviderAdapter`([アダプター](/ja/reference/adapters/)参照)を実装し、
`src/server/adapter-resolve.ts` に名前を登録した後、出力を内部 `AdapterEvent` にブリッジしてください。画像
処理には `image.ts` を再利用し、一般的なストリーミング/ツール呼び出しは `openai-chat.ts` を参考にしてください。
アダプターが送信再試行を自ら担う場合のみ `fetchResponse` を使い、Cursor のような実際の双方向転送には
`runTurn` を使ってください。`tests/` の下に集中したテストを追加し、公開パッケージ API に含まれる
factory の場合は `src/index.ts` からも export してください。

### 互換性クレームを追加

互換性クレームは `src/compatibility/` に置きます。クレームの範囲はアダプターより狭く、検証済みの
正確なプロバイダー、正規化された upstream base URL、認証モード、inbound/upstream プロトコル、
model id を指定します。同じアダプターや wire format を使う別のプロバイダーや接続先へ、クレームを
そのままコピーしないでください。

versioned disposition は `passthrough`、`translated`、`degraded`、`unsupported` のいずれかを使います。
`passthrough` 以外のクレームには具体的な制限を記載し、fixture に基づくクレームでは根拠となる正確な
assertion id を指定してください。秘密情報を含まない request vector を `tests/fixtures/compatibility/` に
追加し、production adapter に対して実行する集中テストを用意します。
`passthrough` claim が引用できるのは、manifest test でその feature に紐付けられた selector 上の
`equals` assertion で、期待値が同じ位置の呼び出し元の値そのものであるものだけです。これにより、削除・
書き換え・無関係なフィールドを lossless と表示できません。custom tool とその grammar のように、片方だけ
保たれうる側面は別々の claim にしてください。

compatibility manifest は受動的なデータです。通常の router、Responses handler、server startup path から
manifest catalog を import したり、Compatibility Lab を有効化したりしてはいけません。

## 完了を主張する前に検証

上記のテスト方針に従い、型の変更には `bun run typecheck` を含め、影響範囲に必要な検証を
実行してください。コマンド、結果、未テストの範囲を報告し、実際に完了した検証だけを主張してください。
