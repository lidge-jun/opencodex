---
title: CLI 供應商、帳號與模型
description: 供應商設定、憑證、配額與模型目錄指令。
---

這些指令設定上游供應商、認證帳號、管理憑證池，並控制暴露給 Codex 的模型目錄。

## 供應商

### `ocx provider <subcommand>`

非互動式供應商管理。Registry 項目依名稱播種；自訂名稱需要同時提供 `--adapter` 與 `--base-url`。

| 子指令 | 支援的旗標 | 動作 |
| --- | --- | --- |
| `list` | `--json`, `--jsonl` | 列出已設定的供應商與剩餘的 registry 項目。 `--jsonl` 為每個已設定的供應商輸出一行 JSON 物件。 |
| `add <name>` | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--default-model <model>`, `--set-default`, `--force`, `--json`, `--sync` | 儲存至本機。`--force` 允許覆寫；`--sync` 在 JSON 與一般輸出模式下都會嘗試同步。 |
| `edit <name>` | 供應商欄位旗標, `--json` | 編輯已驗證的即時供應商欄位而不替換金鑰池。 |
| `test <name>` | `--json` | 探測真實上游模型端點。 |
| `show <name>` | `--json` | 顯示設定，API 金鑰已遮罩。 |
| `remove <name>` | `--json` | 移除非預設供應商；最後一個供應商無法被移除。 |
| `set-default <name>` | `--json` | 選擇既有供應商作為預設。 |
| `selected <name>` | `--set <ids>`, `--clear`, `--json` | 讀取或更新供應商模型允許清單。 |
| `quota` | `--refresh`, `--json` | 讀取供應商配額報告。 |
| `presets` | `--json` | 列出儀表板供應商預設。 |
| `account-mode` | `pool`, `direct`, `--json` | 選擇池化或直接的 Codex 帳號路由。 |
| `import-cc-switch` | `--source <FILE>`, `--provider <id>`, `--apply`, `--restore`, `--allow-private-network`, `--json` | 從 CC-Switch SQLite（`cc-switch.db`）或舊版 JSON 檔案預覽、選擇性套用或還原無金鑰供應商項目。 |

預設的 `add`、`remove` 與 `set-default` 修改本機設定。修改執行中的代理需加 `--live`，線上刪除還需 `--yes`。`--sync --json` 同樣會在儲存後嘗試同步；失敗時保留儲存結果，以非零狀態結束，並回傳 `needsSync: true`。`--live` 不能與 `--sync` 同用。pacing 與 snapshot/apply 操作請見[英文指南](/reference/cli/providers-accounts/#snapshot-edit-and-apply-with-a-baseline)。

```bash
ocx provider list --json
ocx provider list --jsonl
ocx provider test ark
ocx provider add anthropic --api-key sk-ant-... --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx models --provider anthropic --json
ocx models live --provider ark --json
```

`--jsonl` 僅輸出已設定的供應商，每行一個 JSON 物件。每個物件的欄位與 `--json` 輸出中 `configured` 陣列的元素相同，不包含 `registryCount` 摘要。指令碼可以逐行處理這些物件。`--json` 與 `--jsonl` 不能同時使用。

### 無金鑰匯入 CC-Switch 供應商

```bash
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db
ocx stop
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db --provider my-provider --apply
# 在另一個終端機啟動代理（或執行 ocx ensure），再新增金鑰：
ocx start
printf '%s\n' "$API_KEY" | ocx account add-key my-provider

# 獨立的回滾路徑（先停止代理；僅移除未修改的無金鑰項目）：
ocx stop
ocx provider import-cc-switch --restore
```

`ocx provider import-cc-switch` 僅從一般本機 CC-Switch SQLite 資料庫或舊版 JSON 檔案投射明確白名單內的非機密中繼資料欄位（供應商 ID、應用類型、base URL、協定轉接器與預設模型）。為掃描輸入會暫時讀取來源與內嵌設定位元組，但金鑰／憑證欄位、自由文字顯示名稱與 TOML 註解會在位元組層級略過，絕不解碼為字串、寫入磁碟或記錄日誌，且暫存位元組緩衝區會在 `finally` 中清零。窄化 base URL 路徑規則（`http(s)://host[:port]` 配空路徑或 1–4 個小寫 `[a-z0-9._-]` API 路徑段，如 `/v1`、`/api/v1` 或 `/compatible-mode/v1`）與識別碼／模型語法檢查僅作為縱深防禦並拒絕不合規值（不回顯原值）。來源檔案透過 `O_NOFOLLOW | O_NONBLOCK` 描述元驗證單次開啟，SQLite 在記憶體中唯讀反序列化且不寫入暫存檔；具有多個硬連結（`nlink > 1`）的 SQLite 檔案會被拒絕以防透過別名路徑繞過附屬檔檢查，若同層 `-wal` 或 `-journal` 檔案非空則會拒絕匯入並提示先關閉 CC-Switch（或執行資料庫 checkpoint）再重試。請僅從受信任的本機 CC-Switch 來源檔案匯入，並在新增憑證前核對輸出的每個 ID、模型與 `baseUrl`：

- **預覽（預設）：** 需要 `--source <FILE>`，不寫入任何內容，回報發現、可用、衝突與無效項目數量。
- **套用（`--apply`）：** 需要 `--source <FILE>` 且代理已停止（`ocx stop`），在 Remote Link Child 上會被拒絕。重複指定 `--provider <id>` 可僅匯入所選項目，傳入 `--allow-private-network` 可允許迴路或私有網路 base URL。即使未事先預覽，`--apply` 也會在寫入無金鑰供應商項目與回滾日誌 `$OPENCODEX_HOME/cc-switch-provider-import-journal.json` 之前輸出每個匯入供應商的 ID、預設模型與目標 URL（文字模式輸出至 `stdout`，`--json` 模式輸出至 `stderr`）；存在使用中回滾日誌時再次執行 `--apply` 會被拒絕。核對輸出項目後啟動代理（在另一終端機執行 `ocx start` 或執行 `ocx ensure`），再透過 `printf '%s\n' "$API_KEY" | ocx account add-key <provider>`（管線標準輸入）或 `ocx login <provider>` 新增憑證。
- **還原（`--restore`）：** 獨立的回滾路徑（而非新增憑證的後續步驟），要求代理已停止（`ocx stop`），在 Remote Link Child 上會被拒絕，且不接受 `--source`、`--provider` 或 `--allow-private-network`。它會以唯讀位元組方式檢查 `auth.json`（無法讀取或格式損毀時安全保留），僅從使用中日誌移除仍維持匯入時無金鑰狀態、未被選為 `defaultProvider`，且未被路由、組合（combos）、回退策略（fallback policy）、OAuth 帳號或 API 金鑰參照的供應商。

## 認證

### `ocx login <provider>`

啟動供應商已註冊的登入流程。OAuth 供應商會開啟瀏覽器並在 `~/.opencodex/` 下儲存自動重新整理的憑證；API-key 登入供應商會開啟其金鑰儀表板、提示輸入金鑰、在可能時驗證它，並儲存產生的供應商設定。當名稱缺失或未知時，指令會印出目前接受的 OAuth 與 API-key 供應商 id。

在 `ocx status` / `ocx doctor` 回報需要重新認證或終端 refresh 失敗後，請使用相同指令**重新認證**（或在儀表板中使用 Reauthenticate）。Codex pool 帳號不是上面那些 OAuth／API key 供應商，但 `ocx login codex` 可以到達：它會轉到帳號池登入，所以 `ocx login codex --reauth` 等同於 `ocx account reauth codex`。儀表板的 Codex 帳號池（Reauthenticate）也可以。這條路徑跑在 proxy 內部，需要 proxy 正在執行。

```bash
ocx login xai
ocx login anthropic
```

### `ocx logout <provider>`

移除供應商已儲存的 OAuth 憑證。

## 帳號與金鑰池

### `ocx account <subcommand>`

透過執行中的代理列出並切換供應商帳號與 API-key 池。隨附的說明介面如下：

```text
Usage: ocx account <list|history|low-quota-events|quota|diagnostics|failover|current|use|clear|refresh|auto-switch|alias|preserve-signed-in|priority|pause|resume|pause-exhausted|reset-affinity|routes|pool|credits|use-remaining|quota-activation|login|reauth|code|cancel|remove|clear-cooldown|probe|add-key|import|import-orca|agy|reset-credits|grok-reset-coupons|anthropic-reset-grants|main> ...

list [provider]     Codex 帳號池、OAuth 帳號與 API 金鑰（識別碼依 API 回傳遮罩顯示）。
history openai <pool-account-id> [--limit <1-200>]  單一 Codex 帳號池帳號的近期路由決策。
current <provider>  顯示現用帳號或金鑰。
use <provider> <id|alias|main|auto> 切換現用憑證；'main' 選擇 Codex App 登入，'auto' 清除選擇，除非有帳號的 id 恰為此值。
clear <provider>  無條件清除 Codex 帳號的手動選擇。
refresh <provider>  強制重新整理 Codex 或供應商配額報告。
auto-switch <provider> <on|off|status|threshold N>  控制 Codex 或通用 OAuth 帳戶池的閾值。
alias <provider> <id|alias> <display-name|->  設定或清除帳號顯示名稱；'-' 表示清除。
priority <provider> <id|alias|main> [first|earlier|normal|later|last|-100..100|reset]  選擇順序；省略取值即讀取目前值。
pause <provider> <id|alias|main>  將帳號移出自動選擇。
resume <provider> <id|alias|main>  將暫停的帳號放回自動選擇。
pause-exhausted <provider>  暫停所有配額已用盡的帳號。
clear-cooldown <openai|anthropic> <id|alias|main>  清除上游失敗後設定的冷卻。
reset-affinity <anthropic|anthropic2> [--json]  確認所有工作階段綁定均已清除，即使沒有帳號也適用；帳號選擇與暫停狀態保持不變。請在 Home 執行；Remote Link Child 只會指出 Home，不會傳送請求。
pool <provider> [--strategy NAME] [--sticky N] [--json]
quota [provider] [--refresh] [--json]
diagnostics <provider> [--json]
low-quota-events [--limit N] [--json]
failover openai [status|<0-20>] [--json]
remove <provider> <id|alias|main> --yes  在存在檢查後移除已儲存的帳號或金鑰。
add-key <provider> [--label <label>]  僅從 piped stdin 讀取並新增金鑰。
login/reauth/code/cancel  從無頭 shell 執行瀏覽器或手動 code 認證。
reset-credits <id|main> [--confirm-account] [--json]  查看 Codex 重設額度。
grok-reset-coupons [<id>] [--json]  查看 Grok 重設券。
import <provider> --format <format> (--file <path>|--stdin)  從指定的外部格式匯入憑證。
import-orca --source <dir> --registry <file> [--apply]  預覽或套用來自 Orca 管理的 Codex home 的匯入。
main <doctor|list|register|add|reauth|switch|recover>  管理帳號池稱為 'main' 的 Codex App 登入。
Codex 池選擇套用於清除既有親和性後的下一個請求；進行中的請求保留其擷取的帳號。
```

除 `import-orca` 外，子指令都需要代理正在執行，CLI 自動解析其記錄的 runtime 連接埠；`import-orca` 的預覽完全在本機進行，而 `import-orca --apply` 需要代理已停止。`agy` 指令管理本機設定檔，除 `agy status` 外不需要代理執行。成功的操作離開 0。所有子指令遇到無效用法或未知供應商時都以 2 結束；使用 `--json` 時，拒絕訊息是 stdout 上的一個 JSON 物件。未知的帳號／金鑰 id 以 4 結束，不可達的代理或 API 失敗通常以 1 結束。但 `reset-affinity` 遇到 HTTP 404 時結束碼為 4，遇到 HTTP 409 時為 5；其他 API 失敗或未確認的結果則為 1。憑證欄位完全依管理 API 回傳的方式顯示（包含其遮罩）；原始 API 金鑰與 OAuth token 永不回傳。顯示便利性在客戶端合成，與儀表板相同：`main` 是 `openai` 帳號池中 Codex App 登入的 CLI 別名，無電子郵件的 OAuth 帳號顯示為 `Account N`，而 plan／label 欄位在 plan、遮罩電子郵件、label 與遮罩金鑰之間回退。

`--json` 帳號列使用此通用結構（不可用時省略可選欄位）：

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "masked": "sk-ab****wxyz",
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

### `ocx account list [provider] [--json] [--all] [--quota [--refresh]]`

即使主機沒有原生 Codex 主目錄，仍可列出已儲存的 ChatGPT 池帳號，包括在儀表板中及重新整理帳號時。
列出帳號不會建立 Codex 主目錄，也不會將原生主帳號登出。停用 Codex 用戶端整合不會停用對既有原生登入的額度觀測；
明確設定但無效的 `CODEX_HOME` 路徑仍會回報設定錯誤。若 `OPENCODEX_HOME` 儲存空間不安全，即使原生 Codex 主目錄不存在，也會回報錯誤。
解析預設 Codex 主目錄路徑時，若該路徑是檔案、目標不存在的符號連結，或父目錄無法遍歷，也會回報錯誤。

未指定供應商時，列出 Codex 池、OAuth 帳號與已設定的 API-key 池。除非存在 `--all`，否則空的供應商會被跳過。指定供應商時，僅列出該憑證家族。人類輸出使用 `PROVIDER TYPE ID PLAN/LABEL STATUS`；手動選擇的 Codex 列標記為 `selected`。有兩個以上的 Kiro 帳號時，收到 429 後可使用其他符合資格的帳號重試。主動選擇帳號時，供應商設定優先於全域的 `oauthAccountFailover.enabled`。此設定不影響收到 429 後的復原。`ocx account login kiro` 每次將一個帳號加入池中。空結果仍為成功。`--json` 回傳：

```text
{ accounts: AccountRow[], notes: string[] }
```

### `ocx account current <provider> [--json]`

顯示現用帳號或金鑰。無手動 pin 的 Codex 池回報自動最低用量選擇；另一個無現用憑證的家族回報該狀態並仍離開 0。`--json` 回傳：

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

### `ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]`

`auto` 會清除手動選擇，讓池重新依自身策略分配工作 — 但若 Codex 帳號的 id 恰為 `auto`，則精確 id 比對優先；`ocx account clear <provider>` 一律還原自動選擇。Codex 帳號可以用 `ocx account alias` 設定的別名代替 id 來指定；`priority`、`pause`、`resume`、`clear-cooldown`、`remove` 與 `alias` 亦然。對於 Codex 帳號，`auto`、`main` 和 `__main__` 為保留字（不區分大小寫），不能設為別名。OAuth 帳號與 API 金鑰的顯示名稱仍遵循原有規則。

選擇既有的 Codex 帳號、OAuth 帳號或 API 金鑰。對於 `openai`，`main` 選擇 Codex App 登入。Codex 池選擇清除親和性並套用於下一個請求，包含來自既有可見任務的請求；帶有工作階段 ID 的請求（包括一般 Codex CLI 和 App 回合及子代理），或錨定到直接父任務的無工作階段請求，其綁定在關閉時最後一次親和性儲存成功的情況下，代理正常重啟後可保留，閒置時間最長為 24 小時。更深層的無工作階段鏈和 Codex App 主要登入的綁定僅保留在記憶體中，重啟後會重新指派；驅逐、帳號刪除、重新登入、崩潰或親和性重置仍可能使任務未綁定，而進行中的請求保留其擷取的帳號。這僅控制池路由；Direct 模式繼續使用呼叫者擁有／原生的 main 憑證。基於用量的主動切換、401/403 重新認證、429/retry-after 冷卻、排除，以及 pre-output 429/402 失敗復原稍後可能選擇另一個合格的池帳號。當基於用量的切換關閉時，這些復原路徑仍然活躍。OpenCodex 在帳號變更後重播對話，但供應商端的 prompt cache 可能是冷的。未知的供應商離開 2，未知的 id 離開 4。
在 **401/403** 時，App 登入清除該帳號的行程本地親和性並要求重新認證。
在 **429** 時，opencodex 遵循 `Retry-After`、啟動帳號冷卻、清除親和性，並可能將請求輪換到另一個合格的池帳號。這些失敗轉換在 `autoSwitchThreshold: 0` 時仍然活躍；該設定僅停用基於用量的主動切換。
`--json` 回傳：

```text
{ ok: true, provider, type, activeId }
```

### `ocx account clear <provider> [--json]`

不解析帳號 id 即清除 Codex 帳號的手動選擇，即使存在名為 `auto` 的帳號仍有效。僅適用於 Codex 池；其他提供者類型沒有可還原的自動選擇。

### `ocx account pause|resume <provider> <id|alias|main> [--json]`

暫停或恢復 Codex、Anthropic、通用 OAuth 或 API-key 供應商池中的單一帳號或金鑰，包括
`google-antigravity`。在 Codex 池中，`main` 僅代表 Codex 內建帳號；OAuth 帳號必須用 id 或唯一別名識別。
已暫停的 OAuth 帳號不會參與請求選帳、429 輪替或主動 Token 刷新，也不能手動選取。
若暫停目前使用中的帳號，系統會在有其他可用帳號時切換過去。若全部帳號都已暫停，
需要該池的請求會回覆 403，直到恢復其中一個帳號。

Anthropic 和通用 OAuth 供應商可用帳號 id，或唯一且完全相符／不區分大小寫的別名識別帳號。
JSON 回應會提供帳號 id、暫停狀態與目前 active 帳號 id。

Anthropic 暫停不受帳號池啟用開關影響，包含工作階段綁定與 429 後繼選帳。
重新啟動或登入仍保留暫停，憑證與健康狀態不會清除，已送出的請求不會中斷。
刪除帳號會一併刪除暫停狀態；個別帳號的自動切換門檻不在此功能範圍內。

```bash
ocx account pause google-antigravity <account-id-or-alias>
ocx account resume google-antigravity <account-id-or-alias>
```

### `ocx account clear-cooldown <openai|anthropic> <id|alias|main> [--json]`

清除行程本地的失敗冷卻，但不變更已儲存的憑證。Codex 池帳號使用 `openai`，Anthropic
OAuth 帳號使用 `anthropic`；其他供應商會被拒絕。兩種形式都接受帳號 id 或唯一別名，
而 `main` 僅適用於 Codex 池。

```bash
ocx account clear-cooldown anthropic <id-or-alias>
```

即使沒有作用中的冷卻，命令也會成功，JSON 中的 `cleared` 為 `false`。清除 Anthropic
冷卻也會推進帳號 generation，因此舊的 quota probe 無法恢復已清除狀態或發布過期的配額資格。

### `ocx account refresh <provider> [--json]`

對於 Codex 池，請使用 `ocx account refresh openai [--json]`。它強制重新整理帳號配額並印出可用的週／月百分比與重置時間；缺失的配額資料被回報為未知，而非 0%。其 JSON 封裝為 `{ accounts: AccountRow[] }`，每個 Codex 列上有 `quota`。

對於 OAuth 與 API-key 供應商，這會強制重新整理供應商配額報告端點；它不是 token 重新登入或普通的帳號清單重新讀取。`--json` 回傳
`{ provider, report: ProviderQuotaReport | null }`。無支援配額報告的供應商會印出
`no quota report available for <provider>` 並離開 0。未知供應商離開 2，管理 API 失敗離開 1；失敗或逾時的上游配額探測會降級為 null 或過時報告（離開 0），與儀表板的配額列一致。

### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

設定 `openai` Codex 帳戶池的閾值，或儲存通用 OAuth 帳戶池的閾值。`on` 儲存 80%，`off` 儲存 0%，`threshold <n>` 接受 0–100 的整數。使用 API 金鑰的供應商和無效值會被拒絕。

在通用 OAuth 帳戶池中，儲存閾值不會變更主動選擇帳戶的設定，也不會影響收到 429 後的復原。只有 `fill-first` 使用此閾值，且必須同時啟用 `pool.kernel`（預設啟用）和主動選擇，並有至少兩個未暫停且無須重新驗證的帳戶。供應商的 `oauthAccountFailover.enabled` 優先於全域設定。兩者皆未設定時，主動選擇預設關閉。閾值未設定時預設為 80%。明確設為 `0` 會停用依用量切換。用量未知本身不會觸發切換。

`status` 和修改結果均以伺服器確認的值為準。`--json` 中的 `poolEnabled` 是已儲存的供應商設定（`null` 表示繼承）。`inert: false` 僅表示核心已啟用，`true` 表示已停用，`null` 表示狀態未知。只有已儲存的 `autoSwitchThreshold` 大於零且 `inert: false` 時，`enabled` 才為真。未儲存閾值（`null`）時，即使顯示 `enabled: false`，`fill-first` 仍可使用預設值 80%。這些欄位無法說明目前的請求是否使用了閾值。

```text
openai: { provider, autoSwitchThreshold: number, enabled: boolean }
generic OAuth: { provider, autoSwitchThreshold: number | null, enabled: boolean, poolEnabled: boolean | null, inert: boolean | null }
```

### `ocx account auto-switch anthropic … --account <id>`

Anthropic OAuth 使用 `ocx account auto-switch anthropic threshold 90 --account <id>` 儲存帳戶專屬整數 0–100。`off --account <id>` 設為 0，`on --account <id>` 設為 80，`inherit --account <id>` 恢復繼承，`status --account <id>` 唯讀查詢；可加 `--json`。帳戶卡片提供相同控制。未設定/null 繼承 `anthropicAccountPool.autoSwitchThreshold`（預設 80）；0 只停用該帳戶依用量切換。設定在重啟和重新登入後保留，刪除帳戶時移除。手動選擇、affinity、未知或全部耗盡時的後備行為與模型路由限制不變。集區停用時不套用門檻；暫停與 429 復原仍有效。

### `ocx account login|reauth|code|cancel ...`

從無頭 shell 執行基於瀏覽器或手動 code 的帳號認證。請使用 `ocx account --help` 查看供應商專屬的指令形式。

### `ocx account remove <provider> <id|alias|main> --yes [--json]`

此受保護的非互動刪除需要 `--yes`。刪除前，它驗證 id 存在；缺失的 id 離開 4 而不發送 DELETE。主要的 Codex App 登入無法被移除，因此 `remove openai main --yes` 被拒絕。刪除後，家族會再次讀取：移除 pin 的 Codex 帳號會清除 pin 並回到自動選擇；OAuth 提升第一個剩餘帳號或回報無；API-key 池提升第一個剩餘金鑰或回報無。`--json` 成功與失敗結構為：

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null }
{ error: string } // stderr, exit 1
{ ok: false, code: "invalid_arguments" | "account_not_found", error: string } // stdout, exit 2 / 4
```

### `ocx account add-key <provider> [--label <label>] [--json]`

為 API-key 供應商新增並啟用金鑰。金鑰僅從非 TTY piped／重新導向的 stdin 讀取；互動式 TTY 輸入、空輸入與 OAuth／Codex 供應商離開 2，API 失敗離開 1。金鑰永不回顯，即使它出現在 label 中時亦然。偏好使用密碼管理員或 here-string：

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json` 回傳 `{ ok: true, id: string | null, label?: string }` 且永不包含金鑰。

### `ocx account reset-credits <id|main> [--confirm-account] [--json]`

查看 Codex 重設額度。 使用管理員權杖即可查詢。

```bash
ocx account reset-credits main --confirm-account --json
```

若要使用額度，請在 OCX 儀表板中開啟該帳號的 **Reset Credits**。

### `ocx account grok-reset-coupons [<account-id>] [--json]`

查看 Grok 重設券。 使用管理員權杖即可查詢。

```bash
ocx account grok-reset-coupons
ocx account grok-reset-coupons acc_xai_01 --json
```

若要兌換票券，請在 OCX 儀表板的 **Providers > xAI Grok > Accounts** 中選取該帳號的票券徽章。

### `ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]`

讀取或設定某個 Codex pool account 的選擇順序：**數值越高越早使用**，預設為 `0`，範圍是
`-100` 到 `100`。只有 `openai` Codex pool 有順序，其他 provider 會以 exit 2 結束。
`main` 指定 Codex Desktop 登入，它與其他 pool account 一樣有順序——`ocx account priority
openai main last` 就是把它保留為後備的方式。

預設字詞代表小整數：`first` 是 `+2`、`earlier` 是 `+1`、`normal` 是 `0`、`later` 是
`-1`、`last` 是 `-2`。`reset` 把帳號回復到預設並刪除其儲存條目。**省略數值時讀取**
目前順序，而不是寫入一個。

順序決定哪些帳號優先被考慮，而不是哪些可用：選取仍在合格帳號之間進行，取仍有配額
餘裕的最高順序層級，並讓 `accountPoolStrategy` 在該層級內選擇。暫停、冷卻與重新認證
不受影響。變更從**下一個未繫結請求**開始生效，而不只是新啟動的 session：一旦較高的
順序恢復餘裕，preemption 就會優先移動未繫結的請求。已繫結到某個帳號的執行緒通常會保留到該帳號被耗盡；重新認證失敗或配額冷卻仍可能提前解除繫結。一連串暫時失敗不再刪除仍有效的執行緒繫結：請求會改由其他帳號處理，繫結保留，該帳號恢復服務後任務會回到原帳號；若 10 分鐘後仍在失敗，繫結才會按常規解除。任何接受的
寫入也都會釋放手動「立即使用此帳號」的 pin——無論 pin 在哪個帳號上——包括寫入一個
帳號已經持有的順序；這是清除 pin 同時保留目前選取帳號的唯一方式。（透過管理 API 清除
active account 也會釋放 pin，但會一併丟掉該選取。）代理無法連線時為 exit 1，未知的帳號 id 為 4，超出
接受集合的值為 2。`--json` 回傳：

```text
{ ok: true, provider, id, priority: number, preset: string | null }
```

### `ocx account main <subcommand>`

管理具名的原生 Codex main-login 設定檔，不變更 OpenCodex account-pool 路由：

```text
ocx account main doctor [--json]
ocx account main list [--json]
ocx account main register [label] [--json]
ocx account main add [label]
ocx account main reauth --device [--no-wait] [--json]
ocx account main reauth status --flow <id> [--json]
ocx account main reauth cancel --flow <id> [--json]
ocx account main switch <profile-id-or-label> --yes [--json]
ocx account main recover [--rollback --yes] [--json]
```

`ocx account main reauth --device --no-wait --json` 成功時只會向 stdout 輸出一個 JSON 物件，不會輸出供人閱讀的 `follow up:` 提示行。將回傳的 `flowId` 傳給 `ocx account main reauth status --flow <id> --json` 即可查看進度。

每個會變更狀態的命令都會回報執行中代理回傳的 canonical 有效 `CODEX_HOME`。這個路徑可能與
呼叫端的 `CODEX_HOME` 不同；支援 JSON 的命令以 `effectiveCodexHome` 暴露同一個值。

Version 1 支援基於檔案的 Codex 認證，以 AES-256-GCM 加密儲存的設定檔，並把加密金鑰放在
作業系統的憑證儲存中。`add` 在匯入產生的憑證之前先執行正式的 Codex 登入流程。切換設定檔
前請先關閉 Codex；成功的切換會保留本機任務與歷史記錄，然後要求重新啟動 Codex。使用
`doctor` 檢查設定檔狀態，使用 `recover` 完成或復原中斷的轉換。`switch` 接受設定檔 id
或其 label。

v1 復原矩陣涵蓋交易檔已透過 rename 發布後 OpenCodex 程序退出的情況。它不宣稱在 OS 或
kernel 崩潰、突然斷電下仍具持久性：`atomicWriteFileAsync()` 不會 `fsync` 檔案或其父目錄。

加密 vault、切換 journal、復原標記與 journal quarantine 位於 canonical
`<real CODEX_HOME>/.opencodex-native-main-profiles` 目錄，因此共享該 Codex home 的每個
OpenCodex 實例只看到一個 owner 與一個復原狀態。明文登入暫存保持隔離在各個
`<OPENCODEX_HOME>/native-main-profile-staging` 目錄下。

在原生 main 流量或 journal 復原被受理前，lifetime owner 取得獨佔的憑證請求，且只清除
精確的 `auth.json.ocx.<pid>.<sequence>.tmp` crash 殘留。每個候選都必須是未變更 canonical
`CODEX_HOME` 下的單一連結 regular file；它會被截斷、flush 再 unlink。link/reparse 替換、
身分變更與其他歧義會讓原生 main 流量保持關閉，而近似名稱的檔案絕不會被自動移除。這保護
的是合作的 OpenCodex 崩潰，不是已經以相同 OS 使用者身分執行的惡意程序。該使用者與含有
`CODEX_HOME` 的檔案系統仍被視為可信，且截斷不保證從 copy-on-write 儲存、快照或 SSD
殘留中實體抹除。

Preview 建置使用 `<OPENCODEX_HOME>/native-main-profiles`。該配置絕不會被靜默匯入。如果
`doctor` 回報舊版設定檔狀態，請停止共享相同 `CODEX_HOME` 的每個 OpenCodex proxy。然後
把相符的 `*.vault.json`、`*.journal.json`、復原標記與任何被引用的 journal-quarantine
檔案一起備份並移動到 canonical 目錄，同時保留 owner-only 權限；或移除舊 preview 組合並
重新執行 `ocx account main register`。在多個舊 root 之間選擇，或在任何共享 proxy 作用中
時同時執行兩種配置，都不被允許。在 Windows 上，以舊的大小寫摺疊 home 身分為鍵的 preview
狀態必須重設而不是移動，因為其加密 AAD 與 OS keyring 身分刻意不重複使用。

## 模型

### `ocx models [subcommand]` · `ocx model <subcommand>`

`ocx model` 是 `ocx models` 的別名。無子指令時，列出已儲存及路由器已知的模型 ID，包括 registry 預設、自訂模型和目前 CLI 程序的探索快取。新 CLI 程序的快取可能為空，這不是執行中代理的目錄。部分舊版金鑰預設在變更連線位址後仍可能保留 registry 預設。`--provider` 過濾一個已設定的供應商，而 `--json` 回傳模型中繼資料。`live` 讀取執行中的目錄；`add`、`edit`、`remove` 與 `list-custom` 管理手動目錄項目；`enable`、`disable` 與 `provider` 控制可見性；`selected` 控制供應商允許清單；`context` 控制供應商 context 上限；而 `shadow` 管理背景 shadow-call 攔截。

`reasoningEfforts` 清單僅在使用 `--json` 時顯示。`null` 表示清單未知或未查詢，包括查詢需要開啟系統鑰匙圈的情況。空陣列 `[]` 表示明確設定了空清單，或該模型的推理強度已停用，例如透過 `noReasoningModels` 停用。使用 `ocx models live` 查看執行中代理的目錄。

`add` 與 `remove` 預設儲存至本機；`--live` 修改執行中的代理。本機 `--json` 儲存時若無代理，回傳 `sync.status: "not-attempted"`、`needsSync: true`，結束碼為 0。實際嘗試的同步失敗時保留儲存結果，以非零碼結束。`list-custom` 是本機清單。`display-name` 使用原始上游 ID，`order` 使用 picker 的 public ID。完整排列、featured 前綴與 native 順序重設限制請見[英文步驟](/reference/cli/providers-accounts/#display-names-and-picker-identities)。

| 子指令 | 支援的旗標 | 動作 |
| --- | --- | --- |
| `list`（預設） | `--provider <name>`, `--json` | 列出本機已儲存及路由器已知的模型。 |
| `live` | `--provider <name>`, `--json` | 讀取執行中的目錄，包含 runtime 探索的模型。列標記為 `native`/`routed`、`custom` 與 `enabled`/`disabled`。 |
| `add <provider> <modelId>` | `--display-name <name>`, `--context-window <tokens>`, `--modalities <text,image,audio>`, `--live`, `--json` | 在本機註冊自訂模型，或使用 `--live` 在執行中的代理上註冊。 |
| `edit <custom-id>` | `--model-id <id>`, `--display-name <name\|->`, `--context-window <tokens\|0>`, `--modalities <text,image,audio\|->`, `--json` | 編輯自訂模型。`-` 清除欄位；`0` 清除 context window。 |
| `remove <custom-id\|provider/modelId>` | `--yes`, `--live`, `--json` | 刪除自訂模型；使用 `--live` 或 `--json` 時必須加 `--yes`。 |
| `list-custom` | `--json` | 顯示所有自訂模型及其 `custom-id`（其他子指令所採用）。 |
| `enable <provider/model\|native-model>` | `--native`, `--json` | 使一個模型對 Codex 可見。 |
| `disable <provider/model\|native-model>` | `--native`, `--json` | 對 Codex 隱藏一個模型。 |
| `provider <name> <on\|off>` | `--json` | 在單次寫入中啟用或停用一個供應商的所有模型。 |
| `selected <provider>` | `--set <id,id...>`, `--clear`, `--json` | 讀取或替換供應商模型允許清單。`--clear` 移除允許清單，使每個模型都被提供。 |
| `context <status\|value <tokens>\|provider <name> <on\|off>\|all <on\|off>>` | `--json` | 讀取或設定 context-window 上限，全域或 per 供應商。 |
| `shadow <status\|set> [model\|-]` | `--enabled <on\|off>`, `--json` | 讀取或設定 Codex 背景 helper 呼叫的替換模型。`-` 清除模型。`status` 亦回報 `sourceModels`，即代理攔截的 helper slug（預設：`gpt-6-luna`, `gpt-5.6-luna`；0.144.x 以前的用戶端使用已退役的 `gpt-5.4-mini`，可透過 `sourceModels` 還原）。 |

```bash
ocx models live --json                                  # Codex 目前實際可見的模型
ocx models disable anthropic/claude-haiku-4             # 隱藏一個路由模型
ocx models enable gpt-5.6-sol                           # 無斜線，因此被視為原生
ocx models provider zenmux off                          # 批量隱藏一個吵雜的供應商
ocx models selected anthropic --set claude-opus-5,claude-fable-5
ocx models selected anthropic --clear                   # 再次卸下允許清單
ocx models add deepseek deepseek-v4 --display-name 'DeepSeek V4' --context-window 128000 --modalities text,image
ocx models list-custom --json                           # 讀取用於 edit/remove 的 custom-id
ocx models remove deepseek/deepseek-v4 --yes
```

帶斜線的模型選擇器為路由（`anthropic/claude-opus-5`）；裸 id 被視為原生 OpenAI 模型，因此 `--native` 僅在需要對一個否則看起來是路由的 id 強制該判讀時才需要。

`--modalities` 僅接受 `text`、`image` 與 `audio`。Codex 將該欄位解析為封閉列舉，並拒絕包含任何其他值的整個目錄，因此 `add`、`edit` 與管理 API 都會拒絕錯誤值，而非儲存目錄寫入器稍後必須剝除的內容（#759）。


主要帳戶保護的短期與長期視窗各自預設閾值為 98%，必須是 80–100 的整數，且 `short <= long`。每個視窗各自觸發封鎖。已知重設時間過後，該視窗解除封鎖並要求重新讀取用量；重設時間未知時，已觀察到的封鎖會持續至取得新證據。`__main__` 的 `use-remaining` 與獲准在限制後使用且可消費的額度會繞過鎖定。主要帳戶卡片可暫時解除單一視窗的鎖定以使用至 100%；也可使用 `PUT /api/settings` 的 `codexMainAccountHardLockUnlock` 或 `codexMainAccountHardLockResume`，或 `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short`（值為 `short`、`long`、`both`，須單獨送出）。閾值可在卡片或以 `--main-account-hard-lock-short N`、`--main-account-hard-lock-long N` 修改。暫時解除在該視窗重設、主要登入變更、觀察到不同重設時間或 OpenCodex 重新啟動時結束；重設時間未知時最長為一個視窗。達到 100% 時，Codex Desktop 會停用所有模型的傳送按鈕。無效設定會顯示於啟動診斷與 `mainAccountHardLock.configIssues`。
