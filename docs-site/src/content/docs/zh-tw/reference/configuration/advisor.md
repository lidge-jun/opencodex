---
title: 顧問
description: 獨立專家諮詢，支援 manual、preflight 與依據證據的 adaptive 策略。
---

顧問是一個獨立的專家模型，審閱 Worker 的任務並返回建議。OpenCodex 端到端地擁有整個諮詢過程：代理向 Worker 的回合注入合成的 `advisor` 工具，自己透過正常路由權威執行諮詢，並回注建議使原 Worker 繼續。Worker 無需委託、無需 spawn 任何東西、也不攜帶 provider 憑證。

這與子代理面（見[代理設定](/zh-tw/reference/configuration/agents/)）不同：子代理是透過 Codex 協作工具由 Worker 發起的委託。對經代理路由的 Worker，顧問是用戶端不可見的代理側 sidecar —— 即使從不 spawn 的 Worker 也能獲得建議。

## 外部用戶端與完整上下文

`autoMountMcp` 預設為 `false`。使用 `ocx advisor set --auto-mount-mcp on` 跟隨相容路由，或以 `--mcp-clients <ids>` 指定用戶端。`auto` 清除明確清單，`none` 不選擇用戶端。外部用戶端可透過 `ocx advisor mcp` 使用 `consult_advisor`，或以 `ocx advisor consult --question "..."` 啟動並用 `ocx advisor consult --consultation-id <id>` 查詢。需要目前版本的同意。

`context` 分享有限的上下文。`question-only` 只傳送問題，並暫停自動諮詢。`full` 放寬上下文限制。只有在 `full` 模式下，操作人員才能附加相符的本機紀錄。可透過 CLI 的 `--task-id` 指定紀錄，也可在管理 API 中提供 `sessionId`、`taskId`，或透過 `transcriptPath` 指定允許的路徑。MCP 的工作階段與任務 ID 僅用於計算調適型政策下的諮詢次數。透過 MCP 諮詢時，請在 `question-only` 模式下將所需資料填入 `question` 欄位，在 `context` 或 `full` 模式下填入 `context` 欄位。若找到紀錄，其內容與工具結果可能會傳送給顧問供應商。

`timeoutMs` 是無資料逾時，收到資料會重設計時器。總上限為 `max(4 × timeoutMs, 600000 ms)`；預設 600000 ms，可設定最大值 1800000 ms。

## 僅傳送問題

要減少重複輸入，請在顧問頁面啟用 **僅傳送主模型的問題**，或執行：

```sh
ocx advisor set --context-mode question-only
```

此選項只傳送固定顧問指令和主模型的問題。問題最多保留 2,000 字元，超長時附加截斷提示。OpenCodex 不自動附加任務、對話歷史、工具結果、工具目錄、主模型身分或修復證據。主模型必須補充必要背景。空問題不會送往顧問模型。此模式暫停 preflight 和 adaptive 自動諮詢；主動諮詢、共享確認與現有次數限制仍然生效。預設值 `context` 保留下述上下文共享行為。使用 `--context-mode context` 可恢復。

## 設定

在儀表板 **Advisor** 頁面從目錄選擇專家模型。選擇器原樣儲存原生、供應商、指定帳戶、自訂和組合模型的識別碼。已停用和等待初始選擇的模型不會作為新選項。已儲存但不在可選目錄中的識別碼會保留並顯示警告，直到您選擇其他模型或清除。目錄載入失敗時保留目前選擇並提供重試。請選擇能回傳文字建議的模型；目錄不保證諮詢相容性。CLI 和 API 仍接受路由器支援的模型字串。

```json
{
  "advisor": {
    "enabled": true,
    "model": "gpt-6-astra",
    "effort": "max",
    "policy": "preflight",
    "contextSharingConsent": "v1"
  }
}
```

| 欄位 | 類型 | 預設值 | 意義 |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | 總開關。關閉時請求路徑上沒有任何 advisor 行為。 |
| `model?` | `string` | — | 專家模型。任何路由權威接受的模型字串：裸原生模型（`gpt-6-astra`）、明確 `provider/model`（`anthropic/claude-sonnet-4-6`、`xai/grok-...`）或帳戶限定的原生模型。完整支援跨 provider：Worker 與 Advisor 無需同屬一個 provider。 |
| `effort?` | `string` | `"max"` （`goal` 未設定時為 `"low"`） | Advisor 呼叫的推理強度（`low` 至 `ultra`）。 |
| `policy?` | `"manual" \| "preflight" \| "adaptive" \| "goal"` | `"manual"` | 何時諮詢顧問。 |
| `contextMode?` | `"context" \| "full" \| "question-only"` | `"context"` | 上下文共享方式。`question-only` 要求主模型主動提問，並暫停自動諮詢。 |
| `maxConsultationsPerTask?` | `integer` | `3` | 自適應任務諮詢上限（1–3 次嘗試），包含手動呼叫。 |
| `timeoutMs?` | `number` | `600000` | 回環諮詢逾時。 |
| `contextSharingConsent?` | `"v1"` | 缺省 | 操作者同意把任務上下文傳送給所設定的顧問 provider。只有 `"v1"` 是目前版本。缺省、過期或其他值都表示不傳送任務內容。`enabled: true` 本身不是同意。 |

透過儀表板的 **Advisor** 頁面或 `ocx advisor status|on|off|set --model <model> --effort <effort> --policy <manual|preflight|adaptive|goal>` 管理。

`goal` 透過 CLI 設定，僅在支援的 Codex 自動目標續作輪次評估進度及完成候選。最終驗證和目標狀態更新由主模型負責。 [English reference](/reference/configuration/advisor/#goal-review).

沒有目前同意時，`ocx advisor on` 不會開啟跨 provider 傳送：它會印出揭露並停止。`ocx advisor on --ack-context-sharing` 與 `ocx advisor consent` 記錄 `v1`。`ocx advisor consent --revoke` 會移除同意。尚未發出的諮詢會被阻擋，但已經發出的諮詢無法取消，已經離開代理的上下文也無法收回。`ocx advisor set` 不授予同意。儀表板上的同意核取方塊預設不勾選。

## 策略

- **`manual`** — 僅當 Worker 明確呼叫合成的 `advisor` 工具時諮詢。該呼叫由代理攔截，客户端不可見，也不會作為本地工具執行。
- **`preflight`** — OpenCodex 會在每個任務自動嘗試一次額外諮詢。諮詢失敗時，Worker 會繼續執行任務。何時可以重試取決於失敗原因。當 Worker 產出第一份方向性證據（最新使用者訊息之後的助手工具呼叫或工具結果）時，代理會諮詢顧問並在 Worker 下一回合之前注入建議 —— 即使 Worker 從不呼叫該工具。觸發條件是確定性的、有文件記載的近似規則，不是語義級「模型卡住了」偵測器。

## 同意

在操作者記錄上下文共享同意 `v1` 之前，不會傳送任務上下文。此欄位有版本，以便日後揭露範圍擴大時改用 `v2`，而不是沿用這次授權。執行期會強制執行。缺少或過期時顧問不可執行（`advisor_context_sharing_consent_required`），編碼請求本身繼續。Worker、顧問模型，以及任務文字裡的字串都不能授予同意。

## Advisor 能看到什麼

一次諮詢可能傳送：

- 最新的使用者任務
- 已解析會話中可見的使用者、助理和開發者文字
- 工具呼叫與工具參數
- 工具結果
- Worker 的工具目錄和描述
- Worker 身分與所設定的顧問模型
- Worker 呼叫 `advisor()` 時的選用焦點問題

所設定的顧問 provider 可能與 Worker 的 provider 不同。

諮詢同時遵守呼叫者擷取的 API key 模型範圍、付費 combo 同意與裝置 fallback 限制，以及 Advisor 自身准入金鑰的主機限制：設定時為 `OPENCODEX_API_AUTH_TOKEN` 或本代理接受的服務 token 檔案，否則為第一個設定的 API key。只有在最後這種情況下金鑰順序才有影響：請把能存取 Advisor 模型的金鑰放在第一位，否則每次諮詢都無法使用。設定了環境或服務 token 時，由該 token 決定諮詢。這些規則同樣適用於 combo 選擇、巢狀決策模型與重試。如果這些規則使諮詢無法進行，Worker 仍會繼續執行任務。

例如，`allowMeteredComboTargets: false` 的 `laptop` 金鑰無法透過 Advisor 在計費 combo 目標上花費，`fallback.devices.laptop.provider: false` 也會阻擋 Advisor 的 provider fallback 跳轉。沒有金鑰的 loopback 呼叫者仍需要 combo 的 `allowMeteredTargets: true` 選擇加入。當兩個金鑰都設定 `allowMeteredComboTargets: true` 且 combo 設定 `allowMeteredTargets: true` 時，即使經由公開綁定的 loopback 監聽器，Advisor 也能使用計費目標。伺服器在驗證請求時擷取呼叫者政策，早於等待本文容量或讀取本文；之後的金鑰或 fallback 編輯無法擴大該次諮詢。這也涵蓋路由的視覺輔助、compact 請求及其決策模型，以及 WebSocket 回合內的每次候選重試。每個新的 WebSocket 回合會擷取自己的政策。

OpenCodex 不會把 provider API key、Authorization 標頭、OAuth token、僅後端使用的設定密鑰、行程環境或隱藏的思維鏈寫進該提示，也不會解密或轉送加密的 provider 私有推理。**任務內容不做通用脫敏。** 貼進任務的金鑰、工具讀到的檔案裡的秘密、工具或日誌印出的 token 都可能被傳送。OpenCodex 不執行通用 DLP。

## 權威

手動建議是 Worker 自己發出的 `advisor` 呼叫所對應的工具結果。結果是一個 JSON 物件。`advice` 是顧問模型的文字。`status` 由執行期寫入。

基於 fetch 的 Web 搜尋回合中，只有實際生效的 `tool_choice` 允許合成 `advisor` 工具時，搜尋迴圈才會提供該工具並攔截手動諮詢呼叫。將 `allowed_tools` 限制為 `web_search` 不允許手動諮詢顧問。啟用託管搜尋不會擴大此工具權限範圍。

自動建議的 JSON 內容放在獨立的 user-role 建議訊息中。developer 訊息只保留固定的執行期傳輸說明，顧問產生的文字不會進入 developer/system 內容；OpenAI Chat 與 Anthropic 都能傳遞它，不需偽造工具呼叫。JSON 跳脫能防止結構突破與欄位偽造，但不能保證模型忽略自然語言中的惡意指令。專門的諮詢結果協定可進一步區分建議與使用者請求。每個請求最多進行 3 次諮詢與 4 次 Advisor worker 續寫。諮詢額度耗盡後移除 advisor 工具，重複呼叫只允許一次攜帶上限結果的最終續寫；再次呼叫會以 502 advisor_continuation_limit 結束，不再傳送隱藏的 worker 請求。空完成重試共用此上限。

抑制不讀取顧問字串。自動去重只看伺服器端帳本。複製了傳輸文字的 developer 訊息也不能抑制 preflight。

## 成本與記帳

每次諮詢都是真實的額外模型呼叫。它以 **advisor 模型**計入用量 —— 絕不併入 Worker 的 token 計數 —— 並且每次諮詢會寫一條帶觸發方式、時長、狀態和用量的 `[advisor]` 日誌行，因此 advisor 呼叫永遠可以從日誌中證明。

## 失敗行為

遇到限流、存取遭拒或模型遭拒時，OpenCodex 會暫停同一任務與設定下的自動諮詢和合成 Advisor 工具呼叫至少一小時。如果 `Retry-After` 要求等待更久，就採用較長的期限。Worker 繼續執行任務，不會反覆收到自動失敗通知。已請求的工具呼叫會收到簡短結果。若沒有穩定的任務識別碼，暫停僅在目前的請求內生效。變更設定後可以重試，也可以透過 CLI 或 MCP 明確要求諮詢。逾時等其他故障仍會傳回無法使用的通知。取消、停用、未設定模型或缺乏目前有效的同意時，不會加入自動通知。未經同意的手動呼叫會提示需要同意，不會傳送上下文。工作階段繼續使用原有的主要模型。

外部諮詢失敗且設有重試等待時間時，API 會傳回 `backoffStartedAt`（以毫秒為單位的 Unix 時間戳記）和 `backoffMs`（以毫秒為單位的等待時間）。MCP 訊息會以 UTC 顯示應避免自動重試的截止時間。若日期超出可表示的範圍，則顯示等待時間。使用相同 ID 查詢結果不會延後截止時間，也不會額外消耗次數。採用自適應原則時，新諮詢會計為另一次嘗試。

諮詢完成後，可在 30 分鐘內向同一個 Proxy 查詢結果。Proxy 會在後續處理諮詢或結果查詢時清除過期項目。ID 過期或 Proxy 重新啟動後，查詢結果會傳回 `404`，不會重新傳送問題。

## PR1 限制

- 原生 OpenAI passthrough 回合（ChatGPT 池 Worker）不會獲得合成工具；advisor 支援覆蓋路由（translated）provider。preflight 諮詢適用於 run-turn 介面卡；工具不適用。
- 翻譯後的 `/v1/messages` 請求（例如將 Claude Code 路由至翻譯 provider）與 `/v1/responses`、`/v1/chat/completions` 一樣取得合成工具與 preflight 諮詢。`policy` 與上下文共享同意遵循相同規則，設定從目前組態讀取，因此撤銷同意會阻止進行中的請求發起尚未送出的諮詢；它不會取消已送出的諮詢，也無法收回已離開代理的上下文。
- 不提供語義卡住偵測、任務完成複核、升級分層、多專家或投票；自適應觸發只使用已觀察到的工具證據。
- preflight 去重帳本是行程內的；代理重啟後，進行中的任務可能再收到一次 preflight 諮詢。

## 依據證據的自適應諮詢與活動記錄

`adaptive` 在初始諮詢之外，只有同一工作目錄中的同一驗證命令失敗、後續檔案編輯成功、重新執行驗證仍失敗時才諮詢。成功驗證會清除對應失敗；編輯前已啟動的驗證不算修復後重試。初始與失敗階段分別去重，自動諮詢需要穩定的對話識別碼。工具須提供明確退出碼及配對的呼叫/結果；複雜腳本、批次呼叫、shell 修改及模糊輸出不觸發。

以 `ocx advisor set --policy adaptive --max-consultations 2` 設定預算。自適應模式中，手動與自動嘗試共用每項任務 1–3 次預算，服務端在發出呼叫前寫入 `OPENCODEX_HOME/advisor-budget.sqlite`，重啟或切換 Worker 不會歸零。僅儲存任務摘要、次數及到期時間，首次呼叫後 24 小時到期；最多保留 512 項任務。預算無法使用或耗盡時 Worker 繼續執行。已發出的失敗或取消呼叫仍可能計費，因此不退還額度。缺少穩定識別碼時僅保留請求級手動呼叫。

Advisor 頁面與 `ocx advisor activity --json`（`GET /api/advisor/activity`）顯示目前程序最近 24 小時內最多 100 筆呼叫中繼資料，可見時每 5 秒更新。包括原因、狀態、模型、耗時、已回報的輸入/輸出 Token、要求及介接器映射的推理等級；不存任務內文、命令、建議或對話識別碼，重啟即清空。映射僅代表介接器發出的參數；未回報保持未知，不推測精確費用或建議採納情況。
