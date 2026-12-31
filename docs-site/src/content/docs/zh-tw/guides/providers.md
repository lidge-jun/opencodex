---
title: 供應商
description: opencodex 進行身分驗證並與 LLM 供應商通訊的所有方式——OAuth、API 金鑰、ChatGPT 轉送與本機。
---

**供應商（provider）** 是一個上游 LLM 端點，加上存取它的方式：adapter、base URL、認證模式，以及
可選的模型列表。供應商設定放在 `~/.opencodex/config.json` 的 `providers` 下。

## OpenAI 帳號模式

| Provider id | 用途 | 憑證／帳號規則 |
| --- | --- | --- |
| `openai` | Codex 登入 | Pool（預設）選擇主帳號與新增帳號；Direct 只使用目前 caller／主登入。 |
| `openai-apikey` | OpenAI API | 只使用已設定的 API key／key pool；絕不讀取 Codex 帳號。 |

在 Providers 頁面使用裸 `gpt-5.6-sol` 搭配 Pool／Direct 選項，或使用
`openai-apikey/gpt-5.6-sol` 走 API。憑證路徑不會彼此 fallback。API 路徑發布的 metadata 為
922,000 context／922,000 max input；`sol-pro`、`terra-pro` 與 `luna-pro` virtual id 會保留使用者
選到的公開 identity，但 wire 會改用 base model 加上 `reasoning.mode: "pro"`。

若內建 `openai` 供應商缺失或已停用，儀表板 Accounts picker 與 Codex Auth 頁面可以恢復它：缺失的 row
會從 canonical preset 建立；已停用的 canonical row 會重新啟用，但不替換已儲存的 mode 或 model 設定；
非 canonical 的 `openai` row 不會提供這條恢復路徑。

### Providers 總覽的池容量

Codex 登入使用 Pool 模式時，Providers 總覽會依各帳號設定的權重，估算整個帳號池的剩餘容量百分比。
同一列也會顯示下一筆請求所用帳號的剩餘配額。

當 reset 資訊可用時，總覽會顯示下一次重置時間，以及預期可恢復的容量，格式為
`+N% pool capacity`。**Incomplete coverage**（不完整覆蓋）代表至少一個 pool 帳號無法安全納入估算，
例如 plan 或 quota 未知、讀值已過期、帳號暫停，或需要重新認證。

**Partial window coverage**（部分視窗覆蓋）警告表示部分納入的帳號只回報了一個 quota window，卻缺少
另一個。總覽會把這些 window 分開，並將受影響的 window 標示為不完整，而不是把缺少的讀值當成該
window 的用量。

此估算僅供顯示，不會改變帳號選擇、session affinity、自動切換、cooldown 或其他路由決策。個別帳號
狀態與路由控制請使用 [Codex Auth 帳號池](/zh-tw/guides/web-dashboard/#codex-auth-與帳號池)。

shipped v1 設定會自動遷移到 marker 2 的 option-aware row。原始設定只會備份一次到
`~/.opencodex/config.json.pre-openai-tiers-v2.bak`；可用下列命令恢復：
`cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json`。

## 認證模式

provider 設定接受三種 `authMode`，其中 `key` 是預設值。內建 registry 也會另外標示 local preset；這些
preset 通常同時省略 `authMode` 與 `apiKey`。

| `authMode` | 認證方式 | 使用方 |
| --- | --- | --- |
| `key` | 傳送 API 金鑰（`Authorization: Bearer …`，或依 adapter 使用 `x-api-key` / `api-key`）。金鑰可以是字面值，也可以是 `${ENV_VAR}` 引用。 | 大多數供應商。 |
| `forward` | 只轉送允許清單中的 incoming Codex 認證標頭，不儲存任何金鑰。這是 ChatGPT 登入的 passthrough。 | OpenAI（`openai-responses` adapter）。 |
| `oauth` | 讀取已儲存的 OAuth access token（到期前自動 refresh），並把它當成 bearer key 使用。 | xAI、Anthropic、Kimi、Kiro、Google Antigravity、Cursor、Command Code、GitHub Copilot、Nous Portal。 |

[`retryOn429`](/zh-tw/reference/configuration/) 的 same-key 429 replay 只適用於 API-key provider
（`authMode: "key"`）。OAuth、forward 與 local preset 都被排除：它們的 credential 絕不能在同一 token
上重播，而 local runtime 也沒有 remote key 可保留。除了文件記載的特定目的地預設值之外，此功能為 opt-in。標準 Mistral Chat 會在既有的整個請求傳送額度內使用耐心的重試策略（6 次 replay，10 秒備援間隔）。明確的 `retryOn429` 設定（包括 `enabled: false`）優先。Mistral preset 也會預設轉送提供的 prompt cache key；`promptCacheKey: false` 可停用轉送。快取親和性能提高重用機會，但不保證快取命中，也不會移除 token 吞吐量限制。

Mistral 的 Studio 與 Vibe key 共用同一個 API-key provider。key 類型與方案額度請見 [Mistral 的 API key 文件](https://docs.mistral.ai/admin/identity-access/api-keys)；proxy 不會從 key 推斷訂閱等級。對所有模型，上游明確給出的 `Retry-After` 期限會在同一 credential 與模型的呼叫之間共用。沒有重試時間的 429，在有效的每分鐘計數器顯示容量已耗盡，或被拒查詢的實測成本超過剩餘 token 但仍在公告的完整額度內時，可能啟動保守的 60 秒復原等待。這是本地復原策略，並非對伺服器重設時間的精確預測。正常流量從不預測下一次查詢的快取或成本。等待後會執行一次復原探測；成功即恢復一般流量。缺少、格式錯誤、零授權、月額度已耗盡或超過完整額度的依據，不會憑空推斷重設，也不會壓縮歷史。`requestPacing: { "enabled": false }` 或 `retryOn429: { "respectRetryAfter": false }` 可停用共用節流。對於同一 key 的 replay，若 Mistral 的重試時間超過 `retryOn429.maxIntervalMs`，proxy 會回傳 429 與重試提示，而不會提早 replay。啟用 round-robin key 選擇時，排隊中的請求會重新檢查 key 冷卻並為替代 key 取得節流容量；輸出前的 key 拒絕可在該請求既有的送出上限內改用健康的 key 復原。context window 與各模型的壓縮偏好維持獨立。

## 1. ChatGPT 登入（forward / passthrough）

`openai` provider **不需要 API 金鑰**。Direct 直接轉送既有 `codex login` 的 credential；Pool 則先解析
主帳號或新增的 Codex 帳號，再使用相同 backend：

```json
{
  "openai": {
    "adapter": "openai-responses",
    "baseUrl": "https://chatgpt.com/backend-api/codex",
    "authMode": "forward"
  }
}
```

只會轉送經過篩選的標頭集合（`FORWARD_HEADERS`：authorization、ChatGPT account id、OpenAI
beta/originator/session，詳見 [轉接器](/zh-tw/reference/adapters/)）。這條路徑也支援
[web-search 與 vision sidecar](/zh-tw/guides/sidecars/)。

ChatGPT passthrough catalog 也會加入 GPT-5.6 Sol/Terra/Luna 的裸 slug：`gpt-5.6-sol`、
`gpt-5.6-terra`、`gpt-5.6-luna`；帳號具備權限時才能實際使用。

## 2. 帳號登入（OAuth）

有八個 provider preset 使用 OAuth 登入，另加透過實驗性非官方 device-flow bridge 的 GitHub Copilot。
opencodex 會把 credential 存在 `~/.opencodex/auth.json` 並自動 refresh。登入 CLI 也接受 `ocx login codex`，
但它不是上面的 provider：它會轉到 Codex 帳號池登入（與 `ocx account login codex` 相同的流程）。該帳號池
有獨立的帳號 ledger，這條路徑需要 proxy 正在執行。`chatgpt` 與 `openai` 是同一條路徑的別名。

```bash
ocx login xai          # xAI Grok
ocx login anthropic    # Anthropic Claude (Pro/Max)
ocx login kimi         # Moonshot Kimi
ocx login nous         # Nous Portal（device grant；免費 + 付費模型）
ocx login kiro         # 匯入 kiro-cli credential（或 token fallback）
ocx login google-antigravity
ocx login cursor       # 獨立 Cursor PKCE 登入
ocx login command-code # Command Code browser OAuth（或匯入 ~/.commandcode/auth.json）
ocx login devin       # Cognition/Devin：優先匯入 Devin CLI 憑證，否則走 Auth0 瀏覽器登入
ocx login dsh-account # DeepSeek Harness Desktop（匯入 ~/.dsh/.credentials.yaml 授權）
ocx login github-copilot  # GitHub device flow → Copilot token（Copilot Pro/Business）
ocx login codex        # Codex 帳號池（別名：chatgpt、openai；需要 proxy 正在執行）
ocx logout <provider>
```

| 供應商 | Adapter | Base URL | 備註 |
| --- | --- | --- | --- |
| `xai` | `openai-chat` | `https://cli-chat-proxy.grok.com/v1` | OAuth 使用獨立的 Grok CLI 訂閱 gateway。API key 覆寫使用 `https://api.x.ai/v1`，並可能注入 Priority Processing。優先使用即時 Grok catalog；fallback 預設為 `grok-4.5`。 |
| `anthropic` | `anthropic` | `https://api.anthropic.com` | Claude 模型；即時模型列表從 `/v1/models` 取得。 |
| `kimi` | `openai-chat` | `https://api.kimi.com/coding/v1` | Kimi Code 模型。`kimi-for-coding` 目前指向 K2.8 Preview，支援 100 萬 token 上下文、`low`/`high`/`max` 推理及文字、圖片輸入。`k3-256k` 的上下文上限固定為 256K。 |
| `kimi-responses` | `openai-responses` | `https://api.kimi.com/coding/v1` | 以 Responses 協定共用 `kimi` 的 OAuth 登入與模型清單。推理內容在伺服器端維持加密，工具呼叫及結果仍可見。 可在儀表板的 **Add provider** 選擇器（**Kimi (Responses)**）中新增，或執行 `ocx provider add kimi-responses --live`。它沒有獨立登入：已登入 Kimi 時新增無需再次登入；從選擇器中此項登入也只會建立這一列，不會更動 `kimi` 列。從任一列登出（`ocx logout kimi` 或 `ocx logout kimi-responses`，本機或使用 `--live`，或在儀表板任一列點選 **Logout**）都會為兩列移除目前的 Kimi 帳號並加以提示；若還儲存了其他 Kimi 帳號，它會成為兩列目前使用的帳號；該帳號暫停期間兩列都不會使用它，若需要重新登入，請重新登入該帳號。在儀表板（或使用 `--live`）刪除其中一列時，只要另一列仍在使用，登入會保留；刪除最後一列會一併刪除登入。本機 `ocx provider remove` 與其他提供者相同，會保留已儲存的登入。 |
| `nous` | `openai-chat` | `https://inference-api.nousresearch.com/v1` | Nous Research 訂閱 gateway（Hermes Agent 使用相同 backend）。透過 `portal.nousresearch.com` 做 device-grant 登入；access token 是每次請求使用的 inference JWT。混合付費與 `:free` 模型 catalog（`tencent/hy3:free`、`stepfun/step-3.7-flash:free` 等）會從已登入帳號即時探索。Refresh token 為單次使用，每次 refresh 都會輪換。 |
| `kiro` | `kiro` | `https://runtime.us-east-1.kiro.dev` | 初次登入會匯入已安裝且已登入的 `kiro-cli` session。Unix 可用 `curl -fsSL https://cli.kiro.dev/install` &#124; `bash` 安裝；Windows PowerShell 使用 `irm 'https://cli.kiro.dev/install.ps1'` &#124; `iex`，再執行 `kiro-cli login`。**Add account** 會先登出 `kiro-cli`、啟動新的 browser login，切換 `kiro-cli` 所使用的帳號並保存 account-scoped profile metadata。既有 OpenCodex 帳號會保留；取消或失敗時會恢復先前的 `kiro-cli` session。 |
| `google-antigravity` | `google` | `https://daily-cloudcode-pa.googleapis.com` | 透過 Cloud Code Assist wire 使用 Google OAuth。即時探索使用 CCA 經認證的 `v1internal:fetchAvailableModels` 端點，發布目前登入帳號可用的 agent 模型；維護中的 catalog 作為 fallback。 |
| `cursor` | `cursor` | `https://api2.cursor.sh` | 實驗性 PKCE 登入、即時 HTTP/2 transport 與按帳號篩選的模型探索。 |
| `devin` | `devin` | `https://server.codeium.com` | 實驗性的非官方 Cognition/Devin 橋接。登入會先匯入已安裝 Devin CLI 已持有的憑證（`devin auth login` 會把 `devin-session-token` 寫入它自己的 `credentials.toml`）；沒有則開啟 Auth0 瀏覽器頁面，再以 `RegisterUser` 將貼上的權杖換成長期 API 金鑰。`ocx login devin-cli` 仍作為已棄用別名可用。模型清單依帳號透過 `GetCascadeModelConfigs` 即時取得，串流僅走 Connect-RPC 上的 `runTurn` 路徑。預設不在儀表板預設集內，需手動啟用。 |
| `dsh-account` | `dsh-account` | `https://api.deepseek.com/anthropic` | 實驗性優先匯入帳號提供者，複用已安裝並登入的 DeepSeek Harness (DSH) Desktop 帳號。在使用者明確匯入時嚴格以唯讀方式讀取 `~/.dsh/.credentials.yaml` 憑據。獨立於 DeepSeek API Key 計費。 |
| `github-copilot` | `openai-chat` | `https://api.githubcopilot.com` | 實驗性。GitHub device flow + `copilot_internal` exchange（VS Code OAuth client）。需要有效 Copilot 訂閱；不是官方第三方 API。 |


### 資料落地版 GitHub Enterprise Cloud 上的 GitHub Copilot

預設 `github.com` 登入流程維持不變。對於 `octocorp.ghe.com` 等資料落地租用戶，請在登入前於 `github-copilot` 提供者設定不含協定的主機名稱：

```sh
ocx provider add github-copilot --github-copilot-host octocorp.ghe.com
ocx provider edit github-copilot --github-copilot-host octocorp.ghe.com
ocx login github-copilot
```

僅接受 `github.com`、省略或單一 `<tenant>.ghe.com` 主機名稱；GitHub Enterprise Server 與任意主機皆會被拒絕。登入與權杖更新使用 `https://<tenant>.ghe.com`，帳戶與權杖交換使用 `https://api.<tenant>.ghe.com`，模型探索與推論僅使用租用戶的 `copilot-api.<tenant>.ghe.com`（或 `copilot-proxy.<tenant>.ghe.com`）。租用戶外的端點會被拒絕，不會回退至公開 Copilot 主機；每筆儲存的憑證保留其簽發時的主機。`--github-copilot-host -` 可清除設定。

Google Antigravity 帳戶與供應商的配額查詢（包括模型清單備援）使用固定的 Google 計量端點。這些目標支援透明 Fake-IP DNS，同時保留 TLS 驗證、重新導向拒絕與私有位址檢查。自訂 base URL 只改變模型請求，不改變配額目標；`NO_PROXY` 仍使用直連政策。

### Google 工具結構描述損失診斷

Google 工具宣告會依所選端點類別進行編譯。透過 `ocx debug provider on`、儀表板 Logs 開關或
`OCX_DEBUG=1` 啟用供應商偵錯後，在省略政策或使用 `compatible` 的路徑上，相容性轉換中的結構描述損失會輸出一筆
`[ocx:google:google-tool-schema-loss]` 記錄（可用 `ocx debug provider logs -f` 持續查看），
其中只包含報告版本、端點類別、`lossy` 指標、有上限的不確定比較計數、帶有上限計數的固定損失類別與截斷旗標，
絕不包含工具名稱、屬性名稱、路徑、值或結構描述文字。省略政策或使用 `compatible` 時只觀察
轉換。在 `reject-lossy` 下，若初始編譯有損或有界比較結果不確定，會在傳送前拒絕；被拒絕的
請求不會另外輸出損失記錄。在 `reject-lossy` 下，會移除限制的
Vertex 或 Cloud Code Assist 修復會輸出同樣不含內容的 `google-tool-schema-repair` 記錄，並在不傳送
修改請求的情況下回傳原始 400；省略政策或使用 `compatible` 時，會像以前一樣重播修復後的請求。
直接 AI Studio 不執行此修復。原生輸出結構描述不屬於這兩條政策路徑。請參閱
[偵錯命令參考](/zh-tw/reference/cli/agents/)。


終端 Nous refresh 失敗後，執行 `ocx login nous` 重新認證。

對 canonical Kimi Coding Plan preset（`kimi` 帳號登入與 `kimi-code` API key），opencodex 只會把 caller
提供且穩定的 `prompt_cache_key` 轉送到 Chat Completions 請求，絕不自行產生。Kimi 文件指出，穩定的
session／task key 有助提升 Code Plan cache hit rate；沒有 key 的請求仍保持 keyless。若已 opt-in 的上游
拒絕此欄位，opencodex 不會移除欄位後重試，也不會修改已儲存設定。其他 provider 預設 deny-by-default。

`kimi`、`kimi-code` 和 `kimi-responses` 的 `k3`、`k3[1m]`、`k3-256k` 費用是採用預設五分鐘
快取寫入費率的 [API 價格](https://platform.kimi.ai/docs/pricing/chat)估算，並非 Code Plan 的實際
帳單或額度用量。K3 的 1M 版本約耗用 `k3-256k` 兩倍額度。`kimi-for-coding` 已轉為 K2.8 Preview，
因此不再套用舊 K2.7 價格；除非使用者設定 `modelCosts`，其費用估算會維持未知。排除未知費用的
路由規則可能因此略過這個別名。

也可以從 [web 儀表板](/zh-tw/guides/web-dashboard/) 啟動 OAuth。

### 多個 OAuth 帳號

credential 內含穩定 account id 或 email 的 OAuth provider 可以保存多個登入。Providers 頁面會在下拉
選單顯示這些帳號、允許新增帳號，並在不登出其他帳號的情況下切換目前帳號。一般登入時，沒有 identity 的
Kimi credential 會取代 active slot；明確的 **新增帳號** 會保留原有 slot 並啟用另一個新 slot。Kiro 帳號結合 profile ARN 與登入使用者的電子郵件地址（若可取得）來識別身分；共用同一組織 profile 的使用者可以各自保留獨立的憑證。`chatgpt` 始終是 single-slot，因為
Codex pool 帳號使用獨立 ledger。Token 仍存放在 `~/.opencodex/auth.json`；`/api/oauth/accounts` 只回傳
遮蔽後的 metadata。

### Cockpit Tools Antigravity 匯入

目前 v1 只會為 `google-antigravity` provider 匯入 **Cockpit Tools Antigravity** JSON export。在 Providers
儀表板中，從該 provider 的 Accounts 分頁選擇本機 JSON 檔案。儀表板不會顯示檔案內容或 credential
值，只會回報 imported、updated、failed 與 unsupported 數量。其他 Cockpit provider 在 v1 會被拒絕。

CLI 只接受來自檔案或標準輸入的 export，絕不要直接貼進 command argument：

```bash
ocx account import google-antigravity --format cockpit-tools --file <path> [--json]
cat accounts.json | ocx account import google-antigravity --format cockpit-tools --stdin [--json]
```

inline JSON 與額外 positional argument 都會被拒絕。請將 export 檔案保持私密，匯入後安全刪除或妥善
保存。

### OAuth 可靠度

opencodex 協調 token refresh 與 Codex pool 路由，避免並行請求競爭 credential store。這是可靠度與診斷
工作，**不**代表能繞過 provider enforcement、rate limit 或帳號動作。

**Refresh 協調。** 路由呼叫前，過期的 access token 每個 `(provider, account)` 只 refresh 一次：

1. In-process single-flight：並行 caller 共用同一個 refresh promise。
2. Per-account file lock：跨 process writer 在同一帳號上序列化。
3. Generation CAS：只有已儲存 credential generation 仍相符時才持久化；較新的 writer 勝出，舊的
   refresh result 不能覆寫它。

終端 refresh 失敗會把帳號標示為需要重新認證，而不是無限重試。

**Cooldown（Codex pool）。** 上游 `429`／quota response 會依 `Retry-After`、quota `reset` header
（有上限）或短預設 backoff 設定 hard cooldown。明確 `Retry-After` cooldown 中的帳號不會被提前 probe；
reset 衍生 cooldown 可能取得節流後的 probe lease，在不淹沒 provider 的情況下偵測恢復。由 reset 衍生的
native-model cooldown 會將共享原生 quota（含 GPT-5.6 Terra/Luna）與 `gpt-reserve` 分開。
共享群組內的模型仍會互相保護；一般請求成功不會清除 Reserve cooldown。明確 `Retry-After` 與預設 cooldown 始終為
account-wide。

**Session affinity。** Codex thread→account affinity 只存在目前 process 記憶體，不會跨 proxy restart
持久化。credential 失敗（`401`／`403`）時，帳號會被 quarantine 等待 reauth，並清除該帳號的 affinity。
收到 `429` 時，帳號進入 cooldown、affinity 被清除，pool selection 可以輪換；thread 不會在 rate-limit
response 後仍被固定在同一帳號。

**Codex client metadata。** ChatGPT forward 路徑會轉送經篩選的 `FORWARD_HEADERS` allowlist
（authorization、`chatgpt-account-id`、originator、session/thread id 與其他相關 Codex header，詳見
[轉接器](/zh-tw/reference/adapters/)）。Pool 模式只覆寫 auth 與 `chatgpt-account-id`，讓它們符合選中的
credential。caller 沒有送出時，opencodex **不會**捏造官方 client identity，例如 `originator`、session
或 thread header。

**診斷與重新認證。** 一般 `ocx status` 會印出 OAuth health 區塊，只顯示遮蔽後 account id，不含 token。
`ocx doctor` 會新增 OAuth reliability 區段，包含 writable-store／single-flight check，以及帶 recovery
Action 的 WARN row。OAuth provider 帳號需要重新認證時，執行 `ocx login <provider>`，或在儀表板使用
Reauthenticate。Codex pool 帳號不是那些 provider 之一，但 `ocx login codex --reauth` 會轉到它們的帳號池
重新認證，儀表板的 Codex account pool 也做同一件事。
相關命令請參見 CLI 參考的 [`ocx status` / `ocx doctor`](/zh-tw/reference/cli/)。

### Kiro credential 匯入

在儀表板選擇 **AWS IAM Identity Center**，輸入組織的 AWS 存取入口網站 URL 和 SSO 區域，即可新增帳號，無需 CLI 或 SSH。在瀏覽器核准裝置代碼後，如有多個 Kiro 設定檔，請選擇要儲存的設定檔。以下 CLI 步驟適用於 **Kiro CLI** 選項。

Kiro 登入預期存在 Kiro CLI。Unix 可用 `curl -fsSL https://cli.kiro.dev/install | bash` 安裝；Windows
PowerShell 使用 `irm 'https://cli.kiro.dev/install.ps1' | iex`；接著以 `kiro-cli login` 登入。若沒有
`kiro-cli` session，`ocx login kiro` 會 fallback 到貼上的 access token 或 `KIRO_ACCESS_TOKEN` 環境變數。

`ocx login kiro` 匯入流程會搜尋各平台的 Kiro CLI store，並以唯讀模式開啟 SQLite database。兩個環境
變數可明確指定來源與 token row：

- `KIROCLI_DB_PATH` 指定非標準 Kiro CLI SQLite database。路徑必須已存在；此匯入流程不會建立或修改
  database、WAL 或 SHM 檔案。
- `KIROCLI_TOKEN_KEY` 在 database 有多個 otherwise ambiguous token row 時，指定精確的 `auth_kv`
  token key。未指定時會讓登入失敗，而不是猜測。

Windows 匯入會尋找 `%LOCALAPPDATA%\Kiro-Cli\data.sqlite3`。forced／add-account login 也需要本機 CLI
binary：opencodex 先使用 `PATH`，再 fallback 到 `%LOCALAPPDATA%\Kiro-Cli\kiro-cli.exe` 與
`C:\Program Files\Kiro-Cli\kiro-cli.exe`。
若兩個資料夾都沒有 `kiro-cli.exe`，會改用同樣這兩個 `Kiro-Cli` 資料夾內的 `kiro.exe`。
opencodex 絕不執行在 `PATH` 或 macOS/Linux 共用 bin 目錄中找到的 `kiro` 或 `kiro.exe`，
請在那裡以 `kiro-cli` 名稱安裝或連結 CLI。

成功匯入後，opencodex 會把 credential 寫入 `~/.opencodex/auth.json`。

請將這些變數與所選 database 保持私密。不要把 database 檔案或原始登入診斷附在 bug report。

**Add account** 是獨立的寫入流程：它會 snapshot 目前 session、登出 `kiro-cli`，再匯入新的 browser
login。若登入取消或失敗，包括 OpenCodex 持久化 credential 期間失敗，rollback 會先替換 Kiro CLI
database 並移除目前的 WAL、SHM 與 journal sidecar，再發布先前的 session snapshot。

由於 rollback 只能依賴 snapshot，若 session store 存在卻無法擷取，例如檔案不可讀、schema 不符或 token
選擇有歧義，**Add account** 會拒絕登出 `kiro-cli`。當 `KIROCLI_DB_PATH`／`KIRO_CLI_DB_FILE` 將匯入
讀取重導到 live CLI store 之外，或既有主 CLI database 沒有可識別 token row 時，也會拒絕。請在一般
`kiro-cli` data path 修復或移除不可讀 database、取消這些 import selector 後重試。沒有既有
`kiro-cli` session 的新機器登入不受影響。

### DeepSeek Account (DSH)

`dsh-account` 是一個實驗性的、優先匯入既有憑據的帳號提供者，用於複用已安裝且登入的 DeepSeek Harness (DSH) Desktop 應用程式之認證憑據。

- **獨立於 DeepSeek API Key**：`dsh-account` 使用使用者的 DeepSeek 認證工作階段額度（一般/贈送錢包餘額與總支出），而 `deepseek` 提供者則依平台 API Key 餘額扣款。這兩個憑據體系與路由嚴格隔離，互不 fallback。
- **僅明確匯入**：OpenCodeX 會偵測是否已安裝 DeepSeek Harness 且已登入（`~/.dsh/.credentials.yaml`），但絕不會在未經使用者明確操作（`ocx login dsh-account` 或在 Web 儀表板點選匯入）的情況下自動複製、匯入或使用該權杖。
- **對 DSH 憑據存放區唯讀**：OpenCodeX 將 `~/.dsh/.credentials.yaml` 視為嚴格唯讀。OpenCodeX 絕不寫入、修改、刪除或變更任何屬於 DeepSeek Harness 的檔案權限。
- **隔離的憑據複本與登出**：匯入後，OpenCodeX 會透過 DeepSeek 權威身分端點（`/auth-api/v0/users/current`）驗證權杖，並在 OpenCodeX 認證存放區中保存獨立複本。在 OpenCodeX 中登出或移除該帳號僅會刪除 OpenCodeX 本地複本，絕不觸發上游遠端工作階段登出，也不會使 DeepSeek Harness Desktop 登出。
- **無背景權杖自動輪替與 401 重新匯入**：DSH 工作階段授權不提供自動背景重新整理端點。若上游傳回 HTTP 401（`ACCOUNT_TOKEN_INVALID`），OpenCodeX 會將該帳號標記為 `needsReauth` 並停止路由。若要恢復存取，使用者必須透過 `ocx login dsh-account` 明確重新匯入。
- **第三方免責聲明**：OpenCodeX 不主張 DeepSeek 官方對第三方客戶端複用工作階段授權提供背書或支援。

## 3. API 金鑰目錄

opencodex 內建 132 個 preset：107 個 key-based、19 個 OAuth、5 個 local，以及 1 個預設 ChatGPT-forward
preset。儀表板的 **Add provider** picker 會開啟 key provider 的 dashboard、驗證金鑰並儲存；驗證方式
依 provider 而異。主要條目如下。

**ClinePass** 使用 Cline API key，搭配[官方訂閱 catalog](https://docs.cline.bot/getting-started/clinepass)
與 [Chat Completions endpoint](https://docs.cline.bot/api/chat-completions)，由 Cline Bot Inc. 依
[Cline terms](https://cline.bot/tos) 提供。像 `cline-pass/cline-pass/kimi-k3` 這類 routed id 是刻意設計：
第一段選擇 opencodex provider，後面的 `cline-pass/kimi-k3` 才是送往上游的完整 model slug。ClinePass
quota 由帳號共用，包含 rolling 5-hour、weekly 與 monthly limit。2026-08-13 的 live probe 已確認所有
靜態 ClinePass model 在 gateway input 都接受 `low`、`medium`、`high`、`xhigh` 與 `max`。符合 registry
transport 的 canonical ClinePass 設定會保留 requested tier；同名 custom provider 則保留明確設定的
reasoning configuration。backend-specific normalization 由 ClinePass 負責。

**Cline** 使用相同 API key 與 endpoint，但採 pay-as-you-go 用量計費，可使用 100+ 模型，包括
OpenRouter 風格 id，例如 `anthropic/claude-sonnet-4-6`。Cline 的 promotional free model 只提供給 Cline
IDE／CLI，不透過 API；`minimax/minimax-m2.5` 是文件列出的 API 免費實驗模型。

| 供應商 | Base URL |
| --- | --- |
| **OpenAI (API key)** | `https://api.openai.com/v1` |
| **Anthropic (API key)** | `https://api.anthropic.com` |
| **OpenRouter** | `https://openrouter.ai/api/v1` |
| **Cline** | `https://api.cline.bot/api/v1` |
| **ClinePass** | `https://api.cline.bot/api/v1` |
| **Ollama Cloud** | `https://ollama.com/v1` |
| Google Gemini · Google Vertex AI | `https://generativelanguage.googleapis.com` · `https://aiplatform.googleapis.com` |
| Azure OpenAI | `https://{resource}.openai.azure.com/openai` |
| Umans AI · Neuralwatt | `https://api.code.umans.ai` · `https://api.neuralwatt.com/v1` |
| Mistral | `https://api.mistral.ai/v1` |
| MiniMax · MiniMax (CN) | `https://api.minimax.io/v1` · `https://api.minimaxi.com/v1` |
| DeepSeek | `https://api.deepseek.com` |
| Cerebras | `https://api.cerebras.ai/v1` |
| Chutes | `https://llm.chutes.ai/v1` |
| DeepInfra | `https://api.deepinfra.com/v1/openai` |
| Hyperbolic | `https://api.hyperbolic.xyz/v1` |
| Nscale Serverless Inference | `https://inference.api.nscale.com/v1` |
| Vultr Serverless Inference | `https://api.vultrinference.com/v1` |
| Baseten Model APIs | `https://inference.baseten.co/v1` |
| Command Code | `https://api.commandcode.ai/provider/v1` |
| SambaNova Cloud | `https://api.sambanova.ai/v1` |
| Nebius Token Factory | `https://api.tokenfactory.nebius.com/v1` |
| Crusoe | `https://api.inference.crusoecloud.com/v1` |
| DigitalOcean Serverless Inference | `https://inference.do-ai.run/v1` |
| Scaleway Generative APIs | `https://api.scaleway.ai/v1` |
| Featherless AI | `https://api.featherless.ai/v1` |
| Novita AI | `https://api.novita.ai/openai/v1` |
| Together | `https://api.together.xyz/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| Moonshot (Kimi API) · Kimi (coding) | `https://api.moonshot.ai/v1` · `https://api.kimi.com/coding/v1`。`moonshot` API 預設使用 `kimi-k3.1-pro`；官方 API 位址中已儲存的 `kimi-k2.5` 選擇會遷移到該模型。 |
| Hugging Face | `https://router.huggingface.co/v1` |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` |
| Z.AI (GLM Coding) | `https://api.z.ai/api/coding/paas/v4` |
| Zhipu AI (BigModel) | `https://open.bigmodel.cn/api/paas/v4` |
| [BigModel Coding Plan — Responses (靜態模型清單)](/guides/api-key-catalog/#bigmodel-coding-plan-over-responses) | `https://open.bigmodel.cn/api/v1` |
| Qwen Cloud | Token plan（預設）：`https://token-plan.maas.qwencloudapi.com/compatible-mode/v1` · pay as you go：`https://dashscope.aliyuncs.com/compatible-mode/v1` · 或 Custom |
| Tencent Cloud Coding Plan | `https://api.lkeap.cloud.tencent.com/coding/v3` |
| SiliconFlow | `https://api.siliconflow.cn/v1` |
| Volcengine Ark · Coding Plan · Agent Plan | `https://ark.cn-beijing.volces.com/api/v3` · `https://ark.cn-beijing.volces.com/api/coding/v3` · `https://ark.cn-beijing.volces.com/api/plan/v3` |
| Xiaomi MiMo | `https://api.xiaomimimo.com/anthropic` |
| Xiaomi MiMo (OpenAI Chat) | `https://api.xiaomimimo.com/v1` |
| Kilo | `https://api.kilo.ai/api/gateway` |
| OpenGateway | `https://apis.opengateway.ai/v1` |
| GitLab Duo | `https://cloud.gitlab.com/ai/v1/proxy/openai/v1` |
| Cloudflare AI Gateway | `https://gateway.ai.cloudflare.com/v1/{account-id}/{gateway}/anthropic` |
| …以及更多 | opencode zen、Vercel AI Gateway、Venice、NanoGPT、Synthetic、Qianfan、Alibaba、Parallel、ZenMux、LiteLLM |

**OpenGateway** 是 Sionic AI 營運的 OpenAI 相容閘道，base URL 為
`https://apis.opengateway.ai/v1`。公開目錄包含約 80 個活躍模型（2026-10-02 確認）。
preset 透過公開 `GET /v1/models` 自動更新清單，只保留活躍的 Chat Completions 模型（以及僅支援 Responses、並固定走 Responses 的 `openai/o3-pro`）。
Sionic 提供的 `deepseek/deepseek-v4.1-flash-ultrafast` 與
`z-ai/glm-5.3-flash-ultrafast` 排在最前。請在
[OpenGateway 控制台](https://opengateway.ai/api-keys)建立金鑰，再執行
`ocx provider add opengateway` 或在控制台選擇 **OpenGateway**。Chat 請求使用設定的
Bearer 金鑰；公開模型清單無法驗證金鑰有效性。
在 Responses 協定中，OpenGateway 拒絕 replay 原生自訂工具呼叫，因此 preset 會在傳送前將程式碼模式的 `exec` 等 Codex 自訂工具轉換為函式工具。
工具結果內容陣列以文字傳送，圖片保留在配對的工具結果群組之後。不支援的結果部分（包括拒絕與不透明內容）會在傳送前以明確的用戶端輸入錯誤拒絕。
圖片細節 `original` 對應為閘道接受的 `high`；圖片位元組維持不變。
原生 Responses 路由也會在將純文字空完成以成功回傳之前先檢查。
輸出預算耗盡時回傳帶 `max_output_tokens` 的 `incomplete`；proxy 不會提高請求的預算。仍有預算且可安全 replay 的空完成，可在既有傳送上限內重試一次。明確設定 `emptyCompletionRetry: false` 或 `OCX_EMPTY_COMPLETION_RETRY=0` 可停用此重試。出現文字、拒絕、工具活動或未知串流事件時不會 replay，並保留原始串流。此保護不會改變其他 provider 及其重試預設值。
Replay 需要明確的 `store: false`、完整輸入且僅含用戶端執行的工具；宣告了 `web_search` 等託管工具時，即使未觀察到工具事件也不會自動 replay。

**OpenCode Zen**（`opencode-zen`）使用 [opencode.ai/auth](https://opencode.ai/auth) 核發的 API key 存取 `https://opencode.ai/zen/v1`。免費模型可能遇到每分鐘約 15–20 次請求的短時間速率限制（社群測量；OpenCode 未公布 RPM）。速率限制 429 缺少 `Retry-After` 時，opencodex 會加入說明與合成的 `Retry-After`；有效的上游 header 優先。同 key 重試仍須透過 [`retryOn429`](/zh-tw/reference/configuration/) 啟用。

在標準 `opencode-zen` 提供者中，使用 API 金鑰驗證及官方路由 `https://opencode.ai/zen/v1` 或 `https://opencode.ai/inference/v1` 時，Gemini 會在預設 `googleMode: ai-studio` 下自動使用 Google 原生 API。Zen 模型 ID 維持不變，包括沒有 `-tiered` 後綴的 Flash ID。Claude 使用 Anthropic Messages，不受 `googleMode` 影響。載入已儲存的設定時，僅忽略這些原生模型符合條件的舊 Chat/Responses 覆寫設定，以及符合條件的 Responses 專用 `image_generation` 託管工具偏好。自訂提供者、非金鑰驗證路由及其他偏好維持不變。

**已移除 `opencode-free` 支援。** OpenCode 上游免費層級的限制使所有模型都回傳 `403 permission_denied`（[#7255](https://github.com/lidge-jun/opencodex/issues/7255)）。載入既有設定時，會在記憶體中停用相關項目與相依的模型參照，每個程序只警告一次，載入時不修改檔案。下次儲存設定時，這些項目及參照將從 config.json 中移除。儲存前，原始檔案會自動保留到同目錄的 `config.json.pre-opencode-free-removal.bak`；如果該名稱已被占用，則使用唯一的同層檔名。位元組完全相同的獨立副本僅在能夠驗證其僅限擁有者存取時才會重用，否則會在旁邊寫入新的受保護副本。既有檔案不會覆寫。首次載入重疊時，可能留下多個相同的受保護副本。警告會顯示復原副本的路徑。如需復原（例如降級後），請將該副本複製回 config.json 並覆寫。如果自動複製失敗，警告會提示立即複製 config.json。如果它原為預設供應商，將以標準 OpenAI OAuth 路徑作為預設。請使用 `opencode-go`、需要 key 的 `opencode-zen` 或其他供應商。[OpenCode Zen 條款](https://opencode.ai/docs/zen/)。 被動讀取只套用記憶體中的停用，不建立副本或顯示警告。

保留正常的 Claude Desktop 指派與預設值。來源模型允許清單變空的規則會停用；注入模型遭移除時，也會停用原生子代理同步。後續儲存設定時不會還原已移除的參照，並會保留正常的同時編輯。

大多數 provider 使用帶 bearer key 的 `openai-chat` adapter；**Xiaomi MiMo**（`xiaomi`）等
相容 Anthropic 的 preset 則使用 `anthropic` adapter（`x-api-key`）。Xiaomi 另有 OpenAI Chat
preset `xiaomi-mimo`，以及 token plan preset `mimo`。三者都預設使用 MiMo V2.6
（`mimo-v2.6-pro`；`xiaomi-mimo` 使用 `mimo-v2.6-flash`）。Xiaomi 將於 2026-10-21 停用
`mimo-v2.5` 和 `mimo-v2.5-pro`，且不提供重新導向；請在期限前更換已儲存的 V2.5 預設模型，
opencodex 不會替你改寫。
在已驗證的 Ark Coding Plan 工具 continuation 中，把上一輪 Responses 回傳的 `reasoning` item 原樣送回會得到 `400 InvalidParameter`，因此 Coding Plan preset 會在轉送 continuation input 前移除這類 item；該輪的 reasoning 狀態會因此遺失，可用 `dropResponsesReasoningItems: false` 關閉。已經以 `openai-chat` 儲存的 Coding Plan 設定不會被改寫，仍走 Chat；要切換請手動把 `adapter` 改成 `openai-responses`、`responsesPath` 設為 `/responses`，或刪除後重新加入該 preset。Volcengine Coding Plan 與 Agent Plan 透過
`openai-responses` 使用原生 Responses endpoint。內建 DeepSeek preset 也會把 `deepseek-v4-flash` 路由到
原生 Responses endpoint，並保持上游 SSE streaming。若該模型完成所有 output item 卻省略最後的
Responses event，opencodex 會套用 5 秒、model-scoped 的 grace repair；malformed 或 partial stream 會以
incomplete 關閉，不會被誤報為成功。
第一方 `deepseek-flash` 模型原生宣告支援 `text` 與 `image` 輸入，因此圖片請求預設會直接送往
DeepSeek，不經過 vision sidecar。明確的 `noVisionModels` 或純文字宣告仍然優先。第一方
`deepseek-chat`、`deepseek-reasoner` 與 `deepseek-v4-flash` 預設仍使用 sidecar；Zen 路由維持不變，
本次更新未進行探測。

> **三條 Volcengine 計費路徑：** `volcengine` 是 pay-as-you-go Ark API，
> `volcengine-coding-plan` 消耗 Coding Plan quota，`volcengine-agent-plan` 消耗 Agent Plan quota。請使用
> 同一產品發出的 key 與 endpoint；即使已有 Plan 訂閱，普通 `/api/v3` endpoint 仍可能產生
> pay-as-you-go 費用。preset 使用 curated static model catalog，因為 Ark `/models` 也包含 embedding、
> image、video 與 3D resource，Coding gateway 會回傳相同 broad catalog，而 Agent Plan gateway 沒有
> `/models` resource。Pay-as-you-go 預設 `doubao-seed-2-1-pro-260628`，curated catalog 也包含目前的
> DeepSeek 與 GLM text model。Coding Plan 預設 `ark-code-latest`；Agent Plan 預設 `deepseek-v4-flash`。

> **Volcengine Plan 使用限制：** Volcengine 文件指出 Coding Plan 與 Agent Plan quota 只能在受支援的
> AI coding tool 內使用，並警告把 plan key 用於一般 API call 可能導致訂閱停權或帳號封鎖。透過
> opencodex 路由 Codex 或 Claude Code 屬於文件所述用途；不要把 plan key 指向其他 automation。
> pay-as-you-go 的 `volcengine` 路徑沒有此限制。

**Chutes 探索。** `chutes` preset 使用 Chutes 固定、共用的 OpenAI-compatible LLM gateway。它讀取公開的
`/v1/models` catalog，只保留 `supported_features` 宣告 `tools` 的 row，保留含 `/` 的 model id 與安全
live metadata，並把 discovery 限制在 256 KiB／128 個 raw row。因 catalog 是公開的，不能用成功讀取來
證明提供的 key 有效；chat request 仍使用設定的 Bearer key。使用者自行部署的 custom Chute host 與
Chutes 非 LLM API 仍屬於 custom-provider 範圍。可從 [Chutes dashboard](https://chutes.ai/auth/start) 建立
key。

**DeepInfra 探索。** key-based `deepinfra` OpenAI Chat Completions provider 使用 `openai-chat` adapter 與
Bearer API key。registry 管理的 model-list URL 只保留標為 `chat` 的 row，保留含 `/` 的原生 model id，
並把 live discovery 限制在 512 KiB／512 個 raw row。可在
[DeepInfra dashboard](https://deepinfra.com/dash/api_keys) 建立 key。

**Hyperbolic 探索。** preset 會用設定的 bearer key 讀取 `/v1/models`，保留含 `/` 的原生 model id，
並把 discovery 限制在 256 KiB／256 個 raw row。範圍只涵蓋 serverless text 與 vision-language chat；
Hyperbolic 另外的 image、audio 與 GPU endpoint 不在範圍內。可在
[Hyperbolic](https://app.hyperbolic.ai) 建立 key。

**Nscale 與 Vultr 探索。** 兩個 preset 都讀取 provider 經認證的 `/v1/models` catalog、保留原生 id，並
把 discovery 限制在 256 KiB／256 個 raw row。Nscale catalog 混合 chat、image 與 embedding model，卻
沒有 modality 欄位，因此 preset 只允許 `meta-llama/Llama-3.1-8B-Instruct`，也就是 Nscale 官方
工具呼叫 API 範例使用的模型。Vultr 目前只為 `kimi-k2-instruct` 文件化 tool calling，因此 preset 只
暴露該模型。其他 row 在 provider 發布同等 agent-tool evidence 前保持隱藏。Nscale service token 可在
[Nscale Console](https://console.nscale.com) 建立；Vultr inference key 可從
[Vultr Console](https://my.vultr.com) 的 subscription overview 複製。

**Command Code 探索。** preset 從固定的 Provider API 主機讀取 Command Code 的
`/provider/v1/models` 清單，保留 provider 原生 ID，並將探索限制在 256 KiB／256 筆原始資料。
`ocx login command-code` 支援透過瀏覽器登入 OAuth；既有 Command Code CLI 使用者也可選擇從
`~/.commandcode/auth.json` 匯入本機 CLI 憑證。模型目錄依帳號而定，登入後由經認證的探索端點取得。
Provider-API preset（`commandcode`）會傳送目前設定的有效金鑰：多數模型 ID 使用 Chat Completions
及 Bearer 標頭；`claude-*` ID 則使用 Anthropic Messages 及 `x-api-key`，因為 Command Code 只在
`/provider/v1/messages` 提供這些模型。若其他 provider 將 `commandcode` 名稱用於不同端點，
仍沿用自己的傳輸格式。OAuth preset（`command-code`）使用已儲存的帳號 bearer 進行認證探索，
並從 `/v1/generate` 以 NDJSON 串流生成內容。若 gateway 將 MiMo 工具呼叫標記以文字回傳，
且與實際呼叫重複，就會移除該標記。對 MiMo 模型而言，呼叫已宣告工具、內容完整但沒有對應原生呼叫的標記，
只會在正常結束後還原；中斷或遭過濾的回合則保留標記文字。Provider-API 金鑰可在
[Command Code Studio](https://commandcode.ai/studio/) 建立。

**Command Code 配額。** 儀表板與 `ocx account refresh` 會在正規主機 `https://api.commandcode.ai` 探測 `/v1/billing/credits` 視窗（5 小時與每週）。OAuth preset (`command-code`) 使用已儲存的帳號 bearer；Provider-API key preset (`commandcode`) 使用目前設定的有效 key。使用者改寫過的仿冒 base URL 不會被探測。當 Command Code 同時回報週期消耗時，剩餘的 monthly / purchased / free credits 會顯示為 USD 視窗。

OrcaRouter 瀏覽器登入（`ocx login orcarouter-oauth`）的金鑰交換成功回應本文必須是不超過
64 KiB 的有效 UTF-8 JSON。此交換請求原有的 30 秒時限涵蓋回應標頭與完整本文的接收；過大或
格式錯誤的本文會在儲存金鑰前被拒絕。這些限制只適用於登入時的金鑰交換，不是推論請求酬載的
限制。`scope` 驗證規則維持不變：允許省略，明確無效的值仍會被拒絕。

**SambaNova Cloud 探索。** preset 從固定 API host 讀取 SambaNova Cloud 公開的 `/v1/models` 列表，保留
provider-native id，並把 discovery 限制在 128 KiB／128 個 raw row。因 catalog 不需要認證，CLI login
流程會把 key 回報為 unverifiable，而不會把公開 response 當成有效 key 的證明。Chat request 仍使用
設定的 Bearer key，並停用 parallel function call，因 SambaNova 尚未支援。Private SambaStudio deployment
endpoint 不在範圍內。可在 [SambaNova Cloud](https://cloud.sambanova.ai/apis) 建立 key。

**Nebius Token Factory 探索。** preset 請求經認證的 verbose model catalog，只保留 architecture 會輸出
text 的 row，排除 embedding 與 image-generation model。它保留含 `/` 的原生 id，以及回報的 context／
input-modality metadata，並把 discovery 限制在 512 KiB／512 個 raw row。Dedicated deployment host 不在
範圍內。可在 [Nebius Token Factory](https://tokenfactory.nebius.com) 建立 key。

**Crusoe 探索。** key-based preset 使用 `openai-chat` adapter，只把 Bearer key 傳到 Crusoe 固定的
Serverless Inference host。`/v1/models` 會以 401 拒絕未驗證的請求，因此成功列出 model 即視為 key 驗證通過。
discovery 會依 Crusoe 回傳的形式完整保留 `zai-org/GLM-5.3`、`moonshotai/Kimi-K2.6` 這類含 `/` 的原生 id，
並限制在 256 KiB／256 個 raw row。只保留 `is_public: true` 且 `architecture.modality` 為 text 或 multimodal 的 row，因此帳戶私有部署以及 embedding、媒體類 row 會被排除。reasoning model 會透過 Chat Completions 的 `reasoning` 欄位回傳思考內容，
adapter 會讀取該欄位。只有 `openai/gpt-oss-120b` 接受 `reasoning_effort` 等級（`low`、`medium`、`high`），
其他 reasoning model 把該欄位當作開關，因此 preset 不宣告 provider-wide effort 等級，也不宣告
provider-wide parallel tool call。rate limit 以 project 與 model 為單位（超過時回傳 429，共用 deployment
擴容時回傳 503），新帳戶可獲得 $5 免費額度。可在 [Crusoe Cloud console](https://console.crusoecloud.com)
的 Intelligence Foundry > Inference 建立 key。

**DigitalOcean 探索。** preset 以 model access key 存取固定的 shared Serverless Inference host，並把經
認證的 `/v1/models` response 與 DigitalOcean 文件支持的 Chat Completions allowlist 取交集。未知、
Responses-only、embedding 與 media-generation id 都 fail closed。discovery 限制在 256 KiB／256 個 raw
row；agent-specific 與 dedicated host 不在範圍內。可在
[DigitalOcean Control Panel](https://cloud.digitalocean.com/model-studio/manage-keys) 建立 key。

**Scaleway 探索。** preset 把經認證的模型列表與 Scaleway 文件化的 Serverless Chat Completions
allowlist 取交集。未知、Responses-only、embedding、transcription 與其他 media model id 都 fail
closed；discovery 限制在 128 KiB／128 個 raw row。它使用 default Project 的 shared endpoint；
project-qualified URL 與 dedicated deployment 需要 custom provider。可在
[Scaleway console](https://console.scaleway.com/generative-api) 建立 API key。

**Featherless 探索。** preset 對固定 OpenAI-compatible host 認證，並讓上游只回傳前 100 個 popular、
已篩選為 chat 且符合目前 plan 的模型。registry 規則再進一步 fail closed，要求每一 row 都獨立回報 plan
availability、沒有 Hugging Face gate，且 `features.tool_use: true`。discovery 限制在 128 KiB／100 個 raw
row，因此不會下載或快取完整的數萬模型 catalog。因 `/v1/models` 文件指出可帶或不帶認證呼叫，成功
讀取不能證明提供的 key 有效；chat request 仍使用設定的 Bearer key。Featherless terms 將 individual
plan 限定於 interactive／prototyping 使用；任意 application 需要 Scale plan。可在
[Featherless dashboard](https://featherless.ai/account/api-keys) 建立 key。

**Novita 探索。** key-based preset 使用 `openai-chat` adapter，只把 Bearer key 傳到 Novita 固定的
OpenAI-compatible host。公開 model list 會篩選為同時回報 `model_type: chat` 與 `chat/completions`
endpoint 的 row，discovery 限制在 512 KiB／256 個 raw row。model id 必須完整保留 Novita 回傳的形式，
包括含 `/` 的 id；路由前不得 normalize 或 rewrite。因 catalog 是公開的，login 會把 key 回報為
unverifiable，而不會把成功取得列表視為有效 key 的證明。模型能力不同，因此 preset 不會宣告
provider-wide parallel tool call 或 OpenAI `reasoning_effort`。可在
[Novita key manager](https://novita.ai/settings/key-management) 建立 key。

> **Baseten 範圍：** preset 只涵蓋 Baseten 共用的
> [Model APIs](https://docs.baseten.co/inference/model-apis/overview)。本機使用請採 personal
> [API key](https://docs.baseten.co/organization/api-keys)；共用／production 使用則採具備 **Call Model
> APIs** 權限的 team key。Dedicated Truss `predict` endpoint 使用不同 host 與 schema，不會被此 preset
> 路由。此 preset 的 live discovery 上限為 1 MiB response／256 個 raw model row。

### A6API 信用額度

使用 `authMode: "key"`，且 base URL 為 canonical `https://api.a6api.com` 或
`https://api.a6api.com/v1` 的 custom `openai-chat` provider，會在 dashboard 與
`ocx account refresh <provider>` 顯示 A6API credit meter。provider 名稱可自訂；偵測依據 canonical HTTPS
endpoint。系統會依帳號的 hard credit limit 將 A6API token unit 換算成 USD，儀表板則顯示
剩餘額度及其占總額度的百分比。Token 到期不會顯示為 quota reset，因為到期不代表 credit 會補充。

```json
{
  "providers": {
    "my-a6": {
      "adapter": "openai-chat",
      "authMode": "key",
      "baseUrl": "https://api.a6api.com/v1",
      "apiKey": "${A6API_API_KEY}"
    }
  }
}
```

quota probe 只會把 active key 傳送到 canonical A6API host，並拒絕 redirect。格式錯誤、負數或內部不一致
的 billing total 不會產生 report，也不會顯示誤導性的 quota bar。

> **Tencent Cloud Coding Plan 使用限制：** Tencent 文件將此訂閱限定為互動式 coding tool。一般 API
> automation、自訂 application backend 與非互動 batch 使用都被禁止，並可能造成 plan key 被停用。

> **GLM 計費路徑：** `zai` 是 Z.AI 國際 Coding Plan 訂閱；`zhipu-bigmodel` 是智譜國內 BigModel
> pay-as-you-go endpoint。兩者 host、key 與 billing 都不同；其中一邊發出的 key 無法在另一邊通過認證。

### 多個 API 金鑰

key-based provider 也能保存多個 key。透過 Providers 頁面新增 key 時，會存到 `provider.apiKeyPool`、
設為 active，並同步到 `provider.apiKey`，讓路由與 adapter 繼續讀取原本欄位。同一個下拉選單可切換或
移除 key；管理 API 為 `/api/providers/keys`，而且只回傳遮蔽後的 key。

儀表板中每個 API key 列皆提供獨立的暫停與恢復按鈕（亦可使用 `ocx account pause` 與 `ocx account resume`
命令）。已暫停的金鑰不會參與自動請求路由、failover 容錯切換與冷卻恢復（Responses xAI 圖片／影片橋接已規劃好的媒體呼叫會沿用規劃時的金鑰）。若另一個啟用列共用相同金鑰參照，該參照仍可使用。若暫停現用參照的最後一個啟用列，
OpenCodex 會依環狀順序（ring order）自動切換至金鑰池中下一個未暫停的可用金鑰；若池中所有金鑰皆已暫停，
必須使用該提供者的請求會回傳 HTTP 403 `permission_error`，直到恢復金鑰為止。內建 Images 路由仍可使用其他符合條件的上游。
選取已暫停的金鑰列會恢復並將其設為現用金鑰。
獨立的「恢復」按鈕會保留目前可用的現用金鑰；只有目前未選取可用金鑰時，才會將恢復的金鑰設為現用金鑰。

### 從終端切換帳號

不必開啟儀表板，即可用 `ocx account list`、`ocx account current` 與 `ocx account use` 檢視或切換
同一組 Codex、OAuth 與 API-key pool。完整 command、JSON output 與新 session 生效規則請參見
[CLI 參考](/zh-tw/reference/cli/providers-accounts/#ocx-account-subcommand)。

### GPT-5.6 預覽路徑

GPT-5.6 Sol/Terra/Luna 會預置在 provider fallback list 中，因此即使即時 catalog 暫時落後，
`ocx sync` 仍可維持模型可見。

| Codex 路由 | 預置 model id | Codex 可見 context |
| --- | --- | --- |
| Codex 登入（Pool 或 Direct） | `gpt-5.6-*` | 272,000 / 872,000 |
| OpenAI (API key) | `openai-apikey/gpt-5.6-*` 加 `*-pro` | 922,000（922,000 max input） |
| OpenRouter | `openrouter/openai/gpt-5.6-sol`、`openrouter/openai/gpt-5.6-terra`、`openrouter/openai/gpt-5.6-luna` | 922,000 |
| Codex | `gpt-6.1-terra` | 500,000 / 872,000 |
| OpenAI API | `openai-apikey/gpt-6.1-terra` | 1,050,000 (128,000 max output) |
| OpenRouter | `openrouter/openai/gpt-6.1-terra` | 1,050,000 |
| Cursor | `cursor/gpt-5.6-sol`、`cursor/gpt-5.6-terra`、`cursor/gpt-5.6-luna` | 1,000,000 |

原生 GPT-5.6 條目保留固定的上游 reasoning ladder，例如 Luna 有 `max` 但沒有 `ultra`。路由條目使用各
provider metadata 與 reasoning mapping。四條路徑最終都受上游權限限制；Cursor 即時探索還會把 static
seed 篩到目前帳號真正能使用的模型。

:::note[Gateway 與訂閱 proxy]
是否納入某個 provider，取決於 opencodex 是否有匹配的 wire adapter，**不**取決於它是否是「agent」
產品。目前 adapter id 為 `openai-chat`、`openai-responses`、`anthropic`、`google`（AI Studio、Vertex、
Antigravity／Cloud Code Assist 模式）、`azure` / `azure-openai`、`kiro`、`cursor`。像原生 Amazon Bedrock
這類沒有對應實作的 proprietary API，不會被直接支援。

**GitHub Copilot** 是 OAuth provider（`ocx login github-copilot`），會把 GitHub device-flow login 換成
短效 Copilot API token，不是貼上 API key。**GitLab Duo** 仍是使用 OpenAI-compatible endpoint 的
key／subscription-token gateway。**Cloudflare AI Gateway** 需要在 URL 填入 account 與 gateway id。

Copilot 的 catalog 混合多種 wire：模型（`gpt-5.3-codex`、`gpt-5.4`、`gpt-5.4-mini`、
`gpt-5.5`、`gpt-5.6-luna`、`gpt-5.6-sol`、`gpt-5.6-terra`、 `gpt-6.1-sol`、 `gpt-6.1-terra`、 `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`）會拒絕 agent traffic 的
`/chat/completions`，因此 opencodex 會依內建預設把這些模型路由到 Responses API；其他 Copilot 模型
仍使用 chat completions。優先順序為：hard wire pin → 你明確設定的
[`modelAdapters`](/zh-tw/reference/configuration/providers/) → registry default → provider-wide adapter。
若要讓沒有內建 default 的模型，例如 `gpt-5.4-nano`，改走 Responses，可設定
`"modelAdapters": { "gpt-5.4-nano": "openai-responses" }`。

Cursor 另以實驗性 adapter 追蹤。`adapter: "cursor"` 會在 `ocx init` 與 dashboard Add Provider picker
出現為實驗性 local config，並帶 Cursor static fallback model catalog metadata。設定 Cursor access token
後，opencodex 使用 Cursor 即時 HTTP/2 transport。bundled fallback seed 包含 1M context 的
`gpt-5.6-sol`／`terra`／`luna`、500K 的 Grok 4.5/4.6/4.7 一般與 Fast 項目，以及 262K 的 `kimi-k3`；即時探索
決定哪些模型對帳號保持可見。Grok 4.6 與 4.7 的兩種形式都提供 `low`／`medium`／`high`／`xhigh`，4.5 則最高到
`high`。Grok 4.5 與 4.6 的 Fast 請求會傳送對應的基礎模型，並使用獨立的 `effort` 與 `fast=true`
`requested_model` 參數；這兩個版本扁平化的 `cursor-grok-{version}-{effort}-fast` id 僅作為探索與 picker 識別。
Grok 4.7 在清單中沒有 `cursor-` 前綴，直接傳送 `grok-4.7-{effort}-fast`。Cursor 的 Kimi K3
只以帶 effort suffix 的 wire id 提供，因此
`cursor/kimi-k3` 暴露 `low`／`high`／`max` ladder，預設為 `max`，符合該模型文件化的 API default。
Cursor server-driven native read/write/delete/ls/grep/shell/fetch execution 預設停用，因為它會繞過 Codex
approval 與 sandbox 路徑；只有可信本機實驗才應在 `~/.opencodex/config.json` 的 `providers.cursor`
物件設定 `unsafeAllowNativeLocalExec: true`，也可以透過儀表板 **Providers → Cursor → Edit JSON** 設定。
完整範例參見[設定參考](/zh-tw/reference/configuration/providers/#cursor-供應商adapter-cursor)。MCP、螢幕錄製與
computer-use 可透過 executor hook 使用；未設定本機 executor 時，opencodex 會回傳 typed no-executor
result，而不是用 policy block request。Cursor OAuth 與即時 model discovery 已為此實驗性 adapter 啟用；
Cursor 仍不會出現在 key-login list。
:::

### Ollama Cloud

Ollama Cloud 是 hosted、不是 local 的 Ollama，設定位址為 `https://ollama.com/v1`，
key 來自 [ollama.com/settings/keys](https://ollama.com/settings/keys)。opencodex 以 Ollama 自身的
REST API（`POST /api/chat`）連線，而非 OpenAI-compatible 介面，並向 provider 動態探索模型清單，
因此新的 Ollama Cloud 模型不需改設定就會出現。opencodex 依 vision capability 分類其
cloud lineup，讓 [vision sidecar](/zh-tw/guides/sidecars/) 只對純文字模型生效。純文字模型，例如
`glm-5.2`、`deepseek-v4-flash`、`gpt-oss`、`qwen3-coder`、`minimax-m2.x`、`nemotron-3-*`，會列在
`noVisionModels`；原生 vision 模型，例如 `kimi-k2.6`、`minimax-m3`、`gemma4`、`qwen3.5`、
`gemini-3-flash-preview`，不會列入。matching 可容忍 Ollama 的 `:size` tag，因此 `gpt-oss` 同時涵蓋
`gpt-oss:120b` 與 `gpt-oss:20b`。

Ollama 目前在文件中說明結構化輸出在 Ollama Cloud 上不受支援。因此對正典 `ollama-cloud`，
opencodex 會以明確的錯誤拒絕結構化輸出請求（`text.format`），而不是悄悄回傳不受約束的
散文式文字；本機 / 自訂 `ollama-native` 端點保留 Ollama 原生的 `format` 行為。

## 4. 本機供應商

讓 opencodex 指向本機 OpenAI-compatible server，通常使用空 key：

| 供應商 | Base URL |
| --- | --- |
| Ollama (local) | `http://localhost:11434/v1` |
| vLLM | `http://localhost:8000/v1` |
| LM Studio | `http://localhost:1234/v1` |
| oMLX | `http://localhost:8000/v1`（Responses API，預設會開啟訊息 phase 推斷） |
| Rapid-MLX | `http://localhost:8000/v1` |

內建供應商 ID `vllm` 預設使用 Chat Completions，即使儲存了 `adapter: "openai-responses"` 也一樣。
設定此組合時，儀表板會在儲存前要求確認，並在供應商設定中說明原因。
如要為單一模型啟用 Responses，請在 `providers.vllm` 加入 `"modelAdapters": { "org/model": "openai-responses" }`。
將 `org/model` 換成上游伺服器模型清單（通常位於 `/v1/models`）中的完整 ID。
如要預設使用 Responses，請使用其他 ID（例如 `vllm-res`）建立自訂供應商，並選取 `openai-responses`。
自訂 ID 不會繼承本機預設設定的網路存取權限。只有連線至信任的本機或私有網路伺服器時，
才為該供應商設定 `"allowPrivateNetwork": true`。

## 任意 OpenAI-compatible endpoint

若 provider 使用 Chat Completions，`openai-chat` adapter 就能處理。可在儀表板選 **Custom**，或在
`ocx init` 選 `custom` 並輸入 base URL。所有 provider 欄位（`headers`、`noReasoningModels`、
`noVisionModels`、`models` 等）請參見[設定參考](/zh-tw/reference/configuration/)。

## Providers 總覽的速率限制

Providers 總覽的**速率限制**區段會顯示每個時段的剩餘配額，包括 5 小時、每週、每月及供應商自訂的時段。
顯示 `剩餘 100%` 時，長條是滿的。隨著用量增加，長條會逐漸縮短，配額用盡時會變空並顯示 `剩餘 0%`。
如果供應商提供用量或帳務查詢端點，系統會從該端點更新資料。

具有 live probe 的 provider：OpenAI/Codex、Anthropic、xAI、Cursor、Kimi、Google Antigravity、
OpenRouter、DeepSeek、ClinePass、Z.AI、MiniMax、Moonshot、Venice、Vercel AI Gateway、Synthetic、DeepInfra、Neuralwatt，
以及任何由 a6api 或 Abliteration 支援的 custom provider。

**Vercel AI Gateway。** 使用 `https://ai-gateway.vercel.sh/v1` 時，OpenCodex 會從 `/v1/credits` 讀取 Token Pass 配額及付費餘額。
5 小時時段尚未開始時，會顯示完整額度，開始後才會顯示重設時間。其他長度的時段會另列顯示。
若已知每月總額，或可從 5 小時額度推算總額，則顯示每月剩餘百分比。若方案沒有時段限制，也未提供每月總額，則以美元顯示每月剩餘額度。
付費餘額大於零時會另列顯示美元金額，不顯示百分比。更換金鑰後，OpenCodex 會捨棄舊金鑰的讀數。
這些資料僅供參考，不影響路由、金鑰選擇或請求頻率。即使 Token Pass 額度用盡，Codex Desktop 仍會檢查該路由是否有啟用的金鑰。
