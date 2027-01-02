---
title: "組合：failover 與負載平衡"
description: 將一個虛擬模型路由到多個供應商，以進行 failover 或加權負載平衡。
---

**combo** 是一個虛擬模型，背後代表一個有序的真實供應商/模型目標清單。你的客戶端請求 `combo/<id>`；opencodex 選擇一個目標，將請求改寫為該具體的 `provider/model`，並可在第一個目標發生可重試失敗時嘗試另一個目標。

這在你想要以下任一情況時有用：

- **Failover：** 偏好一個模型，但隨時備有後備。
- **負載平衡：** 以加權批次將成功請求分散到多個模型或供應商。

Combo 位於一般供應商路由之前。若 `provider/model` 選擇器對你而言是新的，請先閱讀[模型路由](/zh-tw/guides/model-routing/)。

## 查看實際回覆的模型

在 **模型 → 組合** 開啟 **顯示實際回覆的模型**。預設關閉，適用於所有組合、路由設定檔和模型重新導向。
例如，Codex 回覆末尾的 `組合 · GPT-6.2 Sol · 路由等級 Low` 表示最後成功回覆的是 Sol。
路由等級只說明路由請求。能核對送出值時會註明「已傳送，未確認」，無法確定時顯示「未回報推理等級」。

開啟時採用目前面板語言。主動切換語言會套用到此 Hub 的新標籤。開啟其他視窗不會覆寫設定。
模型名稱和等級值保持原樣。複製和歷史紀錄會保留標籤。支援的歷史重送會移除符合格式的助理回覆後綴，
手寫完全相同的文字也可能被移除。

支援本機迴路的 Responses HTTP 串流和非串流回覆。直接使用 WebSocket、固定模型、
工具呼叫、結構化輸出、取消或無法確認來源時不加標籤。

## 60 秒快速入門

此範例建立 `combo/main`，Anthropic 在前、OpenAI 在後。兩個供應商必須已存在且已啟用。

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

預設策略為 failover，因此正常請求會送往 `anthropic/claude-opus-4-8`。若該次嘗試發生可重試失敗，opencodex 可跳到 `openai/gpt-5.6-sol`。

在你平常會提供模型 id 的任何地方使用該虛擬模型：

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

確認已儲存的定義：

```bash
ocx combo show main
```

:::tip
從 failover 與等權重開始。只有在你刻意要分散流量時才切換到 round-robin，且只有在等量分配不適當時才加入權重。
:::

## Combo 名稱如何運作

`ocx combo set <id>` 中的 combo id 必須以字母或數字開頭。其後可含字母、數字、`.`、`_` 或 `-`，總長最多 64 字元。其規範模型 id 始終為 `combo/<id>`；例如 id `main` 變成 `combo/main`。

設定 combo 時，`combo/` 命名空間會被保留。名為 `combo` 的供應商無法佔用它，且 combo id 不能與已設定的供應商名稱重複。

可選的別名給 combo 一個不同的公開模型名稱。別名：

- 使用與 id 相同的字元；
- 可為裸名（例如 `daily-fast`），或含一個 `/`（例如 `team/daily-fast`）；
- 不能是 `combo` 或以 `combo/` 開頭；
- 不能與另一個 combo 別名重複；且
- 不能是以 `gpt-`、`o1-`、`o3-`、`o4-` 或 `codex-` 開頭的裸原生 OpenAI 系列名稱。

即使設定了別名，規範的 `combo/<id>` 形式仍可解析。規範查詢在別名匹配之前執行，因此別名無法接管另一個 combo 的規範 id。

:::note
別名改變客戶端請求的公開名稱；不改變 combo 儲存的 id 或其背後的具體供應商/模型選擇器。
:::

## Codex Desktop 原生 allowlist 相容性

某些 Codex Desktop 版本會在 app-server 已載入 `model_catalog_json` 之後，套用只允許原生的遠端
`available_models` allowlist。因此 `Nova1/codex-gpt-5.6-sol` 這類正常路由 id 在 CLI 可用，卻不會
出現在 Desktop 的選擇器中。這是上游的 [Codex Desktop bug](https://github.com/openai/codex/issues/19694)，
由 [opencodex #241](https://github.com/lidge-jun/opencodex/issues/241) 追蹤。

當你控制一個等效的路由目標時，combo 可以明確接管一個原生 slug：

```bash
ocx combo set nova-sol \
  --targets Nova1/codex/gpt-5.6-sol \
  --alias gpt-5.6-sol \
  --native-alias \
  --display-name 'Nova1 - codex-gpt-5.6-sol'
```

此模式刻意採 opt-in，而且必須同時具備 `--native-alias` 與非空的顯示標籤。別名必須是這個
opencodex 版本支援的原生模型 id 之一；僅有原生系列前綴不會被接受，因為移除時必須能恢復具權威性的
中繼資料。當路由目標的 discovery 回應只提供模型 id 時，相容性列會從它所取代的原生 id 補上缺少的
context、modality 與 reasoning 中繼資料。明確的目標限制仍然優先，因此這個 fallback 永遠不會提高
context 上限或覆寫已宣告的能力。它會改變精確路由的優先順序：`gpt-5.6-sol` 的請求會先解析到
`combo/nova-sol`，然後才是規範的 OpenAI 原生系列路由。目錄只包含一個帶所設定顯示標籤的裸列，
而不是重複的原生列與 combo 列。只會捕捉裸的 `gpt-5.6-sol` slug。帳號限定列（如
`main/gpt-5.6-sol`）與供應商限定列（如 `openai-apikey/gpt-5.6-sol`）仍是不同的 OpenAI 路由；
供應商限定的 API-key 路由永遠不會落到原生別名上。

可見性鍵依然明確：

- `combo/nova-sol` 把相容性 combo 從 discovery 中隱藏。
- `disabledModels` 中的裸 `gpt-5.6-sol` 項目仍然指休眠的原生 OpenAI 列；它不會隱藏目前擁有該
  公開 slug 的 combo。
- 只要仍設定至少一個原生別名，被停用的裸原生列就會從有效 Codex 目錄中省略，而不是保留為
  `visibility: "hide"`。這可以防止 Desktop 的 allowlist 復活不該顯示的列。Models 頁面仍會列出
  未被遮蔽的原生開關，重新啟用其中一個會恢復其保留或目前的原生中繼資料。

:::caution
原生別名刻意接管一個看起來像第一方模型的 id。只有在目標營運上等效、且誠實標示選擇器列時才使用它。
移除 combo 會在下次 sync 時恢復正常原生路由與目錄身份。
:::

## Codex 帳號命名空間目標

目標的 `provider` 可以填寫 `codexAccountNamespaces` 中設定的選擇器，而不是實體供應商鍵。OpenCodex 透過與直接 `<selector>/<model>` 路由相同的帳號解析所有者解析：目標使用標準 `openai` 供應商，且只使用對應的已儲存 Codex 帳號，並將裸原生模型 ID 送往上游。只有裸原生 OpenAI 系列模型 ID 有效，且標準 `openai` 供應商必須已設定並啟用。

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

兩個選擇器可以把同一模型指向不同帳號；重複校驗會區分不同綁定，而一般重複的 `provider/model` 目標仍視為重複。若對應帳號缺失、已移除、已暫停、額度耗盡、冷卻中、需要重新驗證或不可用，該目標會視為不可用，只會故障切換到 combo 的其他目標，絕不會回退到預設帳號或同一目標中的其他帳號。解析出的帳號在派送期間保持固定；修改對應從下一個請求生效；從已儲存設定中移除選擇器會使 combo 驗證失敗，載入器會像處理未設定的目標供應商一樣丟棄該 combo。實體供應商目標維持原有行為。

## 選擇策略

### Failover：有序的主與後備

`failover` 依設定順序選擇第一個合格目標。當目標的供應商存在、已啟用、未冷卻中、且能處理任何特殊請求限制時即為合格。權重與 `stickyLimit` 不影響此策略。

給定此順序：

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

每個請求從 Anthropic 開始。Anthropic 的可重試失敗會將該請求移到 OpenAI；OpenAI 的可重試失敗可將它移到 Google。終端錯誤會立即停止，而不嘗試剩餘目標。

提供者的 HTTP 400 回應仍可能是針對特定目標的。OpenRouter 的不透明提供者包裝（帶有數字 `code: 400`、無 `type` 且 `metadata.raw: "ERROR"` 的 `Provider returned error`）會被視為目標特定的，允許 combo 嘗試下一個目標而無需冷卻失敗的目標。具類型的未編碼 400、已知的格式錯誤 `response_format` 結構錯誤，以及根層自行宣告終端代碼的封裝仍為終端錯誤；根層自行宣告跳轉訊號（`model_not_found`、`insufficient_quota`、`usage_limit_exceeded`、`free_rate_limited`、`input_admission_refused` 或 `unsupported_input_modality`）不會新增判定，空代碼視為無代碼。本指南後續描述的已辨識目標不相容情況仍會繼續推進。

### Round-robin：平滑加權批次

`round-robin` 使用平滑加權輪詢。較大的目標權重讓該目標隨時間獲得較大份額，而不會將其所有份額一次送出為一長區塊。`stickyLimit` 控制在下次加權選擇前有多少成功請求留在所選目標上。

建立一個 2:1 combo，每兩個成功請求為一批：

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

稱目標 **A**（權重 2）與 **B**（權重 1），前六次加權選擇為
`A, B, A, A, B, A`。因為 `stickyLimit` 為 2，每次選擇維持活躍兩個成功請求：

| 成功請求 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 目標 | A | A | B | B | A | A | A | A | B | B | A | A |

長期份額仍為 2:1。可重試失敗會結束目前 sticky 批次、冷卻該目標，並為同一請求選擇另一個合格目標。

:::caution
權重是相對的，不是百分比。權重 `2,1` 與 `200,100` 表達同一比例。偏好能傳達意圖的小數值。
:::

### `random`：每個請求各自進行加權抽選

`random` 針對每個請求抽選一個合格目標，中選機率與 `weight` 成正比。每個請求都是獨立抽選，因此流量會分散至各目標，同時不會呈現 `round-robin` 的確定性模式或黏著性。`stickyLimit` 不影響此策略。

### `least-used`：優先選擇成功次數最少的目標

`least-used` 將每個請求路由至這個 opencodex 行程所記錄成功請求數最少的合格目標。重新啟動後，計數從零開始；若計數相同，則維持設定順序。`weight` 與 `stickyLimit` 不影響此策略。

### `reset-window`：跟隨最早的配額重設

`reset-window` 將每個請求路由至快取供應商配額快照顯示下一個時段最早重設的合格目標（五小時、每週、每月或自訂）。這會優先使用最早重新取得額度的供應商。沒有最新配額資料的目標，以及發生平手時，皆維持設定順序。`weight` 與 `stickyLimit` 不影響此策略。

此排序與傳送前的供應商排除，需要適用於目前單一 API 金鑰全部模型推論的最新限額資訊。OAuth／目前帳戶摘要、轉送呼叫者憑證的路由、多金鑰，以及憑證或目的地位址已變更的快照，在這項預先判斷中僅供顯示。透過 `Authorization`、`x-api-key` 或 `x-goog-api-key` 標頭覆寫憑證時也適用相同規則；僅供搜尋或 MCP 使用的時段不參與判斷。若所有符合條件的目標都沒有適用的重設時間，則依設定順序選擇。實際帳戶選擇與重試仍套用一般限制。

## 目標失敗時會發生什麼

Combo 失敗分為**跳轉**失敗與**終端**失敗。

| 結果 | 行為 |
| --- | --- |
| HTTP 401、403、404、408、429 或任何 5xx | 冷卻目標並跳到下一個合格目標。 |
| 分類為認證、訂閱、配額、限流、過載或上游伺服器錯誤 | 冷卻目標並跳轉，即使單靠狀態碼不足。 |
| 客戶端取消（499）、`origin_rejected`、cyber-policy 拒絕、其他無效請求 | 停止並回傳錯誤；另一個目標不會讓請求變為有效。 |
| 輸出前確認的上下文超限（包括 HTTP 400） | 不冷卻該目標，嘗試下一個尚未嘗試的合格目標；耗盡後回傳第一個確認的 HTTP 400 上下文錯誤（其他狀態碼的上下文拒絕也會切換到下一個目標，但不會被保留）。 |
| 結構化 HTTP 400，明確拒絕 `user`、對 `reasoning.effort`/`reasoning_effort` 回傳不支援值、回傳模型特定影像輸入拒絕（`param: input`），或拒絕該路由無法讀取的輸入媒體（`unsupported_input_modality`） | 對於 reasoning effort 拒絕，在發送預算允許的情況下先在同一目標上嘗試下一個更低的已發布檔位；若所有檔位均未成功，在拒絕符合已識別的相容形式時於提交輸出前跳轉且不記錄冷卻時間，否則保持終止。其他列出的不相容直接跳轉且不記錄冷卻時間；參見下方選用參數相容性。 |
| 由行程內轉接器（`runTurn`）執行的 Responses 回合中，目前請求未宣告的第一個工具呼叫（在任何輸出與不可重播的副作用之前） | 讓該目標進入冷卻，並以相同的工具目錄跳轉到下一個目標。出現可見輸出或不可重播的副作用之後，拒絕即為最終結果。Chat Completions 與 Anthropic Messages 請求不受影響。 |
| 任何其他未分類錯誤 | 停止並回傳錯誤。 |

跳轉的目標在沒有設定 `cooldownMs` 時使用上游回退冷卻：請求速率限制代碼 `1302`/`1305` 為 5 秒，用量額度耗盡（不論 HTTP 狀態，包括 502）或憑證/計費失敗為 10 分鐘，其他情況為 60 秒。若上游回應包含有效的 `Retry-After` 值，opencodex 改用它；Codex 重設標頭與設定的 `cooldownMs` 優先於這些回退值。接受數字秒與 HTTP-date 值。明確的上游 `Retry-After` 最長為 24 小時；重設推導、設定與回退冷卻最長為 10 分鐘。

目前請求永不重試同一已嘗試目標。後續請求會略過它直到冷卻到期。若尚未嘗試任何目標且沒有合格目標，代理回傳 HTTP 503 並帶 `error.code = "combo_unavailable"`。

確認 HTTP 400 上下文拒絕後，若合格目標或傳送預算耗盡，會以 `context_length_exceeded` 回傳第一個此類拒絕，優先於後續可重試錯誤（包括配額錯誤）。這也適用於剩餘目標無法重播推理或缺少計費使用同意的情況。取消、後續致命拒絕和明確的備援政策拒絕仍會立即停止；不會向未獲同意的計費目標傳送請求。

:::note
Failover 是刻意受限的。它有助於目標特定的可用性、認證、配額與過載失敗；不會隱藏呼叫者錯誤或策略拒絕。
在非 combo 的 Responses 請求上，允許清單中的 xAI 政策 403 會在 Codex 將其當作傳輸失敗重試之前，改寫為 HTTP 200 `incomplete/content_filter`；參見 [xAI policy refusals](/zh-tw/reference/proxy-formats/#xai-policy-refusals)。Combo 跳轉仍把原始 HTTP 403 當作一次跳轉。
:::

## 預設推理 effort

當 combo 設定非 null 預設值且目標支援清單已知且非空時，`defaultEffort` 會補入省略的 `reasoning.effort`。目標支援設定值時保留該值，否則選擇不高於設定值的最高支援層級；若沒有更低層級，則使用最低支援層級。未知或空清單不會注入預設值。

預設值補入會保留既有 effort 與其他 reasoning 欄位。下述能力正規化可另外移除不支援的 effort/thinking 控制。預設值支援 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`；省略欄位或設為 `null` 可關閉注入。


## 混合 reasoning 能力

`reasoningEffortMode` 預設為 `"strict"`，發布所有目標 effort 清單的交集，包括明確空清單。`"adaptive"` 計算交集時排除空清單，讓混合 combo 保留選擇器。未知清單在兩種模式下都不限制目錄交集。

傳送時，明確空清單在兩種模式下都會移除 effort 與 thinking 控制；未知清單只在 adaptive 移除這些控制。`reasoning.summary` 與其他非 effort 欄位保持不變，已知非空目標仍按現有規則解析 effort。strict 的未知目標及一般 native Chat 的未知宣告保留呼叫者控制。預設值補入不會覆寫現有 effort，但能力正規化可移除不支援的控制。

## 加密的 v2 子代理任務

Codex v2 子代理有一個重要限制（[issue #92](https://github.com/lidge-jun/opencodex/issues/92)）。原生父代只能將新生成 worker 的任務以為原生 ChatGPT 後端鑄造的密文發送。外部供應商無法讀取該 payload。

對於此類請求，combo 將其合格目標過濾為規範的原生 ChatGPT 路由，包括可重試失敗之後。若 combo 無可解密目標，opencodex 在分派前停止並回傳 HTTP 400：

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

這保護任務不被送往一個會收到無法讀取指令的供應商。可讀的明文任務使用正常 combo 策略。

你有四個恢復選項：

1. 為子任務選擇原生 ChatGPT 模型。
2. 在 combo 中新增規範的原生 ChatGPT 目標。
3. 對跨不同供應商的委派使用 v1 介面。
4. 若你控制呼叫者，將任務以明文 v2 `agent_message` 內容重送。

關於 v1/base/v2 模式與完整的加密任務工作流程，請見[子代理介面](/zh-tw/guides/sub-agent-surface/)。

<a id="operator-model-profiles-and-cost-tiers-for-jev"></a>

## JEV 的營運者模型設定檔與成本層級

每個 JEV 目標可帶有選用的 `modelProfile` 備註（最多 512 個字元）與選用的相對成本層級 `costTier`（`"low"`、`"medium"` 或 `"high"`）。預設情況下，沒有內建設定檔的目標仍描述為能力未指定。TypeSafe、System One 與模型決策會透過 `state.operator_notes` 收到備註，而 Decisions 選項描述會附加原始備註。在 JEV combo 上設定 `decisionTrustModelProfiles: true` 後，會依後端套用受信任設定檔契約：

- TypeSafe 與 System One：若不存在內建設定檔，去除前後空白的備註會填入該目標的 `instructions.model_profiles` 項目。內建設定檔仍具權威，營運者備註只補充而不取代它。
- Decisions 端點：各選項描述改用解析後的設定檔（內建設定檔，不存在時則為營運者備註）取代原始備註。
- opencodex 模型：僅在開關啟用時，各選項描述才包含解析後的設定檔。若擴充後的模型酬載或序列化呼叫封套（包含選用 reasoning 欄位）超過 64 KiB，後端會從原始含配額資料的列重試且不定義受信任設定檔擴充。重建的請求只有在不超過 64 KiB 時才會傳給模型；否則 JEV 不呼叫模型，直接傳回 `invalid` 備援結果。

開關未設定或為 `false` 時不會加入受信任設定檔擴充；若成本層級也省略，決策酬載保持不變。

`costTier` 是營運者選用的相對資源成本層級：`"low"`、`"medium"` 或 `"high"`。存在時會作為 `cost_tier` 加入結構化條件，並在描述條件、Decisions 選項描述與模型後端選項描述中加入相對成本說明；絕不會改變資格、fallback 順序、effort 允許清單或供應商計費與配額政策。`decisionTrustModelProfiles` 未設定或為 `false` 且省略 `costTier` 時，決策酬載保持不變；`null` 可透過 API 或 `--targets-file` 清除 `costTier`。兩者都僅適用於 JEV 且需明確啟用。

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

請在現有 JEV combo 上執行此命令。

## 管理 combo

### 儀表板

開啟本機儀表板並選擇 **Combos**。該工作區可建立、編輯、重新命名與移除 combo。模型選擇器包含隱藏模型；顯示／隱藏設定僅影響對外模型清單，不影響 Combo 內部選擇，選取隱藏模型也不會將其對外顯示。目標選擇器仍排除已停用的供應商、巢狀 combo 與僅提供決策服務的 JEV 供應商。

每個目標也會顯示即時額度徽章：**可用**、**額度已用盡**或**額度未知**。只有當每個可用目標均有目前有效的伺服器確認，顯示其所設定憑證的推論限額已耗盡時，編輯器才會因配額而停用儲存與建立。僅供顯示的帳戶、模型、搜尋與 MCP 配額，以及缺失或已過期的路由依據，都不會觸發此限制。此限制會在適用的重設時間或資料有效期限結束時解除，並在頁面變為作用中或可見狀態時重新檢查；重新整理會同時重新載入 Combo 資料與配額。

### CLI

主要指令為：

```bash
ocx combo list
ocx combo show <id>
ocx combo set <id> --targets provider/model[:weight],...
ocx combo remove <id> --yes
```

`set` 也接受 `--strategy`、`--sticky`、`--effort`、`--alias`、`--display-name`、`--description` 與 `--rename-from`。用 `-` 作為 `--effort`、`--alias`、`--display-name` 或 `--description` 的值可清除該欄位。`create` 與 `update` 為 `set` 的別名；`delete` 為 `remove` 的別名；且相同子指令在 `ocx route combo` 下也可用。

### 管理 API

無頭客戶端在 `/api/combos` 上使用 `GET`、`PUT` 與 `DELETE`。`GET` 列出規範化的 combo 定義，`PUT` 建立或取代一個（且可重新命名一個），`DELETE` 接受 id 查詢參數。認證與請求/回應細節請見
[管理 API 參考](/zh-tw/reference/management-api/)。

完整的持久化設定請見[設定](/zh-tw/reference/configuration/)。

## 設定參考

Combo 儲存於頂層 `combos` 物件中，以 combo id 為 key：

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| 欄位 | 必填 | 預設值 | 規則 |
| --- | --- | --- | --- |
| `targets` | 是 | — | 已設定 `{ provider, model, weight? }` 目標的非空有序陣列。重複的供應商/模型對會被拒絕。 |
| `targets[].weight` | 否 | `1` | 1 到 10,000 的整數。由 `round-robin` 與 `random` 使用；`failover`、`least-used` 與 `reset-window` 忽略。 |
| `strategy` | 否 | `"failover"` | 可用值為 `"failover"`、`"round-robin"`、`"random"`、`"least-used"`、`"reset-window"`、`"jev"`。JEV 只決定第一個符合條件的目標與 effort；後續嘗試由一般 Combo fallback 處理。 |
| `stickyLimit` | 否 | `1` | 僅適用於 `round-robin`：每次選擇的成功請求數，1 到 100 的整數。 |
| `defaultEffort` | 否 | `null` | `low`、`medium`、`high`、`xhigh`、`max` 或 `ultra`；僅在呼叫者省略 effort 且目標宣告支援時套用。 |
| `reasoningEffortMode` | 否 | `"strict"` | `strict` 或 `adaptive`；選擇混合能力交集及目標層級控制正規化。 |
| `alias` | 否 | 無 | 可選的修剪後公開模型 id；使用上述別名規則。空值儲存為無別名。 |
| `description` | 否 | 無 | 僅供 catalog 顯示的列描述，最多 128 個字元且不含控制字元。未設定時保留產生的 `Routed via opencodex → combo (combo).` 文字。 |

## 疑難排解

### 為什麼 `combo/<id>` 回傳 404？

Combo id 未知。回應為 HTTP 404 並帶 type `invalid_request_error`。執行 `ocx combo list`、檢查拼字與大小寫，並確認你的管理指令寫入的是同一個接收模型請求的執行中 opencodex 實例。

### 為什麼我得到 `combo_unavailable`？

每個目標目前都不合格：例如其供應商已停用、冷卻中、已為此請求嘗試過，或加密 v2 任務排除它。檢查目標供應商狀態與近期上游錯誤。對於冷卻，先遵循觀察到的 `Retry-After` 值，再依序遵循 Codex 重設標頭與設定的 `cooldownMs`；兩者皆無則套用上游回退值（請求速率代碼 `1302`/`1305` 為 5 秒，用量額度耗盡——不論 HTTP 狀態——或憑證/計費失敗為 10 分鐘，其他情況為 60 秒）。明確的 `Retry-After` 最長 24 小時，其他冷卻最長 10 分鐘，然後重試。

### 為什麼我的別名被拒絕？

先檢查別名文法與保留名稱。重複別名或無效形狀以 HTTP 400 拒絕；第一段為已設定 Codex 帳號命名空間的斜線別名以 HTTP 409 拒絕；請選擇不同的別名命名空間。CLI 與儀表板會顯示伺服器的精確驗證訊息。

### 為什麼 failover 在第一個錯誤後就停止了？

該錯誤是終端的而非目標特定的。修正無效輸入、處理策略拒絕，或更正被拒的請求來源。Combo 對那些情況不會跳轉。

## 選用參數相容性

一般 400 錯誤仍會終止請求，但 OpenRouter 的不透明提供者包裝（帶有數字 `code: 400`、無 `type` 且 `metadata.raw: "ERROR"` 的 `Provider returned error`），或明確拒絕 `user`、對 `reasoning.effort`/`reasoning_effort` 回傳不支援值、回傳模型特定影像輸入拒絕（`param: input`），或拒絕該路由無法讀取的輸入媒體（`unsupported_input_modality`）的結構化錯誤，以及完全相符的供應商包 `{"code":"invalid-argument","error":"Invalid reasoning effort."}`，可在輸出提交前跳轉。當 combo 目標拒絕所請求的 reasoning effort 時，combo 首先在共用發送預算內、每次拒絕退一個檔位地在該目標上重試下一個更低的已發布 effort 檔位；這適用於所有識別出的 effort 拒絕。如果更低檔位均未成功，符合上述形式之一的拒絕將前進到另一個目標而不冷卻被拒絕的目標，在下一檔位無剩餘發送額度時保留該目標的原始 400；其他 effort 拒絕保持終止。以 `unsupported_input_modality` 拒絕媒體的路由以相同方式跳轉。這些是針對該請求的不相容，並非目標不健康的證據。直接請求保留其單次 effort 降級修復。相容性復原不會隱式將 `none` 改為其他 effort，也不會將 combo 跳轉擴大到任意無效請求。安全政策拒絕、取消及已開始的輸出仍不可重播。單目標請求仍回傳未解決的上游拒絕。

[Canonical compatibility details](/guides/combos/#request-local-target-compatibility).

## 冷卻復原預約

透過 `cooldownReprobe: { enabled: true }` 啟用的復原嘗試只屬於預約它的請求；其他請求仍受已儲存的冷卻限制。預約會在冷卻等待與 JEV 選擇期間保留。目標在等待期間重新可用時，只要其冷卻紀錄沒有變更，就仍可重試；新的冷卻紀錄會使該目標的預約失效。成功後，只清除實際回應目標未變更的冷卻紀錄；未嘗試的目標與新的失敗仍保留冷卻。供應商停用、配額、請求資格與取消檢查仍然生效。請參閱[設定與限制](/guides/combos/#retry-all-cooled-targets-opt-in)。

## 建議組合

在組合工作區，可以為多個供應商共用的模型產生容錯移轉草稿，或將缺少的目標加入現有組合。關閉的卡片會在目前的瀏覽器中隱藏。排除的供應商儲存在 `config.json` 的 `comboSuggestionExcludedProviders` 中。現有成員會保留，按量計費的建議目標遵循授權規則。
