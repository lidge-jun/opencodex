---
title: モデルの並び順について
description: opencodex が Codex モデルピッカーと spawn_agent モデルオーバーライドの順序を決める方式。
---

Codex モデルピッカーは opencodex 設定に書かれたプロバイダー宣言順やモデル配列順を保存しません。
最終順序はカタログ priority で決まり、同じ priority を持つルーティングモデルには決定論的
アルファベット順ソートが適用されます。

## Codex が適用するルール

Codex の models-manager はピッカーに表示されるカタログ項目を `priority` 昇順でソートします。
カタログ配列順は捨てるため、生成された JSON 配列で項目を前に動かしてもピッカーでは前に移動しません。この制約は `src/codex/catalog/build-entries.ts` に直接記録されています。

そのため opencodex は配列位置ではなくより低い priority を付与してフィーチャー位置を制御します。
この表の固定値と以下の例は、有効な account selector がない構成を説明します。`N` 個の selector が
ある場合、設定 rank `i` の featured bare native は priority `i * N + j` の selector 行へ展開され、
`j` は 0 から始まる selector の位置です。featured routed 行には `i * N`、exact
account-qualified native id にはその selector の `i * N + j` が使用されます。Codex が公開するのは
引き続きピッカーに表示される最初の 16 行だけです。選択されていない routed 行は、これらの selector
グループの外へ移動されます。

selector がない場合の priority は次のとおりです。

以下の優先順位表と例は、ピッカー全体の並び替えを有効にしていない場合のものです。

| カタログ項目 | Priority | 根拠 |
 --- | ---: | --- |
| `subagentModels[i]` | `i`(`0` から `15`) | `src/codex/catalog/build-entries.ts` の featured rank map |
| その他のルーティングモデル | `5` (`16`: `subagentModels.length > 5`) | `src/codex/catalog/build-entries.ts` のルーティング項目生成 |
| デフォルトネイティブ GPT スラッグ | `sourcePriority` | `src/codex/catalog/build-entries.ts` のネイティブ項目生成 |
| featured リストがあるとき選択されていないネイティブモデル | 最小 `featured.length + 100` | `src/codex/catalog/build-entries.ts` のネイティブカタログマージ |

管理 API は `src/server/management/subagent-model-routes.ts` の `slice(0, MAX_SUBAGENT_MODELS)` で `subagentModels` を最大
16 個に制限します。これは最初の 16 モデルオーバーライドだけを広告する Codex `spawn_agent` サーフェスと合致します。
16 個以降のモデルもメインピッカーに引き続き表示でき、正確な ID で呼び出し可能です。

## 同じ priority 内の順序

一般ルーティングモデルはすべて priority `5` なので同点ソートが必要です。カタログ項目を作る前に
`gatherRoutedModels()` がルーティングモデル一覧をプロバイダー名順、次にモデル ID 順でアルファベットソートします
(`src/codex/catalog/routed-gather.ts`)。

したがって次の設定の順序は最終ソートに影響しません。

- `providers` オブジェクトで key を宣言した順序
- 各プロバイダーの `models` 配列に ID を書いた順序

その後 `orderForSubagents()` が stable sort を使い、フィーチャー済みモデルを `subagentModels` に書いた順に
前に動かします。フィーチャー以外のモデルは前に決定されたプロバイダー/ID アルファベット相対順序を保ちます
(`src/codex/catalog/build-entries.ts`)。項目生成時の featured rank も priority `0` から `15` に変換されるため
Codex の priority ソートでもこの先頭順序は保存されます。

## 公開可否と順序は別物

`selectedModels` と `disabledModels` はどのルーティングモデルを公開するか決めるだけで、ソートを制御しません。
`filterCatalogVisibleModels()` は 2 つの選択リストを `Set` ルックアップに変換し、配列をランクとして使わず
収集した一覧をフィルタします(`src/codex/catalog/model-visibility.ts`)。

したがって `selectedModels` や `disabledModels` の配列順序を変えてもピッカー位置は変わりません。
変わり得るのはモデルの包含可否だけです。

## 最終ピッカーパターン

有効な account selector がなく、featured リストが空でない場合の最終順序は次のとおりです。

1. 設定された `subagentModels` 順どおりに、priority `0` から `15` を受けたモデル
2. 残りのすべてのルーティングモデル、プロバイダー順とモデル ID 順アルファベットソート、priority `5`
3. カタログマージ過程で featured ブロックの下に押し下げられた選択されていないネイティブモデル

`subagentModels` がない場合、ルーティングモデルは priority `5` を維持し、ネイティブ GPT 項目は通常 priority
(sourcePriority、情報がなければ `9`)を使います。ルーティンググループ内部は引き続きプロバイダー/ID
アルファベット順です。

## 例

`subagentModels` に次の 5 つの ID がこの順序で入っているとします。

```toml
subagentModels = [
  "gpt-5.5",
  "opencode-go/glm-5.2",
  "anthropic/claude-opus-4-6",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
]
```

ピッカーの先頭順序は次のとおりです。

| ピッカー位置 | モデル | Priority | この位置に表示される理由 |
 ---: | --- | ---: | --- |
| 1 | `gpt-5.5` | `0` | 最初の `subagentModels` 選択 |
| 2 | `opencode-go/glm-5.2` | `1` | プロバイダーが `anthropic` より後でも 2 番目の選択なのでこの位置に表示 |
| 3 | `anthropic/claude-opus-4-6` | `2` | 3 番目の選択 |
| 4 | `gpt-5.6-sol` | `3` | 4 番目の選択 |
| 5 | `gpt-5.6-terra` | `4` | 5 番目の選択 |
| 6 | `anthropic/claude-fable-5` | `5` | 残りのルーティングモデルのうちプロバイダー/ID アルファベット順の最初 |
| 7 以降 | 残りのルーティングモデル | `5` | プロバイダー アルファベット順、同じプロバイダー内ではモデル ID アルファベット順 |
| ルーティングモデルの後 | 残りのネイティブモデル | `featured.length + 100` 以上 | 選択されていないネイティブモデルは featured ブロックの下に移動 |

最初の 16 項目は `spawn_agent` に広告されるオーバーライドで、残りは通常のピッカー順序に続きます。

account selector がある場合、16 項目の制限は bare native の選択が selector-qualified グループへ
展開された後に適用されます。

## 順序を変える方法

先頭モデルの順序を変更するサポート手段は、`subagentModels` を並べ替えることです。
ダッシュボードの **Sub-agents** ページでは bare native id と routed id を並べ替えられます。
設定と `ocx agent subagents set` は exact account-qualified
`<selector>/<native-openai-model>` id も受け付けます。ダッシュボードは保存済みの id を現在利用できなくても保持します。設定する id は最大 16 個にしてください。account selector がある
場合は 1 つの bare native が複数の selector-qualified 行に展開されるため、設定した選択肢と公開
される行は必ずしも一対一ではありません。

手動設定の `modelPickerOrder` はピッカーの表示順だけを指定します。ルーティング ID
`<provider>/<model>` だけを指定した場合、一覧にある非 featured 行は指定順の表示帯
（`1000 + i`）に並びます。一覧にないルーティング行は通常の優先順位を保ち、この表示帯より前に
残ります。`subagentModels` にも含まれる行は featured の優先順位を保ち、ネイティブ行の位置も変わりません。
相対的な順序を指定したいルーティング行はすべて一覧に含めてください。

ピッカー全体を並び替えるには、`/` を含まない、空でも空白だけでもないカタログ ID
（例：`gpt-5.6-sol`）を含めます。

```json
{
  "modelPickerOrder": ["gpt-5.6-sol", "opencode-go/glm-5.3"]
}
```

指定した行が配列の順序で先頭に並び、未指定の行は本来の優先順位でその後に続きます。
カタログ ID は完全一致で照合します。`gpt-5.6-sol` と `openai/gpt-5.6-sol` は別の行です。
同じルーティング ID の未エンコード表記とエンコード済み表記も照合できますが、完全一致が優先されます。
空の項目と空白だけの項目は無視します。アカウント別の行には selector を含む完全な ID を指定してください。

### 移行時の注意：既存の一覧に含まれるネイティブ ID

以前は `modelPickerOrder` 内の bare native ID が無視されていました。既存の一覧にこのような ID が
あると、今後は featured 行を含むピッカー全体の並び替えが有効になります。従来のルーティング行だけの
動作を保つには、bare ID を取り除いてください。未設定、空、空白だけ、手動設定のルーティング ID だけの一覧は
従来どおり動作します。

`modelPickerOrder` は、自然な優先順位から最大 16 件の推奨候補を選ぶ OpenCodex の
サブエージェント向けガイダンス計算を保持します。移動した各行の自然な優先順位はネイティブの
`priority` とは別に残り、ピッカー順だけを変えてもこの計算結果は変わりません。
正確なモデル名を指定する override の利用資格を制限するものでもありません。広告リストは許可リストではなく、
認証、モデル、effort、バックエンドに関する既存の制約は引き続き適用されます。

ネイティブ Codex はネイティブの `priority` に従い、利用可能でピッカーに表示されるモデルの先頭 16 件を
`spawn_agent` に広告します。これは V1 と、モデル override を公開している V2 に当てはまります。
そのため、OpenCodex の推奨候補が同じでも、ピッカー順を変えると広告される 16 件は変わる場合があります。
V1 には OpenCodex の推奨候補リストを注入しません。V2 にはクライアントのカタログ状態が許す場合に
自然な優先順位に基づくガイダンスを追加できますが、ネイティブツールの広告リストは並び替えません。

`disabledModels` と各プロバイダーの `selectedModels` は
表示の有無を制御するフィールドです。別の `modelOrder`、`providerOrder`、priority map 設定はありません。

## ダッシュボードの並び順プリセット

**Models**でデフォルト、モデル名A–Z、プロバイダー別、使用量スナップショットを選び、順序を適用します。現在選択可能なルーティングIDと `modelPickerOrderMode`（`alphabetical`、`provider`、`most-used`）を保存します。プリセットはルーティングモデルの増減時に自動で再適用されます。使用量スナップショットは表示モデルの集合が変わると更新され、それ以外は保持されます。既存のカスタム・ネイティブ全体順は明示的な適用まで保持されます。デフォルトは候補が空でも両フィールドを削除できます。

`GET/PUT /api/subagent-models` の `chosen` と `available` は無効・欠落した保存済みrosterも保持します。`pickerAvailable` は選択可能なルーティングIDのみです。Modelsは `pickerOrder` と `pickerOrderMode` を送り、`models` は送りません。Rosterだけの保存は順序設定を維持し、不正入力・保存失敗は以前の状態を保ちます。

プリセットは注目モデルを含む現在のルーティングモデルを並べ、ネイティブの優先度は保持します。CodexカタログとClaude検出のルーティンググループに適用します。Claudeのネイティブ先頭グループと明示的なDesktopプロファイル・alias所有権は維持されます。OpenCodexのガイド順位とfallback設定は変わりませんが、ネイティブCodexの上位5候補や推奨デフォルトは変わる場合があります。保存による再起動は行いません。更新が保留中、または古いカタログを保持するクライアントでは開き直しが必要な場合があります。
