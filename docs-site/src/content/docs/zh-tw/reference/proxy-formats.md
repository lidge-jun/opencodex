---
title: 代理 API 格式
description: Responses、Chat Completions、Anthropic Messages、模型目錄、WebSocket、realtime 與 compaction 介面的 wire 層級參考。
---

opencodex 以多種客戶端方言呈現一個本機代理。Codex 客戶端可說 Responses API，OpenAI 相容的 app 可說 Chat Completions，而 Claude Code 可說 Anthropic Messages，而不需要每個上游供應商實作每種格式。

正常轉譯路徑為：

```text
客戶端方言 → 內部 Responses 模型 → 供應商 adapter → 供應商 wire 格式
供應商事件 → 內部 adapter 事件 → 客戶端方言
```

Responses 表示是橋接的中心。原生相容的路由可跳過部分轉譯並 passthrough 請求，但認證、路由、許可控制與回應安全仍在代理邊界發生。在[設定](/zh-tw/reference/configuration/)中設定監聽器與許可金鑰；當一個公開模型 id 應在多個目標間選擇時使用[組合](/zh-tw/guides/combos/)。

## 上游重新導向

攜帶憑證的模型、圖片、影片和搜尋請求不會自動跟隨 HTTP 重新導向，包括同源重新導向。請設定最終上游 API URL，而非會重新導向的別名。伺服器不會向重新導向目標再次傳送憑證或請求內文。各回應處理路徑保留原有的錯誤處理或轉送行為；原生 Responses 和 compact 路徑仍可向用戶端回傳原始 3xx 與 `Location`。用戶端的重新導向行為與此伺服器傳輸政策屬於不同邊界。

## xAI policy refusals

部分 xAI Chat Completions 拒絕不是以 HTTP 200 加 `finish_reason: content_filter` 回傳，而是以 HTTP 403 加上一句完全相符的拒絕語句（例如 `I can't help with that request.`）回傳。Codex 把 403 視為傳輸失敗，因此使用者回合不會被記錄，同一個請求會被重送。

在非 combo 的 Responses 請求上，OpenCodex 會把這種在允許清單中的 403 改寫為 HTTP 200 的 Responses 內容，帶有 `status: "incomplete"` 與 `incomplete_details.reason: "content_filter"`。改寫同時作用於 openai-chat 轉接器路徑與 openai-responses 直通（grok-4.6 / grok-4.5 OAuth）。串流使用相同的 incomplete 邊界。空白的 403 本文仍是錯誤。訂閱、點數、權限與 `not allowed to use this model` 的 403 仍是錯誤。Combo failover 仍看到原始的 HTTP 403。

## 未宣告的工具呼叫

在 Responses 端點上，當請求宣告了工具目錄時，原生直通回應若呼叫目錄之外由用戶端執行的工具，本回合會失敗而不會轉送該呼叫：串流回應傳送帶有錯誤碼 `undeclared_tool_call` 的 `response.failed` 事件，接著傳送 `data: [DONE]`；緩衝式 JSON 傳回 HTTP 502 與相同錯誤碼。拒絕發生在回應進入延續狀態之前。只有 `authMode: "forward"` 供應商或未宣告目錄的請求才略過這項拒絕。

Chat Completions 與 Messages 端點支援延後提供的工具目錄：用戶端可先宣告部分目錄，再透過自己的工具登錄表於執行期間探索其餘工具；完整宣告邊界由用戶端登錄表決定，而非轉譯後的目錄快照。目錄之外的呼叫會轉送給用戶端驗證；但針對明確空目錄 `tools: []` 的呼叫仍會被拒絕。這些拒絕在每種協定中都保留 `undeclared_tool_call`：

- **Chat Completions：**傳送包含帶有該錯誤碼的 OpenAI 格式 `error` 物件的 `data:` frame，然後關閉串流，不傳送成功完成訊號或 `[DONE]`；緩衝式 JSON 傳回 HTTP 502 與該錯誤碼。
- **Messages：**傳送 Anthropic `event: error` frame，內文為 `{ "type": "error", "error": { "type": "api_error", "code": "undeclared_tool_call", ... } }`，不傳送成功的 `message_stop` 或 `[DONE]`；緩衝式 JSON 傳回 HTTP 502 `api_error` 與該錯誤碼。確定性的目錄違規不會被回報為可重試的 `overloaded_error`（HTTP 529）。

此外，在所有輸入協定中，供應商回傳的 `default.` 命名空間呼叫都會正規化為用戶端宣告的裸名稱，即使延後目錄規則停用了上述拒絕檢查。

原生 Messages 也會辨識與 `tools: []` 一同提供的系統訊息行內工具定義。這些名稱在被永久移除前仍可呼叫，但不會授權其他用戶端工具。託管 MCP 呼叫和伺服器工具的參數串流保留原生格式。

## 端點概覽

| 客戶端介面 | 端點 | 成功的非串流結果 | 成功的串流或 socket 結果 |
| --- | --- | --- | --- |
| OpenAI Responses | `POST /v1/responses` | Responses JSON | Responses SSE，或 WebSocket 上的 Responses JSON text frame |
| OpenAI Chat Completions | `POST /v1/chat/completions` | `chat.completion` JSON | `chat.completion.chunk` SSE，以 `[DONE]` 結束 |
| Anthropic Messages | `POST /v1/messages` | Anthropic `message` JSON | Anthropic Messages SSE |
| Anthropic token 計數 | `POST /v1/messages/count_tokens` | `{ "input_tokens": number }` | 不適用 |
| 模型探索 | `GET /v1/models` | 目錄或明確指定的 Desktop 快照 | 不適用 |
| 語音與 Realtime | `POST /v1/live`, `POST /v1/realtime/calls` | 中繼的 call-creation 回應 | 一個獨立的 sideband WebSocket 雙向中繼 frame |
| Responses compaction | `POST /v1/responses/compact` | 取代歷史 JSON | 不適用 |

## `POST /v1/responses`

這是原生 opencodex data-plane 結構。請求 body 必須是帶有非空 `model` 的 JSON 物件。`input` 可為字串或 Responses 項目陣列。

### 接受的請求欄位

| 區域 | 接受的結構 |
| --- | --- |
| 模型與輸入 | 必填的非空 `model`；可選字串 `input` 或項目陣列 |
| 訊息項目 | `user`、`developer`、`system` 與 `assistant` 訊息；字串內容或適合該角色的型別內容區塊 |
| 內容區塊 | Text、輸入圖片、輸入檔案、輸出文字、拒絕，以及 reasoning summary/text 區塊（在其父項目允許時） |
| 工具歷史 | `function_call`、`function_call_output`、`custom_tool_call` 與 `custom_tool_call_output` 項目 |
| 工具 | Function 工具加上鬆散的內建或代管工具項目；`tool_choice` 接受 `auto`、`none`、`required`、具名 function/custom 選擇、代管選擇或 `allowed_tools` |
| Reasoning | `reasoning.effort` 與 `reasoning.summary`（`auto`、`concise`、`detailed` 或 `none`） |
| 接續與快取 | `previous_response_id`、`store` 與 `prompt_cache_key` |
| 生成控制 | `max_output_tokens`、`temperature`、`top_p`、`stop`、`presence_penalty` 與 `frequency_penalty` |
| 服務與執行 | `stream`、`service_tier`、`parallel_tool_calls`、`instructions`、`metadata` 與 `user` |
| 延伸 Responses 欄位 | `background`、`include`、`prompt`、`text` 與 `truncation` 對相容路由被接受 |

未知的項目型別被接受為鬆散的型別項目以向前相容。轉譯的 adapter 僅處理它識別的項目型別，且可能拒絕其供應商無法表示的功能。

### JSON 與 SSE 輸出

在 `stream: true` 時，回應為 `text/event-stream`。橋接發出 Responses 事件如 `response.created`、output-item 與 text/tool delta，以及恰好一個終端 `response.completed`、`response.failed` 或 `response.incomplete` 事件。正常串流以 `data: [DONE]` 結束。

在 `stream: false` 或無 `stream` 時，相同的 adapter 事件被收集為一個 Responses JSON 物件。兩種形式都保留所選模型、輸出項目、終端狀態與 usage。

canonical ChatGPT Codex 路由的上游只接受 SSE，因此僅對上游請求使用 `stream: true`。OpenCodex
會在有界限制內驗證終端串流，再將其折疊成客戶端要求的 JSON 形式；明確的 `store` 值不會改變。
驗證失敗時會傳回錯誤，而不會以 HTTP 200 傳回部分 JSON。限制為每個 frame 4 MiB、transcript
與重建來源各 32 MiB、100,000 個 SSE frame，以及 10,000 個重建 output item。
`stallTimeoutSec` 同時控制第一個 body byte 與後續靜默間隔；當它是 `0`，或因本機 upstream
預設停用時，不會立即逾時，只保留獨立的 15 分鐘整體上限。串流客戶端的行為不變。

每個終端 Responses usage 物件都包含兩個 detail 物件，即使供應商未回報那些細節：

```json
{
  "input_tokens": 0,
  "output_tokens": 0,
  "total_tokens": 0,
  "input_tokens_details": { "cached_tokens": 0 },
  "output_tokens_details": { "reasoning_tokens": 0 }
}
```

可用時，`input_tokens_details` 亦可包含 `cache_write_tokens`。恆存在的 detail 物件是對嚴格 Responses 客戶端的相容性保證；零可能意指「未回報」，不一定是「供應商未執行此類工作」。

### 將回應與其請求日誌相互關聯

每個通過准入的 HTTP Responses 回覆都帶有 `x-opencodex-request-id` 標頭，其中保存代理產生、格式為 `ocx-<32 hex>` 的識別碼。它是將回應連結至請求日誌及用量報告中對應列的關鍵。

代理一律產生此值，並覆寫呼叫端提供或上游傳回的任何識別碼，因此它專屬於此代理，可安全信任為關聯鍵。該標頭列於 `Access-Control-Expose-Headers` 中，這讓瀏覽器中的 JavaScript 能跨來源讀取它；否則即使自訂 `x-` 標頭已在實際傳輸中，`response.headers.get()` 仍看不到它。

在認證或來源准入階段遭拒的 Responses 請求不會進入此包裝層，也不會帶有識別碼，因此缺少此標頭表示該請求在寫入日誌前已遭拒。

### 同路徑上的 WebSocket 升級

當 `websockets` 啟用時，客戶端可升級 `/v1/responses` 而非開啟 HTTP POST。認證與來源許可在 WebSocket 握手期間發生。它們不在每個 frame 內重複。

客戶端發送 JSON text frame：

```json
{
  "type": "response.create",
  "model": "provider/model",
  "input": "Hello",
  "tools": [],
  "generate": true
}
```

除了 `type` 之外的一切成為 Responses 請求 body，且代理為該回合強制串流。新的 `response.create` 取代並取消該 socket 上的前一個回合。
`response.processed` 被接受為 no-op 確認。無法解析或不相關的 frame 型別被忽略。

伺服器 frame 為 JSON text frame。成功的串流輸出使用會出現在 SSE `data:` 列中的相同 JSON payload，而無 SSE 封裝或 `[DONE]`。非串流的內部結果被重新框架為 `response.created`、零或多個 `response.output_item.done` frame，然後是終端 frame。錯誤使用此封裝：

```json
{
  "type": "error",
  "status": 502,
  "error": {
    "type": "upstream_error",
    "message": "..."
  },
  "headers": {}
}
```

帶有 `generate: false` 的暖機 frame 不呼叫上游。它回傳合成的
`response.created` 後接 `response.completed`，兩者皆有空的回應 id 且無輸出。

:::note
當 WebSocket 停用時，升級嘗試收到附帶代碼 `upgrade_required` 的 HTTP 426。Codex 將該握手結果視為回退到該 session 的 HTTP 的信號。它不是失敗的模型回合。
:::

## `POST /v1/chat/completions`

此端點接受帶有必填 `model` 與非空 `messages` 陣列的 OpenAI 相容 Chat Completions 請求。它將 system、user、assistant 與 tool 訊息轉譯為內部 Responses 項目；轉譯 function 工具、tool choice、圖片、reasoning effort 與支援的回應格式；執行正常 Responses 路由管線；然後將結果轉譯回來。

請求傳送到 `api.openai.com` 的 OpenAI Responses API 時，1 到 15 的輸出上限（`max_completion_tokens`，未設定時為 `max_tokens`）會以 16 傳送，這是該 API 接受的最小值。因此回應最多可能有 16 個 token。其他值維持不變。

結構化輸出是該轉譯的一部分：帶 `json_object` 或 `json_schema` 的 `response_format` 被轉發到路由的 `openai-chat` 模型。在 `POST /v1/responses` 上，等效請求欄位是 `text.format`：原生 Responses 路由在原始 Responses body 中保留它，並在模型路由到 `openai-chat` 供應商時轉譯為 `response_format`。列在供應商 `noStructuredOutputModels` 中的模型會在該 chat wire 上省略 `response_format`；同儕模型保留轉譯。未分類的後端收到該欄位並回傳自己的錯誤，而非由代理猜測其能力。

非串流輸出有 `object: "chat.completion"`。串流輸出使用帶有
`object: "chat.completion.chunk"`、choice delta、帶有 `finish_reason` 的終端 choice 與
`data: [DONE]` 的 SSE 物件。Tool-call 與 usage 資訊在來源事件帶有它們時被轉譯回來。

此端點的錯誤回應與串流錯誤框架使用由代理撰寫的訊息。代理會將供應商的失敗歸類為固定狀態，例如觸發速率限制、配額或額度耗盡、超出上下文視窗、模型無法使用、所在地區不受支援或需要帳戶驗證，並回傳該狀態對應的固定訊息。政策拒絕、重送拒絕與代理限制各有固定訊息。HTTP 狀態、`error.type`、`error.code` 與 `Retry-After` 的意義不變，因此依 `context_length_exceeded`、`insufficient_quota` 或 `rate_limit_exceeded` 等代碼分支的用戶端行為與先前相同。

由於內部執行路徑基於 Responses，供應商 adapter 可施加較窄的功能集。例如，所選 adapter 無法表示的請求功能以錯誤回傳，而非靜默變更其意義。

## `POST /v1/messages` 與 `count_tokens`

這些端點說 Claude Code 與相容客戶端使用的 Anthropic Messages 方言。多數請求被轉譯為 Responses、正常路由，然後轉譯回 Anthropic JSON 或 Anthropic SSE。

轉譯後的請求傳送到 `api.openai.com` 的 OpenAI Responses API 時，1 到 15 的 `max_tokens` 會以 16 傳送，這是該 API 接受的最小值。因此回應最多可能有 16 個 token。其他值維持不變。

原生 Anthropic passthrough 僅在以下全部為真時合格：

- 原生 passthrough 未在 Claude Code 設定中被停用；
- 請求的模型以 `claude` 或 `anthropic` 開頭；
- 請求帶有原生 Anthropic bearer 或 `x-api-key` 憑證；
- 在非回環 listener 上，請求還只透過 `x-opencodex-api-key` 攜帶有效代理許可；且
- 無設定的別名或模型映射為路由目標聲明該模型 id。

合格的請求以 Anthropic 方言轉發，使原生 beta 標頭、thinking 簽章與訂閱身分保持端到端。否則它走 Responses 往返。

專用許可標頭絕不轉發。`Authorization` 或 `x-api-key` 中的代理許可密鑰也會被移除，
而另一標頭中的真正 Anthropic 憑證會保留。以逗號合併的模糊憑證標頭會 fail closed。

`POST /v1/messages/count_tokens` 遵循相同的模型解析與 passthrough 決策。原生合格的請求被轉發到 Anthropic 的計數端點。其他請求使用基於 system 內容、訊息與工具的本機檔案式估計並回傳：

```json
{ "input_tokens": 123 }
```

無法解析的日期型 Desktop ID 也可能是探索結果中缺少的真實原生模型 ID。現有資訊不足以
解析該 ID 時，Messages 和 count-tokens 回傳 HTTP 503 及固定錯誤 `desktop_model_mapping_unavailable`；這不代表
模型無效。未知的舊版雜湊別名仍回傳 HTTP 400。兩種情況都不會移除日期或回退到其他路由。
已知 ID、已註冊映射、精確 `modelMap` 匹配及已識別的真實原生 ID 維持原有處理方式。
請重新整理模型探索或重新套用已連接 hub 的設定後再試；僅重試本身不能保證解決。

## `GET /v1/models`

未指定 `format=desktop-config` 時，使用以下一般目錄契約：

| 契約 | 觸發 | 頂層結構 | 模型 id 行為 |
| --- | --- | --- | --- |
| Anthropic 模型清單 | `anthropic-version` 標頭或 `?flavor=anthropic`，無 `client_version` | `{ "data": [...] }` 含 Anthropic model-info 項目 | Claude Code 收到可讀 id；Desktop 可收到其設定檔專屬的別名家族 |
| Codex 目錄 | `client_version` query 參數 | `{ "models": [...] }` | 原生與路由項目帶有更豐富的 Codex 目錄欄位、可見性、effort、WebSocket 與多代理中繼資料 |
| 普通 OpenAI 清單 | 無觸發 | `{ "object": "list", "data": [...] }` | 可見的原生 id 為裸 id；路由 id 為別名或 `provider/model` |

### Desktop 設定快照

`GET /v1/models?ids=desktop&format=desktop-config` 明確選擇 Desktop 快照，不依賴
user-agent。回應為 `{ "version": 1, "models": [...] }`，帶有 `Cache-Control: no-store`。
客戶端送出 `Accept: application/json`、`anthropic-version: 2023-06-01` 及現有資料存取憑證；
不需要管理員權杖，也不上傳設定檔。項目是 hub 發出的 Desktop 設定模型，不是 Codex 目錄列。

此格式與 `ids=cli` 或任何 `client_version` 一起使用時回傳 HTTP 400。未指定格式時，上述一般
契約維持不變。Messages API 關閉時回傳 `{ "version": 1, "models": [] }`；已連接的 Desktop apply
會視為無法使用，不寫入替代設定。回傳一般目錄而非版本 1 的舊 hub 不受支援，客戶端不會改用
本機產生的 ID。

快照仍是唯讀模型清單，不是金鑰輪換或設定檔上傳 API。Desktop 金鑰移轉、復原與中斷由既有
客戶端連線流程處理。輪換保留模型項目和選擇；CLI 的 `rotation` 區分 `committed` 與
`rolled_back`。中斷會還原管理設定，或對已確認的舊設定檔回報標準回退，同時保留使用者欄位和
後來有效的選擇。衝突或未完成的復原不會標為完成。需要重新啟動 Desktop 才會讀取磁碟變更；
中斷不會自動撤銷 hub 金鑰。參見 [Desktop 指南](/zh-tw/guides/claude-code/)。
thinking 重播與提示快取仍由獨立的 [#3719](https://github.com/lidge-jun/opencodex/issues/3719) 跟進。

## `POST /v1/live` 與 Realtime sideband

下方帳戶綁定說明適用於原生 Codex 用戶端。透過外部 API 金鑰使用語音轉寫及 GPT-Live，請參閱[英文音訊 API 規格](/reference/proxy-formats/#streaming-dictation)。

Connections > API keys 包含獨立的聽寫與即時語音區域。資料金鑰僅保留在表單記憶體中。聽寫會上傳選取的檔案；語音連線檢查不使用麥克風，而是等待工作階段確認。已設定不代表連線成功。

`POST /v1/live` 接受 ChatGPT/Codex App Frameless call-creation 介面。
`POST /v1/realtime/calls` 接受 OpenAI Realtime call-creation 介面。opencodex 選擇一個合格的 OpenAI 家族路由、為上游認證模式正規化 call-creation 請求，並中繼有界的回應。

在 call 建立後，客戶端可使用任何支援的入站形式加入 sideband WebSocket：

- `/v1/live/{callId}`
- `/v1/realtime/calls/{callId}`
- `/v1/realtime?call_id={callId}`

代理正規化上游 join URL，然後雙向透明中繼 text 與 binary frame。客戶端協定標頭被保留，而上游認證保持代理擁有。

## `POST /v1/responses/compact`

Compaction 為需要縮短長 Responses 對話的客戶端回傳取代歷史。

| 路由型別 | 行為 |
| --- | --- |
| 規範 ChatGPT 或官方 OpenAI 路由 | 以解析的帳號與模型認證將請求轉發到原生 `/responses/compact` 端點 |
| Explicitly opted-in custom `openai-responses` gateway | `supportsNativeCompactEndpoint: true` tries the native v1 endpoint for key/local/forward auth using the provider's normal Responses transport; HTTP 404 uses portable fallback; OAuth retains routed compaction and credential resolution |
| 其他路由模型 | 執行一個內部、非串流、無工具的 compaction 回合，帶有 `compaction_trigger`；需要恰好一個合成的 `compaction` 項目，其 `encrypted_content` 為 `ocx1:` 封裝；將該摘要解碼為 v1 取代歷史 |

The custom v1 capability is independent of v2 `supportsNativeCompactionTrigger` and
`decodesNativeCompactionBlobs` for replay. None grants canonical identity or caller credential
forwarding; cross-provider overrides remain portable. See the canonical
[provider configuration](/reference/configuration/providers/) before opting in.

原生 compact 回應以 32 MiB 上限緩衝，包含其宣告的 `Content-Length` 已超過限制的回應。Compact 專屬失敗包含：

| 狀態 | 型別或代碼 | 意義 |
| --- | --- | --- |
| 400 | `invalid_request_error` | 無效 JSON/body 結構或缺失模型 |
| 404 | `invalid_request_error` | 請求的模型無法被路由 |
| 499 | `client_cancelled` | 客戶端在中繼或緩衝時取消 |
| 502 | `compact_response_too_large` | 原生 compact 輸出超過 32 MiB |
| 502 | `upstream_error` | 連線、讀取或合成 compaction 回合失敗 |
| 502 | `invalid_response_error` | 合成回合未產生恰好一個有效、非空的 `ocx1:` compaction 項目 |

## 認證矩陣

在僅回送綁定上，data-plane 許可不需要設定的金鑰。在遠端綁定上，請使用下方矩陣。「專屬」意指 `X-OpenCodex-API-Key`；其他欄意指 `Authorization: Bearer ...` 與 `x-api-key`。

| 介面 | 專屬 | Bearer | `x-api-key` |
| --- | --- | --- | --- |
| `/v1/responses` HTTP 與 WebSocket | 接受 | 接受 | 被拒 |
| `/v1/responses/compact` | 接受 | 接受 | 被拒 |
| `/v1/chat/completions` | 接受 | 接受 | 被拒 |
| `/v1/messages` 與 `/v1/messages/count_tokens` | 接受 | 接受 | 接受 |
| `/v1/models` | 接受 | 接受 | 接受 |
| `/v1/live`、`/v1/realtime/calls` 與 sideband join | 接受 | 接受 | 接受 |

Responses 系列和 Chat 請求接受專用標頭或 Bearer 欄位中的代理金鑰。在原生路由上，所選的已儲存 Codex 憑證會取代 admission bearer；其他路由會移除該 bearer。代理金鑰絕不會用作 upstream 憑證。如果還要提供獨立的 provider bearer，請將代理金鑰放在專用標頭中。

沒有金鑰且不使用 OAuth 的 Cursor 路由可以使用呼叫端另外提供的 bearer，但不能使用代理 secret 或自動補入的 ChatGPT main 憑證。Combo/policy 選擇及實際發生的 shadow/thread-spawn 路由改寫不會將呼叫端的原始憑證傳遞給新目標。正規 OpenAI 路由僅在 JWT 包含 ChatGPT 帳戶宣告，且任何明確提供的帳戶標頭都與該宣告相符時，才可在內部路由變更後還原呼叫端的單一非代理金鑰 bearer。 將呼叫端驗證轉送至選用的 OpenAI sidecar 時，需要單一 JWT，以及明確提供且相符的 `chatgpt-account-id`。即使明確提供了帳戶標頭，opaque bearer 也不會跨路由變更還原。 除此之外，最終目標必須擁有自己的設定、OAuth 或已儲存憑證，否則請求會在本機失敗。只有 thread-spawn 標記而沒有路由變更時，不會移除憑證。

對於未設定金鑰的 Cursor Chat 請求，只有實際規劃了 OpenAI 輔助呼叫且存在標準的 Direct 候選時，才會補充已儲存的 main 驗證。無關的 Cursor 請求不會透過此流程佔用 native main，因此不會延遲設定檔切換。輔助呼叫憑證仍受啟動和切換保護限制，並與 Cursor bearer 分離。Pool 及明確指定帳號的輔助呼叫保留現有帳號選擇。

Claude replay 只會以目前 turn 已取得所有權的記憶體 snapshot 保留 main 憑證，並且僅在最終目標為正規 ChatGPT 路由時還原它。

:::caution
Data-plane 金鑰不是管理憑證。管理 API 使用獨立的管理秘密；請見[管理 API](/zh-tw/reference/management-api/)。絕不為兩個平面重用同一個秘密。
:::

## 常見錯誤詞彙

錯誤在需要時使用客戶端方言的封裝，但這些狀態／代碼意義是穩定的：

| 狀態 | 型別或代碼 | 意義 |
| --- | --- | --- |
| 401 | `authentication_error` | 必填的代理許可憑證缺失或無效 |
| 403 | `origin_rejected` | Responses/OpenAI data-plane 請求或 WebSocket 升級來自不允許的來源 |
| 503 | `combo_unavailable` | 所選組合中的每個目標都不可用、在冷卻中、停用或因其他原因不合格 |
| 400 | `unreadable_encrypted_agent_task` | 加密的 v2 worker task 沒有可處理它的合格規範 ChatGPT 目標或明確信任的 Responses 目標 |
| 426 | `upgrade_required` | Responses WebSocket 傳輸被停用或升級失敗；請使用 HTTP |

Anthropic 來源的失敗以 Anthropic 的錯誤封裝渲染，因此該方言上的來源拒絕是 403 `permission_error`，而非 OpenAI 風格的 `origin_rejected` body。

## 加密內容衛生

代理將真實的後端密文視為不透明。結構有效的密文被逐位元組保留：opencodex 不解密它、轉譯其內容，或為另一個供應商重新加密它。

某些 agent hook 在歷史上曾將明文控制文字放入 `encrypted_content` 插槽。為相容性，代理將該明文分離為 text 部分，同時保留任何結構有效的 Fernet run 不變。若 `agent_message` 在該修復期間失去所有加密部分，它成為普通使用者訊息。若目前的 v2 task 保持真正加密但所選路由目標無法讀取原生 ChatGPT 密文，opencodex 以 `unreadable_encrypted_agent_task` 失敗，而非發送不可讀的位元組給該供應商。關於 worker task 周圍的客戶端行為，請見[子代理介面](/zh-tw/guides/sub-agent-surface/)。

### 在既有對話中切換供應商

重放的推理項攜帶的 `encrypted_content` 只有產生它的供應商與憑證才能讀取。若 opencodex 知道該對話上一次由另一個供應商處理，它會在送出前移除這個 blob，並保留該項的摘要。若那個供應商還使用了不同的 endpoint 或憑證，該項的 `rs_…` id 也會被移除，因為它指向新目標查不到的項目。若 opencodex 無從得知，例如代理重新啟動之後，新目標會拒絕這個 blob：OpenAI 與 Azure OpenAI 回傳 `400 invalid_encrypted_content`。此時 opencodex 會去掉上一個供應商的推理狀態（blob 與 `rs_…` id）後只重送一次請求；保留 id 會導致 `Item with id 'rs_…' not found`。

這項復原適用於所有使用 Responses 協定的 adapter，因此 `openai-responses` 與 `azure-openai` 的行為相同。復原成功後，該對話在同一目標上的後續輪次會在接下來五分鐘內於首次送出前移除這些狀態。重送計入請求的一般傳送預算。一般的 400 與 429 不會以這種方式重送，5xx 也不會，只有一個狹窄的例外：對於攜帶加密工具輸出的請求，回應本文恰好是該解密拒絕的 502 會得到同樣的一次重送。第二次拒絕會原樣回傳給客戶端。遇到這種情況，請在目標供應商上開始新的對話。

## Codex 原生一般 Lite 請求的搜尋歷史

當最終送出的請求未宣告任何 hosted 搜尋工具時（`tools` 或 Lite `additional_tools` 中都沒有 `web_search` 或 `web_search_preview`，包括移除供應商不支援的 hosted 工具之後），所有 Responses 目的地都會將未被同一輸入引用的回放 `web_search_call` 歷史轉為下文所述的附標籤 assistant 參考說明，與是否啟用該選項無關。原生 Sol 對這類歷史會回傳通用 `server_error`（#7250），因此在其他模型上搜尋過的對話可以在目前請求沒有搜尋工具的路由上繼續。名為 `web_search` 的 function 工具不算 hosted 宣告。不會新增搜尋工具、重新搜尋或捏造結果；被同一輸入 `item_reference` 引用的項目保持結構化。已宣告 hosted 搜尋的請求保留結構化歷史，除非下述選項生效。

已宣告 hosted 搜尋的一般請求預設保留結構化 hosted-search 歷史，Responses Lite 請求也一樣。若要選用有損參考說明，請在 `config.json` 中設定 `providers.openai.projectResponsesLiteHostedSearchHistory: true`（必須是布林值，不能是字串 `"true"`）。此設定按供應商配置且預設關閉；省略或設為 `false` 時保留結構化歷史。即使已啟用，也只有最終目的地精確為標準 ChatGPT Codex `/responses` 且目前有效意圖明確選擇 Responses Lite 的一般請求及原生 v2 `compaction_trigger` 壓縮請求，才會將未被同一輸入引用的剩餘 `web_search_call` 歷史轉為附標籤的 assistant 參考說明。最終 `x-openai-internal-codex-responses-lite` 標頭值精確為 `true` 時選擇 Lite；明確的 `false` 優先於訊框中繼資料。沒有可辨識的標頭值時，採用有效字串 map 中 `client_metadata.ws_request_header_x_openai_internal_codex_responses_lite` 的 `true` 值，沿用既有 WS 中繼資料語意。非 Lite 或無法辨識的有效意圖保留結構化歷史；格式無效的中繼資料不會覆寫明確的 HTTP `true`。模型名稱、訂閱認證、缺少 hosted 宣告或僅有 `additional_tools` 都不會選擇此策略；不會為觸發轉換而改寫標頭或中繼資料。啟用後適用於新對話、分支、跨模型接續、快取未命中或重新啟動，且不依賴診斷設定。只有有效、同範圍的 bridge memo 能證明並先還原原始函式呼叫及結果；ID 前綴、模型名稱或缺少 memo 不能判定來源。同一輸入的 `item_reference.id` 精確指向某 hosted 項目時，該項目會保留；`store:false` 會先移除引用，剩餘 hosted 歷史可被投影。工具宣告、Lite `additional_tools`、選擇、用戶端呼叫／結果配對、推理／原生密文、非 hosted 順序及呼叫端原始歷史均維持既有契約。

這是只在上述明確啟用的 Lite 邊界內採用的**有損歷史策略**，不是 hosted schema 無效或所有上游錯誤都已修復的斷言。說明是非可信的 status/action 參考中繼資料，只複製 action 與頂層 sources 中允許的 URL/title/type，並非指令或網頁內文。每個字串最多 2,048 個 UTF-16 單位、每份清單 20 項、所有投影說明合計 65,536 個序列化位元組，超出後改用省略說明。已轉換項目的 ID 和未知欄位會被捨棄。HTTP/SSE 與 WS 共用一般請求的最終 builder。

公開 OpenAI API 與其他目的地不新增一般或 native-compact 投影。原生 `/responses/compact` 保留既有端點、帳號清理、官方不透明輸出路徑及結構化 hosted 歷史。Portable/routed 摘要沿用既有投影觸發條件與預設引用行為；共用 renderer 在這些既有路徑也保留允許的頂層 sources。不會新增重試、來源分類或 compaction summarizer。
